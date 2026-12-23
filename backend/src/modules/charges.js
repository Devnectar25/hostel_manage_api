// Fines, laundry, electricity, ad-hoc charges and recurring add-ons.
import { f } from '../../../shared/fields.js';
import { resource } from '../core/registry.js';
import { db } from '../core/db.js';
import { change, insert, transition } from '../core/engine.js';
import { needLimit } from '../core/context.js';
import { getSettings } from '../core/settings.js';
import { addDays, addMonths, bad, conflict, daysBetween, fieldError, rupees, today } from '../core/util.js';
import { creditNote, createInvoice, residentInfo, tell, tellStaff } from './billing.js';
import { audienceResidents } from './community.js';

const own = { resident: { view: true }, parent: { view: true } };
const MONTH = { pattern: '^20\\d{2}-(0[1-9]|1[0-2])$', patternHint: 'must look like 2026-12' };

/* ---------- fines (FR-FIN) ---------- */
export const DEFAULT_FINES = [['late_return', 'Late return', 20000], ['amenity_no_show', 'Amenity no-show', 10000], ['disciplinary', 'Disciplinary fine', 50000], ['damage', 'Damage to property', 50000], ['curfew', 'Curfew breach', 25000], ['other', 'Other', 10000]];
resource('fine_types', {
  title: 'Fine type', plural: 'Fine master', module: 'fines', label: "t.name||' (₹'||trim_scale(round(t.amount/100.0, 2))||')'", sort: 't.name', optionsWhere: "t.status='active'", unique: ['facility_id, code'], duplicate: 'This code already exists in the facility',
  fields: { name: f.text('Name', { required: true, list: true }), code: f.text('Code', { required: true, create: true, max: 30, pattern: '^[a-z0-9_]+$', patternHint: 'can use small letters, numbers and _', list: true }), amount: f.money('Standard amount', { required: true, min: 100, list: true }), status: f.select('Status', ['active', 'inactive'], { default: 'active', list: true }) },
});
resource('fines', {
  title: 'Fine', plural: 'Fines', module: 'fines', label: "'Fine #'||t.id", search: ['resident_id', 'reason'], no: ['edit', 'delete'], portal: own,
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), type_id: f.ref('Fine type', 'fine_types', { required: true, list: true, filter: true }), amount: f.money('Amount', { min: 100, serverMin: 0, list: true, help: 'Leave blank to use the standard amount' }),
    reason: f.text('Reason', { required: true, list: true }), override_reason: f.text('Why is the amount different?'), status: f.select('Status', ['raised', 'appealed', 'reduced', 'waived', 'upheld'], { form: false, list: true, filter: true }),
    original: f.money('Original amount', { form: false }), appeal: f.textarea('Appeal', { form: false }), appealed: f.bool('Appealed', { form: false }), invoice_id: f.ref('Invoice', 'invoices', { form: false, list: true }), case_id: f.ref('Disciplinary case', 'discipline', { form: false }),
  },
  computed: { paid: { label: 'Payment', type: 'select', options: ['unpaid', 'partial', 'paid', 'credited', 'cancelled'], list: true, sql: 'SELECT status FROM invoices WHERE id=t.invoice_id' } },
  hooks: {
    before(ctx, d) {
      const std = db.get('SELECT * FROM fine_types WHERE id=?', d.type_id);
      if (std.facility_id !== d.facility_id) throw fieldError('type_id', 'This fine type belongs to another facility');
      const amount = d.amount ?? std.amount;
      if (amount !== std.amount && !d.override_reason) throw fieldError('override_reason', 'Explain why the amount differs from the standard');
      return { amount, original: amount, status: 'raised', appealed: false };
    },
    created(ctx, r) { bill(ctx, r); },
  },
  actions: {
    appeal: {
      label: 'Appeal', staff: false, portals: ['resident'], when: (r) => r.status === 'raised' && !r.appealed, fields: { text: f.textarea('Why should this be reviewed?', { required: true, min: 10 }) },
      run(ctx, r, d) { transition(ctx, 'fines', r, { status: 'appealed', appealed: true, appeal: d.text }, 'Appeal submitted', { note: d.text }); tellStaff(ctx, r.facility_id, 'fines', 'approve', 1, 'approval_needed', { message: `${residentInfo(r.resident_id).name} appealed a fine of ${rupees(r.amount)}` }, '/r/fines'); },
    },
    waive: {
      label: 'Waive or reduce', perm: 'approve', when: (r) => ['raised', 'appealed', 'reduced'].includes(r.status), fields: { new_amount: f.money('New amount (0 = waive fully)', { required: true }), reason: f.text('Reason', { required: true }) },
      run(ctx, r, d) {
        const cut = r.amount - d.new_amount;
        if (cut <= 0) throw fieldError('new_amount', 'Enter less than the current amount');
        needLimit(ctx, (r.original ?? r.amount) - d.new_amount); // counts earlier reductions too
        const inv = db.get('SELECT * FROM invoices WHERE id=?', r.invoice_id); const pct = JSON.parse(inv.lines)[0].tax_percent || 0;
        creditNote(ctx, { residentId: r.resident_id, facilityId: r.facility_id, invoiceId: inv.id, amount: Math.min(cut + Math.round((cut * pct) / 100), inv.total - (inv.credited ?? 0)), reason: `Fine ${d.new_amount ? 'reduced' : 'waived'}: ${d.reason}` });
        transition(ctx, 'fines', r, { status: d.new_amount ? 'reduced' : 'waived', amount: d.new_amount }, d.new_amount ? `Reduced to ${rupees(d.new_amount)}` : 'Waived', { note: d.reason });
        tell(ctx, r.resident_id, 'fine_raised', { amount: rupees(d.new_amount), reason: `${d.new_amount ? 'Reduced' : 'Waived'} – ${d.reason}` }, { link: '/pay' });
      },
    },
    uphold: { label: 'Reject appeal', tone: 'danger', perm: 'approve', when: (r) => r.status === 'appealed', fields: { reason: f.text('Reason', { required: true }) }, run(ctx, r, d) { transition(ctx, 'fines', r, { status: 'upheld' }, 'Appeal rejected', { note: d.reason }); tell(ctx, r.resident_id, 'fine_raised', { amount: rupees(r.amount), reason: `Appeal rejected: ${d.reason}` }, { link: '/pay' }); } },
  },
});
function bill(ctx, fine) {
  const i = createInvoice(ctx, { residentId: fine.resident_id, facilityId: fine.facility_id, lines: [{ head: 'fine', description: `Fine: ${fine.reason}`.slice(0, 200), amount: fine.amount }], source: 'fine', sourceId: fine.id, quiet: true });
  change(ctx, 'fines', fine.id, { invoice_id: i.id });
  tell(ctx, fine.resident_id, 'fine_raised', { amount: rupees(fine.amount), reason: fine.reason }, { link: '/pay' });
}
/** Raises a fine from another module using the facility's fine master (FR-FIN-01). */
export function raiseFine(ctx, { residentId, category, amount, reason, caseId = null, must = false }) {
  const r = residentInfo(residentId); const t = db.get("SELECT * FROM fine_types WHERE facility_id=? AND code=? AND status='active'", r.facility_id, category);
  if (!t) { if (must) throw conflict(`The fine type “${category}” is missing or inactive. Turn it on under Fine types first.`); return null; }
  const a = amount ?? t.amount;
  const fine = insert(ctx, 'fines', { facility_id: r.facility_id, resident_id: r.id, type_id: t.id, amount: a, original: a, reason, status: 'raised', appealed: false, case_id: caseId });
  bill(ctx, fine);
  return fine;
}

/* ---------- laundry (FR-LDR) ---------- */
const wide = { view: true, where: () => ['TRUE'] };
resource('laundry_rates', { title: 'Laundry rate', plural: 'Laundry rates', module: 'laundry', label: "t.item||' (₹'||trim_scale(round(t.rate/100.0, 2))||'/'||t.unit||')'", sort: 't.item', unique: ['facility_id, item'], duplicate: 'This item already has a rate', portal: { resident: wide }, fields: { item: f.text('Item', { required: true, list: true }), unit: f.select('Charged per', ['piece', 'kg'], { required: true, default: 'piece', list: true }), rate: f.money('Rate', { required: true, min: 1, list: true }) } });
resource('laundry_plans', {
  title: 'Laundry plan', plural: 'Laundry plans', module: 'laundry', label: "t.name||' (₹'||trim_scale(round(t.price/100.0, 2))||'/month)'", sort: 't.name', portal: { resident: wide },
  fields: { name: f.text('Plan name', { required: true, list: true }), price: f.money('Monthly price', { required: true, min: 100, list: true }), unit: f.select('Limit counted in', ['piece', 'kg'], { required: true, default: 'piece', list: true }), limit_qty: f.number('Included per month', { required: true, min: 1, list: true }), extra_rate: f.money('Charge per extra piece or kg', { required: true, list: true }) },
});
resource('laundry_subscriptions', {
  title: 'Laundry subscription', plural: 'Laundry subscriptions', module: 'laundry', label: "'Subscription #'||t.id", search: ['resident_id'], no: ['edit', 'delete'], portal: own,
  fields: { resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), plan_id: f.ref('Plan', 'laundry_plans', { required: true, list: true, filter: true }), status: f.select('Status', ['active', 'ended'], { form: false, list: true, filter: true }) },
  hooks: { before(ctx, d) { if (db.get("SELECT 1 x FROM laundry_subscriptions WHERE resident_id=? AND status='active'", d.resident_id)) throw conflict('This resident already has an active plan'); return { status: 'active' }; } },
  actions: { end: { label: 'End plan', confirm: true, when: (r) => r.status === 'active', run: (ctx, r) => { transition(ctx, 'laundry_subscriptions', r, { status: 'ended' }, 'Ended'); } } },
});
const countOf = (unit) => `COALESCE(SUM(${unit === 'kg' ? 'weight' : 'pieces'}),0)`;
function laundryCharge(ctx, o, items, weight, pieces) {
  const plan = getSettings(ctx.vendorId, o.facility_id, 'laundry').model === 'plan' && db.get("SELECT p.* FROM laundry_subscriptions s JOIN laundry_plans p ON p.id=s.plan_id WHERE s.resident_id=? AND s.status='active'", o.resident_id);
  if (plan) {
    const qty = plan.unit === 'kg' ? weight ?? 0 : pieces; const used = db.val(`SELECT ${countOf(plan.unit)} FROM laundry_orders WHERE resident_id=? AND id<>? AND picked_on LIKE ?`, o.resident_id, o.id, `${today().slice(0, 7)}%`);
    const extra = Math.max(used + qty - plan.limit_qty, 0) - Math.max(used - plan.limit_qty, 0);
    return { amount: Math.round(extra * plan.extra_rate), text: `${extra} ${plan.unit} above the ${plan.name} plan` };
  }
  return { amount: Math.round(items.reduce((s, i) => { const r = db.get('SELECT * FROM laundry_rates WHERE id=?', i.rate_id); return s + (r.unit === 'kg' ? i.weight : i.qty) * r.rate; }, 0)), text: `${pieces} pieces` };
}
const step = (label, from, to, text) => ({ label, tone: 'success', when: (r) => r.status === from, run(ctx, r) { transition(ctx, 'laundry_orders', r, { status: to }, text); tell(ctx, r.resident_id, 'laundry_update', { id: r.id, status: text.toLowerCase() }, { link: '/laundry' }); } });
resource('laundry_orders', {
  title: 'Laundry order', plural: 'Laundry orders', module: 'laundry', label: "'Order #'||t.id", search: ['resident_id', 'note'], no: ['edit', 'delete'], portal: { resident: { view: true, create: true, fields: ['pickup_date', 'note'] }, parent: { view: true } },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), pickup_date: f.date('Pickup date', { required: true, list: true }), note: f.text('Instructions'),
    status: f.select('Status', ['placed', 'picked_up', 'washing', 'ready', 'delivered', 'confirmed', { value: 'issue', label: 'Problem reported' }, 'cancelled'], { form: false, list: true, filter: true }),
    items: f.items('Items', { form: false, fields: { rate_id: f.ref('Item', 'laundry_rates'), name: f.text('Item'), qty: f.number('Pieces'), weight: f.number('Weight (kg)') } }), pieces: f.number('Pieces', { form: false, list: true }), weight: f.number('Weight (kg)', { form: false }), picked_on: f.date('Picked up on', { form: false }), amount: f.money('Charge before tax', { form: false, list: true }), invoice_id: f.ref('Invoice', 'invoices', { form: false }), issue: f.text('Reported problem', { form: false }),
  },
  hooks: {
    before(ctx, d) { if (d.pickup_date < today() || d.pickup_date > addDays(today(), 14)) throw fieldError('pickup_date', 'Choose a date within the next 14 days'); if (!['active', 'notice'].includes(db.val('SELECT status FROM residents WHERE id=?', d.resident_id))) throw bad('Only checked-in residents can use laundry'); return { status: 'placed' }; },
    created: (ctx, o) => tellStaff(ctx, o.facility_id, 'laundry', 'edit', 0, 'approval_needed', { message: `Laundry pickup for ${residentInfo(o.resident_id).name} (${residentInfo(o.resident_id).room})` }, '/r/laundry_orders'),
  },
  actions: {
    pickup: {
      label: 'Record pickup', tone: 'success', when: (r) => r.status === 'placed', fields: { items: f.items('Items collected', { required: true, fields: { rate_id: f.ref('Item', 'laundry_rates', { required: true }), qty: f.number('Pieces', { required: true, min: 1, max: 500, integer: true, default: 1 }), weight: f.number('Weight (kg)', { min: 0.1, max: 200 }) } }), weight: f.number('Total weight (kg)', { min: 0.1, max: 500, help: 'Enter weights when items or the plan are charged per kg' }) },
      run(ctx, o, d) {
        const rates = d.items.map((i) => db.get('SELECT * FROM laundry_rates WHERE id=? AND facility_id=?', i.rate_id, o.facility_id));
        if (rates.some((r) => !r)) throw fieldError('items', 'Choose items from this facility’s rate list');
        // One item charged per kg may use the total weight. With more than one, each needs its own.
        const byKg = d.items.filter((_, k) => rates[k].unit === 'kg'); if (byKg.length === 1) byKg[0].weight ??= d.weight;
        if (byKg.some((i) => !i.weight)) throw fieldError(byKg.length > 1 ? 'items' : 'weight', byKg.length > 1 ? 'Enter the weight of each item charged per kg' : 'Enter the weight for items charged per kg');
        d.weight ??= d.items.reduce((s, i) => s + (i.weight ?? 0), 0) || null;
        if (getSettings(ctx.vendorId, o.facility_id, 'laundry').model === 'plan' && !d.weight && db.get("SELECT 1 x FROM laundry_subscriptions s JOIN laundry_plans p ON p.id=s.plan_id WHERE s.resident_id=? AND s.status='active' AND p.unit='kg'", o.resident_id)) throw fieldError('weight', 'This resident’s plan counts kilograms. Enter the total weight.');
        const pieces = d.items.reduce((s, i) => s + i.qty, 0); const c = laundryCharge(ctx, o, d.items, d.weight, pieces);
        const inv = c.amount ? createInvoice(ctx, { residentId: o.resident_id, facilityId: o.facility_id, lines: [{ head: 'laundry', description: `Laundry order #${o.id}: ${c.text}`, amount: c.amount }], source: 'laundry', sourceId: o.id, quiet: true }) : null;
        transition(ctx, 'laundry_orders', o, { status: 'picked_up', items: d.items.map((i, k) => ({ ...i, name: rates[k].item })), pieces, weight: d.weight, picked_on: today(), amount: c.amount, invoice_id: inv?.id ?? null }, `Picked up ${pieces} pieces`); tell(ctx, o.resident_id, 'laundry_update', { id: o.id, status: `picked up (${pieces} pieces${c.amount ? `, ${rupees(inv.total)}` : ''})` }, { link: '/laundry' });
        return { message: c.amount ? `Picked up. ${rupees(inv.total)} added to the resident’s account.` : 'Picked up. Covered by the plan.' };
      },
    },
    washing: step('Start washing', 'picked_up', 'washing', 'Washing'), ready: step('Mark ready', 'washing', 'ready', 'Ready'), delivered: step('Mark delivered', 'ready', 'delivered', 'Delivered'),
    confirm: { label: 'Confirm receipt', tone: 'success', staff: false, portals: ['resident'], when: (r) => r.status === 'delivered', run: (ctx, r) => { transition(ctx, 'laundry_orders', r, { status: 'confirmed' }, 'Receipt confirmed'); } },
    report: { label: 'Report a problem', tone: 'danger', staff: false, portals: ['resident'], when: (r) => r.status === 'delivered', fields: { issue: f.text('What is missing or damaged?', { required: true }) }, run(ctx, r, d) { transition(ctx, 'laundry_orders', r, { status: 'issue', issue: d.issue }, 'Problem reported', { note: d.issue }); tellStaff(ctx, r.facility_id, 'laundry', 'edit', 0, 'approval_needed', { message: `Laundry order #${r.id}: ${d.issue}` }, '/r/laundry_orders'); } },
    settle: { label: 'Settle problem', when: (r) => r.status === 'issue', fields: { note: f.text('How was it settled?', { required: true }) }, run: (ctx, r, d) => { transition(ctx, 'laundry_orders', r, { status: 'confirmed' }, 'Problem settled', { note: d.note }); } },
    cancel: { label: 'Cancel order', portals: ['resident'], confirm: true, when: (r) => r.status === 'placed', run: (ctx, r) => { transition(ctx, 'laundry_orders', r, { status: 'cancelled' }, 'Cancelled'); } },
  },
});

/* ---------- electricity (FR-ELC) ---------- */
export function electricityCost(units, s) {
  if (!s.slabs?.length) return Math.round(units * s.rate);
  let left = units; let done = 0; let cost = 0;
  const slabs = [...s.slabs].sort((a, b) => (a.upto ?? Infinity) - (b.upto ?? Infinity));
  for (const [i, slab] of slabs.entries()) { const cap = i === slabs.length - 1 ? Infinity : (slab.upto ?? Infinity); const n = Math.min(left, cap - done); if (n <= 0) continue; cost += n * slab.rate; left -= n; done += n; }
  return Math.round(cost);
}
/**
 * Splits a room bill between everyone who lived there that month. Shares always add up to the total.
 * `skip` leaves out people who have already paid, `leaving` ends one stay early, `until` stops counting days for everyone.
 */
export function splitRoom(roomId, month, total, method, { skip = [], leaving, until } = {}) {
  const from = `${month}-01`; const last = addDays(addMonths(from, 1), -1); const to = until && until < last ? until : last; const days = {};
  for (const a of db.all('SELECT resident_id, start_date, end_date FROM allotments WHERE bed_id IN (SELECT id FROM beds WHERE room_id=?) AND start_date<=? AND (end_date IS NULL OR end_date>=?)', roomId, to, from)) {
    const left = leaving?.id === a.resident_id && !a.end_date ? leaving.date : a.end_date;
    const n = daysBetween(a.start_date > from ? a.start_date : from, left && left < to ? left : to) + 1; if (n > 0 && !skip.includes(a.resident_id)) days[a.resident_id] = (days[a.resident_id] ?? 0) + n;
  }
  const ids = Object.keys(days).map(Number); const sum = ids.reduce((s, i) => s + days[i], 0); let left = total;
  return ids.map((id, i) => { const amount = i === ids.length - 1 ? left : Math.round(method === 'equal' ? total / ids.length : (total * days[id]) / sum); left -= amount; return { resident_id: id, days: days[id], amount }; });
}
/** Electricity a leaving resident still owes: their part of readings that are not billed yet, and of the units since the last reading (FR-FEE-07). */
export function exitElectricity(ctx, a, exitDate, reading) {
  const s = getSettings(ctx.vendorId, a.facility_id, 'electricity'); if (s.method !== 'meter') return [];
  const out = []; const own = db.val('SELECT room_id FROM beds WHERE id=?', a.bed_id);
  const add = (roomId, month, units, opts) => {
    const mine = splitRoom(roomId, month, electricityCost(units, s), s.split, { leaving: { id: a.resident_id, date: exitDate }, ...opts }).find((x) => x.resident_id === a.resident_id);
    if (mine?.amount > 0) out.push({ room_id: roomId, month, amount: mine.amount, text: `Electricity ${month}, room ${db.val('SELECT number FROM rooms WHERE id=?', roomId)}: share of ${units} units` });
  };
  for (const m of db.all("SELECT * FROM meter_readings WHERE status='draft' AND month<=? AND room_id IN (SELECT b.room_id FROM allotments x JOIN beds b ON b.id=x.bed_id WHERE x.resident_id=?) ORDER BY month", exitDate.slice(0, 7), a.resident_id)) add(m.room_id, m.month, m.units);
  if (reading != null) {
    const last = db.val('SELECT current FROM meter_readings WHERE room_id=? ORDER BY month DESC LIMIT 1', own);
    if (last == null) throw fieldError('final_reading', 'This room has no earlier meter reading to compare with. Add one under Electricity first.');
    if (reading < last) throw fieldError('final_reading', `Must be at least the last reading (${last})`);
    if (reading > last) add(own, exitDate.slice(0, 7), Math.round((reading - last) * 100) / 100, { until: exitDate });
  }
  return out;
}
/** Bills a reading. Returns 0 when nobody lived in the room that month. */
function billReading(ctx, r) {
  const s = getSettings(ctx.vendorId, r.facility_id, 'electricity');
  if (s.method !== 'meter') throw conflict('This facility does not bill electricity by meter. Change it in Settings first.');
  const amount = electricityCost(r.units, s); const room = db.val('SELECT number FROM rooms WHERE id=?', r.room_id);
  // People who left during the month paid their part at check-out, so the rest is split between the others.
  const gone = db.all("SELECT resident_id, SUM(subtotal) amount FROM invoices WHERE source='electricity_exit' AND source_id=? AND period_start=? AND status<>'cancelled' GROUP BY resident_id", r.room_id, `${r.month}-01`);
  const split = splitRoom(r.room_id, r.month, Math.max(amount - gone.reduce((t, x) => t + x.amount, 0), 0), s.split, { skip: gone.map((x) => x.resident_id) });
  const shares = [...split, ...gone.map((x) => ({ ...x, days: null, paid_at_exit: true }))];
  if (!shares.length) return 0;
  for (const x of split) if (x.amount) createInvoice(ctx, { residentId: x.resident_id, facilityId: r.facility_id, lines: [{ head: 'electricity', description: `Electricity ${r.month}, room ${room}: ${r.units} units (${x.days} days)`, amount: x.amount }], source: 'electricity', sourceId: r.id });
  transition(ctx, 'meter_readings', r, { status: 'billed', amount, shares }, `Billed ${rupees(amount)} to ${shares.length} residents`);
  return shares.length;
}
resource('meter_readings', {
  title: 'Meter reading', plural: 'Meter readings', module: 'electricity', label: "(SELECT number FROM rooms WHERE id=t.room_id)||' – '||t.month", search: ['room_id', 'month'], sort: 't.month DESC, t.id DESC', importable: true, unique: ['room_id, month'], duplicate: 'This room already has a reading for the month', locked: (r) => r.status === 'billed',
  fields: {
    room_id: f.ref('Room', 'rooms', { required: true, list: true, filter: true }), month: f.text('Month', { ...MONTH, required: true, list: true, help: 'Example: 2026-12' }), previous: f.number('Previous reading', { min: 0, list: true, help: 'Leave blank to use last month' }), current: f.number('Current reading', { required: true, min: 0, list: true }), photo: f.file('Meter photo', { capture: true }),
    units: f.number('Units', { form: false, list: true }), abnormal: f.bool('Unusual usage', { form: false, list: true, filter: true }), status: f.select('Status', ['draft', 'billed'], { form: false, list: true, filter: true }), amount: f.money('Amount', { form: false, list: true }), shares: f.json('Shares', { form: false }),
  },
  hooks: {
    before(ctx, d, prev) {
      const m = { ...prev, ...d }; if (m.month > today().slice(0, 7)) throw fieldError('month', 'Month cannot be in the future');
      const last = db.val('SELECT current FROM meter_readings WHERE room_id=? AND month<? ORDER BY month DESC LIMIT 1', m.room_id, m.month); const previous = m.previous ?? last ?? 0;
      if (m.current < previous) throw fieldError('current', `Must be at least the previous reading (${previous})`);
      const units = Math.round((m.current - previous) * 100) / 100; const avg = db.val('SELECT AVG(units) FROM meter_readings WHERE room_id=? AND month<?', m.room_id, m.month); const pct = getSettings(ctx.vendorId, m.facility_id, 'electricity').abnormal_percent;
      return { previous, units, abnormal: Boolean(avg && units > avg * (1 + pct / 100)), status: 'draft' };
    },
  },
  actions: { bill: { label: 'Bill residents', tone: 'success', perm: 'approve', confirm: true, when: (r) => r.status === 'draft', run(ctx, r) { const n = billReading(ctx, r); if (!n) throw conflict(`Nobody lived in room ${r.room_id__label ?? ''} in ${r.month}`.replace('  ', ' ')); return { message: `Billed ${n} residents` }; } } },
  bulk: { bill_month: { label: 'Bill a month', perm: 'approve', confirm: true, help: 'Bills every unbilled reading of the month.', fields: { month: f.text('Month', { ...MONTH, required: true }) }, run(ctx, d) { const rows = db.all("SELECT * FROM meter_readings WHERE facility_id=? AND month=? AND status='draft'", d.facility_id, d.month); if (!rows.length) throw bad('There are no unbilled readings for this month'); let n = 0; const empty = []; for (const r of rows) { const k = billReading(ctx, r); n += k; if (!k) empty.push(db.val('SELECT number FROM rooms WHERE id=?', r.room_id)); } return { message: `Billed ${rows.length - empty.length} rooms and ${n} residents.${empty.length ? ` Skipped because nobody lived there: ${empty.join(', ')}.` : ''}` }; } } },
});

/* ---------- other charges (FR-OTH) ---------- */
const chargeFields = { head_id: f.ref('Charge head', 'charge_heads', { required: true, list: true, filter: true }), amount: f.money('Amount before tax', { required: true, min: 100, list: true }), description: f.text('Description', { required: true, list: true }) };
function raiseCharge(ctx, residentId, d) {
  const r = residentInfo(residentId); const inv = createInvoice(ctx, { residentId, facilityId: r.facility_id, lines: [{ head_id: d.head_id, description: d.description, amount: d.amount }], source: 'charge' });
  return insert(ctx, 'charges', { facility_id: r.facility_id, resident_id: residentId, head_id: d.head_id, amount: d.amount, description: d.description, invoice_id: inv.id });
}
resource('charges', {
  title: 'Charge', plural: 'Other charges', module: 'charges', label: "'Charge #'||t.id", search: ['resident_id', 'description'], no: ['edit', 'delete'], importable: true, createWith: (ctx, d) => raiseCharge(ctx, d.resident_id, d),
  fields: { resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), ...chargeFields, invoice_id: f.ref('Invoice', 'invoices', { form: false, list: true }) },
  bulk: {
    group: {
      label: 'Charge a group', help: 'Creates one invoice for each resident in the room, floor, block or facility.', fields: { audience: f.audience('Who', { required: true, types: ['facility', 'block', 'floor', 'room', 'residents'] }), ...chargeFields, split: f.bool('Split the amount equally between them') },
      run(ctx, d) {
        const ids = audienceResidents(ctx, d.audience, d.facility_id); if (!ids.length) throw fieldError('audience', 'Nobody lives there right now');
        const each = d.split ? Math.floor(d.amount / ids.length) : d.amount; if (each < 1) throw fieldError('amount', 'The amount is too small to split');
        ids.forEach((id, i) => raiseCharge(ctx, id, { ...d, amount: d.split && i === 0 ? d.amount - each * (ids.length - 1) : each })); return { message: `Charged ${ids.length} residents` };
      },
    },
  },
});
resource('addons', {
  title: 'Recurring add-on', plural: 'Recurring add-ons', module: 'charges', label: 't.description', search: ['resident_id', 'description'], no: ['delete'], locked: (r) => r.status !== 'active',
  fields: { resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), head_id: f.ref('Charge head', 'charge_heads', { required: true, list: true }), amount: f.money('Amount per month', { required: true, min: 100, list: true }), description: f.text('Description', { required: true, list: true, help: 'For example parking or extra mattress' }), from_date: f.date('From', { required: true, list: true }), to_date: f.date('Until', { list: true }), status: f.select('Status', ['active', 'ended'], { form: false, list: true, filter: true }) },
  hooks: { before(ctx, d, prev) { const m = { ...prev, ...d }; if (m.to_date && m.to_date < m.from_date) throw fieldError('to_date', 'End date must be after the start date'); return prev ? {} : { status: 'active' }; } },
  actions: { end: { label: 'Remove add-on', confirm: true, when: (r) => r.status === 'active', run: (ctx, r) => { transition(ctx, 'addons', r, { status: 'ended' }, 'Removed'); } } },
});
