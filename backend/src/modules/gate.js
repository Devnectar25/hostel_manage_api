// Amenities, parcels, visitors, guest house, disciplinary action, and the gate scanner.
import { f, humanize } from '../../../shared/fields.js';
import { config } from '../config.js';
import { resource } from '../core/registry.js';
import { db } from '../core/db.js';
import { change, insert, transition } from '../core/engine.js';
import { activity, isClient } from '../core/context.js';
import { DISCIPLINE_ACTIONS, getSettings } from '../core/settings.js';
import { notify, staffWith } from '../core/notify.js';
import { addDays, addMinutes, at, bad, clock, conflict, daysBetween, fieldError, fmtDate, fmtDateTime, forbidden, nowIso, otpCode, randomCode, rupees, safeEqual, sha, timeOf, today } from '../core/util.js';
import { OFFLINE, createInvoice, creditNote, recordPayment, residentInfo, tell, tellStaff } from './billing.js';
import { raiseFine } from './charges.js';
import { codeFor, gateLog, leaveStarted, returnFromLeave } from './operations.js';
import { triggerSurvey } from './community.js';

const GENDERS = ['male', 'female', 'other'];
const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const hhmm = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

/* ---------- amenities (FR-AMN) ---------- */
const facilityWide = { view: true, where: () => ['TRUE'] };
resource('amenities', {
  title: 'Amenity', plural: 'Amenities', module: 'amenities', label: 't.name', sort: 't.name', portal: { resident: facilityWide },
  fields: {
    name: f.text('Name', { required: true, list: true }), capacity: f.number('Places per slot', { required: true, min: 1, integer: true, default: 1, list: true }), slot_minutes: f.number('Slot length (minutes)', { required: true, min: 10, max: 480, integer: true, default: 60, list: true }),
    open: f.time('Opens', { required: true, default: '06:00', list: true }), close: f.time('Closes', { required: true, default: '22:00', list: true }), daily_limit: f.number('Bookings per resident per day', { min: 1, integer: true, default: 1 }), weekly_limit: f.number('Bookings per resident per week', { min: 1, integer: true, default: 7 }),
    price: f.money('Charge per booking', { default: 0, list: true }), cancel_hours: f.number('Can cancel until (hours before)', { default: 2, min: 0 }), rules: f.textarea('Rules'), status: f.select('Status', ['open', { value: 'maintenance', label: 'Closed for maintenance' }], { tones: { open: 'good' }, form: false, list: true, filter: true }),
  },
  hooks: { before(ctx, d, prev) { const m = { ...prev, ...d }; if (m.close <= m.open) throw fieldError('close', 'Closing time must be after opening time'); return prev ? {} : { status: 'open' }; } },
  actions: {
    close_down: {
      label: 'Close for maintenance', tone: 'danger', when: (r) => r.status === 'open', fields: { reason: f.text('Reason', { required: true }) },
      run(ctx, r, d) {
        transition(ctx, 'amenities', r, { status: 'maintenance' }, 'Closed for maintenance', { note: d.reason });
        const list = db.all("SELECT * FROM amenity_bookings WHERE amenity_id=? AND status='booked' AND date>=?", r.id, today());
        for (const b of list) cancelBooking(ctx, b, `cancelled because ${r.name} is closed (${d.reason})`);
        return { message: `Closed. ${list.length} bookings were cancelled and residents notified.` };
      },
    },
    reopen: { label: 'Open again', tone: 'success', when: (r) => r.status !== 'open', run: (ctx, r) => { transition(ctx, 'amenities', r, { status: 'open' }, 'Opened'); } },
  },
});
function cancelBooking(ctx, b, status) {
  change(ctx, 'amenity_bookings', b.id, { status: 'cancelled' }, 'status: cancelled');
  if (b.invoice_id) { const i = db.get('SELECT * FROM invoices WHERE id=?', b.invoice_id); creditNote(ctx, { residentId: b.resident_id, facilityId: b.facility_id, invoiceId: i.id, amount: i.total - (i.credited ?? 0), reason: 'Amenity booking cancelled' }); }
  tell(ctx, b.resident_id, 'amenity_update', { amenity: db.val('SELECT name FROM amenities WHERE id=?', b.amenity_id), date: fmtDate(b.date), time: b.slot, status }, { link: '/amenities' });
}
/** Slots for a day with the places left. */
export function slots(amenity, date, residentId) {
  const out = [];
  for (let t = mins(amenity.open); t + amenity.slot_minutes <= mins(amenity.close); t += amenity.slot_minutes) {
    const slot = hhmm(t); const rows = db.all("SELECT resident_id FROM amenity_bookings WHERE amenity_id=? AND date=? AND slot=? AND status IN ('booked','attended')", amenity.id, date, slot);
    out.push({ slot, end: hhmm(t + amenity.slot_minutes), left: Math.max(amenity.capacity - rows.length, 0), mine: rows.some((r) => r.resident_id === residentId), past: at(date, slot) <= clock.now() });
  }
  return out;
}
resource('amenity_bookings', {
  title: 'Amenity booking', plural: 'Amenity bookings', module: 'amenities', label: "'Booking #'||t.id", search: ['resident_id', 'amenity_id'], dateField: 'date', sort: 't.date DESC, t.slot DESC', no: ['edit', 'delete'], portal: { resident: { view: true, create: true, fields: ['amenity_id', 'date', 'slot'] }, parent: { view: true } },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), amenity_id: f.ref('Amenity', 'amenities', { required: true, list: true, filter: true, params: { f_status: 'open' } }), date: f.date('Date', { required: true, list: true }), slot: f.time('Slot start', { required: true, list: true }),
    status: f.select('Status', ['booked', 'attended', 'no_show', 'cancelled'], { form: false, list: true, filter: true }), invoice_id: f.ref('Invoice', 'invoices', { form: false }),
  },
  hooks: {
    before(ctx, d) {
      const a = db.get('SELECT * FROM amenities WHERE id=?', d.amenity_id); const r = db.get('SELECT * FROM residents WHERE id=?', d.resident_id);
      if (!['active', 'notice'].includes(r.status)) throw bad('Only checked-in residents can book amenities');
      if (a.facility_id !== r.facility_id) throw fieldError('amenity_id', 'This amenity is in another facility'); if (a.status !== 'open') throw conflict(`${a.name} is closed for maintenance`);
      if (r.amenity_block_until && r.amenity_block_until >= today()) throw conflict(`Booking is blocked until ${fmtDate(r.amenity_block_until)} because of missed bookings`);
      if (d.date > addDays(today(), 30)) throw fieldError('date', 'Book up to 30 days ahead');
      const s = slots(a, d.date, r.id).find((x) => x.slot === d.slot);
      if (!s) throw fieldError('slot', 'Choose one of the listed slots'); if (s.past) throw fieldError('slot', 'This slot has already started'); if (s.mine) throw conflict('You already booked this slot'); if (!s.left) throw conflict('This slot is full. Please choose another.');
      const week = addDays(d.date, -((new Date(`${d.date}T12:00:00`).getDay() + 6) % 7));
      const count = (from, to) => db.val("SELECT COUNT(*) FROM amenity_bookings WHERE resident_id=? AND amenity_id=? AND status<>'cancelled' AND date BETWEEN ? AND ?", r.id, a.id, from, to);
      if (a.daily_limit && count(d.date, d.date) >= a.daily_limit) throw conflict(`The limit is ${a.daily_limit} booking(s) a day for ${a.name}`); if (a.weekly_limit && count(week, addDays(week, 6)) >= a.weekly_limit) throw conflict(`The limit is ${a.weekly_limit} booking(s) a week for ${a.name}`);
      return { status: 'booked' };
    },
    created(ctx, b) {
      const a = db.get('SELECT * FROM amenities WHERE id=?', b.amenity_id);
      if (a.price) { const i = createInvoice(ctx, { residentId: b.resident_id, facilityId: b.facility_id, lines: [{ head: 'amenity', description: `${a.name} on ${fmtDate(b.date)} at ${b.slot}`, amount: a.price }], source: 'amenity', sourceId: b.id }); db.update('amenity_bookings', b.id, { invoice_id: i.id }); }
      tell(ctx, b.resident_id, 'amenity_update', { amenity: a.name, date: fmtDate(b.date), time: b.slot, status: 'confirmed' }, { link: '/amenities' });
    },
  },
  actions: {
    cancel: {
      label: 'Cancel booking', portals: ['resident'], confirm: true, when: (r) => r.status === 'booked' && at(r.date, r.slot) > clock.now(),
      run(ctx, b) { const h = db.val('SELECT cancel_hours FROM amenities WHERE id=?', b.amenity_id) ?? 0; if (isClient(ctx) && at(b.date, b.slot) - clock.now() < h * 36e5) throw conflict(`Bookings can be cancelled up to ${h} hours before`); cancelBooking(ctx, b, 'cancelled'); },
    },
    attended: { label: 'Mark attended', tone: 'success', when: (r) => r.status === 'booked' && addMinutes(at(r.date, r.slot), -15) <= nowIso(), run: (ctx, r) => { transition(ctx, 'amenity_bookings', r, { status: 'attended' }, 'Attended'); } },
    no_show: {
      label: 'Mark no-show', tone: 'danger', when: (r) => r.status === 'booked' && at(r.date, r.slot) <= clock.now(),
      run(ctx, r) {
        transition(ctx, 'amenity_bookings', r, { status: 'no_show' }, 'No-show'); const s = getSettings(ctx.vendorId, r.facility_id, 'amenities');
        if (s.noshow_fine) raiseFine(ctx, { residentId: r.resident_id, category: 'amenity_no_show', reason: `Missed booking on ${fmtDate(r.date)}` });
        const n = db.val("SELECT COUNT(*) FROM amenity_bookings WHERE resident_id=? AND status='no_show' AND date>=?", r.resident_id, addDays(today(), -30));
        if (n >= s.noshow_limit) { const until = addDays(today(), s.block_days); change(ctx, 'residents', r.resident_id, { amenity_block_until: until }, 'amenity block'); return { message: `No-show recorded. Bookings are blocked until ${fmtDate(until)}.` }; }
      },
    },
  },
});

/* ---------- parcels (FR-PCL) ---------- */
resource('parcels', {
  title: 'Parcel', plural: 'Parcels', module: 'parcels', label: "'Parcel #'||t.id||' – '||t.courier", search: ['resident_id', 'tracking', 'shelf'], no: ['delete'], locked: (r) => r.status !== 'waiting', portal: { resident: { view: true }, parent: { view: true } }, present: codeFor('parcels', 'PC-'),
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), courier: f.text('Courier', { required: true, list: true }), tracking: f.text('Tracking number', { list: true }), photo: f.file('Photo', { capture: true }), shelf: f.text('Storage shelf', { list: true }),
    status: f.select('Status', ['waiting', 'collected', 'returned'], { form: false, list: true, filter: true }), collected_at: f.datetime('Handed over at', { form: false, list: true }), collected_by: f.text('Collected by', { form: false, list: true }), handed_by: f.ref('Handed over by', 'users', { form: false, foreign: true }),
    authorised: f.text('Roommate allowed to collect', { form: false, list: true }), code: f.text('', { form: false, secret: true }), attempts: f.number('', { form: false, secret: true }), reminded_at: f.datetime('Reminded at', { form: false }),
  },
  hooks: {
    before: (ctx, d, prev) => (prev ? {} : { status: 'waiting', code: otpCode(), attempts: 0 }),
    created(ctx, p) { tell(ctx, p.resident_id, 'parcel_arrived', { courier: p.courier, code: db.val('SELECT code FROM parcels WHERE id=?', p.id) }, { link: '/parcels' }); },
  },
  actions: {
    handover: {
      label: 'Hand over', tone: 'success', when: (r) => r.status === 'waiting', fields: { code: f.text('Pickup code from the resident', { required: true, max: 20 }), by: f.select('Collected by', [{ value: 'self', label: 'Resident' }, { value: 'roommate', label: 'Authorised roommate' }], { default: 'self' }) },
      run(ctx, p, d) {
        if (d.by === 'roommate' && !p.authorised) throw fieldError('by', 'The resident has not authorised a roommate');
        if (!safeEqual(d.code.replace(/^PC-/i, ''), p.code)) {
          // Count wrong tries. After five, the code is replaced and sent again.
          const n = (p.attempts ?? 0) + 1; const e = fieldError('code', n >= 5 ? 'Too many wrong codes. A new code was sent to the resident.' : 'This code does not match'); e.keep = true;
          const fresh = n >= 5 ? otpCode() : p.code; db.update('parcels', p.id, { attempts: n >= 5 ? 0 : n, code: fresh });
          if (n >= 5) tell(ctx, p.resident_id, 'parcel_arrived', { courier: p.courier, code: fresh }, { link: '/parcels' });
          throw e;
        }
        transition(ctx, 'parcels', p, { status: 'collected', collected_at: nowIso(), handed_by: ctx.user.id, collected_by: d.by === 'roommate' ? p.authorised : residentInfo(p.resident_id).name }, 'Handed over'); return { message: 'Parcel handed over' };
      },
    },
    authorise: {
      label: 'Let a roommate collect', staff: false, portals: ['resident'], when: (r) => r.status === 'waiting', fields: { phone: f.phone('Roommate’s mobile number', { required: true }) },
      run(ctx, p, d) {
        const mate = db.get("SELECT r.name FROM residents r JOIN beds b ON b.id=r.bed_id WHERE r.phone=? AND r.vendor_id=? AND r.id<>? AND r.status IN ('active','notice') AND b.room_id=(SELECT room_id FROM beds WHERE id=(SELECT bed_id FROM residents WHERE id=?))", d.phone, ctx.vendorId, p.resident_id, p.resident_id);
        if (!mate) throw fieldError('phone', 'No roommate has this number'); transition(ctx, 'parcels', p, { authorised: mate.name }, `${mate.name} may collect this parcel`); return { message: `Share your pickup code with ${mate.name}` };
      },
    },
    returned: { label: 'Return to courier', when: (r) => r.status === 'waiting', confirm: true, run: (ctx, r) => { transition(ctx, 'parcels', r, { status: 'returned' }, 'Returned to courier'); } },
  },
});
export function runParcels(ctx, facilityId) {
  const s = getSettings(ctx.vendorId, facilityId, 'parcels'); const now = nowIso();
  for (const p of db.all("SELECT * FROM parcels WHERE facility_id=? AND status='waiting'", facilityId)) {
    if (p.created_at < addMinutes(now, -s.return_days * 1440)) transition(ctx, 'parcels', p, { status: 'returned' }, `Not collected in ${s.return_days} days`);
    else if ((p.reminded_at ?? p.created_at) < addMinutes(now, -s.remind_days * 1440)) { db.update('parcels', p.id, { reminded_at: now }); tell(ctx, p.resident_id, 'parcel_reminder', { courier: p.courier, code: p.code }, { link: '/parcels' }); }
  }
}

/* ---------- visitors (FR-VIS) ---------- */
resource('visitor_blacklist', { title: 'Blocked visitor', plural: 'Visitor blacklist', module: 'visitors', label: 't.name', search: ['phone'], unique: ['facility_id, phone'], duplicate: 'This number is already blocked', fields: { name: f.text('Name', { required: true, list: true }), phone: f.phone('Mobile', { required: true, list: true }), reason: f.text('Reason', { required: true, list: true }) } });
resource('saved_visitors', {
  title: 'Approved visitor', plural: 'Approved visitors', module: 'visitors', label: 't.name', search: ['resident_id', 'phone'], unique: ['resident_id, phone'], duplicate: 'This visitor is already saved', portal: { resident: { view: true, create: true, edit: true, delete: true, fields: ['name', 'phone', 'relation', 'gender'] } },
  fields: { resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), name: f.text('Name', { required: true, list: true }), phone: f.phone('Mobile', { required: true, list: true }), relation: f.text('Relation', { required: true, default: 'Parent', list: true }), gender: f.select('Gender', GENDERS, { required: true }) },
});
/* ---------- what the gate allows right now ----------
   Each rule returns the reason something is not allowed (or null). The same functions hide buttons and options in the app
   before anyone presses them (GET /gate/now, `blocked` on actions, the break resident list) and enforce the rule here. */
const minutesOf = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
const nowMinutes = () => minutesOf(timeOf(clock.now()));
/** Gate hours (Settings › Gate and stay). `shut` between closing and opening time. */
export function gateHours(vendorId, facilityId) {
  const g = getSettings(vendorId, facilityId, 'general'); const t = timeOf(clock.now());
  const shut = g.gate_open < g.gate_close ? t > g.gate_close || t < g.gate_open : t > g.gate_close && t < g.gate_open;
  return { shut, open: g.gate_open, close: g.gate_close };
}
/** Whether a break can start now, and the longest it can be: within break hours, and back before the gate closes. */
export function breakWindow(vendorId, facilityId) {
  const gate = gateHours(vendorId, facilityId); const rules = getSettings(vendorId, facilityId, 'breaks');
  const base = { from: rules.from, until: rules.until, gate };
  const from = minutesOf(rules.from), until = minutesOf(rules.until), cur = nowMinutes();
  const open = from < until ? cur >= from && cur < until : from > until ? cur >= from || cur < until : true;
  if (!open) return { ...base, ok: false, why: `Breaks are allowed only from ${rules.from} to ${rules.until}` };
  if (gate.shut) return { ...base, ok: false, why: `The gate is closed from ${gate.close} to ${gate.open}` };
  const toUntil = from === until ? Infinity : (until - cur + 1440) % 1440; const toClose = (minutesOf(gate.close) - cur + 1440) % 1440;
  const max = Math.min(rules.max_minutes, toUntil, toClose); const by = toClose < toUntil ? gate.close : rules.until;
  if (max < 5) return { ...base, ok: false, why: `Everyone must be back by ${by}, so no break can start now` };
  return { ...base, ok: true, max, by };
}
/** Why this resident cannot take a break now (status, already out, the hostel's daily limits), or null. Also returns the minutes left today. */
export function breakBlock(ctx, r, rules = getSettings(ctx.vendorId, r.facility_id, 'breaks')) {
  if (!r || !['active', 'notice'].includes(r.status)) return { why: 'Not staying here now' };
  if (db.get("SELECT 1 x FROM breaks WHERE resident_id=? AND status='out'", r.id)) return { why: 'Already out on a break' };
  if (db.get("SELECT 1 x FROM leaves WHERE resident_id=? AND status='out'", r.id)) return { why: 'Away on leave' };
  const day = db.all("SELECT out_at, back_at FROM breaks WHERE resident_id=? AND status='back' AND out_at>=? ORDER BY out_at", r.id, at(today(), '00:00').toISOString());
  if (rules.max_per_day && day.length >= rules.max_per_day) return { why: `Used all ${rules.max_per_day} ${rules.max_per_day === 1 ? 'break' : 'breaks'} for today` };
  const used = day.reduce((n, b) => n + Math.max(0, Math.round((new Date(b.back_at) - new Date(b.out_at)) / 6e4)), 0);
  const rest = rules.max_minutes_day ? rules.max_minutes_day - used : Infinity;
  if (rest < 5) return { why: `Used all ${rules.max_minutes_day} minutes of breaks today` };
  const last = day.at(-1)?.back_at; const next = last && new Date(new Date(last).getTime() + rules.gap_minutes * 6e4);
  if (rules.gap_minutes && next > clock.now()) return { why: `Next break from ${timeOf(next)}` };
  if (rules.block_after_late) {
    const late = db.val('SELECT COUNT(*) FROM breaks WHERE resident_id=? AND late=1 AND out_at>=?', r.id, addMinutes(nowIso(), -30 * 1440));
    if (late >= rules.block_after_late) return { why: `Back late ${late} times in 30 days, breaks stopped` };
  }
  return { why: null, rest };
}
/** Why a visitor cannot be checked in right now (another day, gate closed, outside visiting hours or the pass's time), or null. */
function checkInBlock(r) {
  if (r.visit_date !== today()) return `Visit is for ${fmtDate(r.visit_date)}`;
  const gate = gateHours(r.vendor_id, r.facility_id); if (gate.shut) return `Gate closed until ${gate.open}`;
  const t = timeOf(clock.now());
  if (r.kind === 'guest') { const s = getSettings(r.vendor_id, r.facility_id, 'visitors'); if (t < s.from) return `Visiting hours start at ${s.from}`; if (t > s.to) return `Visiting hours ended at ${s.to}`; }
  if (r.prereg) { const start = hhmm(Math.max(mins(r.from_time) - 30, 0)); if (t < start) return `Pass valid from ${start}`; if (t > r.to_time) return `Pass ended at ${r.to_time}`; }
  return null;
}
function visitRules(ctx, v) {
  const s = getSettings(ctx.vendorId, v.facility_id, 'visitors');
  if (v.phone && db.get('SELECT 1 x FROM visitor_blacklist WHERE facility_id=? AND phone=?', v.facility_id, v.phone)) throw conflict('This visitor is on the blacklist and cannot enter');
  if (v.kind === 'service') return s;
  const rel = s.relations.find((x) => x.toLowerCase() === String(v.relation).toLowerCase());
  if (!rel) throw fieldError('relation', `Allowed relations: ${s.relations.join(', ')}`);
  const family = ['parent', 'sibling'].includes(rel.toLowerCase()); const g = residentInfo(v.resident_id).gender;
  if (s.gender_rule !== 'any' && v.gender !== g && !(s.gender_rule === 'same_or_family' && family)) throw fieldError('gender', 'The visiting rules do not allow this visitor');
  return s;
}
const isGuest = { kind: 'guest' };
/** Page with the QR code, for people who have no account here. */
const passUrl = (code) => `${config.publicUrl}/api/pass/${code}`;
resource('visitors', {
  title: 'Visitor', plural: 'Visitors', module: 'visitors', label: "t.name||' – '||t.visit_date", search: ['resident_id', 'phone', 'company'], dateField: 'visit_date', sort: 't.visit_date DESC, t.id DESC', no: ['edit', 'delete'],
  portal: { resident: { view: true, create: true, fields: ['name', 'phone', 'gender', 'relation', 'visit_date', 'from_time', 'to_time', 'save'], preset: { kind: 'guest' } }, parent: { view: true } }, present: visitorPass,
  fields: {
    kind: f.select('Visitor type', [{ value: 'guest', label: 'Resident’s guest' }, { value: 'service', label: 'Service visitor' }], { default: 'guest', list: true, filter: true }), name: f.text('Visitor name', { required: true, list: true }), phone: f.phone('Visitor mobile', { required: true, list: true }),
    resident_id: f.ref('Visiting', 'residents', { list: true, filter: true, required: true, when: isGuest }), relation: f.text('Relation', { required: true, when: isGuest, list: true, optionsFrom: 'relations' }), gender: f.select('Gender', GENDERS, { required: true, when: isGuest }),
    company: f.text('Company', { when: { kind: 'service' } }), purpose: f.text('Purpose', { required: true, when: { kind: 'service' } }), host_id: f.ref('Host staff', 'users', { required: true, when: { kind: 'service' }, foreign: true }),
    visit_date: f.date('Visit date', { list: true, staffHidden: true }), from_time: f.time('From', { staffHidden: true }), to_time: f.time('Until', { staffHidden: true }), photo: f.file('Photo', { capture: true, requiredWhen: isGuest }), id_type: f.select('ID type', ['Aadhaar', 'Driving licence', 'Voter ID', 'Passport', 'Other'].map((v) => ({ value: v, label: v })), { requiredWhen: isGuest }), id_number: f.text('ID number (last 4 digits are enough)', { max: 30, requiredWhen: isGuest }), area: f.text('Allowed area'),
    save: f.bool('Save as an approved visitor', { create: true, virtual: true }), status: f.select('Status', ['expected', { value: 'waiting', label: 'Waiting for approval' }, 'approved', 'rejected', 'inside', 'left', 'cancelled', 'expired'], { form: false, list: true, filter: true }), prereg: f.bool('Pre-registered', { form: false }),
    in_at: f.datetime('Checked in', { form: false, list: true }), out_at: f.datetime('Checked out', { form: false, list: true }), due_out: f.datetime('Leave by', { form: false }), overstay: f.bool('Overstayed', { form: false, list: true, filter: true }), code: f.text('', { form: false, secret: true }),
  },
  hooks: {
    before(ctx, d) {
      const client = isClient(ctx); d.kind = client ? 'guest' : d.kind ?? 'guest';
      if (d.kind === 'guest' && !['active', 'notice'].includes(db.val('SELECT status FROM residents WHERE id=?', d.resident_id))) throw fieldError('resident_id', 'This resident is not staying here now');
      const s = visitRules(ctx, d); d.visit_date = client ? d.visit_date : today();
      if (!client) { const gate = gateHours(ctx.vendorId, d.facility_id); if (gate.shut) throw conflict(`The gate is closed from ${gate.close} to ${gate.open}. Visitors can come in from ${gate.open}.`); }
      if (client) {
        if (!d.visit_date || d.visit_date < today()) throw fieldError('visit_date', 'Choose today or a later date'); if (d.visit_date > addDays(today(), 60)) throw fieldError('visit_date', 'Choose a date within 60 days');
        if (!d.from_time || !d.to_time) throw fieldError(d.from_time ? 'to_time' : 'from_time', 'Enter the visiting time'); if (d.from_time < s.from || d.to_time > s.to || d.to_time <= d.from_time) throw fieldError('from_time', `Visiting hours are ${s.from} to ${s.to}`);
        return { kind: 'guest', status: 'expected', prereg: true, code: randomCode(), area: s.areas.join(', '), overstay: false };
      }
      // Every visitor gets a pass code: it is printed or shown as a QR code and scanned again when they leave.
      if (d.kind === 'service') return { status: 'approved', overstay: false, visit_date: d.visit_date, code: randomCode() };
      if (!d.photo) throw fieldError('photo', 'Take the visitor’s photo'); if (!d.id_type || !d.id_number) throw fieldError('id_number', 'Record the visitor’s ID');
      const known = db.get('SELECT 1 x FROM saved_visitors WHERE resident_id=? AND phone=?', d.resident_id, d.phone);
      return { kind: 'guest', status: known ? 'approved' : 'waiting', visit_date: d.visit_date, area: d.area ?? s.areas.join(', '), overstay: false, code: randomCode() };
    },
    created(ctx, v, d) {
      if (v.kind !== 'guest') return;
      if (d.save && !db.get('SELECT 1 x FROM saved_visitors WHERE resident_id=? AND phone=?', v.resident_id, v.phone)) insert(ctx, 'saved_visitors', { facility_id: v.facility_id, resident_id: v.resident_id, name: v.name, phone: v.phone, relation: v.relation, gender: v.gender });
      if (v.status === 'waiting') tell(ctx, v.resident_id, 'visitor_waiting', { visitor: v.name, relation: v.relation }, { link: '/visitors' });
      if (v.status === 'expected') notify({ vendorId: ctx.vendorId, facilityId: v.facility_id, event: 'visitor_pass', contact: { phone: v.phone, name: v.name }, data: { visitor: v.name, name: residentInfo(v.resident_id).name, date: `${fmtDate(v.visit_date)} ${v.from_time}–${v.to_time}`, code: `VS-${db.val('SELECT code FROM visitors WHERE id=?', v.id)}` }, url: passUrl(`VS-${db.val('SELECT code FROM visitors WHERE id=?', v.id)}`) });
    },
  },
  actions: {
    allow: { label: 'Allow entry', tone: 'success', staff: false, portals: ['resident'], when: (r) => r.status === 'waiting', run(ctx, r) { transition(ctx, 'visitors', r, { status: 'approved' }, 'Approved by resident'); tellStaff(ctx, r.facility_id, 'visitors', 'create', 0, 'visitor_update', { visitor: r.name, status: 'approved by the resident', time: timeOf(nowIso()) }, '/gate'); } },
    deny: { label: 'Do not allow', tone: 'danger', staff: false, portals: ['resident'], when: (r) => r.status === 'waiting', run(ctx, r) { transition(ctx, 'visitors', r, { status: 'rejected' }, 'Rejected by resident'); tellStaff(ctx, r.facility_id, 'visitors', 'create', 0, 'visitor_update', { visitor: r.name, status: 'rejected by the resident', time: timeOf(nowIso()) }, '/gate'); } },
    cancel: { label: 'Cancel', portals: ['resident'], staff: false, confirm: true, when: (r) => r.status === 'expected', run: (ctx, r) => { transition(ctx, 'visitors', r, { status: 'cancelled' }, 'Cancelled'); } },
    check_in: {
      label: 'Check in', tone: 'success', when: (r) => ['approved', 'expected'].includes(r.status), blocked: (r) => checkInBlock(r),
      run(ctx, r) {
        const s = visitRules(ctx, r); const t = timeOf(clock.now());
        const ends = r.kind === 'guest' ? at(today(), r.prereg && r.to_time < s.to ? r.to_time : s.to).toISOString() : null; const longest = addMinutes(nowIso(), s.max_minutes);
        const code = r.code ?? randomCode(); // visitors saved before every visit had a pass get one now
        transition(ctx, 'visitors', r, { status: 'inside', in_at: nowIso(), due_out: ends && ends < longest ? ends : longest, code }, 'Checked in');
        if (r.resident_id) tell(ctx, r.resident_id, 'visitor_update', { visitor: r.name, status: 'checked in', time: t }, { link: '/visitors' }); return { message: `${r.name} checked in. Allowed area: ${r.area ?? 'as directed'}.`, pass: `VS-${code}` };
      },
    },
    check_out: { label: 'Check out', when: (r) => r.status === 'inside', run(ctx, r) { const over = nowIso() > r.due_out; transition(ctx, 'visitors', r, { status: 'left', out_at: nowIso(), overstay: over }, over ? 'Checked out after the allowed time' : 'Checked out'); return { message: `${r.name} checked out` }; } },
  },
});
/* ---------- breaks: a resident stepping out for a short while ---------- */
// The guard records the break as the resident leaves. It gets a pass code (BR-…) that is printed on a slip and scanned
// again when the resident is back. A break counts as going out and coming in on the gate log.
/** Checks a new break against the gate and break rules (Settings › Breaks). Throws a field error naming the rule. */
function checkBreakRules(ctx, r, d) {
  const win = breakWindow(ctx.vendorId, r.facility_id); if (!win.ok) throw fieldError('resident_id', win.why);
  const block = breakBlock(ctx, r); if (block.why) throw fieldError('resident_id', `${r.name}: ${block.why.charAt(0).toLowerCase()}${block.why.slice(1)}`);
  const most = Math.min(win.max, block.rest);
  if (d.minutes > most) throw fieldError('minutes', most === block.rest ? `${r.name} has ${most} minutes of breaks left today` : `A break can be at most ${most} minutes now (back by ${win.by})`);
}
resource('breaks', {
  title: 'Break', plural: 'Breaks', module: 'breaks', label: "(SELECT name FROM residents WHERE id=t.resident_id)||' – break'", search: ['resident_id', 'reason'], dateField: 'out_at', sort: 't.out_at DESC, t.id DESC', no: ['edit', 'delete'],
  portal: { resident: { view: true }, parent: { view: true } }, present: (row) => { const code = db.val('SELECT code FROM breaks WHERE id=?', row.id); if (code) row.pass_code = `BR-${code}`; },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }),
    reason: f.text('Reason', { required: true, list: true, max: 120 }),
    minutes: f.number('Minutes allowed', { required: true, min: 5, max: 240, integer: true, default: 30 }),
    status: f.select('Status', ['out', { value: 'back', label: 'Back' }, 'cancelled'], { form: false, list: true, filter: true }),
    out_at: f.datetime('Went out', { form: false, list: true }), due_back: f.datetime('Back by', { form: false, list: true }), back_at: f.datetime('Came back', { form: false, list: true }),
    late: f.bool('Late', { form: false, list: true, filter: true }), late_minutes: f.number('Late by (minutes)', { form: false }),
    code: f.text('', { form: false, secret: true }),
  },
  hooks: {
    before(ctx, d) {
      const r = residentInfo(d.resident_id);
      if (!r || !['active', 'notice'].includes(r.status)) throw fieldError('resident_id', 'This resident is not staying here now');
      checkBreakRules(ctx, r, d);
      const out = nowIso(); return { status: 'out', out_at: out, due_back: addMinutes(out, d.minutes), late: false, code: randomCode() };
    },
    created(ctx, b) { gateLog(ctx, b.resident_id, 'out', 'break'); },
  },
  actions: {
    back: { label: 'Back from break', tone: 'success', when: (r) => r.status === 'out', run: (ctx, r) => ({ message: endBreak(ctx, r, 'pass') }) },
    cancel: { label: 'Cancel break', confirm: 'Cancel this break? Use this if the resident did not go out.', when: (r) => r.status === 'out', run(ctx, r) { transition(ctx, 'breaks', r, { status: 'cancelled', back_at: nowIso() }, 'Cancelled'); gateLog(ctx, r.resident_id, 'in', 'break'); return { message: 'Break cancelled' }; } },
  },
});
/** Closes a break when the resident is back, whether the guard scanned the break slip or the resident's ID. */
export function endBreak(ctx, b, method) {
  const mins = Math.round((clock.now() - new Date(b.due_back)) / 6e4); const late = mins > getSettings(ctx.vendorId, b.facility_id, 'breaks').grace_minutes;
  transition(ctx, 'breaks', b, { status: 'back', back_at: nowIso(), late, late_minutes: late ? mins : 0 }, late ? `Back ${mins} minutes late` : 'Back from break'); gateLog(ctx, b.resident_id, 'in', method);
  return late ? `Back from break, ${mins} minutes late` : 'Back from break';
}

/** The visitor's pass code (VS-…): shown to staff for every visit, and to residents for the visits they invited. */
function visitorPass(row, ctx) {
  const code = db.val('SELECT code FROM visitors WHERE id=?', row.id);
  if (code && (!isClient(ctx) || row.prereg)) row.pass_code = `VS-${code}`;
}
export function runVisitors(ctx, facilityId) {
  for (const v of db.all("SELECT * FROM visitors WHERE facility_id=? AND status='inside' AND COALESCE(overstay,0)=0 AND due_out<?", facilityId, nowIso())) { transition(ctx, 'visitors', v, { overstay: true }, 'Overstayed', { action: 'overstay' }); tellStaff(ctx, facilityId, 'visitors', 'edit', 0, 'visitor_update', { visitor: v.name, status: 'has overstayed', time: timeOf(nowIso()) }, '/r/visitors'); }
  for (const v of db.all("SELECT * FROM visitors WHERE facility_id=? AND status IN ('expected','waiting','approved') AND visit_date<?", facilityId, today())) change(ctx, 'visitors', v.id, { status: 'expired' });
}

/* ---------- guest house (FR-GH) ---------- */
resource('guest_rooms', {
  title: 'Guest room', plural: 'Guest rooms', module: 'guesthouse', label: "t.name||' (₹'||trim_scale(round(t.tariff/100.0, 2))||'/night)'", sort: 't.name', optionsWhere: "t.status='active'", portal: { resident: facilityWide, parent: facilityWide },
  fields: { name: f.text('Room name', { required: true, list: true }), type: f.select('Type', ['standard', 'deluxe', 'family'], { required: true, list: true, filter: true }), capacity: f.number('Guests allowed', { required: true, min: 1, max: 10, integer: true, default: 2, list: true }), tariff: f.money('Tariff per night', { required: true, min: 100, list: true }), status: f.select('Status', ['active', 'inactive'], { default: 'active', list: true, filter: true }) },
});
/** Guests who stay past their booked date keep the room until they check out. */
export const guestRoomFree = (roomId, from, to, except = 0) => !db.get("SELECT 1 x FROM guest_bookings WHERE guest_room_id=? AND id<>? AND status IN ('requested','confirmed','checked_in') AND from_date<? AND CASE WHEN status='checked_in' THEN GREATEST(to_date, ?) ELSE to_date END>?", roomId, except, to, addDays(today(), 1), from);
const tellG = (ctx, b, status, code = '') => tell(ctx, b.resident_id, 'guest_booking', { from: fmtDate(b.from_date), to: fmtDate(b.to_date), status, code }, { parents: true, link: '/guesthouse' });
resource('guest_bookings', {
  title: 'Guest booking', plural: 'Guest bookings', module: 'guesthouse', label: "'Guest booking #'||t.id", search: ['resident_id'], dateField: 'from_date', no: ['edit', 'delete'], present: codeFor('guest_bookings', 'GH-'),
  portal: { resident: { view: true, create: true, fields: ['guest_room_id', 'from_date', 'to_date', 'guests', 'pay_mode'] }, parent: { view: true, create: true, fields: ['guest_room_id', 'from_date', 'to_date', 'guests', 'pay_mode'] } },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), guest_room_id: f.ref('Guest room', 'guest_rooms', { required: true, list: true, filter: true }), from_date: f.date('Arrival', { required: true, list: true }), to_date: f.date('Departure', { required: true, list: true }),
    guests: f.items('Guests', { required: true, max: 10, fields: { name: f.text('Name', { required: true }), phone: f.phone('Mobile'), id_type: f.text('ID type', { required: true }), id_number: f.text('ID number', { required: true }) } }),
    pay_mode: f.select('Payment', [{ value: 'ledger', label: 'Add to resident’s account' }, { value: 'direct', label: 'Guest pays at check-out' }], { required: true, default: 'ledger', list: true }),
    status: f.select('Status', ['requested', 'confirmed', 'checked_in', 'checked_out', 'rejected', 'cancelled'], { form: false, list: true, filter: true }), amount: f.money('Room total before tax', { form: false, list: true }), invoice_id: f.ref('Invoice', 'invoices', { form: false }), id_proofs: f.files('Guest ID copies', { form: false }), code: f.text('', { form: false, secret: true }),
  },
  hooks: {
    before(ctx, d) {
      const room = db.get('SELECT * FROM guest_rooms WHERE id=?', d.guest_room_id);
      if (room.facility_id !== residentInfo(d.resident_id).facility_id) throw fieldError('guest_room_id', 'This guest room is in another facility'); if (d.from_date < today()) throw fieldError('from_date', 'Choose today or a later date'); if (d.to_date <= d.from_date) throw fieldError('to_date', 'Departure must be after arrival');
      if (daysBetween(d.from_date, d.to_date) > 30) throw fieldError('to_date', 'Book up to 30 nights'); if (d.guests.length > room.capacity) throw fieldError('guests', `This room allows ${room.capacity} guests`); if (!guestRoomFree(room.id, d.from_date, d.to_date)) throw conflict('This room is already booked for those dates');
      return { status: 'requested', amount: room.tariff * daysBetween(d.from_date, d.to_date) };
    },
    created(ctx, b) { activity(ctx, 'guest_bookings', b.id, 'Booking requested'); tellStaff(ctx, b.facility_id, 'guesthouse', 'edit', 1, 'approval_needed', { message: `Guest house request for ${fmtDate(b.from_date)} to ${fmtDate(b.to_date)}` }, '/r/guest_bookings'); },
  },
  actions: {
    confirm: { label: 'Confirm', tone: 'success', when: (r) => r.status === 'requested', run(ctx, r) { const code = randomCode(); transition(ctx, 'guest_bookings', r, { status: 'confirmed', code }, 'Confirmed'); tellG(ctx, r, 'confirmed', `Entry code: GH-${code}`); const g = r.guests.find((x) => x.phone); if (g) notify({ vendorId: ctx.vendorId, facilityId: r.facility_id, event: 'guest_booking', channels: ['sms', 'whatsapp'], contact: { name: g.name, phone: g.phone }, data: { from: fmtDate(r.from_date), to: fmtDate(r.to_date), status: 'confirmed', code: `Entry code: GH-${code}` }, url: passUrl(`GH-${code}`) }); } },
    reject: { label: 'Reject', tone: 'danger', when: (r) => r.status === 'requested', fields: { reason: f.text('Reason', { required: true }) }, run(ctx, r, d) { transition(ctx, 'guest_bookings', r, { status: 'rejected' }, 'Rejected', { note: d.reason }); tellG(ctx, r, `rejected: ${d.reason}`); } },
    check_in: { label: 'Check in guests', tone: 'success', when: (r) => r.status === 'confirmed', fields: { id_proofs: f.files('Guest ID copies', { required: true, sensitive: false }) }, run(ctx, r, d) { if (r.from_date > today()) throw conflict(`This booking starts on ${fmtDate(r.from_date)}`); if (db.get("SELECT 1 x FROM guest_bookings WHERE guest_room_id=? AND id<>? AND status='checked_in'", r.guest_room_id, r.id)) throw conflict('The earlier guests have not checked out of this room yet'); transition(ctx, 'guest_bookings', r, { status: 'checked_in', id_proofs: d.id_proofs }, 'Guests checked in'); } },
    check_out: {
      label: 'Check out and bill', when: (r) => r.status === 'checked_in', fields: { extra: f.money('Extra charges', { default: 0 }), note: f.text('Extra charges for'), mode: f.select('Paid by (if guest pays directly)', ['upi', ...OFFLINE]), reference: f.text('Payment reference') },
      run(ctx, r, d) {
        const direct = r.pay_mode === 'direct'; if (direct && !d.mode) throw fieldError('mode', 'Select how the guest paid'); if (direct && d.mode !== 'cash' && !d.reference) throw fieldError('reference', 'Reference is required for this mode');
        // Billed for the nights actually stayed, even past the booked date.
        const nights = Math.max(daysBetween(r.from_date, today()), 1); const tariff = db.val('SELECT tariff FROM guest_rooms WHERE id=?', r.guest_room_id);
        const lines = [{ head: 'guesthouse', description: `Guest room, ${nights} night(s)`, qty: nights, rate: tariff, amount: tariff * nights }]; if (d.extra) lines.push({ head: 'guesthouse', description: d.note || 'Extra charges', amount: d.extra });
        const i = createInvoice(ctx, { residentId: direct ? null : r.resident_id, customer: direct ? r.guests[0].name : null, facilityId: r.facility_id, lines, source: 'guesthouse', sourceId: r.id }); if (direct) recordPayment(ctx, { facilityId: r.facility_id, amount: i.total, mode: d.mode, reference: d.reference, invoiceId: i.id, customer: r.guests[0].name });
        transition(ctx, 'guest_bookings', r, { status: 'checked_out', to_date: addDays(r.from_date, nights), invoice_id: i.id, amount: i.subtotal }, 'Guests checked out', { note: `Invoice ${i.number}: ${rupees(i.total)}` }); triggerSurvey(ctx, 'guest_stay', r.resident_id, `guest:${r.id}`); return { message: `Invoice ${i.number} for ${rupees(i.total)} created` };
      },
    },
    cancel: {
      label: 'Cancel booking', tone: 'danger', portals: ['resident', 'parent'], confirm: true, when: (r) => ['requested', 'confirmed'].includes(r.status),
      run(ctx, r) {
        const s = getSettings(ctx.vendorId, r.facility_id, 'guesthouse'); const late = r.status === 'confirmed' && at(r.from_date, '12:00') - clock.now() < s.free_cancel_hours * 36e5; const fee = late ? Math.round((r.amount * s.cancel_percent) / 100) : 0; transition(ctx, 'guest_bookings', r, { status: 'cancelled' }, 'Cancelled', { note: fee ? `Cancellation charge ${rupees(fee)}` : null });
        if (fee) createInvoice(ctx, { residentId: r.resident_id, facilityId: r.facility_id, lines: [{ head: 'guesthouse', description: 'Guest house late cancellation', amount: fee }], source: 'guesthouse', sourceId: r.id }); tellG(ctx, r, 'cancelled'); return { message: fee ? `Cancelled. A late cancellation charge of ${rupees(fee)} plus tax was added.` : 'Cancelled without charge' };
      },
    },
  },
});

/* ---------- disciplinary action (FR-DIS) ---------- */
const LADDER = ['verbal_warning', 'written_warning', 'fine', 'community_service', 'suspension', 'eviction'];
resource('discipline', {
  title: 'Disciplinary case', plural: 'Disciplinary cases', module: 'discipline', label: "'Case #'||t.id||' – '||t.category", search: ['resident_id', 'description'], dateField: 'incident_date', no: ['delete'], locked: (r) => !['open', 'explained'].includes(r.status),
  portal: { resident: { view: true, hide: ['evidence', 'proposed_by', 'suggested'] } },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), others: f.refs('Other residents involved', 'residents', { create: true, virtual: true, help: 'A separate case is opened for each resident' }), incident_date: f.date('Incident date', { required: true, list: true }),
    category: f.select('Category', ['ragging', 'damage', 'curfew_breach', 'substance', 'noise', 'misconduct'], { required: true, list: true, filter: true }), description: f.textarea('What happened', { required: true }), evidence: f.files('Evidence'),
    status: f.select('Status', [{ value: 'open', label: 'Waiting for explanation' }, 'explained', { value: 'pending_approval', label: 'Pending approval' }, 'actioned', 'dismissed'], { form: false, list: true, filter: true }), explain_by: f.datetime('Explain by', { form: false }), explanation: f.textarea('Resident’s explanation', { form: false }),
    action: f.select('Action', DISCIPLINE_ACTIONS, { form: false, list: true, filter: true }), amount: f.money('Fine amount', { form: false }), remarks: f.textarea('Decision remarks', { form: false }), proposed_by: f.ref('Proposed by', 'users', { form: false, foreign: true }), decided_at: f.datetime('Decided at', { form: false }),
  },
  computed: { previous: { label: 'Earlier cases', type: 'number', list: true, sql: "SELECT COUNT(*) FROM discipline x WHERE x.resident_id=t.resident_id AND x.id<t.id AND x.status='actioned'" } },
  // Repeat offences suggest the next, stricter step (FR-DIS-07).
  present(row) { if (['open', 'explained'].includes(row.status)) { const worst = Math.max(-1, ...db.all("SELECT action FROM discipline WHERE resident_id=? AND status='actioned' AND id<?", row.resident_id, row.id).map((x) => LADDER.indexOf(x.action))); row.suggested = LADDER[Math.min(Math.max(worst + 1, ['ragging', 'substance'].includes(row.category) ? 4 : 0), LADDER.length - 1)]; } },
  hooks: {
    before(ctx, d, prev) { if (d.incident_date && d.incident_date > today()) throw fieldError('incident_date', 'Date cannot be in the future'); return prev ? {} : { status: 'open', explain_by: addMinutes(nowIso(), getSettings(ctx.vendorId, d.facility_id, 'discipline').explain_hours * 60) }; },
    created(ctx, c, d) {
      const open = (x) => { activity(ctx, 'discipline', x.id, 'Case opened'); tell(ctx, x.resident_id, 'disciplinary_action', { message: `a disciplinary case about ${humanize(x.category).toLowerCase()} was opened. You can explain until ${fmtDateTime(x.explain_by)}.` }, { link: '/discipline' }); }; open(c);
      for (const id of (d.others ?? []).filter((x) => x !== c.resident_id)) open(insert(ctx, 'discipline', { ...Object.fromEntries(['incident_date', 'category', 'description', 'evidence', 'status', 'explain_by'].map((k) => [k, d[k] ?? c[k]])), resident_id: id, facility_id: residentInfo(id).facility_id }));
    },
  },
  actions: {
    explain: { label: 'Submit explanation', staff: false, portals: ['resident'], when: (r) => r.status === 'open' && r.explain_by > nowIso(), fields: { text: f.textarea('Your explanation', { required: true, min: 10 }) }, run(ctx, r, d) { transition(ctx, 'discipline', r, { status: 'explained', explanation: d.text }, 'Explanation submitted', { note: d.text }); tellStaff(ctx, r.facility_id, 'discipline', 'edit', 1, 'approval_needed', { message: `${residentInfo(r.resident_id).name} explained case #${r.id}` }, '/r/discipline'); } },
    decide: {
      label: 'Decide action', when: (r) => ['open', 'explained'].includes(r.status), fields: { action: f.select('Action', DISCIPLINE_ACTIONS, { required: true }), amount: f.money('Fine amount', { required: true, min: 100, when: { action: 'fine' } }), remarks: f.textarea('Remarks', { required: true }) },
      run(ctx, r, d) {
        const need = getSettings(ctx.vendorId, r.facility_id, 'discipline')[`approve_${d.action}`]; const level = { none: 0, manager: 2, owner: 3 }[need]; const row = change(ctx, 'discipline', r.id, { action: d.action, amount: d.amount, remarks: d.remarks, proposed_by: ctx.user.id }, 'decide'); activity(ctx, 'discipline', r.id, `${humanize(d.action)} proposed`, d.remarks);
        if (ctx.level >= level) { finish(ctx, row); return { message: 'Action recorded' }; }
        transition(ctx, 'discipline', row, { status: 'pending_approval' }, `Waiting for ${need === 'owner' ? 'owner' : 'manager'} approval`); tellStaff(ctx, r.facility_id, 'discipline', 'approve', level, 'approval_needed', { message: `${humanize(d.action)} for ${residentInfo(r.resident_id).name} (case #${r.id})` }, '/r/discipline'); return { message: 'Sent for approval' };
      },
    },
    approve: { label: 'Approve action', tone: 'success', perm: 'approve', when: (r, ctx) => r.status === 'pending_approval' && ctx.level >= { none: 0, manager: 2, owner: 3 }[getSettings(r.vendor_id, r.facility_id, 'discipline')[`approve_${r.action}`]], run: (ctx, r) => { finish(ctx, r); } },
    send_back: { label: 'Send back', tone: 'danger', perm: 'approve', when: (r, ctx) => r.status === 'pending_approval' && ctx.level >= 2, fields: { reason: f.text('Reason', { required: true }) }, run: (ctx, r, d) => { transition(ctx, 'discipline', r, { status: 'explained', action: null, amount: null }, 'Sent back', { note: d.reason }); } },
    dismiss: { label: 'Dismiss case', when: (r) => ['open', 'explained'].includes(r.status), fields: { reason: f.text('Reason', { required: true }) }, run(ctx, r, d) { transition(ctx, 'discipline', r, { status: 'dismissed', decided_at: nowIso(), remarks: d.reason }, 'Dismissed', { note: d.reason }); tell(ctx, r.resident_id, 'disciplinary_action', { message: `case #${r.id} was dismissed.` }, { link: '/discipline' }); } },
  },
});
function finish(ctx, r) {
  transition(ctx, 'discipline', r, { status: 'actioned', decided_at: nowIso() }, `${humanize(r.action)} confirmed`);
  if (r.action === 'fine') raiseFine(ctx, { residentId: r.resident_id, category: 'disciplinary', amount: r.amount, reason: `Disciplinary case #${r.id}: ${humanize(r.category)}`, caseId: r.id, must: true });
  if (r.action === 'eviction') { const a = db.get("SELECT * FROM allotments WHERE resident_id=? AND status='active'", r.resident_id); if (a && !a.notice_date) { change(ctx, 'allotments', a.id, { notice_date: today(), expected_exit: addDays(today(), 7), exit_reason: 'Eviction' }, 'eviction notice'); change(ctx, 'residents', r.resident_id, { status: 'notice' }); } }
  tell(ctx, r.resident_id, 'disciplinary_action', { message: `${humanize(r.action).toLowerCase()} was decided for case #${r.id}. ${r.remarks ?? ''}` }, { link: '/discipline' });
  // Parents have no page for cases, so they get the message without a link.
  if (getSettings(ctx.vendorId, r.facility_id, 'discipline').notify_parent.includes(r.action)) tell(ctx, r.resident_id, 'disciplinary_action', { message: `${humanize(r.action).toLowerCase()} was decided for case #${r.id}. ${r.remarks ?? ''}` }, { only: 'parents' });
}

/* ---------- gate scanner ---------- */
export const residentQr = (id) => `RS-${id}-${sha(`resident:${id}`).slice(0, 16)}`;
export function readResidentQr(code) { const [, id, sig] = /^RS-(\d+)-([0-9a-f]{16})$/.exec(code) ?? []; return id && safeEqual(sig, sha(`resident:${id}`).slice(0, 16)) ? Number(id) : null; }
const KINDS = { LV: ['leaves', 'leave'], VS: ['visitors', 'visitors'], GH: ['guest_bookings', 'guesthouse'], BR: ['breaks', 'breaks'] };
/** What the public pass page shows for a visitor or guest house code. Null if the pass is unknown or used up. */
export function publicPass(raw) {
  const [, prefix, value] = /^(VS|GH)-([A-Z0-9]{6,20})$/.exec(String(raw)) ?? []; if (!prefix) return null;
  const row = prefix === 'VS' ? db.get("SELECT name, visit_date AS day, from_time||' to '||to_time AS hours, in_at, due_out, facility_id FROM visitors WHERE code=? AND status IN ('expected','approved','waiting','inside')", value) : db.get("SELECT guests::jsonb->0->>'name' AS name, from_date AS day, to_date AS until, facility_id FROM guest_bookings WHERE code=? AND status IN ('confirmed','checked_in')", value);
  return row && { title: prefix === 'VS' ? 'Visitor pass' : 'Guest house pass', name: row.name, when: row.until ? `${fmtDate(row.day)} to ${fmtDate(row.until)}` : row.hours ? `${fmtDate(row.day)}, ${row.hours}` : row.in_at ? `In at ${fmtDateTime(row.in_at)}${row.due_out ? `, leave by ${timeOf(row.due_out)}` : ''}` : fmtDate(row.day), ...db.get('SELECT name facility, address, city, contact_phone phone FROM facilities WHERE id=?', row.facility_id) };
}
/** Looks up a scanned pass. Returns the matching resource, record id and a summary for the guard. */
export function scan(ctx, raw) {
  const code = String(raw ?? '').trim();
  const rid = readResidentQr(code);
  if (rid) {
    const r = db.get("SELECT id, name, facility_id, photo, status FROM residents WHERE id=? AND vendor_id=? AND status IN ('active','notice')", rid, ctx.vendorId);
    if (!r || !ctx.facilityIds.includes(r.facility_id)) throw bad('This resident does not stay here');
    const leave = db.get("SELECT id, status FROM leaves WHERE resident_id=? AND (status='out' OR (status='approved' AND from_at<=? AND to_at>=?)) ORDER BY id DESC LIMIT 1", rid, addMinutes(nowIso(), 120), nowIso());
    const last = db.val('SELECT direction FROM gate_logs WHERE resident_id=? ORDER BY id DESC LIMIT 1', rid);
    const gate = gateHours(ctx.vendorId, r.facility_id); // while the gate is shut only coming in (or an approved leave) is offered
    return { kind: 'resident', id: rid, name: r.name, room: residentInfo(rid).room, photo: r.photo, leave: leave ?? null, next: last === 'out' || (gate.shut && !leave) ? 'in' : 'out', gate };
  }
  const [, prefix, value] = /^(LV|VS|GH|BR)-([A-Z0-9]{6,20})$/i.exec(code) ?? [];
  if (!prefix) throw bad('This code was not recognised');
  const [name] = KINDS[prefix.toUpperCase()];
  const row = db.get(`SELECT id, facility_id FROM ${name} WHERE vendor_id=? AND code=?`, ctx.vendorId, value.toUpperCase());
  if (!row || !ctx.facilityIds.includes(row.facility_id)) throw bad('This pass is not valid here');
  return { kind: name, id: row.id };
}
export function logResident(ctx, residentId, direction, method = 'qr') {
  const r = residentInfo(residentId);
  if (!r || r.vendor_id !== ctx.vendorId || !ctx.facilityIds.includes(r.facility_id)) throw forbidden('This resident does not stay here');
  if (!['in', 'out'].includes(direction)) throw bad('Choose in or out');
  const leave = direction === 'in' && db.get("SELECT * FROM leaves WHERE resident_id=? AND status='out' ORDER BY id DESC LIMIT 1", residentId);
  if (leave) return { message: `${r.name}: ${returnFromLeave(ctx, leave, method).toLowerCase()}`, late: false };
  const onBreak = direction === 'in' && db.get("SELECT * FROM breaks WHERE resident_id=? AND status='out' ORDER BY id DESC LIMIT 1", residentId);
  if (onBreak) return { message: `${r.name}: ${endBreak(ctx, onBreak, method).toLowerCase()}`, late: Boolean(onBreak.late) };
  const pass = direction === 'out' && db.get("SELECT * FROM leaves WHERE resident_id=? AND status='approved' AND from_at<=? AND to_at>=? LIMIT 1", residentId, nowIso(), nowIso());
  if (pass) { leaveStarted(ctx, pass, method); return { message: `${r.name} left on approved leave`, late: false }; }
  const gate = gateHours(ctx.vendorId, r.facility_id); const shut = gate.shut; const g = { gate_open: gate.open, gate_close: gate.close };
  if (direction === 'out' && shut) throw conflict(`The gate is closed from ${g.gate_close} to ${g.gate_open}. An approved leave pass is needed.`);
  gateLog(ctx, residentId, direction, method);
  if (direction === 'in' && shut) notify({ vendorId: ctx.vendorId, facilityId: r.facility_id, event: 'late_return', users: staffWith(ctx.vendorId, r.facility_id, 'leave', 'approve', 1), data: { name: r.name, room: r.room, to: g.gate_close } });
  return { message: `${r.name} marked ${direction}`, late: direction === 'in' && shut };
}
