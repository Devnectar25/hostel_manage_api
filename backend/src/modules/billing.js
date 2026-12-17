// Billing engine. Every charge becomes an invoice and every movement posts to the resident's single ledger.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { f } from '../../../shared/fields.js';
import { resource } from '../core/registry.js';
import { db, tx } from '../core/db.js';
import { change, insert, load, transition } from '../core/engine.js';
import { needLimit, systemContext } from '../core/context.js';
import { getSettings } from '../core/settings.js';
import { notify, parentUsers, residentUsers, staffWith } from '../core/notify.js';
import { AppError, addDays, bad, clock, conflict, daysBetween, fieldError, fmtDate, notFound, nowIso, randomCode, rupees, safeEqual, sha, today } from '../core/util.js';

const PAY_MODES = ['upi', 'card', 'netbanking', 'wallet', 'cash', 'cheque', 'bank_transfer'];
export const OFFLINE = ['cash', 'cheque', { value: 'bank_transfer', label: 'Bank transfer' }];

/* ---------- lookups ---------- */
export const residentInfo = (id) => db.get(`SELECT r.id, r.vendor_id, r.facility_id, r.name, r.phone, r.email, r.guardian_phone, r.gender, r.status,
  COALESCE((SELECT ro.number||'-'||b.code FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=r.bed_id), 'No room') room FROM residents r WHERE r.id=?`, id);
export const balanceOf = (residentId) => db.val('SELECT COALESCE(SUM(debit-credit),0) FROM ledger WHERE resident_id=?', residentId);
export const advanceOf = (residentId) => db.val(`SELECT COALESCE(SUM(p.amount - COALESCE((SELECT SUM(amount) FROM allocations WHERE payment_id=p.id),0) - COALESCE(p.refunded,0)),0) FROM payments p WHERE p.resident_id=? AND p.status='success'`, residentId);
export function headByCode(ctx, code) {
  const h = db.get('SELECT * FROM charge_heads WHERE vendor_id=? AND code=?', ctx.vendorId, code);
  if (!h) throw bad(`Charge head “${code}” is missing. Add it under Charge heads.`);
  return h;
}
/** Public link to a receipt. The signature makes it impossible to guess. */
export const receiptSign = (id) => sha(`receipt:${id}`).slice(0, 32);
const receiptUrl = (id) => `${config.publicUrl}/api/receipts/${id}/${receiptSign(id)}`;
export function tell(ctx, residentId, event, data = {}, { parents = false, link, attachment, only, url } = {}) {
  const r = residentInfo(residentId);
  const users = only === 'parents' ? parentUsers(residentId) : [...residentUsers(residentId), ...(parents ? parentUsers(residentId) : [])];
  notify({ vendorId: ctx.vendorId, facilityId: r.facility_id, event, users, data: { name: r.name, room: r.room, phone: r.phone, ...data }, link, attachment, url });
}
export const tellStaff = (ctx, facilityId, module, action, level, event, data, link) => notify({ vendorId: ctx.vendorId, facilityId, event, users: staffWith(ctx.vendorId, facilityId, module, action, level), data, link });

/* ---------- numbering and ledger ---------- */
export function nextNumber(ctx, facilityId, kind) {
  const prefix = db.val('SELECT invoice_prefix FROM facilities WHERE id=?', facilityId); const [y, m] = today().split('-').map(Number);
  const fy = m >= 4 ? `${y % 100}${(y + 1) % 100}` : `${(y - 1) % 100}${y % 100}`; const key = `${facilityId}:${kind}:${fy}`;
  db.run('INSERT INTO sequences (key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value=sequences.value+1', key);
  return `${prefix}/${kind}/${fy}/${String(db.val('SELECT value FROM sequences WHERE key=?', key)).padStart(5, '0')}`;
}
export function post(ctx, residentId, facilityId, entry) {
  if (residentId) db.insert('ledger', { vendor_id: ctx.vendorId, facility_id: facilityId, resident_id: residentId, date: today(), debit: 0, credit: 0, at: nowIso(), ...entry });
}

/* ---------- invoices ---------- */
/** lines: [{ head: code | head_id, description, amount, qty?, rate? }] with amounts in paise before tax. */
export function createInvoice(ctx, { residentId = null, facilityId, lines, dueDate, customer, source = 'manual', sourceId = null, quiet = false, periodStart = null, periodEnd = null }) {
  const clean = lines.filter((l) => l.amount).map((l) => {
    const h = l.head_id ? db.get('SELECT * FROM charge_heads WHERE id=? AND vendor_id=?', l.head_id, ctx.vendorId) : headByCode(ctx, l.head);
    if (!h) throw bad('Unknown charge head');
    const amount = Math.round(l.amount);
    return { head_id: h.id, head: h.name, code: h.code, sac: h.sac, description: l.description || h.name, qty: l.qty ?? 1, rate: Math.round(l.rate ?? amount), amount, tax_percent: h.tax_percent || 0, tax: Math.round((amount * (h.tax_percent || 0)) / 100), ...(l.from ? { from: l.from, to: l.to } : {}) };
  });
  const subtotal = clean.reduce((s, l) => s + l.amount, 0); const tax = clean.reduce((s, l) => s + l.tax, 0); const total = subtotal + tax;
  if (!clean.length || total <= 0) return null;
  const due = dueDate ?? addDays(today(), getSettings(ctx.vendorId, facilityId, 'billing').due_days);
  const cgst = Math.floor(tax / 2);
  const inv = insert(ctx, 'invoices', {
    facility_id: facilityId, resident_id: residentId, customer_name: customer ?? null, number: nextNumber(ctx, facilityId, 'INV'), date: today(), due_date: due, lines: clean,
    subtotal, cgst, sgst: tax - cgst, total, paid: 0, status: 'unpaid', source, source_id: sourceId, period_start: periodStart, period_end: periodEnd, late_fee: 0,
  });
  post(ctx, residentId, facilityId, { kind: 'invoice', description: `${inv.number} – ${clean.map((l) => l.description).join(', ')}`.slice(0, 250), debit: total, ref_type: 'invoices', ref_id: inv.id });
  if (residentId) {
    useAdvance(ctx, residentId);
    if (!quiet) tell(ctx, residentId, 'invoice_raised', { number: inv.number, amount: rupees(total), due_date: fmtDate(due) }, { parents: true, link: '/pay' });
  }
  return load('invoices', inv.id);
}
function refreshInvoice(id) {
  const i = db.get('SELECT id, total, status, COALESCE(credited,0) credited, (SELECT COALESCE(SUM(amount),0) FROM allocations WHERE invoice_id=t.id) paid FROM invoices t WHERE id=?', id);
  if (i.status === 'cancelled') return;
  const due = i.total - i.credited - i.paid;
  db.update('invoices', id, { paid: i.paid, status: due <= 0 ? (i.paid || !i.credited ? 'paid' : 'credited') : i.paid ? 'partial' : 'unpaid', updated_at: nowIso() });
}
export const dueSql = 'GREATEST(t.total - COALESCE(t.credited,0) - COALESCE(t.paid,0), 0)';
const openInvoices = (residentId, only) => db.all(`SELECT t.id, ${dueSql} due FROM invoices t WHERE resident_id=? AND status IN ('unpaid','partial') ORDER BY due_date, id`, residentId).filter((i) => i.due > 0 && (!only?.length || only.includes(i.id)));
function allocate(paymentId, amount, invoices) {
  let left = amount;
  for (const i of invoices) {
    if (left <= 0) break;
    const a = Math.min(left, i.due);
    db.insert('allocations', { payment_id: paymentId, invoice_id: i.id, amount: a }); refreshInvoice(i.id); left -= a;
  }
  return left;
}
/** Adjusts unused advance payments against open invoices (FR-BIL-06). */
export function useAdvance(ctx, residentId) {
  for (const p of db.all(`SELECT id, amount - COALESCE(refunded,0) - COALESCE((SELECT SUM(amount) FROM allocations WHERE payment_id=t.id),0) free FROM payments t WHERE resident_id=? AND status='success' ORDER BY id`, residentId)) {
    if (p.free > 0) { const open = openInvoices(residentId); if (!open.length) return; allocate(p.id, p.free, open); }
  }
}
export function recordPayment(ctx, { residentId = null, facilityId, amount, mode, reference = null, date = today(), invoiceIds, invoiceId, customer = null, note = null, quiet = false }) {
  const p = insert(ctx, 'payments', { facility_id: facilityId, resident_id: residentId, customer_name: customer, number: nextNumber(ctx, facilityId, 'RCT'), date, amount, mode, reference, status: 'success', note, refunded: 0 });
  if (residentId) {
    post(ctx, residentId, facilityId, { kind: 'payment', date, description: `${p.number} – ${mode.replace('_', ' ')}${reference ? ` (${reference})` : ''}`, credit: amount, ref_type: 'payments', ref_id: p.id });
    const left = allocate(p.id, amount, openInvoices(residentId, invoiceIds));
    if (left > 0) useAdvance(ctx, residentId);
    if (!quiet) tell(ctx, residentId, 'payment_received', { amount: rupees(amount), number: p.number }, { parents: true, link: '/pay', url: receiptUrl(p.id) });
  } else if (invoiceId) allocate(p.id, amount, db.all(`SELECT t.id, ${dueSql} due FROM invoices t WHERE id=?`, invoiceId));
  return p;
}
/** Reduces what is owed. If the invoice was already paid, the excess becomes advance. */
export function applyCredit(ctx, { residentId, facilityId, invoiceId = null, amount, reason, refType = 'credit_notes', refId = null, kind = 'credit_note', number }) {
  if (amount <= 0) return;
  if (residentId) post(ctx, residentId, facilityId, { kind, description: `${number ? `${number} – ` : ''}${reason}`.slice(0, 250), credit: amount, ref_type: refType, ref_id: refId });
  let left = amount;
  const targets = invoiceId ? db.all('SELECT id, total-COALESCE(credited,0) room FROM invoices WHERE id=?', invoiceId) : openInvoices(residentId).map((i) => ({ id: i.id, room: i.due }));
  for (const t of targets) {
    if (left <= 0) break;
    const a = Math.min(left, t.room);
    if (a <= 0) continue;
    db.run('UPDATE invoices SET credited=COALESCE(credited,0)+? WHERE id=?', a, t.id);
    // Free any payment that now exceeds the invoice so it can be used elsewhere.
    const i = db.get('SELECT total-COALESCE(credited,0) net FROM invoices WHERE id=?', t.id);
    let over = db.val('SELECT COALESCE(SUM(amount),0) FROM allocations WHERE invoice_id=?', t.id) - i.net;
    for (const al of db.all('SELECT * FROM allocations WHERE invoice_id=? ORDER BY id DESC', t.id)) {
      if (over <= 0) break;
      const cut = Math.min(over, al.amount); over -= cut;
      if (cut === al.amount) db.run('DELETE FROM allocations WHERE id=?', al.id); else db.update('allocations', al.id, { amount: al.amount - cut });
    }
    refreshInvoice(t.id); left -= a;
  }
  // Credit beyond open invoices is kept as an advance so later invoices use it.
  if (left > 0 && residentId) insert(ctx, 'payments', { facility_id: facilityId, resident_id: residentId, number: nextNumber(ctx, facilityId, 'ADJ'), date: today(), amount: left, mode: 'adjustment', status: 'success', note: reason, refunded: 0 });
  if (residentId) useAdvance(ctx, residentId);
}
/** Creates an approved credit note immediately. For system-driven reductions such as waivers and pro-rata credits. */
export function creditNote(ctx, { residentId, facilityId, invoiceId, amount, reason }) {
  if (amount <= 0) return null;
  const cn = insert(ctx, 'credit_notes', { facility_id: facilityId, resident_id: residentId, invoice_id: invoiceId ?? null, number: nextNumber(ctx, facilityId, 'CN'), date: today(), amount, reason, status: 'approved', decided_by: ctx.user.id });
  applyCredit(ctx, { residentId, facilityId, invoiceId, amount, reason, refId: cn.id, number: cn.number });
  return cn;
}
/** Takes money out of the resident's unused advance. */
function drawAdvance(residentId, amount) {
  let left = amount;
  for (const p of db.all(`SELECT id, COALESCE(refunded,0) refunded, amount - COALESCE(refunded,0) - COALESCE((SELECT SUM(amount) FROM allocations WHERE payment_id=t.id),0) free FROM payments t WHERE resident_id=? AND status='success' ORDER BY id`, residentId)) {
    if (left <= 0) break;
    const a = Math.min(left, Math.max(p.free, 0)); if (a) { db.update('payments', p.id, { refunded: p.refunded + a }); left -= a; }
  }
}

/* ---------- payment gateway ---------- */
// Razorpay when its keys are set (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET); otherwise a local test checkout that moves no money.
export const gateway = { name: config.razorpay ? 'razorpay' : 'local-test', sign: (orderId, result) => sha(`gateway:${orderId}:${result}`) };
const ONLINE = PAY_MODES.slice(0, 4);
async function razorpay(method, path, body) {
  const { keyId, keySecret } = config.razorpay;
  let res;
  try {
    res = await fetch(`https://api.razorpay.com/v1${path}`, { method, headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  } catch { throw new AppError(502, 'The payment service is not responding. Try again in a minute.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { console.error('Razorpay', method, path, res.status, data.error?.description); throw new AppError(502, 'The payment service refused the request. Try again or ask the office.'); }
  return data;
}
export async function createOrder(ctx, { residentId, amount, invoiceIds }) {
  const r = residentInfo(residentId);
  if (!r || !ctx.residentIds.includes(r.id)) throw notFound('Resident not found');
  if (!Number.isInteger(amount) || amount < 100 || amount > 1e8) throw fieldError('amount', 'Enter an amount of at least ₹1');
  const own = invoiceIds?.length ? openInvoices(residentId, invoiceIds.map(Number)).map((i) => i.id) : null;
  let id = `ord_${crypto.randomUUID()}`;
  const vendor = db.get('SELECT name, brand_color FROM vendors WHERE id=?', ctx.vendorId);
  if (config.razorpay) {
    await settlePending(residentId); // a payment whose confirmation was lost is recorded before a new one starts
    const o = await razorpay('POST', '/orders', { amount, currency: 'INR', receipt: id.slice(0, 40), notes: { resident: r.name, resident_id: String(r.id), vendor_id: String(ctx.vendorId) } });
    id = o.id;
  }
  db.insert('gateway_orders', { id, vendor_id: ctx.vendorId, resident_id: residentId, user_id: ctx.user.id, amount, invoice_ids: own, status: 'created', at: nowIso() });
  return { id, amount, gateway: gateway.name, key: config.razorpay?.keyId ?? null, name: r.name, phone: r.phone ?? null, email: r.email ?? null, business: vendor?.name ?? 'Hostel', color: vendor?.brand_color ?? null };
}
/** Records a paid order once, whoever gets there first (the browser, or the check for lost confirmations). */
function recordOrder(ctx, o, { mode, reference }) {
  return tx(() => {
    if (!db.run("UPDATE gateway_orders SET status='paying' WHERE id=? AND status='created'", o.id).changes) return db.get('SELECT * FROM gateway_orders WHERE id=?', o.id);
    const r = residentInfo(o.resident_id);
    const p = recordPayment(ctx, { residentId: r.id, facilityId: r.facility_id, amount: Number(o.amount), mode, reference, invoiceIds: o.invoice_ids ? JSON.parse(o.invoice_ids) : undefined });
    db.run("UPDATE gateway_orders SET status='paid', payment_id=? WHERE id=?", p.id, o.id);
    return { status: 'paid', payment_id: p.id, number: p.number };
  });
}
/** recordOrder gives the new payment, or the order row when someone else recorded it first. */
const outcomeOf = (done) => (done.vendor_id === undefined ? done : done.status === 'paid' ? paidResult(done) : { status: 'pending' });
const paidResult = (o) => ({ status: 'paid', payment_id: o.payment_id, number: o.payment_id ? db.val('SELECT number FROM payments WHERE id=?', o.payment_id) : undefined });
/** Checks a Razorpay payment really belongs to this order and is complete, capturing it if it is only authorised. */
async function settledPayment(o, paymentId) {
  let pay = await razorpay('GET', `/payments/${encodeURIComponent(paymentId)}`);
  if (pay.order_id !== o.id || Number(pay.amount) !== Number(o.amount) || pay.currency !== 'INR') throw bad('This payment does not match the order');
  if (pay.status === 'authorized') pay = await razorpay('POST', `/payments/${encodeURIComponent(paymentId)}/capture`, { amount: Number(o.amount), currency: 'INR' });
  return pay.status === 'captured' ? pay : null;
}
const modeOf = (pay) => (ONLINE.includes(pay.method) ? pay.method : pay.method === 'emi' || pay.method === 'cardless_emi' ? 'card' : 'wallet');
export async function confirmOrder(ctx, orderId, body) {
  const o = db.get('SELECT * FROM gateway_orders WHERE id=?', orderId);
  if (!o || !ctx.residentIds.includes(o.resident_id)) throw notFound('Payment order not found');
  if (o.status === 'paid') return paidResult(o); // repeated callbacks are harmless
  if (!config.razorpay || !o.id.startsWith('order_')) {
    if (o.status !== 'created') throw conflict('This payment has already failed. Start again.');
    const { mode, outcome } = body;
    if (!ONLINE.includes(mode)) throw fieldError('mode', 'Choose a payment method');
    if (outcome !== 'success') { db.run("UPDATE gateway_orders SET status='failed' WHERE id=?", orderId); return { status: 'failed' }; }
    return outcomeOf(recordOrder(ctx, o, { mode, reference: `TEST-${randomCode(10)}` }));
  }
  // Razorpay: the checkout's signature proves the payment came from Razorpay for this order.
  const paymentId = String(body.razorpay_payment_id ?? ''); const signature = String(body.razorpay_signature ?? '');
  if (!paymentId || !signature) return { status: 'failed' }; // closed or failed: the order stays open, so a later success still counts
  const expected = crypto.createHmac('sha256', config.razorpay.keySecret).update(`${o.id}|${paymentId}`).digest('hex');
  if (!safeEqual(expected, signature)) throw bad('The payment could not be verified. If money was taken, it will be added automatically or refunded by the bank.');
  const pay = await settledPayment(o, paymentId);
  if (!pay) return { status: 'pending' };
  return outcomeOf(recordOrder(ctx, o, { mode: modeOf(pay), reference: pay.id }));
}
/** Finds Razorpay orders that were paid but never confirmed by the browser (closed app, lost network) and records them. */
export async function settlePending(residentId) {
  if (!config.razorpay) return 0;
  const since = new Date(clock.now() - 3 * 864e5).toISOString(); let n = 0;
  const open = db.all(`SELECT * FROM gateway_orders WHERE status='created' AND left(id, 6)='order_' AND at>=? ${residentId ? 'AND resident_id=?' : ''} ORDER BY at LIMIT 50`, since, ...(residentId ? [residentId] : []));
  for (const o of open) {
    try {
      const { items = [] } = await razorpay('GET', `/orders/${encodeURIComponent(o.id)}/payments`);
      const found = items.find((p) => p.status === 'captured') ?? items.find((p) => p.status === 'authorized');
      if (!found) continue;
      const pay = await settledPayment(o, found.id); if (!pay) continue;
      if (recordOrder(systemContext(o.vendor_id), o, { mode: modeOf(pay), reference: pay.id }).vendor_id === undefined) n++;
    } catch (e) { console.error('Could not check payment order', o.id, e.message); }
  }
  return n;
}

/* ---------- statement ---------- */
export function statement(residentId, from, to) {
  const rows = db.all(`SELECT l.*, (SELECT name FROM facilities WHERE id=l.facility_id) facility FROM ledger l WHERE resident_id=? ORDER BY date, id`, residentId);
  let bal = 0; let opening = 0; const out = [];
  for (const r of rows) {
    if (to && r.date > to) break;
    bal += r.debit - r.credit;
    if (from && r.date < from) opening = bal; else out.push({ ...r, balance: bal });
  }
  return { opening, rows: out, closing: bal, advance: advanceOf(residentId), deposit: db.val("SELECT COALESCE(SUM(amount),0) FROM deposits WHERE resident_id=? AND status='held'", residentId) };
}

/* ---------- resources ---------- */
resource('charge_heads', {
  title: 'Charge head', plural: 'Charge heads', scope: 'vendor', module: 'billing', label: 't.name', sort: 't.name', optionsWhere: "t.status='active'", unique: ['vendor_id, code'], duplicate: 'This code is already used',
  portal: { resident: { options: true }, parent: { options: true } },
  fields: {
    name: f.text('Name', { required: true, list: true }), code: f.text('Code', { required: true, create: true, max: 30, pattern: '^[a-z0-9_]+$', patternHint: 'can use small letters, numbers and _', list: true }),
    tax_percent: f.number('GST %', { default: 0, min: 0, max: 28, list: true }), sac: f.text('HSN/SAC code', { max: 10, pattern: '^\\d{4,8}$', patternHint: 'must be 4 to 8 digits', list: true }), status: f.select('Status', ['active', 'inactive'], { default: 'active', list: true, filter: true }),
  },
});

resource('invoices', {
  title: 'Invoice', plural: 'Invoices', module: 'billing', label: 't.number', search: ['resident_id', 'customer_name'], dateField: 'date', no: ['create', 'edit', 'delete'], unique: ['facility_id, number'],
  portal: { resident: { view: true }, parent: { view: true } },
  fields: {
    number: f.text('Invoice no.', { list: true }), resident_id: f.ref('Resident', 'residents', { list: true, filter: true }), customer_name: f.text('Customer'), date: f.date('Date', { list: true }), due_date: f.date('Due date', { list: true }),
    lines: f.json('Lines'), subtotal: f.money('Subtotal'), cgst: f.money('CGST'), sgst: f.money('SGST'), total: f.money('Total', { list: true }), credited: f.money('Credited'), paid: f.money('Paid', { list: true }),
    status: f.select('Status', ['unpaid', 'partial', 'paid', 'credited', 'cancelled'], { list: true, filter: true }), source: f.text('Source'), source_id: f.number('Source ID'),
    period_start: f.date('Period from'), period_end: f.date('Period to'), late_fee: f.bool('Late fee applied'), late_fee_for: f.number('Late fee for invoice'),
  },
  computed: { due: { label: 'Balance due', type: 'money', list: true, sql: dueSql } },
  actions: {
    credit: {
      label: 'Request credit note', perm: 'create', when: (r) => r.resident_id && r.status !== 'cancelled' && r.total - (r.credited ?? 0) > 0,
      fields: { amount: f.money('Amount', { required: true, min: 100 }), reason: f.textarea('Reason', { required: true, max: 250 }) },
      run(ctx, row, d) {
        const pending = db.val("SELECT COALESCE(SUM(amount),0) FROM credit_notes WHERE invoice_id=? AND status='pending'", row.id);
        if (d.amount > row.total - (row.credited ?? 0) - pending) throw fieldError('amount', 'This is more than the remaining invoice value');
        insert(ctx, 'credit_notes', { facility_id: row.facility_id, resident_id: row.resident_id, invoice_id: row.id, date: today(), status: 'pending', ...d });
        tellStaff(ctx, row.facility_id, 'billing', 'approve', 1, 'approval_needed', { message: `Credit note of ${rupees(d.amount)} on ${row.number}` }, '/r/credit_notes');
        return { message: 'Credit note sent for approval' };
      },
    },
    remind: { label: 'Send reminder', when: (r) => r.resident_id && r.due > 0, run(ctx, row) { tell(ctx, row.resident_id, 'payment_due', { amount: rupees(row.due), number: row.number, due_date: fmtDate(row.due_date) }, { parents: true, link: '/pay' }); return { message: 'Reminder sent' }; } },
  },
});

resource('payments', {
  title: 'Payment', plural: 'Payments', module: 'billing', label: 't.number', search: ['resident_id', 'reference', 'customer_name'], dateField: 'date', no: ['edit', 'delete'], unique: ['facility_id, number'],
  portal: { resident: { view: true, hide: ['note'] }, parent: { view: true, hide: ['note'] } },
  fields: {
    number: f.text('Receipt no.', { form: false, list: true }), resident_id: f.ref('Resident', 'residents', { required: true, serverOptional: true, list: true, filter: true }), customer_name: f.text('Customer', { form: false }),
    date: f.date('Payment date', { required: true, list: true }), amount: f.money('Amount', { required: true, min: 100, list: true }),
    mode: f.select('Mode', [...PAY_MODES, 'adjustment'], { required: true, list: true, filter: true }), reference: f.text('Reference / cheque no.', { list: true, help: 'Required for cheque and bank transfer' }), note: f.textarea('Note', { max: 500 }),
    status: f.select('Status', ['success', 'bounced'], { form: false, list: true, filter: true }), refunded: f.money('Refunded', { form: false }),
  },
  hooks: {
    before(ctx, d) {
      if (!['cash', 'cheque', 'bank_transfer'].includes(d.mode)) throw fieldError('mode', 'Record cash, cheque or bank transfer here. Online payments are recorded automatically.');
      if (d.mode !== 'cash' && !d.reference) throw fieldError('reference', 'Reference is required for this mode');
      if (d.date > today()) throw fieldError('date', 'Date cannot be in the future');
      if (d.reference && db.get("SELECT 1 x FROM payments WHERE vendor_id=? AND mode=? AND reference=? AND status='success'", ctx.vendorId, d.mode, d.reference)) throw fieldError('reference', 'This reference is already recorded');
      return { number: nextNumber(ctx, d.facility_id, 'RCT'), status: 'success', refunded: 0 };
    },
    created(ctx, p) {
      post(ctx, p.resident_id, p.facility_id, { kind: 'payment', date: p.date, description: `${p.number} – ${p.mode.replace('_', ' ')}${p.reference ? ` (${p.reference})` : ''}`, credit: p.amount, ref_type: 'payments', ref_id: p.id });
      useAdvance(ctx, p.resident_id);
      tell(ctx, p.resident_id, 'payment_received', { amount: rupees(p.amount), number: p.number }, { parents: true, link: '/pay', url: receiptUrl(p.id) });
    },
  },
  actions: {
    bounce: {
      label: 'Mark cheque bounced', tone: 'danger', confirm: true, when: (r) => r.mode === 'cheque' && r.status === 'success' && !r.refunded, fields: { reason: f.text('Reason', { required: true }) },
      run(ctx, p, d) {
        const hit = db.all('SELECT invoice_id FROM allocations WHERE payment_id=?', p.id);
        db.run('DELETE FROM allocations WHERE payment_id=?', p.id); hit.forEach((x) => refreshInvoice(x.invoice_id));
        transition(ctx, 'payments', p, { status: 'bounced' }, 'Cheque bounced', { note: d.reason });
        post(ctx, p.resident_id, p.facility_id, { kind: 'bounce', description: `${p.number} – cheque bounced: ${d.reason}`, debit: p.amount, ref_type: 'payments', ref_id: p.id });
        const fee = getSettings(ctx.vendorId, p.facility_id, 'billing').bounce_fee;
        if (fee) createInvoice(ctx, { residentId: p.resident_id, facilityId: p.facility_id, lines: [{ head: 'late_fee', description: `Cheque bounce fee (${p.reference})`, amount: fee }], source: 'bounce' });
        return { message: 'Payment reversed' };
      },
    },
  },
});

const decide = { pending: 'Pending approval' };
resource('credit_notes', {
  title: 'Credit note', plural: 'Credit notes', module: 'billing', label: "COALESCE(t.number,'CN request #'||t.id)", search: ['resident_id', 'reason'], dateField: 'date', no: ['create', 'edit', 'delete'], portal: { resident: { view: true }, parent: { view: true } },
  fields: { number: f.text('Number', { list: true }), resident_id: f.ref('Resident', 'residents', { list: true, filter: true }), invoice_id: f.ref('Invoice', 'invoices', { list: true }), date: f.date('Date', { list: true }), amount: f.money('Amount', { list: true }), reason: f.text('Reason', { list: true }), status: f.select('Status', [{ value: 'pending', label: decide.pending }, 'approved', 'rejected'], { list: true, filter: true }), decided_by: f.ref('Decided by', 'users', { foreign: true }) },
  actions: {
    approve: { label: 'Approve', tone: 'success', perm: 'approve', when: (r) => r.status === 'pending', run(ctx, r) {
      needLimit(ctx, r.amount); const left = db.val('SELECT total-COALESCE(credited,0) FROM invoices WHERE id=?', r.invoice_id);
      if (r.amount > left) throw conflict(`Only ${rupees(left)} of this invoice is left to credit. Reject this request and raise a new one.`);
      const number = nextNumber(ctx, r.facility_id, 'CN');
      transition(ctx, 'credit_notes', r, { status: 'approved', number, decided_by: ctx.user.id }, 'Approved');
      applyCredit(ctx, { residentId: r.resident_id, facilityId: r.facility_id, invoiceId: r.invoice_id, amount: r.amount, reason: r.reason, refId: r.id, number });
    } },
    reject: { label: 'Reject', tone: 'danger', perm: 'approve', when: (r) => r.status === 'pending', fields: { note: f.text('Reason', { required: true }) }, run: (ctx, r, d) => { transition(ctx, 'credit_notes', r, { status: 'rejected', decided_by: ctx.user.id }, 'Rejected', { note: d.note }); } },
  },
});

resource('refunds', {
  title: 'Refund', plural: 'Refunds', module: 'billing', label: "'Refund #'||t.id", search: ['resident_id', 'reason', 'reference'], no: ['edit', 'delete'], portal: { resident: { view: true }, parent: { view: true } },
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), amount: f.money('Amount', { required: true, min: 100, list: true }), reason: f.text('Reason', { required: true, list: true }),
    status: f.select('Status', [{ value: 'pending', label: decide.pending }, 'approved', 'rejected', 'paid'], { form: false, default: 'pending', list: true, filter: true }), kind: f.select('Type', ['advance', 'deposit'], { form: false, list: true }),
    mode: f.select('Paid by', PAY_MODES, { form: false, list: true }), reference: f.text('Reference', { form: false, list: true }), paid_on: f.date('Paid on', { form: false, list: true }),
  },
  hooks: {
    before(ctx, d) {
      const open = db.val("SELECT COALESCE(SUM(amount),0) FROM refunds WHERE resident_id=? AND status IN ('pending','approved')", d.resident_id); const max = Math.min(advanceOf(d.resident_id), -balanceOf(d.resident_id)) - open;
      if (d.amount > max) throw fieldError('amount', max > 0 ? `Only ${rupees(max)} of advance is available to refund` : 'This resident has no advance to refund');
      return { status: 'pending', kind: 'advance' };
    },
    created: (ctx, r) => tellStaff(ctx, r.facility_id, 'billing', 'approve', 1, 'approval_needed', { message: `Refund of ${rupees(r.amount)} for ${residentInfo(r.resident_id).name}` }, '/r/refunds'),
  },
  actions: {
    approve: { label: 'Approve', tone: 'success', perm: 'approve', when: (r) => r.status === 'pending', run(ctx, r) { needLimit(ctx, r.amount); transition(ctx, 'refunds', r, { status: 'approved' }, 'Approved'); tell(ctx, r.resident_id, 'refund_update', { amount: rupees(r.amount), status: 'approved' }, { link: '/pay' }); } },
    reject: { label: 'Reject', tone: 'danger', perm: 'approve', when: (r) => r.status === 'pending', fields: { note: f.text('Reason', { required: true }) }, run(ctx, r, d) { transition(ctx, 'refunds', r, { status: 'rejected' }, 'Rejected', { note: d.note }); tell(ctx, r.resident_id, 'refund_update', { amount: rupees(r.amount), status: 'rejected' }, { link: '/pay' }); } },
    pay: {
      label: 'Record payout', when: (r) => r.status === 'approved', fields: { mode: f.select('Paid by', ['upi', ...OFFLINE], { required: true }), reference: f.text('Reference', { required: true }), paid_on: f.date('Paid on', { required: true }) },
      run(ctx, r, d) {
        if (r.amount > -balanceOf(r.resident_id)) throw conflict('The resident no longer has this much credit. Reject this refund and raise a new one.');
        transition(ctx, 'refunds', r, { status: 'paid', ...d }, 'Refund paid', { note: d.reference });
        post(ctx, r.resident_id, r.facility_id, { kind: 'refund', date: d.paid_on, description: `Refund paid by ${d.mode.replace('_', ' ')} (${d.reference})`, debit: r.amount, ref_type: 'refunds', ref_id: r.id });
        drawAdvance(r.resident_id, r.amount);
        tell(ctx, r.resident_id, 'refund_update', { amount: rupees(r.amount), status: 'paid' }, { link: '/pay' });
      },
    },
  },
});

/** What a concession takes off one billing period, for approval limits. A percentage needs the resident's fees. */
function concessionValue(c) {
  if (c.kind === 'fixed') return c.amount;
  const a = db.get("SELECT fee_plan_id, items FROM allotments WHERE resident_id=? AND status='active'", c.resident_id) ?? db.get("SELECT fee_plan_id, NULL items FROM bookings WHERE resident_id=? AND status='reserved'", c.resident_id);
  if (!a) throw conflict('Check the resident in or book a bed first, so the value of this concession is known');
  const own = JSON.parse(a.items || '[]'); const items = own.length ? own : JSON.parse(db.val('SELECT items FROM fee_plans WHERE id=?', a.fee_plan_id));
  return Math.round((items.reduce((s, i) => s + i.amount, 0) * c.percent) / 100);
}
resource('concessions', {
  title: 'Concession', plural: 'Concessions', module: 'billing', label: 't.name', search: ['resident_id', 'reason'], locked: (r) => r.status !== 'pending',
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), name: f.select('Type', [{ value: 'sibling', label: 'Sibling' }, { value: 'early_payment', label: 'Early payment' }, { value: 'long_stay', label: 'Long stay' }, 'scholarship', 'other'], { required: true, list: true }),
    kind: f.select('Discount', [{ value: 'percent', label: 'Percentage' }, { value: 'fixed', label: 'Fixed amount per billing period' }], { required: true, default: 'percent', list: true }),
    percent: f.number('Percent', { min: 0.5, max: 100, required: true, when: { kind: 'percent' }, list: true }), amount: f.money('Amount', { min: 100, required: true, when: { kind: 'fixed' }, list: true }),
    from_date: f.date('From', { required: true, list: true }), to_date: f.date('Until', { list: true }), reason: f.text('Reason', { required: true }), status: f.select('Status', [{ value: 'pending', label: decide.pending }, 'approved', 'rejected', 'ended'], { form: false, list: true, filter: true }),
  },
  hooks: {
    before(ctx, d, prev) { const m = { ...prev, ...d }; if (m.to_date && m.to_date < m.from_date) throw fieldError('to_date', 'End date must be after the start date'); return prev ? {} : { status: 'pending' }; },
    created: (ctx, r) => tellStaff(ctx, r.facility_id, 'billing', 'approve', 1, 'approval_needed', { message: `Concession for ${residentInfo(r.resident_id).name}` }, '/r/concessions'),
  },
  actions: {
    approve: { label: 'Approve', tone: 'success', perm: 'approve', when: (r) => r.status === 'pending', run(ctx, r) { needLimit(ctx, concessionValue(r)); transition(ctx, 'concessions', r, { status: 'approved' }, 'Approved'); } },
    reject: { label: 'Reject', tone: 'danger', perm: 'approve', when: (r) => r.status === 'pending', fields: { note: f.text('Reason', { required: true }) }, run: (ctx, r, d) => { transition(ctx, 'concessions', r, { status: 'rejected' }, 'Rejected', { note: d.note }); } },
    end: { label: 'End now', confirm: true, when: (r) => r.status === 'approved', run: (ctx, r) => { transition(ctx, 'concessions', r, { status: 'ended', to_date: addDays(today(), -1) }, 'Ended'); } },
  },
});

resource('mandates', {
  title: 'AutoPay mandate', plural: 'AutoPay mandates', module: 'billing', label: "'AutoPay – '||t.vpa", search: ['resident_id'], no: ['create', 'edit', 'delete'],
  portal: { resident: { view: true, create: true, fields: ['vpa', 'max_amount'] } },
  fields: { resident_id: f.ref('Resident', 'residents', { list: true, filter: true }), vpa: f.text('UPI ID', { required: true, pattern: '^[\\w.-]{2,}@[A-Za-z]{2,}$', patternHint: 'must look like name@bank', list: true }), max_amount: f.money('Maximum per debit', { required: true, min: 10000, list: true }), status: f.select('Status', ['active', 'cancelled'], { form: false, list: true, filter: true }), last_debit: f.datetime('Last debit', { form: false, list: true }) },
  hooks: { before(ctx, d) { if (db.get("SELECT 1 x FROM mandates WHERE resident_id=? AND status='active'", d.resident_id)) throw conflict('AutoPay is already on. Cancel it first.'); return { status: 'active' }; } },
  actions: { cancel: { label: 'Cancel AutoPay', tone: 'danger', confirm: true, portals: ['resident'], when: (r) => r.status === 'active', run: (ctx, r) => { transition(ctx, 'mandates', r, { status: 'cancelled' }, 'Cancelled'); } } },
});

resource('deposits', {
  title: 'Deposit', plural: 'Deposits', module: 'fees', label: "'Deposit #'||t.id", search: ['resident_id'], no: ['create', 'edit', 'delete'],
  fields: { resident_id: f.ref('Resident', 'residents', { list: true, filter: true }), amount: f.money('Deposit', { list: true }), adjusted: f.money('Adjusted', { list: true }), refunded: f.money('Refundable', { list: true }), status: f.select('Status', ['held', 'settled'], { list: true, filter: true }), settled_on: f.date('Settled on', { list: true }) },
});

/* ---------- scheduled work ---------- */
export function runReminders(ctx, facilityId) {
  const days = getSettings(ctx.vendorId, facilityId, 'billing').reminder_days.map(Number);
  for (const i of db.all(`SELECT t.*, ${dueSql} due FROM invoices t WHERE facility_id=? AND resident_id IS NOT NULL AND status IN ('unpaid','partial') AND due_date BETWEEN ? AND ?`, facilityId, addDays(today(), -Math.max(0, ...days)), addDays(today(), -Math.min(0, ...days)))) {
    const off = daysBetween(i.due_date, today());
    if (i.due > 0 && days.includes(off) && db.run('INSERT INTO reminders_sent VALUES (?,?) ON CONFLICT DO NOTHING', i.id, off).changes) tell(ctx, i.resident_id, 'payment_due', { amount: rupees(i.due), number: i.number, due_date: fmtDate(i.due_date) }, { parents: true, link: '/pay' });
  }
}
export function runLateFees(ctx, facilityId) {
  const s = getSettings(ctx.vendorId, facilityId, 'billing');
  if (s.late_fee_type === 'none') return;
  for (const i of db.all(`SELECT t.*, ${dueSql} due FROM invoices t WHERE facility_id=? AND resident_id IS NOT NULL AND status IN ('unpaid','partial') AND COALESCE(late_fee,0)=0 AND source<>'late_fee' AND due_date<?`, facilityId, addDays(today(), -s.late_fee_grace))) {
    let fee = s.late_fee_type === 'fixed' ? s.late_fee_amount : Math.round((i.due * s.late_fee_percent) / 100);
    if (s.late_fee_cap) fee = Math.min(fee, s.late_fee_cap);
    db.update('invoices', i.id, { late_fee: 1 });
    if (fee > 0) createInvoice(ctx, { residentId: i.resident_id, facilityId, lines: [{ head: 'late_fee', description: `Late fee on ${i.number}`, amount: fee }], source: 'late_fee', sourceId: i.id });
  }
}
export function runAutoPay(ctx, facilityId) {
  for (const m of db.all("SELECT * FROM mandates WHERE facility_id=? AND status='active' AND (last_debit IS NULL OR last_debit<?)", facilityId, new Date(clock.now().getTime() - 20 * 36e5).toISOString())) {
    const ids = db.all("SELECT id FROM invoices WHERE resident_id=? AND status IN ('unpaid','partial') AND due_date<=?", m.resident_id, today()).map((i) => i.id);
    const due = openInvoices(m.resident_id, ids).filter(() => ids.length).reduce((s, i) => s + i.due, 0);
    if (!due || due > m.max_amount) continue;
    recordPayment(ctx, { residentId: m.resident_id, facilityId, amount: due, mode: 'upi', reference: `AUTOPAY-TEST-${randomCode(8)}`, invoiceIds: ids });
    change(ctx, 'mandates', m.id, { last_debit: nowIso() }, 'autopay debit');
  }
}
