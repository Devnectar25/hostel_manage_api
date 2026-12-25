// Resident lifecycle: enquiry → booking → check-in → stay → notice → check-out → settlement. Also fee plans and recurring billing.
import { f } from '../../../shared/fields.js';
import { resource } from '../core/registry.js';
import { db, tx } from '../core/db.js';
import { withErasure } from '../core/guards.js';
import { change, insert, load, transition } from '../core/engine.js';
import { IN, activity } from '../core/context.js';
import { checkOtp, endUserSessions, issueOtp } from '../core/auth.js';
import { getSettings } from '../core/settings.js';
import { addDays, addMonths, bad, conflict, daysBetween, fieldError, fmtDate, nowIso, rupees, today } from '../core/util.js';
import { OFFLINE, balanceOf, createInvoice, creditNote, headByCode, post, recordPayment, residentInfo, tell, tellStaff, useAdvance } from './billing.js';
import { addLiveNotices, triggerSurvey } from './community.js';
import { exitElectricity } from './charges.js';
import { ROOM_TYPES, wrongHostel } from './setup.js';
import { forgetFace, linkedFaces } from '../bridge.js';
import { deleteProfile as deleteFaceProfile, log as logFace } from '../face/store.js';

const GENDERS = ['male', 'female', 'other'];
const roomSql = "SELECT ro.number||'-'||b.code FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=t.bed_id";
const MONTHS = { monthly: 1, quarterly: 3, semester: 6, annual: 12 };

/* ---------- fee plans ---------- */
const feeItems = (label) => f.items(label, { fields: { head_id: f.ref('Charge head', 'charge_heads', { required: true }), amount: f.money('Amount', { required: true, min: 100 }) } });
resource('fee_plans', {
  title: 'Fee plan', plural: 'Fee plans', module: 'fees', label: 't.name', sort: 't.name', optionsWhere: "t.status='active'",
  optionsFit: { bed: 'EXISTS (SELECT 1 FROM beds b JOIN rooms r ON r.id=b.room_id WHERE b.id=? AND b.facility_id=t.facility_id AND r.type=t.room_type)' }, // the same rule as checkPlan
  fields: {
    name: f.text('Plan name', { required: true, list: true }), room_type: f.select('Room type', ROOM_TYPES, { required: true, list: true, filter: true }), ac: f.bool('For AC rooms', { list: true, filter: true }),
    frequency: f.select('Billing frequency', Object.keys(MONTHS), { required: true, default: 'monthly', list: true, filter: true }),
    items: { ...feeItems('Fee components per billing period'), required: true }, bundle: f.bool('Show as one line on invoices'),
    deposit: f.money('Security deposit', { default: 0, list: true }), one_time: feeItems('One-time charges at check-in'), status: f.select('Status', ['active', 'inactive'], { default: 'active', list: true, filter: true }),
  },
  computed: { total: { label: 'Fee per period', type: 'money', list: true, sql: "SELECT SUM((value->>'amount')::numeric) FROM jsonb_array_elements(t.items::jsonb)" } },
});
resource('fee_revisions', {
  title: 'Fee revision', plural: 'Fee revisions', module: 'fees', label: "'Revision #'||t.id", locked: (r) => r.status !== 'scheduled',
  fields: {
    fee_plan_id: f.ref('Fee plan', 'fee_plans', { required: true, list: true, filter: true }), effective_date: f.date('Effective from', { required: true, list: true }), items: { ...feeItems('New fee components'), required: true },
    applies_to: f.select('Apply to', [{ value: 'all', label: 'Everyone on this plan' }, { value: 'selected', label: 'Selected residents' }], { required: true, default: 'all', list: true }), resident_ids: f.refs('Residents', 'residents', { required: true, when: { applies_to: 'selected' } }),
    status: f.select('Status', ['scheduled', 'applied'], { form: false, list: true, filter: true }),
  },
  hooks: { before(ctx, d, prev) { if (d.effective_date && d.effective_date < today()) throw fieldError('effective_date', 'Choose today or a later date'); return prev ? {} : { status: 'scheduled' }; } },
});
export function applyRevisions(ctx, facilityId) {
  for (const r of db.all("SELECT * FROM fee_revisions WHERE facility_id=? AND status='scheduled' AND effective_date<=? ORDER BY effective_date, id", facilityId, today())) {
    if (r.applies_to === 'all') {
      change(ctx, 'fee_plans', r.fee_plan_id, { items: JSON.parse(r.items) }, 'fee revision');
      db.run("UPDATE allotments SET items=NULL WHERE fee_plan_id=? AND status='active'", r.fee_plan_id);
    } else for (const id of JSON.parse(r.resident_ids)) { const a = db.get("SELECT id FROM allotments WHERE resident_id=? AND status='active' AND fee_plan_id=?", id, r.fee_plan_id); if (a) change(ctx, 'allotments', a.id, { items: JSON.parse(r.items) }, 'fee revision'); }
    change(ctx, 'fee_revisions', r.id, { status: 'applied' });
  }
}

/* ---------- pro-rata maths ---------- */
const monthStart = (d) => `${d.slice(0, 7)}-01`;
/** Billing periods start on the 1st and last `n` months. */
const periodFrom = (date, n) => { const start = monthStart(date); return { start, end: addDays(addMonths(start, n), -1) }; };
const share = (amount, from, to, period) => Math.round((amount * (daysBetween(from, to) + 1)) / (daysBetween(period.start, period.end) + 1));
const terms = (a) => { const plan = load('fee_plans', a.fee_plan_id); const own = typeof a.items === 'string' ? JSON.parse(a.items) : a.items; return { plan, months: MONTHS[plan.frequency], items: own?.length ? own : plan.items }; };
/** Invoice lines for [from, to] inside a period, net of approved concessions. */
function feeLines(ctx, a, from, to, period) {
  const { plan, items } = terms(a); const label = from === period.start && to === period.end ? `${fmtDate(from)} to ${fmtDate(to)}` : `${fmtDate(from)} to ${fmtDate(to)} (pro-rata)`;
  const rows = items.map((i) => ({ head_id: i.head_id, amount: share(i.amount, from, to, period), name: db.val('SELECT name FROM charge_heads WHERE id=?', i.head_id) }));
  const lines = plan.bundle
    ? [{ head_id: rows[0].head_id, amount: rows.reduce((s, r) => s + r.amount, 0), description: `${rows.map((r) => r.name).join(' + ')}, ${label}` }]
    : rows.map((r) => ({ head_id: r.head_id, amount: r.amount, description: `${r.name}, ${label}` }));
  // Fixed concessions are for a full period, so a part period gets a part of them.
  for (const c of db.all("SELECT * FROM concessions WHERE resident_id=? AND status='approved' AND from_date<=? AND (to_date IS NULL OR to_date>=?)", a.resident_id, to, from)) {
    const gross = lines.filter((l) => l.amount > 0); const sum = gross.reduce((s, l) => s + l.amount, 0);
    for (const g of gross) { const cut = c.kind === 'percent' ? Math.round((g.amount * c.percent) / 100) : Math.round((Math.min(share(c.amount, from, to, period), sum) * g.amount) / sum); lines.push({ head_id: g.head_id, amount: -cut, description: `${c.name.replace('_', ' ')} concession` }); }
  }
  return lines.map((l) => ({ ...l, from, to }));
}
const taxed = (lines) => lines.reduce((s, l) => s + l.amount + Math.round((l.amount * (db.val('SELECT tax_percent FROM charge_heads WHERE id=?', l.head_id) || 0)) / 100), 0);
/** Value of days already billed after `lastDay`, including tax and net of concessions. Taken from the invoices, so later plan changes do not matter. */
function unusedValue(ctx, a, lastDay) {
  if (!a.billed_until || a.billed_until <= lastDay) return 0;
  const next = addDays(lastDay, 1); let total = 0;
  for (const i of db.all("SELECT lines, total, COALESCE(credited,0) credited FROM invoices WHERE resident_id=? AND source_id=? AND source IN ('recurring','check_in','transfer') AND status<>'cancelled'", a.resident_id, a.id)) {
    const part = JSON.parse(i.lines).filter((l) => l.to > lastDay).reduce((s, l) => s + Math.round(((l.amount + l.tax) * (daysBetween(l.from > next ? l.from : next, l.to) + 1)) / (daysBetween(l.from, l.to) + 1)), 0);
    total += Math.max(0, Math.min(part, i.total - i.credited));
  }
  // Days paid in another system before joining have no invoice here, so they are valued at the current plan.
  const { months } = terms(a);
  for (let end = a.billed_before, n = 0; end && end > lastDay && n < 60; n++) {
    const start = addMonths(addDays(end, 1), -months); const from = [next, start, a.start_date].sort().at(-1);
    if (from <= end) total += taxed(feeLines(ctx, a, from, end, { start, end }));
    end = addDays(start, -1);
  }
  return Math.max(total, 0);
}

/* ---------- recurring billing ---------- */
/** Bills one stay up to `date` (or only until `until` at exit). Returns invoice lines and marks periods as billed. */
function collectLines(ctx, a, date, until) {
  const lines = []; const { months } = terms(a); let span = null;
  for (let guard = 0; guard < 60; guard++) {
    const from = a.billed_until ? addDays(a.billed_until, 1) : a.start_date;
    if (from > (until ?? date)) break;
    const period = periodFrom(from, months); const to = until && until < period.end ? until : period.end;
    lines.push(...feeLines(ctx, a, from, to, period)); span = { start: span?.start ?? from, end: to };
    a.billed_until = to; db.update('allotments', a.id, { billed_until: to });
  }
  const month = date.slice(0, 7);
  const once = (kind, ref) => db.run('INSERT INTO billed_months VALUES (?,?,?,?) ON CONFLICT DO NOTHING', a.resident_id, kind, ref, month).changes > 0;
  for (const x of db.all("SELECT * FROM addons WHERE resident_id=? AND status='active' AND from_date<=? AND (to_date IS NULL OR to_date>=?)", a.resident_id, date, `${month}-01`)) if (once('addon', x.id)) lines.push({ head_id: x.head_id, amount: x.amount, description: `${x.description} (${month})` });
  const el = getSettings(ctx.vendorId, a.facility_id, 'electricity');
  if (el.method === 'fixed' && once('electricity', 0)) lines.push({ head: 'electricity', amount: el.fixed_amount, description: `Electricity (${month})` });
  for (const s of db.all("SELECT s.id, p.name, p.price FROM laundry_subscriptions s JOIN laundry_plans p ON p.id=s.plan_id WHERE s.resident_id=? AND s.status='active'", a.resident_id)) if (once('laundry', s.id)) lines.push({ head: 'laundry', amount: s.price, description: `Laundry plan ${s.name} (${month})` });
  const food = getSettings(ctx.vendorId, a.facility_id, 'food');
  if (food.rebate && lines.some((l) => l.amount > 0)) {
    const n = db.val("SELECT COUNT(*) FROM meal_skips WHERE resident_id=? AND COALESCE(rebated,0)=0 AND date<?", a.resident_id, date); const room = lines.reduce((s, l) => s + l.amount, 0);
    const credit = Math.min(n * food.rebate_amount, room);
    if (credit > 0) { lines.push({ head: 'mess', amount: -credit, description: `Rebate for ${n} skipped meals` }); db.run('UPDATE meal_skips SET rebated=1 WHERE resident_id=? AND date<?', a.resident_id, date); }
  }
  return { lines, span };
}
export function runRecurring(ctx, facilityId, date = today()) {
  let count = 0;
  for (const a of db.all("SELECT * FROM allotments WHERE facility_id=? AND status='active' AND start_date<=?", facilityId, date)) {
    const { lines, span } = collectLines(ctx, a, date);
    if (createInvoice(ctx, { residentId: a.resident_id, facilityId, lines, source: 'recurring', sourceId: a.id, periodStart: span?.start, periodEnd: span?.end })) count++;
  }
  return count;
}

/* ---------- accounts ---------- */
function syncAccounts(ctx, r) {
  const now = nowIso(); const base = { vendor_id: ctx.vendorId, created_at: now, updated_at: now, status: 'active' };
  const own = db.get("SELECT id FROM users WHERE portal='resident' AND resident_id=?", r.id);
  if (own) db.update('users', own.id, { name: r.name, phone: r.phone, email: r.email }); else db.insert('users', { ...base, portal: 'resident', name: r.name, phone: r.phone, email: r.email, resident_id: r.id });
  let p = r.guardian_phone ? db.val("SELECT id FROM users WHERE vendor_id=? AND portal='parent' AND phone=?", ctx.vendorId, r.guardian_phone) : null;
  if (r.guardian_phone) p ??= db.insert('users', { ...base, portal: 'parent', name: r.guardian_name || `Parent of ${r.name}`, phone: r.guardian_phone, email: r.guardian_email });
  // A parent whose number was changed or removed loses access at once.
  for (const old of db.all('SELECT user_id id FROM guardians WHERE resident_id=? AND user_id<>?', r.id, p ?? 0)) { db.run('DELETE FROM guardians WHERE resident_id=? AND user_id=?', r.id, old.id); endUserSessions(old.id); }
  if (p) {
    db.run('INSERT INTO guardians VALUES (?,?) ON CONFLICT DO NOTHING', p, r.id);
    if (r.guardian_name && !isPlaceholder(r.guardian_name)) db.run('UPDATE users SET name=? WHERE id=? AND name<>?', r.guardian_name, p, r.guardian_name); else nameParent(p);
    if (r.guardian_email) db.run('UPDATE users SET email=? WHERE id=?', r.guardian_email, p);
  }
}
const isPlaceholder = (name) => String(name).startsWith('Parent of ');
/** A parent without a name of their own is called after their children, so renaming a resident renames the parent too. */
function nameParent(userId) {
  const user = db.get('SELECT name FROM users WHERE id=?', userId); if (!user || (user.name && !isPlaceholder(user.name))) return;
  const kids = db.all('SELECT r.name FROM guardians g JOIN residents r ON r.id=g.resident_id WHERE g.user_id=? ORDER BY r.id', userId).map((k) => k.name);
  if (!kids.length) return;
  const name = `Parent of ${kids.length <= 2 ? kids.join(' and ') : `${kids[0]} and ${kids.length - 1} others`}`;
  if (name !== user.name) db.run('UPDATE users SET name=? WHERE id=?', name, userId);
  // The guardian name on the resident's record shows the same, if it was only a placeholder.
  db.run("UPDATE residents SET guardian_name=? WHERE guardian_name LIKE 'Parent of %' AND guardian_name<>? AND id IN (SELECT resident_id FROM guardians WHERE user_id=?)", name, name, userId);
}
/** Brings every auto-named parent in line with their children's current names. */
export function renameParents() { for (const u of db.all("SELECT id FROM users WHERE portal='parent' AND name LIKE 'Parent of %'")) nameParent(u.id); }

resource('enquiries', {
  title: 'Enquiry', plural: 'Enquiries', module: 'residents', label: 't.name', search: ['phone', 'email'],
  fields: {
    name: f.text('Name', { required: true, list: true }), phone: f.phone('Mobile', { required: true, list: true }), email: f.email('Email'), gender: f.select('Gender', GENDERS),
    source: f.select('Source', [{ value: 'walk_in', label: 'Walk-in' }, 'phone', 'website', 'referral', 'social_media', 'agent', 'other'], { required: true, list: true, filter: true }), room_type: f.select('Preferred room type', ROOM_TYPES, { list: true, filter: true }),
    follow_up: f.date('Follow up on', { list: true }), status: f.select('Status', ['new', 'contacted', 'visited', 'converted', 'lost'], { default: 'new', list: true, filter: true }), notes: f.textarea('Notes'),
  },
  actions: {
    convert: { label: 'Convert to resident', tone: 'success', perm: 'create', when: (r) => r.status !== 'converted', fields: { gender: f.select('Gender', GENDERS, { required: true }) }, run(ctx, r, d) {
      const res = insert(ctx, 'residents', { facility_id: r.facility_id, name: r.name, phone: r.phone, email: r.email, gender: d.gender, status: 'enquiry', kyc_status: 'pending', police_status: 'not_required' });
      syncAccounts(ctx, res); transition(ctx, 'enquiries', r, { status: 'converted' }, 'Converted to resident'); return { message: 'Resident created', link: `/residents/${res.id}` };
    } },
    waitlist: { label: 'Add to waitlist', perm: 'create', when: (r) => !['converted', 'lost'].includes(r.status) && r.room_type, run(ctx, r) { insert(ctx, 'waitlist', { facility_id: r.facility_id, name: r.name, phone: r.phone, room_type: r.room_type, gender: r.gender, status: 'waiting' }); return { message: 'Added to the waitlist' }; } },
  },
});
resource('waitlist', {
  title: 'Waitlist entry', plural: 'Waitlist', module: 'occupancy', label: 't.name', search: ['phone'], sort: 't.id',
  fields: { name: f.text('Name', { required: true, list: true }), phone: f.phone('Mobile', { required: true, list: true }), gender: f.select('Gender', GENDERS, { list: true }), room_type: f.select('Room type', ROOM_TYPES, { required: true, list: true, filter: true }), wanted_from: f.date('Wanted from', { list: true }), status: f.select('Status', ['waiting', 'offered', 'allotted', 'cancelled'], { default: 'waiting', list: true, filter: true }), notes: f.textarea('Notes') },
});

const DOC = ['Aadhaar', 'Passport', 'Driving licence', 'Voter ID', 'PAN', 'College ID'].map((v) => ({ value: v, label: v }));
resource('residents', {
  title: 'Resident', plural: 'Residents', module: 'residents', label: 't.name', search: ['phone', 'email', 'institute', 'bed_id'], sort: 't.name', importable: true, optionsWhere: "t.status<>'exited'",
  optionsWhy: { bed: `SELECT 'The chosen bed is in a '||fa.type||' hostel' FROM beds b JOIN facilities fa ON fa.id=b.facility_id WHERE b.id=? AND b.vendor_id=t.vendor_id AND ${wrongHostel('fa.type', 't.gender')}` },
  duplicate: 'Another resident already uses this mobile number', portal: { resident: { view: true, edit: true, fields: ['email', 'photo', 'emergency_name', 'emergency_phone', 'emergency_relation', 'medical_notes', 'food_pref', 'id_docs'] }, parent: { view: true, hide: ['id_docs', 'id_number'] } },
  fields: {
    name: f.text('Full name', { required: true, min: 2, list: true }), phone: f.phone('Mobile', { required: true, list: true }), email: f.email('Email'), gender: f.select('Gender', GENDERS, { required: true, list: true, filter: true }), dob: f.date('Date of birth'), photo: f.file('Photo'),
    occupation: f.select('Occupation', ['student', { value: 'working', label: 'Working professional' }], { default: 'student', filter: true }), institute: f.text('Institute or employer'), address: f.textarea('Permanent address'),
    id_type: f.select('ID proof type', DOC), id_number: f.text('ID number', { max: 30 }), id_docs: f.files('ID documents', { sensitive: true }), kyc_status: f.select('KYC', ['pending', 'verified', 'rejected'], { form: false, list: true, filter: true }),
    police_status: f.select('Police verification', ['not_required', 'pending', 'submitted', 'verified'], { default: 'not_required', filter: true }),
    emergency_name: f.text('Emergency contact name'), emergency_phone: f.phone('Emergency contact mobile'), emergency_relation: f.text('Emergency contact relation'),
    guardian_name: f.text('Parent/guardian name'), guardian_phone: f.phone('Parent/guardian mobile', { help: 'They can sign in to the parent portal with this number' }), guardian_email: f.email('Parent/guardian email'), guardian_relation: f.text('Relation'),
    medical_notes: f.textarea('Medical notes (optional)'), food_pref: f.select('Food preference', ['veg', { value: 'non_veg', label: 'Non-veg' }, 'jain'], { default: 'veg', filter: true }),
    opening_balance: f.number('Opening balance (₹, optional)', { create: true, virtual: true, help: 'Positive = owes money, negative = advance. Use when moving from another system.' }),
    status: f.select('Status', ['enquiry', 'booked', 'active', 'notice', 'exited'], { form: false, list: true, filter: true }), bed_id: f.ref('Bed', 'beds', { form: false, list: true }), amenity_block_until: f.date('Amenity block until', { form: false }), anonymised: f.bool('Anonymised', { form: false }),
  },
  computed: { balance: { label: 'Balance', type: 'money', list: true, sql: 'SELECT COALESCE(SUM(debit-credit),0) FROM ledger WHERE resident_id=t.id' } },
  locked: (r) => r.anonymised,
  hooks: {
    before(ctx, d, prev) {
      if (d.dob && (d.dob > addMonths(today(), -120) || d.dob < '1920-01-01')) throw fieldError('dob', 'Enter a valid date of birth');
      const phone = d.phone ?? prev?.phone; const g = d.guardian_phone ?? prev?.guardian_phone;
      if (g && g === phone) throw fieldError('guardian_phone', 'Use a different number from the resident');
      if (d.phone && db.get("SELECT 1 x FROM users WHERE vendor_id=? AND portal='resident' AND phone=? AND COALESCE(resident_id,0)<>?", ctx.vendorId, d.phone, prev?.id ?? 0)) throw fieldError('phone', 'Another resident already uses this mobile number');
      const docs = d.id_docs && JSON.stringify(d.id_docs) !== JSON.stringify(prev?.id_docs ?? []);
      return { ...(prev ? {} : { status: 'enquiry', kyc_status: 'pending' }), ...(prev && docs ? { kyc_status: 'pending' } : {}) };
    },
    created(ctx, r, d) {
      syncAccounts(ctx, r);
      const b = Math.round((d.opening_balance ?? 0) * 100);
      if (b > 0) createInvoice(ctx, { residentId: r.id, facilityId: r.facility_id, lines: [{ head: 'opening', amount: b, description: 'Opening balance' }], source: 'opening', quiet: true });
      if (b < 0) recordPayment(ctx, { residentId: r.id, facilityId: r.facility_id, amount: -b, mode: 'adjustment', note: 'Opening advance', quiet: true });
    },
    updated: (ctx, r) => syncAccounts(ctx, r),
    remove(ctx, r) { if (r.status !== 'enquiry' || db.get('SELECT 1 x FROM ledger WHERE resident_id=?', r.id)) throw conflict('Only residents without stays or billing can be deleted'); const u = db.get("SELECT id FROM users WHERE portal='resident' AND resident_id=?", r.id); db.run('DELETE FROM guardians WHERE resident_id=?', r.id); if (u) { endUserSessions(u.id); db.run('DELETE FROM notifications WHERE user_id=?', u.id); db.run('DELETE FROM users WHERE id=?', u.id); } },
  },
  actions: {
    verify_kyc: { label: 'Review KYC', when: (r) => r.kyc_status !== 'verified' && r.id_docs?.length > 0, fields: { result: f.select('Result', ['verified', 'rejected'], { required: true }), note: f.text('Note') }, run(ctx, r, d) { transition(ctx, 'residents', r, { kyc_status: d.result }, `KYC ${d.result}`, { note: d.note }); tell(ctx, r.id, 'stay_update', { title: `KYC ${d.result}`, message: d.result === 'verified' ? 'your ID documents are verified.' : `your ID documents were rejected. ${d.note ?? ''} Please upload them again.` }); } },
  },
});

/* ---------- stays ---------- */
const PLAN_FOR_BED = { with: { bed: 'bed_id' }, first: 'Choose the bed first. The plans for its room are then listed here.', none: 'This hostel has no active fee plan for this room type. Add one under Fees, or choose another bed.' };
const NO_BED = 'No free bed for this resident in this hostel. Choose another hostel at the top of the page, or check the gender in their record.';
function checkBed(ctx, bedId, resident, field = 'bed_id') {
  const bed = db.get('SELECT b.*, r.type, r.status room_status, fa.type ftype, fa.status fstatus FROM beds b JOIN rooms r ON r.id=b.room_id JOIN facilities fa ON fa.id=b.facility_id WHERE b.id=?', bedId);
  const mine = db.get("SELECT 1 x FROM bookings WHERE bed_id=? AND resident_id=? AND status='reserved'", bedId, resident.id);
  if (bed.status !== 'available' && !(bed.status === 'reserved' && mine)) throw fieldError(field, `This bed is ${bed.status}`);
  if (bed.room_status !== 'active' || bed.fstatus !== 'active') throw fieldError(field, 'This room or facility is inactive');
  if ((bed.ftype === 'boys' && resident.gender === 'female') || (bed.ftype === 'girls' && resident.gender === 'male')) throw fieldError(field, `This is a ${bed.ftype} hostel`);
  return bed;
}
function checkPlan(planId, bed) {
  const p = db.get('SELECT * FROM fee_plans WHERE id=?', planId);
  if (p.facility_id !== bed.facility_id) throw fieldError('fee_plan_id', 'This plan belongs to another facility');
  if (p.status !== 'active') throw fieldError('fee_plan_id', 'This plan is inactive');
  if (p.room_type !== bed.type) throw fieldError('fee_plan_id', `This plan is for ${p.room_type} rooms. The bed is in a ${bed.type} room.`);
  return p;
}
resource('bookings', {
  title: 'Booking', plural: 'Bookings', module: 'residents', label: "'Booking #'||t.id", search: ['resident_id'], dateField: 'check_in', no: ['edit', 'delete'], portal: { resident: { view: true }, parent: { view: true } },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true, foreign: true, with: { bed: 'bed_id' } }), bed_id: f.ref('Bed', 'beds', { required: true, params: { f_status: 'available' }, with: { resident: 'resident_id' }, none: NO_BED, list: true }), fee_plan_id: f.ref('Fee plan', 'fee_plans', { required: true, ...PLAN_FOR_BED, list: true }), check_in: f.date('Expected check-in', { required: true, list: true }),
    token: f.money('Token amount received', { default: 0, list: true }), token_mode: f.select('Token paid by', ['upi', ...OFFLINE], { virtual: true }), token_ref: f.text('Token reference', { virtual: true }), status: f.select('Status', ['reserved', 'checked_in', 'cancelled'], { form: false, list: true, filter: true }),
  },
  hooks: {
    before(ctx, d) {
      const r = db.get('SELECT * FROM residents WHERE id=?', d.resident_id);
      if (['active', 'notice'].includes(r.status)) throw fieldError('resident_id', 'This resident already has a bed');
      if (db.get("SELECT 1 x FROM bookings WHERE resident_id=? AND status='reserved'", r.id)) throw fieldError('resident_id', 'This resident already has a booking');
      if (d.check_in < today()) throw fieldError('check_in', 'Choose today or a later date');
      if (d.token && !d.token_mode) throw fieldError('token_mode', 'Select how the token was paid');
      checkPlan(d.fee_plan_id, checkBed(ctx, d.bed_id, r)); return { status: 'reserved' };
    },
    created(ctx, b, d) {
      change(ctx, 'beds', b.bed_id, { status: 'reserved' }); change(ctx, 'residents', b.resident_id, { status: 'booked', facility_id: b.facility_id });
      if (d.token) recordPayment(ctx, { residentId: b.resident_id, facilityId: b.facility_id, amount: d.token, mode: d.token_mode, reference: d.token_ref, note: 'Booking token' });
      tell(ctx, b.resident_id, 'stay_update', { title: 'Booking confirmed', message: `your bed ${b.bed_id__label} is reserved from ${fmtDate(b.check_in)}.` });
    },
  },
  actions: {
    check_in: { label: 'Check in', tone: 'success', perm: 'create', when: (r) => r.status === 'reserved', fields: { start_date: f.date('Check-in date', { required: true }), deposit: f.money('Security deposit', { help: 'Leave blank to use the fee plan' }), lock_in_months: f.number('Lock-in (months)', { min: 0, max: 36, integer: true, default: 0 }) }, run(ctx, b, d) { const a = checkIn(ctx, { resident_id: b.resident_id, bed_id: b.bed_id, fee_plan_id: b.fee_plan_id, ...d }); change(ctx, 'bookings', b.id, { status: 'checked_in' }); return { message: 'Checked in and first invoice created', link: `/residents/${a.resident_id}` }; } },
    cancel: { label: 'Cancel booking', tone: 'danger', confirm: true, when: (r) => r.status === 'reserved', fields: { reason: f.text('Reason', { required: true }) }, run(ctx, b, d) { transition(ctx, 'bookings', b, { status: 'cancelled' }, 'Cancelled', { note: d.reason }); change(ctx, 'beds', b.bed_id, { status: 'available' }); change(ctx, 'residents', b.resident_id, { status: 'enquiry' }); return { message: b.token ? 'Booking cancelled. Raise a refund if the token should be returned.' : 'Booking cancelled' }; } },
  },
});

export function checkIn(ctx, d) {
  const r = db.get('SELECT * FROM residents WHERE id=?', d.resident_id);
  if (['active', 'notice'].includes(r.status)) throw fieldError('resident_id', 'This resident is already checked in');
  if (d.start_date > addDays(today(), 0)) throw fieldError('start_date', 'Check-in date cannot be in the future. Create a booking instead.');
  if (d.start_date < addMonths(today(), d.billed_before ? -240 : -24)) throw fieldError('start_date', 'Check-in date is too far in the past');
  if (d.billed_before && (d.billed_before < d.start_date || d.billed_before > addMonths(today(), 12))) throw fieldError('billed_before', 'Choose a date after check-in, up to one year ahead');
  const bed = checkBed(ctx, d.bed_id, r); const plan = checkPlan(d.fee_plan_id, bed);
  const other = db.get("SELECT * FROM bookings WHERE resident_id=? AND status='reserved'", r.id);
  if (other) { db.run("UPDATE bookings SET status='checked_in' WHERE id=?", other.id); if (other.bed_id !== bed.id) change(ctx, 'beds', other.bed_id, { status: 'available' }); }
  const deposit = d.deposit ?? plan.deposit ?? 0;
  const a = insert(ctx, 'allotments', { facility_id: bed.facility_id, resident_id: r.id, bed_id: bed.id, fee_plan_id: plan.id, start_date: d.start_date, deposit, lock_in_months: d.lock_in_months ?? 0, status: 'active', billed_before: d.billed_before ?? null, billed_until: d.billed_before ?? null });
  change(ctx, 'beds', bed.id, { status: 'occupied' }); change(ctx, 'residents', r.id, { status: 'active', bed_id: bed.id, facility_id: bed.facility_id }, 'check-in');
  activity(ctx, 'residents', r.id, 'Checked in', a.bed_id__label);
  const raw = db.get('SELECT * FROM allotments WHERE id=?', a.id);
  const { lines, span } = collectLines(ctx, raw, today());
  const once = d.billed_before ? [] : JSON.parse(plan.one_time || '[]').map((i) => ({ ...i }));
  if (deposit && !d.deposit_collected) lines.push({ head: 'deposit', amount: deposit, description: 'Refundable security deposit' });
  if (deposit) insert(ctx, 'deposits', { facility_id: bed.facility_id, resident_id: r.id, amount: deposit, adjusted: 0, refunded: 0, status: 'held' });
  createInvoice(ctx, { residentId: r.id, facilityId: bed.facility_id, lines: [...lines, ...once], source: 'check_in', sourceId: a.id, periodStart: span?.start, periodEnd: span?.end });
  addLiveNotices(ctx, r.id);
  tell(ctx, r.id, 'stay_update', { title: 'Welcome!', message: `you are checked in to ${a.bed_id__label}. Please accept the hostel rules in the app.` }, { link: '/profile' });
  return a;
}
const condition = f.select('Condition', ['good', 'fair', 'damaged'], { required: true, default: 'good' });
const settleFields = { exit_date: f.date('Exit date', { required: true }), final_reading: f.number('Final electricity meter reading', { min: 0, help: 'Only for rooms billed by meter. Charges the units used since the last reading.' }), damages: f.items('Damages to charge', { fields: { description: f.text('Description', { required: true }), amount: f.money('Amount', { required: true, min: 100 }) } }) };

/** Works out the final position without changing anything (FR-RES-07, FR-FEE-07). */
export function settlementPreview(ctx, a, exitDate, damages = [], reading = null) {
  const raw = db.get('SELECT * FROM allotments WHERE id=?', a.id); const damageHead = headByCode(ctx, 'damage');
  const balance = balanceOf(a.resident_id); const unused = unusedValue(ctx, raw, exitDate); let unbilled = 0;
  for (let from = raw.billed_until ? addDays(raw.billed_until, 1) : raw.start_date, g = 0; from <= exitDate && g < 60; g++) {
    const p = periodFrom(from, terms(raw).months); const to = exitDate < p.end ? exitDate : p.end;
    unbilled += taxed(feeLines(ctx, raw, from, to, p)); from = addDays(p.end, 1);
  }
  const damage = damages.reduce((s, d) => s + d.amount + Math.round((d.amount * damageHead.tax_percent) / 100), 0);
  const deposit = db.val("SELECT COALESCE(SUM(amount),0) FROM deposits WHERE resident_id=? AND status='held'", a.resident_id);
  const power = exitElectricity(ctx, raw, exitDate, reading); const powerHead = power.length ? headByCode(ctx, 'electricity') : null; const electricity = power.reduce((s, x) => s + x.amount + Math.round((x.amount * (powerHead.tax_percent || 0)) / 100), 0);
  const food = getSettings(ctx.vendorId, a.facility_id, 'food'); const rebate = food.rebate ? food.rebate_amount * db.val('SELECT COUNT(*) FROM meal_skips WHERE resident_id=? AND COALESCE(rebated,0)=0 AND date<=?', a.resident_id, exitDate) : 0;
  return { balance, unbilled, unused, electricity, rebate, damage, deposit, power, net: balance + unbilled + electricity + damage - unused - rebate - deposit, issued: db.all("SELECT id, item, identifier FROM issued_items WHERE resident_id=? AND status='issued'", a.resident_id) };
}
resource('allotments', {
  title: 'Stay', plural: 'Stays', module: 'residents', importable: true, label: "(SELECT name FROM residents WHERE id=t.resident_id)||' – stay #'||t.id", search: ['resident_id', 'bed_id'], dateField: 'start_date', no: ['edit', 'delete'], createWith: (ctx, d) => checkIn(ctx, d), portal: { resident: { view: true }, parent: { view: true } },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true, foreign: true, with: { bed: 'bed_id' } }), bed_id: f.ref('Bed', 'beds', { required: true, params: { f_status: 'available,reserved' }, with: { resident: 'resident_id' }, none: NO_BED, list: true }), fee_plan_id: f.ref('Fee plan', 'fee_plans', { required: true, ...PLAN_FOR_BED, list: true }),
    start_date: f.date('Check-in date', { required: true, list: true }), end_date: f.date('Check-out date', { form: false, list: true }), deposit: f.money('Security deposit', { help: 'Leave blank to use the fee plan' }), lock_in_months: f.number('Lock-in (months)', { min: 0, max: 36, integer: true, default: 0 }),
    billed_before: f.date('Fees already paid until', { help: 'Only for residents moved from another system. Billing starts after this date.' }), deposit_collected: f.bool('Deposit already collected', { virtual: true, help: 'The deposit is held for the resident without a new bill' }),
    status: f.select('Status', ['active', 'ended'], { form: false, list: true, filter: true }), items: f.json('Custom fees', { form: false }), billed_until: f.date('Billed until', { form: false }), lock_from: f.date('Lock-in counted from', { form: false }),
    agreement_at: f.datetime('Rules accepted', { form: false }), notice_date: f.date('Notice given', { form: false }), expected_exit: f.date('Expected exit', { form: false, list: true }), exit_reason: f.text('Exit reason', { form: false }),
    in_items: f.items('Check-in inventory', { form: false, fields: { item: f.text('Item'), qty: f.number('Qty'), condition } }), in_keys: f.text('Keys / access card', { form: false }), in_photos: f.files('Room photos at check-in', { form: false }), in_notes: f.text('Check-in notes', { form: false }),
    out_items: f.items('Check-out inventory', { form: false, fields: { item: f.text('Item'), qty: f.number('Qty'), condition } }), out_photos: f.files('Room photos at check-out', { form: false }), settlement: f.json('Settlement', { form: false }),
  },
  actions: {
    accept_rules: { label: 'Accept hostel rules', tone: 'success', staff: false, portals: ['resident'], when: (r) => r.status === 'active' && !r.agreement_at, fields: { code: f.text('OTP sent to your mobile', { required: true, max: 6 }) }, run(ctx, r, d) { checkOtp(ctx.user.phone, `rules:${r.id}`, d.code); transition(ctx, 'allotments', r, { agreement_at: nowIso() }, 'Hostel rules accepted with OTP'); } },
    checklist: {
      label: 'Check-in checklist', when: (r) => r.status === 'active' && !r.in_items?.length,
      fields: { items: f.items('Room inventory handed over', { required: true, fields: { item: f.text('Item', { required: true }), qty: f.number('Qty', { required: true, min: 1, integer: true, default: 1 }), condition } }), key_no: f.text('Key number'), card_no: f.text('Access card number'), photos: f.files('Room photos'), notes: f.text('Notes') },
      run(ctx, r, d) {
        transition(ctx, 'allotments', r, { in_items: d.items, in_keys: [d.key_no, d.card_no].filter(Boolean).join(' / ') || null, in_photos: d.photos, in_notes: d.notes }, 'Check-in checklist completed', { files: d.photos });
        for (const [item, identifier] of [['Room key', d.key_no], ['Access card', d.card_no]]) if (identifier) insert(ctx, 'issued_items', { facility_id: r.facility_id, resident_id: r.resident_id, item, identifier, qty: 1, issued_on: today(), status: 'issued' });
        return { message: 'Checklist saved' };
      },
    },
    give_notice: {
      label: 'Give notice to vacate', portals: ['resident'], when: (r) => r.status === 'active' && !r.notice_date, fields: { wanted_exit: f.date('Date you want to leave', { required: true }), reason: f.text('Reason', { required: true }) },
      run(ctx, r, d) {
        const earliest = addDays(today(), getSettings(ctx.vendorId, r.facility_id, 'general').notice_days); const lock = addMonths(r.lock_from ?? r.start_date, r.lock_in_months || 0); const exit = [earliest, lock, d.wanted_exit].sort().at(-1);
        transition(ctx, 'allotments', r, { notice_date: today(), expected_exit: exit, exit_reason: d.reason }, 'Notice to vacate given', { note: d.reason }); change(ctx, 'residents', r.resident_id, { status: 'notice' });
        const n = residentInfo(r.resident_id); tell(ctx, r.resident_id, 'stay_update', { title: 'Notice received', message: `your expected exit date is ${fmtDate(exit)}.` }, { parents: true });
        tellStaff(ctx, r.facility_id, 'residents', 'edit', 1, 'stay_update', { title: 'Notice to vacate', message: `${n.name} (${n.room}) will leave on ${fmtDate(exit)}.` }, `/residents/${n.id}`);
        return { message: `Notice recorded. Expected exit date: ${fmtDate(exit)}` };
      },
    },
    withdraw_notice: { label: 'Withdraw notice', when: (r) => r.status === 'active' && Boolean(r.notice_date), confirm: true, run(ctx, r) { transition(ctx, 'allotments', r, { notice_date: null, expected_exit: null, exit_reason: null }, 'Notice withdrawn'); change(ctx, 'residents', r.resident_id, { status: 'active' }); } },
    transfer: {
      label: 'Transfer bed', when: (r) => r.status === 'active', fields: { bed_id: f.ref('New bed', 'beds', { required: true, params: { f_status: 'available' }, none: NO_BED }), fee_plan_id: f.ref('New fee plan', 'fee_plans', { required: true, ...PLAN_FOR_BED }), date: f.date('Move date', { required: true }), reason: f.text('Reason', { required: true }) },
      run(ctx, r, d) {
        if (d.date > today() || d.date <= r.start_date) throw fieldError('date', 'Choose a date after check-in, up to today');
        const person = db.get('SELECT * FROM residents WHERE id=?', r.resident_id); const bed = checkBed(ctx, d.bed_id, person); checkPlan(d.fee_plan_id, bed);
        const raw = db.get('SELECT * FROM allotments WHERE id=?', r.id); const last = addDays(d.date, -1); const credit = unusedValue(ctx, raw, last);
        const tail = raw.billed_until && raw.billed_until >= last ? [] : collectLines(ctx, raw, last, last).lines;
        if (tail.length) createInvoice(ctx, { residentId: r.resident_id, facilityId: r.facility_id, lines: tail, source: 'transfer', sourceId: r.id, quiet: true });
        creditNote(ctx, { residentId: r.resident_id, facilityId: r.facility_id, amount: credit, reason: `Unused fees for ${r.bed_id__label ?? 'previous bed'} from ${fmtDate(d.date)}` });
        transition(ctx, 'allotments', r, { status: 'ended', end_date: last, exit_reason: `Transfer: ${d.reason}` }, 'Transferred', { note: d.reason }); change(ctx, 'beds', r.bed_id, { status: 'available' });
        const next = insert(ctx, 'allotments', { facility_id: bed.facility_id, resident_id: r.resident_id, bed_id: bed.id, fee_plan_id: d.fee_plan_id, start_date: d.date, deposit: r.deposit, lock_in_months: r.lock_in_months, lock_from: r.lock_from ?? r.start_date, status: 'active', agreement_at: bed.facility_id === r.facility_id ? r.agreement_at : null, notice_date: r.notice_date, expected_exit: r.expected_exit });
        change(ctx, 'beds', bed.id, { status: 'occupied' }); change(ctx, 'residents', r.resident_id, { bed_id: bed.id, facility_id: bed.facility_id }, 'transfer'); if (bed.facility_id !== r.facility_id) moveRecords(r.resident_id, bed.facility_id);
        const { lines, span } = collectLines(ctx, db.get('SELECT * FROM allotments WHERE id=?', next.id), today());
        createInvoice(ctx, { residentId: r.resident_id, facilityId: bed.facility_id, lines, source: 'transfer', sourceId: next.id, periodStart: span?.start, periodEnd: span?.end }); addLiveNotices(ctx, r.resident_id);
        activity(ctx, 'residents', r.resident_id, `Moved to ${next.bed_id__label}`, d.reason); tell(ctx, r.resident_id, 'stay_update', { title: 'Room changed', message: `you have moved to ${next.bed_id__label}.` });
        return { message: `Moved to ${next.bed_id__label}` };
      },
    },
    checkout: {
      label: 'Check out', tone: 'danger', when: (r) => r.status === 'active',
      fields: { ...settleFields, reason: f.select('Reason for leaving', ['course_completed', 'job_change', 'cost', 'facilities', 'food', 'personal', 'eviction', 'other'], { required: true }), items: f.items('Room inventory returned', { fields: { item: f.text('Item', { required: true }), qty: f.number('Qty', { required: true, min: 0, integer: true, default: 1 }), condition } }), keys_returned: f.bool('All keys, cards and issued items returned'), photos: f.files('Room photos') },
      run(ctx, r, d) {
        if (d.exit_date > today()) throw fieldError('exit_date', 'Check out on or after the exit date'); if (d.exit_date < r.start_date) throw fieldError('exit_date', 'Exit date is before check-in');
        const s = settlementPreview(ctx, r, d.exit_date, d.damages ?? [], d.final_reading);
        if (s.issued.length && !d.keys_returned) throw fieldError('keys_returned', `Still issued: ${s.issued.map((i) => i.item).join(', ')}. Confirm the return, or add a damage charge and mark them lost first.`);
        const raw = db.get('SELECT * FROM allotments WHERE id=?', r.id); const base = { residentId: r.resident_id, facilityId: r.facility_id };
        if (!raw.billed_until || raw.billed_until < d.exit_date) createInvoice(ctx, { ...base, lines: collectLinesFeesOnly(ctx, raw, d.exit_date), source: 'check_out', sourceId: r.id, quiet: true });
        if (d.damages?.length) createInvoice(ctx, { ...base, lines: d.damages.map((x) => ({ head: 'damage', ...x })), source: 'damage', sourceId: r.id, quiet: true });
        for (const x of s.power) createInvoice(ctx, { ...base, lines: [{ head: 'electricity', description: x.text, amount: x.amount }], source: 'electricity_exit', sourceId: x.room_id, periodStart: `${x.month}-01`, quiet: true });
        creditNote(ctx, { ...base, amount: s.unused, reason: `Unused fees after ${fmtDate(d.exit_date)}` }); creditNote(ctx, { ...base, amount: s.rebate, reason: 'Rebate for skipped meals' });
        if (s.rebate) db.run('UPDATE meal_skips SET rebated=1 WHERE resident_id=? AND date<=?', r.resident_id, d.exit_date);
        const before = balanceOf(r.resident_id); const dep = db.all("SELECT * FROM deposits WHERE resident_id=? AND status='held'", r.resident_id); const held = dep.reduce((t, x) => t + x.amount, 0);
        if (held) recordDeposit(ctx, r, held); for (const x of dep) { const adj = Math.min(Math.max(before, 0), x.amount); change(ctx, 'deposits', x.id, { status: 'settled', adjusted: adj, refunded: x.amount - adj, settled_on: today() }); }
        const net = balanceOf(r.resident_id);
        db.run("UPDATE issued_items SET status='returned', returned_on=? WHERE resident_id=? AND status='issued'", today(), r.resident_id);
        if (net < 0) insert(ctx, 'refunds', { facility_id: r.facility_id, resident_id: r.resident_id, amount: -net, reason: 'Deposit settlement at check-out', status: 'pending', kind: 'deposit' });
        const settlement = { ...s, net, exit_date: d.exit_date, damages: d.damages ?? [], done_at: nowIso() };
        transition(ctx, 'allotments', r, { status: 'ended', end_date: d.exit_date, exit_reason: d.reason, out_items: d.items, out_photos: d.photos, settlement }, 'Checked out', { files: d.photos });
        change(ctx, 'beds', r.bed_id, { status: 'available' }); change(ctx, 'residents', r.resident_id, { status: 'exited', bed_id: null }, 'check-out'); activity(ctx, 'residents', r.resident_id, 'Checked out', d.reason);
        db.run("UPDATE addons SET status='ended' WHERE resident_id=?", r.resident_id); db.run("UPDATE laundry_subscriptions SET status='ended' WHERE resident_id=?", r.resident_id); db.run("UPDATE mandates SET status='cancelled' WHERE resident_id=?", r.resident_id);
        const summary = net < 0 ? `Refund due: ${rupees(-net)}.` : net > 0 ? `Amount to pay: ${rupees(net)}.` : 'Nothing is due.';
        tell(ctx, r.resident_id, 'deposit_settled', { summary }, { parents: true, link: '/pay' }); triggerSurvey(ctx, 'check_out', r.resident_id, `stay:${r.id}`);
        return { message: `Checked out. ${summary}`, settlement };
      },
    },
  },
});
const recordDeposit = (ctx, r, amount) => { const p = insert(ctx, 'payments', { facility_id: r.facility_id, resident_id: r.resident_id, number: `DEP/${r.id}`, date: today(), amount, mode: 'adjustment', status: 'success', note: 'Security deposit adjusted', refunded: 0 }); post(ctx, r.resident_id, r.facility_id, { kind: 'deposit', description: 'Security deposit adjusted', credit: amount, ref_type: 'payments', ref_id: p.id }); useAdvance(ctx, r.resident_id); };
function collectLinesFeesOnly(ctx, a, exit) {
  const lines = [];
  for (let g = 0; g < 60; g++) {
    const from = a.billed_until ? addDays(a.billed_until, 1) : a.start_date; if (from > exit) break;
    const p = periodFrom(from, terms(a).months); const to = exit < p.end ? exit : p.end; lines.push(...feeLines(ctx, a, from, to, p)); a.billed_until = to; db.update('allotments', a.id, { billed_until: to });
  }
  return lines;
}
/** Keeps running records with the resident when they move to another facility. Laundry plans belong to a facility, so those end. */
function moveRecords(residentId, facilityId) {
  for (const [table, status] of [['deposits', "'held'"], ['mandates', "'active'"], ['addons', "'active'"], ['concessions', "'pending','approved'"], ['leaves', "'pending_parent','pending_warden','approved','out'"], ['issued_items', "'issued'"]]) db.run(`UPDATE ${table} SET facility_id=? WHERE resident_id=? AND status IN (${status})`, facilityId, residentId);
  db.run("UPDATE laundry_subscriptions SET status='ended' WHERE resident_id=? AND status='active'", residentId);
}
export const requestRulesOtp = (ctx, stayId) => { const a = db.get("SELECT * FROM allotments WHERE id=? AND status='active'", stayId); if (!a || !ctx.residentIds.includes(a.resident_id)) throw bad('Stay not found'); return issueOtp(ctx.user.phone, `rules:${a.id}`, { vendorId: ctx.vendorId, text: 'Use {code} to accept the hostel rules.' }); };

/** Removes personal data of people who left or asked long ago (NFR-03). Financial records are kept. */
/** The privacy clean-up. The database guards let it blank required personal fields, and only it (see guards.js). */
export const runRetention = (ctx, facilityId, deleteFile) => tx(() => withErasure(db, () => retain(ctx, facilityId, deleteFile)));
function retain(ctx, facilityId, deleteFile) {
  // Faces are only for checking in: they are deleted, also from the face device, as soon as the resident has left.
  for (const x of db.all(`SELECT id resident_id FROM residents WHERE facility_id=? AND status='exited' AND (id IN (SELECT resident_id FROM face_profiles) OR id ${IN})`, facilityId, JSON.stringify([...linkedFaces().keys()]))) {
    const kept = deleteFaceProfile(x.resident_id); if (forgetFace(x.resident_id) || kept) logFace(ctx, { facility_id: facilityId, resident_id: x.resident_id, action: 'delete', status: 'deleted', reason: 'Resident left the hostel' });
  }
  const days = getSettings(ctx.vendorId, facilityId, 'general').retention_days;
  for (const r of db.all(`SELECT * FROM residents WHERE facility_id=? AND status='exited' AND COALESCE(anonymised,0)=0 AND (SELECT MAX(end_date) FROM allotments WHERE resident_id=residents.id)<?`, facilityId, addDays(today(), -days))) {
    if (balanceOf(r.id) !== 0) continue;
    anonymise(ctx, r, deleteFile);
  }
  const cut = addDays(today(), -days); const person = { name: 'Removed', phone: null };
  // People who asked about a room or were added but never moved in, unless money is involved.
  for (const r of db.all("SELECT * FROM residents WHERE facility_id=? AND status='enquiry' AND COALESCE(anonymised,0)=0 AND updated_at<? AND NOT EXISTS (SELECT 1 FROM ledger WHERE resident_id=residents.id) AND NOT EXISTS (SELECT 1 FROM allotments WHERE resident_id=residents.id)", facilityId, cut)) anonymise(ctx, r, deleteFile);
  const wipe = (table, where, clear, files = () => []) => { for (const x of db.all(`SELECT * FROM ${table} WHERE facility_id=? AND ${where}`, facilityId, cut)) { files(x).filter(Boolean).forEach(deleteFile); db.update(table, x.id, clear); db.run('UPDATE audit_log SET before=NULL, after=NULL WHERE entity=? AND entity_id=?', table, x.id); } };
  wipe('enquiries', "updated_at<? AND phone IS NOT NULL AND status IN ('converted','lost')", { ...person, email: null, notes: null });
  wipe('waitlist', "updated_at<? AND phone IS NOT NULL AND status IN ('allotted','cancelled')", { ...person, notes: null });
  wipe('visitors', "visit_date<? AND phone IS NOT NULL AND status<>'inside'", { ...person, photo: null, id_type: null, id_number: null, company: null }, (x) => [x.photo]);
  wipe('guest_bookings', "to_date<? AND guests<>'[]' AND status NOT IN ('requested','confirmed','checked_in')", { guests: [], id_proofs: null }, (x) => JSON.parse(x.id_proofs || '[]'));
  wipe('attendance', 'date<? AND selfie IS NOT NULL', { selfie: null }, (x) => [x.selfie]);
}
function anonymise(ctx, r, deleteFile) {
  for (const id of [...JSON.parse(r.id_docs || '[]'), r.photo].filter(Boolean)) deleteFile(id);
  const clear = Object.fromEntries(['email', 'dob', 'photo', 'institute', 'address', 'id_type', 'id_number', 'id_docs', 'emergency_name', 'emergency_phone', 'emergency_relation', 'guardian_name', 'guardian_phone', 'guardian_email', 'guardian_relation', 'medical_notes'].map((k) => [k, null]));
  db.update('residents', r.id, { ...clear, name: `Former resident ${r.id}`, phone: null, anonymised: 1 });
  for (const u of db.all("SELECT id FROM users WHERE portal='resident' AND resident_id=?", r.id)) { endUserSessions(u.id); db.update('users', u.id, { name: `Former resident ${r.id}`, phone: null, email: null, status: 'inactive' }); }
  const parents = db.all('SELECT user_id id FROM guardians WHERE resident_id=?', r.id); db.run('DELETE FROM guardians WHERE resident_id=?', r.id);
  for (const p of parents) if (!db.get('SELECT 1 x FROM guardians WHERE user_id=?', p.id)) { endUserSessions(p.id); db.update('users', p.id, { name: 'Former parent', phone: null, email: null, status: 'inactive' }); }
  db.run("UPDATE audit_log SET before=NULL, after=NULL WHERE entity='residents' AND entity_id=?", r.id);
  db.run('DELETE FROM saved_visitors WHERE resident_id=?', r.id);
  activity(ctx, 'residents', r.id, 'Personal data removed after the retention period');
}
