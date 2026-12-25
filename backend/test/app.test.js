// End-to-end API tests on an in-memory database, through real HTTP requests.
process.env.DB_MEMORY = '1';
process.env.DATA_DIR = './data/test';
const { default: fs } = await import('node:fs'); const { default: os } = await import('node:os'); const { default: path } = await import('node:path');
const bridgeDir = process.env.BRIDGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
const { test, before, after } = await import('node:test');
const { default: assert } = await import('node:assert/strict');
const { app } = await import('../src/app.js');
const { db, tx } = await import('../src/core/db.js');
const { resources } = await import('../src/core/registry.js');
const { clock, today, addDays, addMonths, at, addMinutes, nowIso } = await import('../src/core/util.js');
const { seed, DEMO } = await import('../src/seed.js');
const { JOBS, runJob } = await import('../src/jobs.js');
const { totp } = await import('../src/core/auth.js');
const { phoneInput } = await import('../../shared/fields.js');
const { REPORTS } = await import('../src/modules/reports.js');
const { default: ExcelJS } = await import('exceljs');

let server; let base; let S; const U = {};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function client() {
  let cookie = ''; const self = {};
  const call = async (method, path, body, opts = {}) => { const r = await once(method, path, body, opts); if (r.status !== 401 || !self.signIn || self.busy) return r; self.busy = true; await self.signIn(); self.busy = false; return once(method, path, body, opts); };
  const once = async (method, path, body, opts = {}) => {
    const raw = body instanceof Buffer;
    const res = await fetch(`${base}/api${path}`, { method, headers: { cookie, 'x-requested-with': 'hostel-web', ...(opts.facility ? { 'x-facility': String(opts.facility) } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...opts.headers }, body: body ? (raw ? body : JSON.stringify(body)) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') ?? ''; const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, type };
  };
  const ok = (m) => async (path, body, opts) => { const r = await call(m, path, body, opts); assert.ok(r.status < 300, `${m} ${path} → ${r.status} ${JSON.stringify(r.data).slice(0, 400)}`); return r.data; };
  const fails = async (method, path, status, body, opts) => { const r = await call(method, path, body, opts); assert.equal(r.status, status, `${method} ${path} → ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`); return r.data; };
  return Object.assign(self, { call, get: ok('GET'), post: ok('POST'), patch: ok('PATCH'), put: ok('PUT'), del: ok('DELETE'), fails });
}
async function byPassword(email, password = DEMO.password) { const c = client(); c.signIn = () => c.post('/auth/login', { email, password }); c.busy = true; await c.signIn(); c.busy = false; return c; }
async function byOtp(phone) { const c = client(); c.signIn = async () => { const { dev_code } = await c.post('/auth/otp/request', { phone }); await c.post('/auth/otp/verify', { phone, code: dev_code }); }; c.busy = true; await c.signIn(); c.busy = false; return c; }
const phoneOf = (id) => db.val('SELECT phone FROM residents WHERE id=?', id);
const balance = (id) => db.val('SELECT COALESCE(SUM(debit-credit),0) FROM ledger WHERE resident_id=?', id);
const tomorrow = (t, n = 1) => at(addDays(today(), n), t).toISOString();
const bedsFree = (fid, type) => db.all("SELECT b.id FROM beds b JOIN rooms r ON r.id=b.room_id WHERE b.facility_id=? AND b.status='available' AND r.type=? ORDER BY b.id", fid, type).map((b) => b.id);
const plan = (fid, type) => db.val('SELECT id FROM fee_plans WHERE facility_id=? AND room_type=? ORDER BY id LIMIT 1', fid, type);
const upload = async (c, sensitive) => (await c.post(`/files?name=a.png${sensitive ? '&sensitive=1' : ''}`, PNG, { headers: { 'content-type': 'image/png' } })).id;
let serial = 500;
async function newResident(extra = {}, fid = S.boys) { serial++; return U.manager.post('/r/residents', { name: `Test Person ${serial}`, phone: `94${String(serial).padStart(8, '0')}`, gender: 'male', guardian_name: 'Guardian', guardian_phone: `95${String(serial).padStart(8, '0')}`, ...extra }, { facility: fid }); }
async function checkedIn(start = today(), type = 'double', extra) { const r = await newResident(extra); await U.manager.post('/r/allotments', { resident_id: r.id, bed_id: bedsFree(S.boys, type)[0], fee_plan_id: plan(S.boys, type), start_date: start }); return r; }
/** Ledger balance must always equal open invoice dues minus unused advance. */
function checkBooks() {
  for (const r of db.all('SELECT id, name FROM residents')) {
    const due = db.val("SELECT COALESCE(SUM(total-COALESCE(credited,0)-paid),0) FROM invoices WHERE resident_id=? AND status IN ('unpaid','partial')", r.id);
    const adv = db.val("SELECT COALESCE(SUM(amount-COALESCE(refunded,0)-COALESCE((SELECT SUM(amount) FROM allocations WHERE payment_id=p.id),0)),0) FROM payments p WHERE resident_id=? AND status='success'", r.id);
    assert.equal(balance(r.id), due - adv, `books do not match for ${r.name}`);
  }
  for (const i of db.all("SELECT i.id, i.total, COALESCE(i.credited,0) credited, i.paid, COALESCE((SELECT SUM(amount) FROM allocations WHERE invoice_id=i.id),0) alloc FROM invoices i")) { assert.equal(i.paid, i.alloc); assert.ok(i.paid + i.credited <= i.total, `invoice ${i.id} over-settled`); }
}

before(async () => {
  S = tx(() => seed({ small: true }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`;
  for (const k of ['platform', 'admin', 'manager', 'warden', 'accounts', 'maintenance', 'laundry', 'mess']) U[k] = await byPassword(DEMO[k]);
  U.gate = await byOtp(DEMO.gate); U.resident = await byOtp(phoneOf(S.first[0])); U.mate = await byOtp(phoneOf(S.first[1])); U.parent = await byOtp(db.val('SELECT guardian_phone FROM residents WHERE id=?', S.first[0])); U.other = await byPassword('owner@bluegate.test');
  const f = { facility: S.boys }; const block = await U.admin.post('/r/blocks', { name: 'Test Block' }, f); const floor = await U.admin.post('/r/floors', { block_id: block.id, name: 'First', level: 1 }, f); await U.admin.post('/r/rooms/bulk/generate', { floor_id: floor.id, from: 801, to: 815, type: 'double' });
});
after(() => { clock.set(null); server.close(); try { fs.rmSync(bridgeDir, { recursive: true, force: true }); } catch { /* Windows may still hold the stand-in for a moment */ } });

test('sign-in rules: wrong password, OTP limits, 2FA, sessions and CSRF header', async () => {
  await client().fails('POST', '/auth/login', 401, { email: DEMO.admin, password: 'nope' }); await client().fails('GET', '/me', 401);
  const c = client(); await c.post('/auth/otp/request', { phone: '9100000003' }); for (let i = 0; i < 5; i++) await c.fails('POST', '/auth/otp/verify', 400, { phone: '9100000003', code: '000000' }); await c.fails('POST', '/auth/otp/verify', 429, { phone: '9100000003', code: '000000' });
  assert.match((await c.fails('POST', '/auth/otp/request', 400, { phone: '9999999998' })).fields.phone, /No account uses this number/);
  for (let i = 0; i < 5; i++) await c.call('POST', '/auth/otp/request', { phone: '9999999999' }); await c.fails('POST', '/auth/otp/request', 429, { phone: '9999999999' });
  const m = await byPassword(DEMO.mess); const { secret } = await m.post('/me/2fa/setup', {}); await m.fails('POST', '/me/2fa', 400, { on: true, code: '123' }); await m.post('/me/2fa', { on: true, code: totp(secret) });
  const n = client(); const step = await n.post('/auth/login', { email: DEMO.mess, password: DEMO.password }); assert.ok(step.need_code); await n.fails('GET', '/me', 401); await n.post('/auth/2fa', { ticket: step.ticket, code: totp(secret) }); assert.equal((await n.get('/me')).role, 'Mess Staff'); await n.post('/me/2fa', { on: false, code: totp(secret) });
  const evil = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); assert.equal(evil.status, 403);
  clock.set(addMinutes(nowIso(), 61)); await n.fails('GET', '/me', 401); clock.set(null);
  const f = client(); const { dev_code } = await f.post('/auth/forgot', { email: DEMO.laundry }); await f.post('/auth/reset', { email: DEMO.laundry, code: dev_code, password: 'Changed123' }); U.laundry = await byPassword(DEMO.laundry, 'Changed123');
});

test('every role can open every list, export and report it is allowed to, without errors', async () => {
  for (const [name, c] of Object.entries(U)) {
    const { resources: meta } = await c.get('/meta'); assert.ok(Object.keys(meta).length, `${name} has no resources`);
    for (const [r, m] of Object.entries(meta)) {
      const l = await c.get(`/r/${r}?q=a&sort=-id`); assert.ok(Array.isArray(l.rows)); const full = await c.get(`/r/${r}`); if (full.rows[0]) { await c.get(`/r/${r}/${full.rows[0].id}`); await c.get(`/r/${r}/${full.rows[0].id}/activity`); }
      if (m.can.export) for (const f of ['xlsx', 'csv', 'pdf']) await c.get(`/r/${r}/export?format=${f}`); if (m.importable) await c.get(`/r/${r}/template`);
    }
    for (const r of Object.keys(resources)) if (!meta[r]) await c.fails('GET', `/r/${r}`, 403);
  }
  const list = await U.admin.get('/reports'); assert.equal(list.length, Object.keys(REPORTS).length);
  for (const r of list) { const d = await U.admin.get(`/reports/${r.key}?from=${addMonths(today(), -6)}&to=${today()}`); for (const row of d.rows) for (const col of d.columns) assert.ok(col.key in row, `${r.key}.${col.key}`); for (const f of ['xlsx', 'csv', 'pdf']) await U.admin.get(`/reports/${r.key}/export?format=${f}`); }
  assert.ok((await U.admin.get('/reports/tally')).toString().includes('<ENVELOPE>'));
  for (const c of [U.admin, U.manager, U.warden, U.accounts]) { await c.get('/analytics'); await c.get('/todo'); await c.get('/occupancy/map'); await c.get('/occupancy/summary'); }
  assert.equal((await U.warden.get('/analytics')).finance, undefined); await U.warden.fails('GET', '/reports/outstanding', 403);
});

test('vendors, facilities, floors and residents are isolated', async () => {
  const id = S.first[0]; await U.other.fails('GET', `/r/residents/${id}`, 404); await U.other.fails('PATCH', `/r/residents/${id}`, 404, { name: 'Hacked' }); await U.other.fails('GET', `/ledger/${id}`, 404); await U.other.fails('GET', '/me', 403, undefined, { facility: S.boys });
  assert.equal((await U.other.get('/r/residents')).total, 0); await U.other.fails('POST', '/r/charges', 400, { resident_id: id, head_id: 1, amount: 100, description: 'x' });
  assert.ok((await U.warden.get('/r/residents')).rows.every((r) => r.facility_id === S.boys)); await U.warden.fails('GET', '/r/residents', 403, undefined, { facility: S.girls });
  const mine = await U.resident.get('/r/invoices'); assert.ok(mine.rows.length && mine.rows.every((r) => r.resident_id === id)); await U.resident.fails('GET', `/ledger/${S.first[1]}`, 404); await U.mate.fails('GET', '/r/discipline/1', 404); await U.resident.fails('GET', '/r/users', 403);
  await U.resident.fails('POST', '/r/complaints', 403, { resident_id: S.first[1], title: 'Not mine', category: 'other', description: 'x' }); await U.maintenance.fails('GET', '/r/residents', 403);
  const floor = db.val('SELECT id FROM floors WHERE facility_id=? ORDER BY id LIMIT 1', S.girls); await U.admin.post('/r/users', { name: 'Floor Warden', email: 'floor@demo.test', phone: '9000000077', role_id: db.val("SELECT id FROM roles WHERE vendor_id=? AND name='Warden'", S.vendor), facility_ids: [S.boys, S.girls], floor_ids: [floor], password: DEMO.password });
  const fw = await byPassword('floor@demo.test'); assert.ok((await fw.get('/r/residents')).rows.every((r) => r.facility_id === S.girls));
});

test('roles: custom permissions, hierarchy and approval limits', async () => {
  const role = await U.admin.post('/r/roles', { name: 'Night Guard', level: 0, approval_limit: 0, permissions: { visitors: ['view'], nonsense: ['view'] } }); assert.deepEqual(role.permissions, { visitors: ['view'] });
  await U.manager.fails('POST', '/r/roles', 403, { name: 'Boss', level: 1, permissions: { visitors: ['view'] } }); const admin = db.val('SELECT id FROM roles WHERE vendor_id=? AND system=1', S.vendor); await U.manager.fails('POST', '/r/users', 403, { name: 'X Y', email: 'x@demo.test', phone: '9000000078', role_id: admin, password: DEMO.password });
  const u = await U.admin.post('/r/users', { name: 'Guard Two', email: 'guard2@demo.test', phone: '9000000079', role_id: role.id, facility_ids: [S.boys], password: DEMO.password }); assert.equal(u.password_hash, undefined); const g = await byPassword('guard2@demo.test'); await g.get('/r/visitors'); await g.fails('POST', '/r/visitors', 403, {}); await g.fails('GET', '/r/parcels', 403);
  const audit = await U.admin.get('/audit?entity=users'); assert.ok(audit.rows.length && !JSON.stringify(audit.rows).includes('password_hash'));
});

test('facility setup: generator, bed status, settings inheritance and copy', async () => {
  const f = { facility: S.boys }; const block = await U.admin.post('/r/blocks', { name: 'Z Block' }, f); const floor = await U.admin.post('/r/floors', { block_id: block.id, name: 'Ground', level: 0 }, f);
  await U.admin.post('/r/rooms/bulk/generate', { floor_id: floor.id, from: 901, to: 903, type: 'dormitory', beds: 5 }); assert.equal(db.val('SELECT COUNT(*) FROM beds WHERE room_id IN (SELECT id FROM rooms WHERE floor_id=?)', floor.id), 15); await U.admin.fails('POST', '/r/rooms/bulk/generate', 409, { floor_id: floor.id, from: 903, to: 905, type: 'double' }); assert.equal(db.val('SELECT COUNT(*) FROM rooms WHERE floor_id=?', floor.id), 3);
  const bed = db.val('SELECT id FROM beds WHERE room_id IN (SELECT id FROM rooms WHERE floor_id=?) LIMIT 1', floor.id); await U.admin.post(`/r/beds/${bed}/set_status`, { status: 'maintenance' }); await U.admin.fails('POST', `/r/beds/${bed}/set_status`, 400, { status: 'occupied' });
  await U.admin.put('/settings/billing?scope=vendor', { due_days: 9 }); assert.equal((await U.admin.get(`/settings?scope=${S.girls}`)).groups.billing.values.due_days, 9); await U.admin.put(`/settings/billing?scope=${S.girls}`, { due_days: 5 }); const g = (await U.admin.get(`/settings?scope=${S.girls}`)).groups.billing; assert.equal(g.values.due_days, 5); assert.ok(g.overridden);
  await U.admin.post(`/r/facilities/${S.boys}/copy_settings`, { from: S.girls }); assert.equal((await U.admin.get(`/settings?scope=${S.boys}`)).groups.billing.values.due_days, 5); await U.admin.del(`/settings/billing?scope=${S.girls}`); await U.manager.fails('PUT', '/settings/billing?scope=vendor', 403, { due_days: 1 });
  await U.admin.fails('POST', '/r/facilities', 400, { name: 'Bad', gstin: 'WRONG' });
});

test('resident validation, KYC documents and Excel import', async () => {
  const e = await U.manager.fails('POST', '/r/residents', 400, { name: 'A', phone: '123', gender: 'male', email: 'bad' }, { facility: S.boys }); assert.deepEqual(Object.keys(e.fields).sort(), ['email', 'name', 'phone']); await U.manager.fails('POST', '/r/residents', 400, { name: 'Dup Person', phone: phoneOf(S.first[0]), gender: 'male' }, { facility: S.boys });
  const doc = await upload(U.resident, true); await U.resident.patch(`/r/residents/${S.first[0]}`, { id_docs: [doc], name: 'Changed by me' }); const r = await U.warden.get(`/r/residents/${S.first[0]}`); assert.notEqual(r.name, 'Changed by me'); assert.deepEqual((await U.warden.get(`/files/${doc}`)).length, PNG.length); await U.mate.fails('GET', `/files/${doc}`, 403); await U.other.fails('GET', `/files/${doc}`, 404); await U.mess.fails('GET', `/files/${doc}`, 403); await U.warden.post(`/r/residents/${S.first[0]}/verify_kyc`, { result: 'verified' });
  await U.resident.fails('POST', '/files?name=x.png', 400, Buffer.from('<script>'), { headers: { 'content-type': 'image/png' } });
  const book = async (rows) => { const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('R'); ws.addRow(['Full name *', 'Mobile *', 'Gender *', 'Date of birth', 'Opening balance (₹, optional)']); rows.forEach((x) => ws.addRow(x)); return Buffer.from(await wb.xlsx.writeBuffer()); };
  const bad = await U.manager.post('/r/residents/import', await book([['Import One', '9700000001', 'Male', '2004-05-06', 1500], ['Import Two', '12', 'Male', null, null]]), { facility: S.boys }); assert.equal(bad.ok, false); assert.equal(bad.errors[0].row, 3); assert.equal(db.val("SELECT COUNT(*) FROM residents WHERE name='Import One'"), 0);
  const good = await U.manager.post('/r/residents/import', await book([['Import One', 9700000001, 'male', '2004-05-06', 1500], ['Import Two', '9700000002', 'Male', null, -700]]), { facility: S.boys }); assert.equal(good.count, 2); assert.equal(balance(db.val("SELECT id FROM residents WHERE name='Import One'")), 150000); assert.equal(balance(db.val("SELECT id FROM residents WHERE name='Import Two'")), -70000); checkBooks();
});

test('booking, check-in with pro-rata bill, recurring invoices, concession and add-on', async () => {
  clock.set(at('2027-03-11', '10:00').toISOString()); for (const k of ['admin', 'manager', 'warden', 'accounts']) U[k] = await byPassword(DEMO[k]);
  const r = await newResident(); const [bed] = bedsFree(S.boys, 'double'); const p = plan(S.boys, 'double'); await U.manager.fails('POST', '/r/bookings', 400, { resident_id: r.id, bed_id: bed, fee_plan_id: plan(S.boys, 'single'), check_in: '2027-03-11' });
  const b = await U.manager.post('/r/bookings', { resident_id: r.id, bed_id: bed, fee_plan_id: p, check_in: '2027-03-11', token: 200000, token_mode: 'cash' }); assert.equal(balance(r.id), -200000); const r2 = await newResident(); await U.manager.fails('POST', '/r/allotments', 400, { resident_id: r2.id, bed_id: bed, fee_plan_id: p, start_date: '2027-03-11' });
  await U.manager.post(`/r/bookings/${b.id}/check_in`, { start_date: '2027-03-11' });
  // 21 of 31 days: rent 8500 and mess 4000 (+5% GST), deposit 8500, admission 1000.
  const rent = Math.round(850000 * 21 / 31); const mess = Math.round(400000 * 21 / 31); const first = rent + mess + Math.round(mess * 0.05) + 850000 + 100000; assert.equal(balance(r.id), first - 200000); checkBooks();
  const c = await U.manager.post('/r/concessions', { resident_id: r.id, name: 'sibling', kind: 'percent', percent: 10, from_date: '2027-04-01', reason: 'Brother stays here' }); await U.manager.post(`/r/concessions/${c.id}/approve`); await U.manager.post('/r/addons', { resident_id: r.id, head_id: db.val("SELECT id FROM charge_heads WHERE vendor_id=? AND code='maintenance'", S.vendor), amount: 50000, description: 'Parking', from_date: '2027-04-01' });
  clock.set(at('2027-04-01', '02:00').toISOString()); const was = balance(r.id); assert.equal(await runJob('billing'), null); assert.equal(await runJob('billing'), null); const april = db.all("SELECT * FROM invoices WHERE resident_id=? AND source='recurring'", r.id); assert.equal(april.length, 1); assert.equal(april[0].total, 765000 + 360000 + 18000 + 50000); assert.equal(balance(r.id), was + april[0].total + db.val("SELECT COALESCE(SUM(total),0) FROM invoices WHERE resident_id=? AND source='late_fee'", r.id)); checkBooks();
  const stay = db.val("SELECT id FROM allotments WHERE resident_id=? AND status='active'", r.id); await U.warden.post(`/r/allotments/${stay}/checklist`, { items: [{ item: 'Bed', qty: 1, condition: 'good' }], key_no: 'K-12', card_no: 'C-9' }); assert.equal(db.val("SELECT COUNT(*) FROM issued_items WHERE resident_id=? AND status='issued'", r.id), 2);
  const me = await byOtp(r.phone); await me.post('/me/consent'); const { dev_code } = await me.post('/my/rules-otp', { stay_id: stay }); await me.fails('POST', `/r/allotments/${stay}/accept_rules`, 400, { code: '1' }); await me.post(`/r/allotments/${stay}/accept_rules`, { code: dev_code });
  // Notice, then check-out on 16 April with one damage charge.
  const n = await me.post(`/r/allotments/${stay}/give_notice`, { wanted_exit: '2027-04-10', reason: 'New job' }); assert.match(n.message, /01 May 2027/); clock.set(at('2027-04-16', '12:00').toISOString()); U.manager = await byPassword(DEMO.manager); const me2 = await byOtp(r.phone); const bal = balance(r.id);
  const q = `exit_date=2027-04-16&damages=${encodeURIComponent(JSON.stringify([{ amount: 30000, description: 'Broken chair' }]))}`; const view = await U.manager.get(`/stays/${stay}/settlement?${q}`); const unusedRent = Math.round(850000 * 14 / 30); const unusedMess = Math.round(400000 * 14 / 30); const net = (x) => x - Math.round(x * 0.1); const unusedTotal = net(unusedRent) + net(unusedMess) + Math.round(unusedMess * 0.05) - Math.round(Math.round(unusedMess * 0.1) * 0.05); assert.equal(view.unused, unusedTotal); assert.equal(view.net, bal + 30000 - view.unused - 850000);
  await U.manager.fails('POST', `/r/allotments/${stay}/checkout`, 400, { exit_date: '2027-04-16', reason: 'job_change' }); const out = await U.manager.post(`/r/allotments/${stay}/checkout`, { exit_date: '2027-04-16', reason: 'job_change', keys_returned: true, damages: [{ amount: 30000, description: 'Broken chair' }] }); assert.equal(out.settlement.net, view.net); assert.equal(balance(r.id), view.net); assert.equal(db.val('SELECT status FROM beds WHERE id=?', bed), 'available'); await me2.get(`/stays/${stay}/settlement.pdf`); checkBooks(); clock.set(null);
});

test('bed lists leave out hostels that are not for the resident, and residents who do not suit the chosen bed say why', async () => {
  const woman = await newResident({ gender: 'female' }); const man = await newResident(); const other = await newResident({ gender: 'other' }); const [boysBed] = bedsFree(S.boys, 'double'); const [girlsBed] = bedsFree(S.girls, 'triple');
  const beds = async (id, opts) => (await U.manager.get(`/options/beds?f_status=available&all=1${id ? `&resident=${id}` : ''}`, undefined, opts)).map((o) => o.value); const all = await beds(); assert.ok(all.includes(boysBed) && all.includes(girlsBed));
  const hers = await beds(woman.id); assert.ok(hers.includes(girlsBed) && !hers.includes(boysBed)); const his = await beds(man.id); assert.ok(his.includes(boysBed) && !his.includes(girlsBed)); assert.deepEqual(await beds(other.id), all);
  assert.equal(new Set(db.all(`SELECT facility_id FROM beds WHERE id IN (${hers.join(',')})`).map((b) => b.facility_id)).has(S.boys), false); assert.deepEqual(await beds(woman.id, { facility: S.boys }), []); assert.ok((await U.manager.get(`/options/beds?ids=${boysBed}&resident=${woman.id}`)).length === 1);
  const people = await U.manager.get(`/options/residents?q=Test%20Person&all=1&bed=${boysBed}`); const why = (r) => people.find((o) => o.value === r.id).why; assert.match(why(woman), /boys hostel/); assert.equal(why(man), undefined); assert.equal(why(other), undefined);
  const e = await U.manager.fails('POST', '/r/bookings', 400, { resident_id: woman.id, bed_id: boysBed, fee_plan_id: plan(S.boys, 'double'), check_in: today() }); assert.equal(e.fields.bed_id, 'This is a boys hostel');
});

test('fee plan lists hold only the plans that can be saved with the chosen bed', async () => {
  const all = await U.manager.get('/options/fee_plans?all=1'); let some = 0;
  for (const [fid, type] of [[S.boys, 'double'], [S.boys, 'triple'], [S.girls, 'triple'], [S.girls, 'double']]) {
    const [bed] = bedsFree(fid, type); if (!bed) continue; const got = (await U.manager.get(`/options/fee_plans?all=1&bed=${bed}`)).map((o) => o.value); some += got.length;
    assert.deepEqual(got.sort(), db.all("SELECT id FROM fee_plans WHERE facility_id=? AND room_type=? AND status='active'", fid, type).map((p) => p.id).sort()); assert.ok(got.length < all.length);
  }
  assert.ok(some > 1); const r = await newResident(); const [bed] = bedsFree(S.boys, 'double'); assert.equal((await U.manager.fails('POST', '/r/bookings', 400, { resident_id: r.id, bed_id: bed, fee_plan_id: plan(S.girls, 'double'), check_in: today() })).fields.fee_plan_id, 'This plan belongs to another facility');
  const meta = (await U.manager.get('/meta')).resources; for (const x of [meta.bookings.fields, meta.allotments.fields, meta.allotments.actions.transfer.fields]) assert.deepEqual([x.fee_plan_id.with, Boolean(x.fee_plan_id.first)], [{ bed: 'bed_id' }, true]);
});

test('refund flow: advance, approval limit, payout and no double refund', async () => {
  for (const k of ['admin', 'manager', 'warden', 'accounts']) U[k] = await byPassword(DEMO[k]);
  const r = await checkedIn(); const due = balance(r.id); await U.accounts.post('/r/payments', { resident_id: r.id, date: today(), amount: due + 300000, mode: 'cash' }); assert.equal(balance(r.id), -300000); await U.accounts.fails('POST', '/r/refunds', 400, { resident_id: r.id, amount: 400000, reason: 'Too much' });
  const f = await U.accounts.post('/r/refunds', { resident_id: r.id, amount: 300000, reason: 'Paid extra' }); await U.accounts.fails('POST', '/r/refunds', 400, { resident_id: r.id, amount: 100, reason: 'Again' }); await U.accounts.fails('POST', `/r/refunds/${f.id}/approve`, 403); await U.manager.post(`/r/refunds/${f.id}/approve`); await U.accounts.post(`/r/refunds/${f.id}/pay`, { mode: 'upi', reference: 'RF1', paid_on: today() }); assert.equal(balance(r.id), 0); await U.accounts.fails('POST', `/r/refunds/${f.id}/pay`, 409, { mode: 'upi', reference: 'RF1', paid_on: today() }); checkBooks();
});

test('payments: online, idempotent, partial, cheque bounce, credit note and PDFs', async () => {
  const r = await checkedIn(); const me = await byOtp(r.phone); const due = balance(r.id); const inv = (await me.get('/r/invoices')).rows[0]; const o = await me.post('/pay/order', { amount: 500000, invoice_ids: [inv.id] }); await U.resident.fails('POST', '/pay/confirm', 404, { order_id: o.id, mode: 'upi', outcome: 'success' }); await me.post('/pay/confirm', { order_id: o.id, mode: 'upi', outcome: 'success' }); await me.post('/pay/confirm', { order_id: o.id, mode: 'upi', outcome: 'success' }); assert.equal(balance(r.id), due - 500000); assert.equal((await me.get(`/r/invoices/${inv.id}`)).status, 'partial');
  const x = await me.post('/pay/order', { amount: 1000 }); assert.equal((await me.post('/pay/confirm', { order_id: x.id, mode: 'card', outcome: 'failed' })).status, 'failed'); await me.fails('POST', '/pay/order', 400, { amount: -5 }); const before = balance(r.id);
  await U.accounts.fails('POST', '/r/payments', 400, { resident_id: r.id, date: today(), amount: 1000, mode: 'cheque' }); await U.accounts.fails('POST', '/r/payments', 400, { resident_id: r.id, date: today(), amount: 1000, mode: 'upi' }); const ch = await U.accounts.post('/r/payments', { resident_id: r.id, date: today(), amount: before, mode: 'cheque', reference: 'CHQ1' }); assert.equal(balance(r.id), 0); await U.accounts.fails('POST', '/r/payments', 400, { resident_id: r.id, date: today(), amount: 1000, mode: 'cheque', reference: 'CHQ1' }); await U.accounts.post(`/r/payments/${ch.id}/bounce`, { reason: 'Insufficient funds' }); assert.equal(balance(r.id), before + 50000); checkBooks();
  await U.accounts.post(`/r/invoices/${inv.id}/credit`, { amount: 100000, reason: 'Goodwill' }); const cn = db.val('SELECT id FROM credit_notes WHERE invoice_id=?', inv.id); await U.accounts.post(`/r/credit_notes/${cn}/approve`); assert.equal(balance(r.id), before + 50000 - 100000); checkBooks();
  for (const p of [`/invoices/${inv.id}/pdf`, `/payments/${ch.id}/pdf`, `/ledger/${r.id}/pdf`]) assert.equal((await me.get(p)).subarray(0, 4).toString(), '%PDF'); await U.resident.fails('GET', `/invoices/${inv.id}/pdf`, 404);
  await me.post('/r/mandates', { vpa: 'test@okbank', max_amount: 5000000 }); clock.set(at(addDays(today(), 20), '09:30').toISOString()); await runJob('reminders'); await runJob('autopay'); assert.ok(db.val("SELECT COUNT(*) FROM payments WHERE resident_id=? AND reference LIKE 'AUTOPAY%'", r.id) === 1); checkBooks(); clock.set(null);
});

test('reminders and late fees run once per invoice', async () => {
  const r = await checkedIn(); const inv = db.get('SELECT * FROM invoices WHERE resident_id=?', r.id); const count = (e) => db.val("SELECT COUNT(*) FROM outbox WHERE event=? AND channel='sms' AND recipient=?", e, r.phone);
  clock.set(at(inv.due_date, '09:30').toISOString()); await runJob('reminders'); await runJob('reminders'); assert.equal(count('payment_due'), 1); clock.set(at(addDays(inv.due_date, 4), '02:00').toISOString()); await runJob('billing'); await runJob('billing'); assert.equal(db.val("SELECT COUNT(*) FROM invoices WHERE late_fee_for IS NULL AND source='late_fee' AND source_id=?", inv.id), 1); checkBooks(); clock.set(null);
});

test('transfer between facilities keeps one ledger and credits unused days', async () => {
  const start = addDays(today(), -3); const r = await checkedIn(start, 'double', { gender: 'other' }); const stay = db.val("SELECT id FROM allotments WHERE resident_id=? AND status='active'", r.id); const [to] = bedsFree(S.girls, 'triple');
  await U.manager.post(`/r/allotments/${stay}/transfer`, { bed_id: to, fee_plan_id: plan(S.girls, 'triple'), date: today(), reason: 'Closer to college' }); const now = db.get('SELECT * FROM residents WHERE id=?', r.id); assert.equal(now.facility_id, S.girls); assert.equal(now.bed_id, to); assert.ok(db.val("SELECT COUNT(DISTINCT facility_id) FROM ledger WHERE resident_id=?", r.id) === 2); checkBooks(); await U.manager.fails('POST', '/r/allotments', 400, { resident_id: r.id, bed_id: bedsFree(S.boys, 'double')[0], fee_plan_id: plan(S.boys, 'double'), start_date: today() });
});

test('fee revision applies on its date', async () => {
  const p = plan(S.girls, 'dormitory'); const items = [{ head_id: db.val("SELECT id FROM charge_heads WHERE vendor_id=? AND code='rent'", S.vendor), amount: 999900 }]; await U.manager.post('/r/fee_revisions', { fee_plan_id: p, effective_date: addDays(today(), 2), items, applies_to: 'all' }); await runJob('billing'); assert.notEqual(JSON.parse(db.val('SELECT items FROM fee_plans WHERE id=?', p))[0].amount, 999900); clock.set(at(addDays(today(), 2), '02:00').toISOString()); await runJob('billing'); assert.equal(JSON.parse(db.val('SELECT items FROM fee_plans WHERE id=?', p))[0].amount, 999900); clock.set(null);
});

test('complaints: auto-assign, work, rating, reopen, escalation, merge and charge', async () => {
  const c = await U.resident.post('/r/complaints', { title: 'Switch sparks', category: 'electrical', description: 'Near the door' }); assert.equal(c.status, 'assigned'); assert.ok((await U.maintenance.get('/r/complaints')).rows.some((x) => x.id === c.id)); await U.maintenance.post(`/r/complaints/${c.id}/start`, {}); await U.maintenance.fails('POST', `/r/complaints/${c.id}/resolve`, 400, {}); await U.maintenance.post(`/r/complaints/${c.id}/resolve`, { note: 'Replaced', photos: [await upload(U.maintenance)] }); await U.maintenance.fails('POST', `/r/complaints/${c.id}/rate`, 403, { rating: 5 }); await U.resident.post(`/r/complaints/${c.id}/rate`, { rating: 2 }); await U.resident.post(`/r/complaints/${c.id}/reopen`, { reason: 'Again' }); assert.equal((await U.resident.get(`/r/complaints/${c.id}`)).status, 'reopened'); assert.ok((await U.resident.get(`/r/complaints/${c.id}/activity`)).length >= 6);
  const d = await U.warden.post('/r/complaints', { title: 'Lift is stuck', category: 'other', location: 'common', area: 'A Block lift', description: 'Between floors' }); assert.equal(d.status, 'open'); await U.warden.fails('POST', `/r/complaints/${d.id}/merge`, 400, { into: d.id }); await U.warden.post(`/r/complaints/${d.id}/merge`, { into: c.id });
  clock.set(addMinutes(nowIso(), 60 * 30)); await runJob('escalations'); const e = db.get('SELECT * FROM complaints WHERE id=?', c.id); assert.equal(e.level, 1); assert.ok(e.breached); clock.set(null); const b = balance(S.first[0]); await U.warden.post(`/r/complaints/${c.id}/charge`, { amount: 20000, reason: 'Broken by resident' }); assert.equal(balance(S.first[0]), b + 20000);
});

test('leave: parent and warden approval, gate pass, late return and meal skips', async () => {
  const id = S.first[0]; const body = { type: 'home', from_at: tomorrow('09:00', 5), to_at: tomorrow('18:00', 7), destination: 'Home', reason: 'Festival', meal_optout: true }; await U.resident.fails('POST', '/r/leaves', 400, { ...body, to_at: body.from_at }); const l = await U.resident.post('/r/leaves', body); assert.equal(l.status, 'pending_parent'); await U.resident.fails('POST', '/r/leaves', 409, body); await U.warden.fails('POST', `/r/leaves/${l.id}/approve`, 409); await U.warden.fails('POST', `/r/leaves/${l.id}/parent_otp`, 400, { code: '111' });
  const otp = /share (\d{6})/.exec(db.val("SELECT body FROM outbox WHERE event='otp' AND body LIKE '%asked for leave%' ORDER BY id DESC LIMIT 1"))[1]; await U.warden.post(`/r/leaves/${l.id}/parent_otp`, { code: otp }); await U.warden.post(`/r/leaves/${l.id}/approve`); assert.ok(db.val('SELECT COUNT(*) FROM meal_skips WHERE resident_id=? AND from_leave=1', id) >= 8); const pass = (await U.resident.get(`/r/leaves/${l.id}`)).pass_code; assert.match(pass, /^LV-/); assert.ok(!JSON.stringify(await U.warden.get(`/r/leaves/${l.id}`)).includes(pass.slice(3)));
  await U.gate.fails('POST', `/r/leaves/${l.id}/mark_out`, 409); clock.set(tomorrow('09:10', 5)); const g = await byOtp(DEMO.gate); const s = await g.post('/gate/scan', { code: pass }); assert.equal(s.record.id, l.id); await g.post(`/r/leaves/${l.id}/mark_out`); clock.set(tomorrow('19:00', 7)); await runJob('leaves'); await runJob('leaves'); assert.ok(db.val("SELECT COUNT(*) FROM notifications WHERE event='late_return'") > 0); const g2 = await byOtp(DEMO.gate); const back = await g2.post(`/r/leaves/${l.id}/mark_in`); assert.match(back.message, /60 minutes late/); clock.set(null);
  const p = await U.resident.post('/r/leaves', { ...body, from_at: tomorrow('09:00', 12), to_at: tomorrow('09:00', 13), type: 'medical' }); await U.parent.post(`/r/leaves/${p.id}/parent_approve`); assert.equal(db.val('SELECT status FROM leaves WHERE id=?', p.id), 'pending_warden'); await U.resident.post(`/r/leaves/${p.id}/cancel`); await U.resident.fails('POST', '/r/leaves', 400, { ...body, type: 'local_outing', from_at: tomorrow('17:00', 20), to_at: tomorrow('23:30', 20) });
});

test('attendance: schedule, manual, QR, geofence, closing alerts, corrections and device', async () => {
  clock.set(at(today(), '21:31').toISOString()); await runJob('rollcalls'); await runJob('rollcalls'); const call = db.get("SELECT * FROM roll_calls WHERE facility_id=? AND date=? AND status='open'", S.boys, today()); assert.ok(call); const w = await byPassword(DEMO.warden); const me = await byOtp(phoneOf(S.first[0])); const mate = await byOtp(phoneOf(S.first[1]));
  const qr = (await me.get('/my/home')).qr; assert.equal((await w.post('/attendance/scan', { roll_call_id: call.id, code: qr })).status, 'present'); await w.fails('POST', '/attendance/scan', 400, { roll_call_id: call.id, code: qr.slice(0, -1) + (qr.endsWith('0') ? '1' : '0') }); await mate.fails('POST', '/attendance/check-in', 400, { lat: 13.5, lng: 77.6 }); await mate.fails('POST', '/attendance/check-in', 400, { lat: 12.9352, lng: 77.6245 }); await mate.post('/attendance/check-in', { lat: 12.9353, lng: 77.6246, selfie: await upload(mate) });
  const dev = await w.post('/r/devices', { name: 'Face 1', kind: 'face' }); const { secret } = await w.post(`/r/devices/${dev.id}/new_key`); await U.admin.put(`/settings/attendance?scope=${S.boys}`, { modes: ['manual', 'qr', 'app', 'device'] }).catch(async () => (await byPassword(DEMO.admin)).put(`/settings/attendance?scope=${S.boys}`, { modes: ['manual', 'qr', 'app', 'device'] })); const punch = await fetch(`${base}/api/integrations/attendance`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': secret }, body: JSON.stringify({ resident_id: S.first[2] }) }); assert.equal(punch.status, 200, await punch.text()); assert.equal((await fetch(`${base}/api/integrations/attendance`, { method: 'POST', headers: { 'x-api-key': 'no' } })).status, 401);
  const r = await w.post(`/r/roll_calls/${call.id}/close`); assert.match(r.message, /absent/); const absent = db.get("SELECT * FROM attendance WHERE roll_call_id=? AND status='absent'", call.id); await w.fails('POST', `/r/attendance/${absent.id}/correct`, 400, { status: 'present' }); await w.post(`/r/attendance/${absent.id}/correct`, { status: 'present', reason: 'Was in the library' }); assert.ok(db.val("SELECT COUNT(*) FROM audit_log WHERE entity='attendance' AND action='correction'")); const month = await w.get('/attendance/month'); assert.ok(month.rows.length); clock.set(null);
});

test('one device for roll calls and the gate: first scan marks present, later scans check out and in', async () => {
  const w = await byPassword(DEMO.warden); const id = S.first[2]; const day = addDays(today(), 1); const dev = await w.post('/r/devices', { name: 'Door', kind: 'face', purpose: 'both' }); const { secret } = await w.post(`/r/devices/${dev.id}/new_key`);
  const scan = async (time, n) => { clock.set(new Date(+at(day, time.slice(0, 5)) + Number(time.slice(6) || 0) * 1000).toISOString()); const r = await fetch(`${base}/api/integrations/attendance`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': secret }, body: JSON.stringify({ resident_id: id, scan: n }) }); const b = await r.json(); return b.status ?? `${r.status} ${b.error}`; };
  const me = await byOtp(phoneOf(id)); const seen = async () => { const s = await me.get('/my/scan'); return [s.scan?.result ?? null, s.inside]; }; const version = async () => (await me.get('/changes')).v; assert.equal((await seen())[1], true); const v0 = await version();
  const logs = () => db.all("SELECT direction FROM gate_logs WHERE resident_id=? AND method='device' ORDER BY id", id).map((x) => x.direction).join();
  assert.equal(await scan('10:00', 'a'), 'checked out'); assert.equal(await scan('10:00', 'a'), 'checked out'); assert.equal(await scan('10:05', 'a'), 'checked out'); assert.equal(logs(), 'out');
  assert.deepEqual(await seen(), ['checked out', false]); assert.notEqual(await version(), v0); // the resident sees the result, and open screens reload
  assert.equal(await scan('12:00', 'b'), 'checked in'); assert.equal(await scan('12:00:20', 'c'), 'already recorded'); assert.deepEqual(await seen(), ['already recorded', true]); assert.equal(await scan('18:00', 'd'), 'checked out'); assert.equal(logs(), 'out,in,out');
  clock.set(at(day, '21:31').toISOString()); await runJob('rollcalls'); const call = db.get("SELECT * FROM roll_calls WHERE facility_id=? AND date=? AND status='open'", S.boys, day); assert.ok(call); const st = () => db.get('SELECT status, mode FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, id);
  assert.equal(await scan('21:32', 'e'), 'present'); assert.deepEqual({ ...st() }, { status: 'present', mode: 'device' }); assert.equal(logs(), 'out,in,out,in'); assert.deepEqual(await seen(), ['present', true]); assert.equal((await me.get('/my/scan')).scan.call, call.name); assert.equal(await scan('21:32', 'f'), 'already recorded');
  assert.equal(await scan('21:40', 'g'), 'checked out'); assert.equal(st().status, 'present'); assert.match(await scan('23:30', 'h'), /checked in/); assert.match(await scan('23:35', 'i'), /^409 The gate is closed/); const no = (await me.get('/my/scan')).scan; assert.equal(no.result, 'error'); assert.match(no.message, /The gate is closed/);
  // The gate console lists the device and who scanned, newest first; a scan that marks and checks in is one line.
  const console1 = await U.gate.get('/gate/devices'); const card = console1.scans.map((x) => x.result); assert.deepEqual(console1.devices.filter((x) => x.id === dev.id), [{ id: dev.id, name: 'Door', facility: db.val('SELECT name FROM facilities WHERE id=?', S.boys), state: 'unknown' }]); assert.match(card[0], /^Not saved: The gate is closed/); assert.equal(card.length, 4); assert.ok(card.includes('Checked in')); assert.equal(console1.scans[0].name, db.val('SELECT name FROM residents WHERE id=?', id)); assert.ok(!JSON.stringify(console1).includes('api_key'));
  await U.mess.fails('GET', '/gate/devices', 403); await U.resident.fails('GET', '/gate/devices', 403); assert.ok(!(await U.other.get('/gate/devices')).devices.length); await U.warden.fails('GET', '/my/scan', 403); clock.set(null);
});

test('connect device: who may use it, address checks, state, scans and stopping, with a stand-in for the device program', { skip: process.platform !== 'win32' && 'needs Windows' }, async () => {
  const w = await byPassword(DEMO.warden); const id = S.first[2]; assert.deepEqual(await w.get('/device-bridge'), { available: false }); await w.fails('POST', '/device-bridge/connect', 400, {});
  // The stand-in is Node under the program's name, running app.js. It prints what bridge.exe prints and ends when its input closes.
  fs.copyFileSync(process.execPath, path.join(bridgeDir, 'bridge.exe')); fs.writeFileSync(path.join(bridgeDir, 'bridge.env'), `DEVICE_IP=192.168.50.1\r\nDEVICE_PASSWORD=77\r\nAPI_KEY=secret-key\r\nUSERS=2:${id},9:999999:X\r\n`);
  fs.writeFileSync(path.join(bridgeDir, 'app.js'), `const say = (t) => console.log('2026-01-05 21:30:00 ' + t);
    if (process.env.DATABASE_URL || process.env.DB_MEMORY) say('Check bridge.env: it was given the settings of the server');
    say('Connected to the device.'); say('Scan by device user 2 at 21:30:01: the app did not answer (Timeout). Trying again.'); say('Scan by device user 2 at 21:30:01: resident ${id} marked present.');
    say('Scan by device user 3 at 21:30:05: ignored, this user is not linked to a resident.'); say('Scan by device user 2 at 21:31:00: NOT RECORDED for resident ${id}: The gate is closed');
    process.stdin.resume().on('end', () => process.exit(0));`);
  const until = async (state) => { for (let i = 0; i < 100; i++) { const d = await w.get('/device-bridge'); if (d.state === state && (state === 'off' || d.events.length === 3)) return d; await new Promise((r) => { setTimeout(r, 100); }); } return assert.fail(`never ${state}`); };
  for (const c of [U.resident, U.mess, U.other]) { await c.fails('GET', '/device-bridge', 403); await c.fails('POST', '/device-bridge/connect', 403, {}); }
  for (const address of ['8.8.8.8', '192.168.1.999', 'localhost', '192.168.1.5\nAPI_URL=http://x', '127.0.0.1']) assert.ok((await w.fails('POST', '/device-bridge/connect', 400, { address })).fields.address);
  assert.equal((await w.post('/device-bridge/connect', { address: '192.168.050.007' })).address, '192.168.50.7'); const d = await until('connected');
  assert.deepEqual(d.events.map((e) => [e.user, e.result, e.tone]), [[2, 'Not recorded: The gate is closed', 'bad'], [3, 'Not linked to a resident', 'plain'], [2, 'Marked present', 'good']]);
  assert.equal(d.problem, null); assert.deepEqual(d.people.map((p) => [p.user, p.id]), [[2, id]]); assert.equal(d.events[0].name, d.people[0].name); assert.ok(!/secret-key|77/.test(JSON.stringify({ ...d, people: [], events: [] })));
  const env = fs.readFileSync(path.join(bridgeDir, 'bridge.env'), 'utf8'); assert.match(env, /^DEVICE_IP=192\.168\.50\.7\r?\nDEVICE_PASSWORD=77\r\nAPI_KEY=secret-key\r\nUSERS=/);
  // A resident sees whether the device is ready for them. Its record is recognised by the key.
  const rec = await w.post('/r/devices', { name: 'Lobby', kind: 'face', purpose: 'both' }); const { secret } = await w.post(`/r/devices/${rec.id}/new_key`); fs.writeFileSync(path.join(bridgeDir, 'bridge.env'), env.replace('secret-key', secret));
  const me = await byOtp(phoneOf(id)); const lobby = async (c) => (await c.get('/my/home')).checkin.devices.find((x) => x.id === rec.id); assert.deepEqual(await lobby(me), { id: rec.id, name: 'Lobby', state: 'ready' }); assert.equal((await lobby(U.resident)).state, 'not_linked');
  await w.post('/device-bridge/disconnect', {}); assert.equal((await lobby(me)).state, 'offline'); await w.post('/device-bridge/connect', {}); await until('connected'); assert.ok((await me.get('/my/home')).checkin.devices.filter((x) => x.id !== rec.id).every((x) => x.state === 'unknown'));
  await w.fails('POST', '/device-bridge/find', 400, {}); await w.post('/device-bridge/connect', {}); assert.equal((await w.post('/device-bridge/disconnect', {})).state, 'off'); const rows = db.all("SELECT * FROM audit_log WHERE entity='devices' AND action LIKE 'device %connected%' ORDER BY id").map((x) => x.action);
  assert.deepEqual(rows, ['device connected at a new address', 'device disconnected', 'device connected', 'device disconnected']);
  // After a restart: connects again only if nobody pressed Disconnect, and waits for the old program to end.
  const { resumeDevice } = await import('../src/bridge.js'); const keep = path.join(bridgeDir, 'keep-connected'); const real = fs.readFileSync(path.join(bridgeDir, 'app.js'), 'utf8'); assert.ok(!fs.existsSync(keep));
  resumeDevice(); assert.equal((await w.get('/device-bridge')).state, 'off'); await w.post('/device-bridge/connect', {}); assert.ok(fs.existsSync(keep)); await w.post('/device-bridge/disconnect', {}); assert.ok(!fs.existsSync(keep));
  const busy = `const f = require('fs'); if (!f.existsSync('second')) { f.writeFileSync('second', ''); console.log('The bridge is already running on this computer.'); } else {`; fs.writeFileSync(path.join(bridgeDir, 'app.js'), `${busy} ${real} }`); fs.writeFileSync(keep, '');
  resumeDevice(); assert.equal((await until('connected')).problem, null); await w.post('/device-bridge/disconnect', {}); fs.rmSync(path.join(bridgeDir, 'second')); fs.writeFileSync(keep, '');
  resumeDevice(); for (let i = 0; i < 100 && !fs.existsSync(path.join(bridgeDir, 'second')); i++) await new Promise((r) => { setTimeout(r, 50); }); await new Promise((r) => { setTimeout(r, 300); });
  assert.equal((await w.get('/device-bridge')).state, 'connecting'); assert.equal((await w.post('/device-bridge/disconnect', {})).state, 'off'); await new Promise((r) => { setTimeout(r, 3300); }); assert.equal((await w.get('/device-bridge')).state, 'off');
  // Finding the device: two computers answer on the port, and only one of them is the device.
  const { default: net } = await import('node:net'); const up = ['127.0.0.2', '127.0.0.3'].map((h) => net.createServer((s) => s.destroy())); const listen = (s, port, h) => new Promise((r) => { s.listen(port, h, r); });
  await listen(up[0], 0, '127.0.0.2'); const { port } = up[0].address(); await listen(up[1], port, '127.0.0.3'); process.env.BRIDGE_SEARCH = '127.0.0.2,127.0.0.3,127.0.0.4';
  fs.appendFileSync(path.join(bridgeDir, 'bridge.env'), `DEVICE_PORT=${port}\r\n`); fs.writeFileSync(path.join(bridgeDir, 'check.js'), "const ok = process.argv[2] === '127.0.0.3'; console.log(ok ? 'Device: Z903' : 'No device.'); process.exitCode = ok ? 0 : 4;");
  assert.deepEqual(await w.post('/device-bridge/find', {}), { found: [{ address: '127.0.0.3', model: 'Z903' }] }); await U.other.fails('POST', '/device-bridge/find', 403, {}); up.forEach((s) => s.close()); assert.deepEqual(await w.post('/device-bridge/find', {}), { found: [] });
  fs.writeFileSync(path.join(bridgeDir, 'app.js'), "console.log('The bridge is already running on this computer.');"); await w.post('/device-bridge/connect', {}); assert.match((await until('off')).problem, /already open in another window/);
});

test('faces at the device: registering, linking, cameras refused, deleting and leaving, with a stand-in for the device program', { skip: process.platform !== 'win32' && 'needs Windows' }, async () => {
  const w = await byPassword(DEMO.warden); const file = (n) => path.join(bridgeDir, n); const rec = await w.post('/r/devices', { name: 'Reception', kind: 'face', purpose: 'both' }); const { secret } = await w.post(`/r/devices/${rec.id}/new_key`); const [first, second] = [await newResident(), await newResident()]; for (const r of [first, second]) db.update('residents', r.id, { status: 'active' });
  fs.copyFileSync(process.execPath, file('bridge.exe')); fs.writeFileSync(file('bridge.env'), `DEVICE_IP=192.168.50.1\r\nAPI_KEY=${secret}\r\nUSERS=2:${S.first[2]}\r\n`); fs.writeFileSync(file('people.json'), JSON.stringify({ 1: 'fm', 2: 'f', 3: 'f' })); fs.writeFileSync(file('look'), 'no'); fs.writeFileSync(file('names.json'), JSON.stringify({ 1: 'Old name' })); const names = () => JSON.parse(fs.readFileSync(file('names.json'), 'utf8'));
  fs.writeFileSync(file('app.js'), `const fs = require('fs'); const say = (t) => console.log('2026-01-05 21:30:00 ' + t); let open = 0; const read = () => JSON.parse(fs.readFileSync('people.json')); const save = (p) => fs.writeFileSync('people.json', JSON.stringify(p));
    const list = () => say('Device users: ' + Object.entries(read()).map((p) => p.join(':')).join(',')); say('Connected to the device.'); list();
    const end = (t) => { say('Face ' + open + ': ' + t); open = 0; list(); }; setInterval(() => { if (open && fs.readFileSync('look', 'utf8') === 'yes') { save({ ...read(), [open]: 'f' }); end('registered.'); } }, 50);
    require('readline').createInterface({ input: process.stdin }).on('line', (l) => { fs.appendFileSync('asked', l + ';'); const [c, a, b] = l.split(' '); const p = read(); if (c === 'users') list(); if (c === 'name') { const f = 'names.json'; const n = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : {}; const had = n[a]; if (!had) fs.writeFileSync(f, JSON.stringify({ ...n, [a]: Buffer.from(b, 'base64').toString() })); say('Name ' + a + ': ' + (had ? 'kept.' : 'saved.')); }
      if (c === 'register') { open = +a || Math.max(+b, ...Object.keys(p)) + 1; say('Face ' + open + ': waiting for the person.'); } if (c === 'cancel') end('not registered, it was cancelled.');
      if (c === 'remove') { if ((p[a] || '').includes('m')) say('Face ' + a + ': not removed, they are a manager of the device.'); else { delete p[a]; save(p); say('Face ' + a + ': removed.'); } list(); } }).on('close', () => process.exit(0));`);
  const see = (r) => w.get(`/device-bridge/register/${r.id}`); const until = async (f, what) => { for (let i = 0; i < 100; i++) { const v = await f(); if (v) return v; await new Promise((r) => { setTimeout(r, 50); }); } return assert.fail(`never ${what}`); }; const stage = (r, s) => until(async () => { const d = await see(r); return d.stage === s && d; }, s);
  const users = () => /^USERS=(.*)$/m.exec(fs.readFileSync(file('bridge.env'), 'utf8'))[1].trim(); const people = () => JSON.parse(fs.readFileSync(file('people.json'), 'utf8')); const row = async (id) => (await w.get('/face/residents')).rows.find((x) => x.id === id); const go = (r, more) => ['/device-bridge/register', { resident_id: r.id, consent: true, ...more }];
  await w.fails('POST', ...[go(first)[0], 400, go(first)[1]]); await w.post('/device-bridge/connect', {}); await until(async () => (await see(first)).unlinked.length, 'listed'); assert.deepEqual((await see(first)).unlinked, [1, 3]);
  for (const c of [U.resident, U.mess, U.laundry]) await c.fails('POST', '/device-bridge/register', 403, go(first)[1]); await U.other.fails('POST', '/device-bridge/register', 404, go(first)[1]); assert.ok((await w.fails('POST', '/device-bridge/register', 400, { resident_id: first.id })).fields.consent);
  // Cancelled, then done: the resident gets a number above every number used before, and consent is recorded.
  await w.post(...go(first)); assert.equal((await stage(first, 'waiting')).user, 4); await w.fails('POST', '/device-bridge/register', 409, go(second)[1]); assert.equal((await see(second)).stage, null); await w.post(`/device-bridge/register/${first.id}/cancel`, {}); assert.match((await stage(first, 'failed')).message, /cancelled/); assert.equal(users(), `2:${S.first[2]}`); assert.equal((await row(first.id)).registered, false);
  fs.writeFileSync(file('look'), 'yes'); await w.post(...go(first)); assert.equal((await stage(first, 'done')).user, 4); assert.equal(users(), `2:${S.first[2]},4:${first.id}`); const p = db.get('SELECT * FROM face_profiles WHERE resident_id=?', first.id); assert.equal(p.status, 'device'); assert.ok(p.consent_at && p.consent_by); assert.equal(db.val('SELECT COUNT(*) FROM face_samples WHERE profile_id=?', p.id), 0);
  // The device gets the name of the person registered, and of others only when staff ask. A name it already has is kept.
  await until(async () => (await see(first)).name === 'saved', 'named'); assert.equal(names()[4], first.name); assert.deepEqual(Object.keys(names()), ['1', '4']); assert.match((await w.post(`/device-bridge/register/${S.first[2]}/name`, {})).message, /as user 2$/); assert.equal(names()[2], db.val('SELECT name FROM residents WHERE id=?', S.first[2])); await w.post(`/device-bridge/register/${S.first[2]}/name`, {}).then((x) => assert.match(x.message, /already has a name/)); await w.fails('POST', `/device-bridge/register/${second.id}/name`, 400, {}); await U.mess.fails('POST', `/device-bridge/register/${first.id}/name`, 403, {});
  const is = await row(first.id); assert.deepEqual([is.registered, is.at_device, is.device_user], [true, true, 4]); await w.fails('POST', '/device-bridge/register', 409, go(first)[1]); assert.match(fs.readFileSync(file('asked'), 'utf8'), /reload/);
  // A face that is already on the device is linked by its number, once.
  await w.fails('POST', '/device-bridge/register', 400, go(second, { user: 2 })[1]); await w.fails('POST', '/device-bridge/register', 400, go(second, { user: 9 })[1]); await w.post(...go(second, { user: 1 })); assert.equal((await see(second)).stage, 'done'); await until(async () => (await see(second)).name === 'kept', 'kept'); assert.equal(names()[1], 'Old name'); assert.ok(users().endsWith(`1:${second.id}`)); assert.deepEqual((await see(second)).unlinked, [3]);
  // Cameras are refused here, for registering and for checking in.
  await w.fails('POST', '/face/register', 400, { resident_id: first.id, consent: true, samples: [] }); const me = await byOtp(first.phone); await me.post('/me/consent'); const mine = await me.get('/face/me'); assert.deepEqual([mine.at_device, mine.on_device], [true, true]);
  // Deleting: the scans stop counting and the face leaves the device. A manager of the device keeps theirs, and staff are told.
  assert.match((await w.del(`/face/profile/${second.id}`, { reason: 'Asked for it' })).message, /one of its managers/); assert.equal(people()[1], 'fm'); assert.ok(!users().includes(`:${second.id}`)); assert.match((await me.del('/face/me')).message, /removed from the face device/); await until(() => !people()[4], 'removed'); assert.equal(users(), `2:${S.first[2]}`); await until(() => !fs.existsSync(file('faces-to-remove')), 'settled'); await w.fails('DELETE', `/face/profile/${first.id}`, 404, { reason: 'Again please' });
  // Left the hostel while the device was away: removed when it connects next, and the number is not used again before that.
  await w.post(...go(first)); const { user } = await stage(first, 'done'); await w.post('/device-bridge/disconnect', {}); db.update('residents', first.id, { status: 'exited' }); const { runRetention } = await import('../src/modules/residents.js'); const { systemContext } = await import('../src/core/context.js'); tx(() => runRetention(systemContext(S.vendor), S.boys, () => {}));
  assert.equal(users(), `2:${S.first[2]}`); assert.equal(fs.readFileSync(file('faces-to-remove'), 'utf8'), String(user)); assert.ok(people()[user]); await w.post('/device-bridge/connect', {}); await until(() => !people()[user], 'removed later'); await until(() => !fs.existsSync(file('faces-to-remove')), 'settled');
  assert.ok(!JSON.stringify(await see(second)).includes(secret)); await w.post('/device-bridge/disconnect', {}); fs.rmSync(file('bridge.env'));
});

test('emergency: SOS, escalation, responder details, checklist, broadcast', async () => {
  for (const k of ['admin', 'manager', 'warden', 'accounts']) U[k] = await byPassword(DEMO[k]);
  const e = await U.resident.post('/r/emergencies', { type: 'medical', details: 'Fever' }); const sos = db.get("SELECT * FROM outbox WHERE event='sos' ORDER BY id DESC LIMIT 1"); assert.equal(sos.priority, 1); assert.ok((await U.gate.get(`/r/emergencies/${e.id}`)).responder.phone); clock.set(addMinutes(nowIso(), 5)); await runJob('sos'); assert.equal(db.val('SELECT level FROM emergencies WHERE id=?', e.id), 1); await U.warden.post(`/r/emergencies/${e.id}/acknowledge`); await U.warden.post(`/r/emergencies/${e.id}/steps`, { done: ['Give first aid'] }); await U.warden.post(`/r/emergencies/${e.id}/note`, { text: 'Doctor called' }); await U.warden.post(`/r/emergencies/${e.id}/close`, { closure: 'Recovered' }); assert.equal((await U.warden.get(`/r/emergencies/${e.id}`)).responder, undefined); clock.set(null); assert.match((await U.warden.post('/r/emergencies/bulk/broadcast', { title: 'Fire drill', message: 'Assemble now' })).message, /Alert sent/);
});

test('inventory: stock balance, low stock, transfers and issued items', async () => {
  const s = db.get("SELECT * FROM stock_items WHERE facility_id=? AND name='Hand wash'", S.boys); await U.warden.fails('POST', `/r/stock_items/${s.id}/issue`, 400, { qty: 999, note: 'x' }); await U.warden.post(`/r/stock_items/${s.id}/issue`, { qty: 5, note: 'Housekeeping' }); assert.equal(db.val('SELECT balance FROM stock_items WHERE id=?', s.id), 13); assert.ok(db.val("SELECT COUNT(*) FROM notifications WHERE event='low_stock'")); const a = db.get('SELECT * FROM assets WHERE facility_id=?', S.boys); await U.manager.post(`/r/assets/${a.id}/move`, { facility: S.girls }); assert.equal(db.val('SELECT facility_id FROM assets WHERE id=?', a.id), S.girls); const i = await U.warden.post('/r/issued_items', { resident_id: S.first[0], item: 'Bed sheet' }); const b = balance(S.first[0]); await U.warden.post(`/r/issued_items/${i.id}/lost`, { amount: 30000 }); assert.equal(balance(S.first[0]), b + 30000);
});

test('amenities: capacity, limits, charge, cancel refund, no-show block and closure', async () => {
  const a = await U.manager.post('/r/amenities', { name: 'Court', capacity: 1, slot_minutes: 60, open: '06:00', close: '22:00', daily_limit: 1, weekly_limit: 7, price: 10000, cancel_hours: 2 }, { facility: S.boys }); const date = addDays(today(), 2); const b = balance(S.first[0]); const x = await U.resident.post('/r/amenity_bookings', { amenity_id: a.id, date, slot: '10:00' }); assert.equal(balance(S.first[0]), b + 11800); await U.mate.fails('POST', '/r/amenity_bookings', 409, { amenity_id: a.id, date, slot: '10:00' }); await U.resident.fails('POST', '/r/amenity_bookings', 409, { amenity_id: a.id, date, slot: '11:00' }); await U.resident.fails('POST', '/r/amenity_bookings', 400, { amenity_id: a.id, date: addDays(date, 1), slot: '10:30' }); await U.resident.post(`/r/amenity_bookings/${x.id}/cancel`); assert.equal(balance(S.first[0]), b);
  const y = await U.resident.post('/r/amenity_bookings', { amenity_id: a.id, date, slot: '12:00' }); assert.match((await U.manager.post(`/r/amenities/${a.id}/close_down`, { reason: 'Floor repair' })).message, /1 bookings/); assert.equal(db.val('SELECT status FROM amenity_bookings WHERE id=?', y.id), 'cancelled'); await U.manager.post(`/r/amenities/${a.id}/reopen`); checkBooks();
  for (let n = 3; n < 6; n++) { const z = await U.mate.post('/r/amenity_bookings', { amenity_id: a.id, date: addDays(today(), n), slot: '08:00' }); db.run('UPDATE amenity_bookings SET date=? WHERE id=?', addDays(today(), -n), z.id); await U.warden.post(`/r/amenity_bookings/${z.id}/no_show`); } await U.mate.fails('POST', '/r/amenity_bookings', 409, { amenity_id: a.id, date: addDays(today(), 8), slot: '08:00' });
});

test('parcels: code check, attempts, roommate and automatic return', async () => {
  const p = await U.gate.post('/r/parcels', { resident_id: S.first[0], courier: 'DTDC' }); assert.equal(p.code, undefined); assert.equal(p.pass_code, undefined); const code = (await U.resident.get(`/r/parcels/${p.id}`)).pass_code; for (let i = 0; i < 5; i++) await U.gate.fails('POST', `/r/parcels/${p.id}/handover`, 400, { code: '000000' }); const fresh = (await U.resident.get(`/r/parcels/${p.id}`)).pass_code; assert.notEqual(fresh, code); await U.gate.fails('POST', `/r/parcels/${p.id}/handover`, 400, { code, by: 'self' }); await U.gate.fails('POST', `/r/parcels/${p.id}/handover`, 400, { code: fresh, by: 'roommate' }); await U.resident.post(`/r/parcels/${p.id}/authorise`, { phone: phoneOf(S.first[1]) }); await U.gate.post(`/r/parcels/${p.id}/handover`, { code: fresh, by: 'roommate' }); const q = await U.gate.post('/r/parcels', { resident_id: S.first[1], courier: 'FedEx' }); clock.set(addMinutes(nowIso(), 3 * 1440)); await runJob('parcels'); assert.ok(db.val("SELECT COUNT(*) FROM notifications WHERE event='parcel_reminder'")); clock.set(addMinutes(nowIso(), 11 * 1440)); await runJob('parcels'); assert.equal(db.val('SELECT status FROM parcels WHERE id=?', q.id), 'returned'); clock.set(null);
});

test('visitors: pre-registration, walk-in approval, rules, blacklist, overstay and offline sync', async () => {
  clock.set(at(today(), '10:00').toISOString()); const gate = await byOtp(DEMO.gate); const me = await byOtp(phoneOf(S.first[0])); const v = await me.post('/r/visitors', { name: 'Asha', phone: '9822222222', relation: 'Friend', gender: 'female', visit_date: today(), from_time: '10:00', to_time: '12:00' }); const { pass_code } = await me.get(`/r/visitors/${v.id}`); const s = await gate.post('/gate/scan', { code: pass_code }); await gate.post(`/r/visitors/${s.id}/check_in`); await me.fails('POST', '/r/visitors', 400, { name: 'Late', phone: '9822222223', relation: 'Friend', gender: 'male', visit_date: today(), from_time: '21:00', to_time: '23:00' });
  const walk = { resident_id: S.first[0], name: 'Walk In', phone: '9833333333', relation: 'Friend', gender: 'male' }; await gate.fails('POST', '/r/visitors', 400, walk); const photo = await upload(gate); const w = await gate.post('/r/visitors', { ...walk, photo, id_type: 'Aadhaar', id_number: '1234' }); assert.equal(w.status, 'waiting'); await gate.fails('POST', `/r/visitors/${w.id}/check_in`, 409); await me.post(`/r/visitors/${w.id}/allow`); await gate.post(`/r/visitors/${w.id}/check_in`); clock.set(at(today(), '14:00').toISOString()); await runJob('visitors'); assert.equal(db.val('SELECT overstay FROM visitors WHERE id=?', w.id), 1); await U.warden.post('/r/visitor_blacklist', { name: 'Bad', phone: '9844444440', reason: 'Trouble' }, { facility: S.boys }); await gate.fails('POST', '/r/visitors', 409, { ...walk, phone: '9844444440', photo, id_type: 'Aadhaar', id_number: '1' });
  const items = [{ id: 'a1', at: at(today(), '13:00').toISOString(), op: 'action', resource: 'visitors', record: v.id, action: 'check_out', data: {} }, { id: 'a2', at: at(today(), '13:05').toISOString(), op: 'create', resource: 'parcels', data: { resident_id: S.first[0], courier: 'Offline' } }, { id: 'a3', at: nowIso(), op: 'create', resource: 'users', data: {} }]; const r = await gate.post('/gate/sync', { items }); assert.deepEqual(r.results.map((x) => x.ok), [true, true, false]); assert.equal(db.val('SELECT out_at FROM visitors WHERE id=?', v.id).slice(0, 16), items[0].at.slice(0, 16)); await gate.post('/gate/sync', { items }); assert.equal(db.val("SELECT COUNT(*) FROM parcels WHERE courier='Offline'"), 1);
  const svc = await gate.post('/r/visitors', { kind: 'service', name: 'Plumber', phone: '9855555555', purpose: 'Repair', host_id: db.val('SELECT id FROM users WHERE email=?', DEMO.warden) });
  // Every visitor gets a pass: check-in returns it, it prints as a PDF, and scanning it at the gate leads to check-out.
  assert.match((await gate.get(`/r/visitors/${svc.id}`)).pass_code, /^VS-[A-Z0-9]{10}$/); const ci = await gate.post(`/r/visitors/${svc.id}/check_in`); assert.match(ci.pass, /^VS-/);
  const pdf = await gate.call('GET', `/visitors/${svc.id}/pass.pdf`); assert.equal(pdf.status, 200); assert.ok(pdf.type.includes('pdf')); assert.equal(pdf.data.subarray(0, 4).toString(), '%PDF');
  const wpdf = await gate.call('GET', `/visitors/${w.id}/pass.pdf`); assert.equal(wpdf.status, 200); // with the visitor's photo
  assert.equal((await gate.post('/gate/scan', { code: ci.pass })).id, svc.id); await gate.post(`/r/visitors/${svc.id}/check_out`);
  assert.equal((await me.get(`/r/visitors/${w.id}`)).pass_code, undefined); // residents see codes only for visitors they invited
  await U.other.fails('GET', `/visitors/${svc.id}/pass.pdf`, 404); clock.set(null);
});

test('guest house: booking, clash, bill to ledger, direct payment and late cancellation', async () => {
  const room = db.val('SELECT id FROM guest_rooms WHERE facility_id=? ORDER BY id LIMIT 1', S.boys); const g = { guest_room_id: room, from_date: today(), to_date: addDays(today(), 2), guests: [{ name: 'Uncle', id_type: 'PAN', id_number: 'X1' }] }; await U.resident.fails('POST', '/r/guest_bookings', 400, { ...g, guests: [1, 2, 3].map((n) => ({ name: `G${n}`, id_type: 'PAN', id_number: 'X' })) }); const b = await U.resident.post('/r/guest_bookings', g); await U.parent.fails('POST', '/r/guest_bookings', 409, g); await U.warden.post(`/r/guest_bookings/${b.id}/confirm`); await U.warden.fails('POST', `/r/guest_bookings/${b.id}/check_in`, 400, {}); await U.warden.post(`/r/guest_bookings/${b.id}/check_in`, { id_proofs: [await upload(U.warden)] }); const bal = balance(S.first[0]); await U.warden.post(`/r/guest_bookings/${b.id}/check_out`, {}); assert.equal(balance(S.first[0]), bal + Math.round(120000 * 1.12));
  const d = await U.parent.post('/r/guest_bookings', { ...g, from_date: addDays(today(), 5), to_date: addDays(today(), 6), pay_mode: 'direct' }); await U.warden.post(`/r/guest_bookings/${d.id}/confirm`); clock.set(at(addDays(today(), 5), '13:00').toISOString()); const w = await byPassword(DEMO.warden); await w.post(`/r/guest_bookings/${d.id}/check_in`, { id_proofs: [await upload(w)] }); await w.fails('POST', `/r/guest_bookings/${d.id}/check_out`, 400, {}); await w.post(`/r/guest_bookings/${d.id}/check_out`, { mode: 'cash' }); clock.set(null); assert.equal(db.val("SELECT status FROM invoices WHERE source='guesthouse' AND source_id=? AND resident_id IS NULL", d.id), 'paid');
  const c = await U.resident.post('/r/guest_bookings', { ...g, from_date: today(), to_date: addDays(today(), 1) }); await U.warden.post(`/r/guest_bookings/${c.id}/confirm`); assert.match((await U.resident.post(`/r/guest_bookings/${c.id}/cancel`)).message, /late cancellation/); checkBooks();
});

test('discipline: explanation, approval levels, fine, history and privacy', async () => {
  const c = await U.warden.post('/r/discipline', { resident_id: S.first[0], others: [S.first[1]], incident_date: today(), category: 'damage', description: 'Broke a window' }); assert.equal(db.val("SELECT COUNT(*) FROM discipline WHERE description='Broke a window'"), 2); await U.resident.post(`/r/discipline/${c.id}/explain`, { text: 'It was an accident, sorry.' }); const bal = balance(S.first[0]); await U.warden.fails('POST', `/r/discipline/${c.id}/decide`, 400, { action: 'fine', remarks: 'x' }); assert.match((await U.warden.post(`/r/discipline/${c.id}/decide`, { action: 'fine', amount: 70000, remarks: 'Pay for repair' })).message, /approval/); await U.warden.fails('POST', `/r/discipline/${c.id}/approve`, 409); await U.manager.post(`/r/discipline/${c.id}/approve`); assert.equal(balance(S.first[0]), bal + 70000); const d = await U.warden.post('/r/discipline', { resident_id: S.first[0], incident_date: today(), category: 'noise', description: 'Again' }); assert.equal((await U.warden.get(`/r/discipline/${d.id}`)).suggested, 'community_service'); assert.equal((await U.resident.get(`/r/discipline/${d.id}`)).suggested, undefined); await U.accounts.fails('GET', '/r/discipline', 403); await U.parent.fails('GET', '/r/discipline', 403); await U.manager.post(`/r/discipline/${d.id}/decide`, { action: 'eviction', remarks: 'Serious' }); await U.manager.fails('POST', `/r/discipline/${d.id}/approve`, 409); assert.equal((await U.admin.get(`/r/discipline/${d.id}`)).status, 'pending_approval');
});

test('fines: standard amount, override reason, one appeal, waiver limit', async () => {
  const t = db.val("SELECT id FROM fine_types WHERE facility_id=? AND code='late_return'", S.boys); await U.warden.fails('POST', '/r/fines', 400, { resident_id: S.first[0], type_id: t, amount: 100000, reason: 'Late' }); const f = await U.warden.post('/r/fines', { resident_id: S.first[0], type_id: t, amount: 100000, override_reason: 'Third time', reason: 'Late' }); const b = balance(S.first[0]); await U.resident.post(`/r/fines/${f.id}/appeal`, { text: 'The bus broke down that day' }); await U.resident.fails('POST', `/r/fines/${f.id}/appeal`, 409, { text: 'The bus broke down that day' }); await U.warden.fails('POST', `/r/fines/${f.id}/waive`, 403, { new_amount: 0, reason: 'ok' }); await U.warden.post(`/r/fines/${f.id}/waive`, { new_amount: 60000, reason: 'First offence' }); assert.equal(balance(S.first[0]), b - 40000); await U.manager.post(`/r/fines/${f.id}/waive`, { new_amount: 0, reason: 'Forgiven' }); assert.equal(balance(S.first[0]), b - 100000); checkBooks();
});

test('laundry: pay per use, plan overage and problem report', async () => {
  const rates = db.all('SELECT * FROM laundry_rates WHERE facility_id=? ORDER BY id', S.boys); const b = balance(S.first[0]); const o = await U.resident.post('/r/laundry_orders', { pickup_date: today() }); await U.laundry.post(`/r/laundry_orders/${o.id}/pickup`, { items: [{ rate_id: rates[0].id, qty: 5 }] }); assert.equal(balance(S.first[0]), b + Math.round(6000 * 1.18)); for (const a of ['washing', 'ready', 'delivered']) await U.laundry.post(`/r/laundry_orders/${o.id}/${a}`); await U.resident.post(`/r/laundry_orders/${o.id}/report`, { issue: 'One shirt missing' }); await U.laundry.post(`/r/laundry_orders/${o.id}/settle`, { note: 'Found it' });
  await U.admin.put(`/settings/laundry?scope=${S.boys}`, { model: 'plan' }); await U.manager.post('/r/laundry_subscriptions', { resident_id: S.first[1], plan_id: db.val('SELECT id FROM laundry_plans WHERE facility_id=?', S.boys) }); const m = balance(S.first[1]); for (const [qty, extra] of [[35, 0], [10, 5]]) { const x = await U.mate.post('/r/laundry_orders', { pickup_date: today() }); await U.laundry.post(`/r/laundry_orders/${x.id}/pickup`, { items: [{ rate_id: rates[0].id, qty }] }); assert.equal(balance(S.first[1]), m + Math.round(extra * 1200 * 1.18)); }
});

test('electricity: units, slabs, split by days adds up, abnormal flag', async () => {
  const { electricityCost, splitRoom } = await import('../src/modules/charges.js'); assert.equal(electricityCost(250, { slabs: [{ upto: 100, rate: 500 }, { upto: 200, rate: 700 }, { rate: 900 }] }), 165000); const room = db.val('SELECT room_id FROM beds WHERE id=(SELECT bed_id FROM residents WHERE id=?)', S.first[0]); const month = addMonths(`${today().slice(0, 7)}-01`, -1).slice(0, 7); const r = db.get('SELECT * FROM meter_readings WHERE room_id=? AND month=?', room, month); const shares = splitRoom(room, month, 100001, 'days'); assert.equal(shares.reduce((s, x) => s + x.amount, 0), 100001); await U.accounts.fails('POST', '/r/meter_readings', 400, { room_id: room, month: today().slice(0, 7), current: 5 }); const n = await U.accounts.post('/r/meter_readings', { room_id: room, month: today().slice(0, 7), current: r.current + 900 }); assert.ok(n.abnormal); assert.equal(n.units, 900); await U.accounts.post(`/r/meter_readings/${r.id}/bill`); await U.accounts.fails('PATCH', `/r/meter_readings/${r.id}`, 409, { current: 1 }); assert.equal(db.val("SELECT SUM(subtotal) FROM invoices WHERE source='electricity' AND source_id=?", r.id), r.units * 800); checkBooks();
});

test('group charges split exactly', async () => {
  const head_id = db.val("SELECT id FROM charge_heads WHERE vendor_id=? AND code='damage'", S.vendor); const room = db.val('SELECT room_id FROM beds WHERE id=(SELECT bed_id FROM residents WHERE id=?)', S.first[0]); const r = await U.accounts.post('/r/charges/bulk/group', { audience: { type: 'room', ids: [room] }, head_id, amount: 10001, description: 'Broken lamp', split: true, facility_id: S.boys }); assert.match(r.message, /Charged 2/); assert.equal(db.val("SELECT SUM(amount) FROM charges WHERE description='Broken lamp'"), 10001);
});

test('notices: targeting, schedule, read receipt, acknowledgement and archive search', async () => {
  const n = await U.warden.post('/r/notices', { title: 'Room inspection', body: 'Friday', category: 'rule', audience: { type: 'residents', ids: [S.first[0]] }, extra_channels: ['sms'], copy_parents: true }, { facility: S.boys }); assert.equal(n.recipients, 2); const mine = await U.resident.get('/r/notices?q=inspection'); assert.equal(mine.total, 1); assert.equal((await U.mate.get('/r/notices?q=inspection')).total, 0); await U.resident.post(`/notices/${n.id}/read`); await U.resident.post(`/r/notices/${n.id}/acknowledge`); const after2 = await U.warden.get(`/r/notices/${n.id}`); assert.equal(after2.reads, 1); assert.equal(after2.acks, 1); const s = await U.warden.post('/r/notices', { title: 'Later news', body: 'x', publish_at: tomorrow('08:00'), audience: { type: 'facility', ids: [] } }, { facility: S.boys }); assert.equal(s.status, 'scheduled'); clock.set(tomorrow('08:01')); await runJob('notices'); assert.equal(db.val('SELECT status FROM notices WHERE id=?', s.id), 'published'); clock.set(null); await U.warden.fails('POST', '/r/notices', 400, { title: 'All vendors', body: 'x', audience: { type: 'vendor', ids: [] } });
});

test('food: menu, special day, skip cut-off, rating once, headcount', async () => {
  const menu = await U.resident.get('/menu'); assert.equal(menu.length, 7); assert.ok(menu[0].meals[0].dishes.length); const d = addDays(today(), 3); await U.mess.post('/r/menus', { kind: 'special', date: d, occasion: 'Diwali', meal: 'dinner', dishes: [{ name: 'Kheer', tag: 'veg' }] }, { facility: S.boys }); assert.equal((await U.resident.get(`/menu?from=${d}`))[0].meals[3].occasion, 'Diwali'); await U.resident.fails('POST', '/r/meal_skips', 400, { date: today(), meal: 'lunch' }); await U.resident.post('/r/meal_skips', { date: d, meal: 'lunch' }); await U.resident.fails('POST', '/r/meal_skips', 409, { date: d, meal: 'lunch' }); assert.equal((await U.mess.get(`/menu/headcount?date=${d}`, undefined, { facility: S.boys })).meals[1].skipped, 1); const s = (await U.resident.get('/r/meal_skips?f_meal=lunch')).rows.find((x) => x.date === d); await U.resident.del(`/r/meal_skips/${s.id}`); await U.resident.post('/r/meal_ratings', { date: today(), meal: 'lunch', rating: 4 }); await U.resident.fails('POST', '/r/meal_ratings', 409, { date: today(), meal: 'lunch', rating: 4 }); await U.resident.fails('POST', '/r/meal_ratings', 400, { date: today(), meal: 'snacks', rating: 9 });
});

test('suggestions: anonymity, votes, response', async () => {
  const s = await U.resident.post('/r/suggestions', { title: 'Better mattresses', category: 'facilities', anonymous: true }); for (const c of [U.admin, U.warden, U.mate]) { const row = await c.get(`/r/suggestions/${s.id}`); assert.ok(!JSON.stringify(row).includes(`"resident_id":${S.first[0]}`)); assert.equal(row.by, 'Anonymous'); assert.equal(row.created_by, null); } const log = await U.admin.get(`/audit?entity=suggestions&entity_id=${s.id}`); assert.equal(log.rows[0].user_name, 'Anonymous'); await U.mate.post(`/r/suggestions/${s.id}/vote`); assert.equal((await U.admin.get(`/r/suggestions/${s.id}`)).votes, 1); await U.mate.post(`/r/suggestions/${s.id}/vote`); await U.admin.post(`/r/suggestions/${s.id}/respond`, { status: 'accepted', response: 'Ordered' }); assert.equal((await U.resident.get(`/r/suggestions/${s.id}`)).response, 'Ordered');
});

test('surveys: answers, results and exit survey trigger', async () => {
  const s = await U.warden.post('/r/surveys', { title: 'Quick poll', trigger: 'none', from_date: today(), audience: { type: 'facility', ids: [] }, questions: [{ question: 'Rate it', type: 'rating' }, { question: 'Pick', type: 'choice', options: ['A', 'B'] }, { question: 'Why', type: 'text' }] }, { facility: S.boys }); await U.resident.fails('POST', `/my/surveys/${s.id}`, 400, { answers: [9, 'Z', ''] }); await U.resident.post(`/my/surveys/${s.id}`, { answers: [4, 'B', 'Good'] }); await U.resident.fails('POST', `/my/surveys/${s.id}`, 404, { answers: [4, 'B', ''] }); const r = await U.warden.get(`/surveys/${s.id}/results`); assert.equal(r.questions[0].average, 4); assert.equal(r.questions[1].counts[1].n, 1); await U.warden.post('/r/surveys', { title: 'Why did you leave?', trigger: 'check_out', from_date: today(), questions: [{ question: 'Reason', type: 'text' }] }, { facility: S.boys }); const p = await checkedIn(); await U.manager.post(`/r/allotments/${db.val('SELECT id FROM allotments WHERE resident_id=?', p.id)}/checkout`, { exit_date: today(), reason: 'personal' }); assert.equal((await (await byOtp(p.phone)).get('/my/surveys'))[0].title, 'Why did you leave?'); checkBooks();
});

test('notification rules, quiet hours and SOS bypass', async () => {
  await U.admin.put(`/notification-rules/parcel_arrived?scope=${S.boys}`, { channels: ['in_app', 'email'], title: 'Box!', body: 'Hello {name}, code {code}' }); await U.gate.post('/r/parcels', { resident_id: S.first[0], courier: 'UPS' }); const n = (await U.resident.get('/notifications')).rows[0]; assert.equal(n.title, 'Box!'); assert.match(n.body, /Hello .*code \d{6}/); const id = db.val('SELECT MAX(id) FROM outbox'); clock.set(at(today(), '23:30').toISOString()); const g = await byOtp(DEMO.gate); await g.post('/r/parcels', { resident_id: S.first[0], courier: 'Night' }); const m = db.get("SELECT * FROM outbox WHERE id>? AND event='parcel_arrived'", id); assert.equal(m.send_after, at(addDays(today(), 1), '07:00').toISOString()); const r = await byOtp(phoneOf(S.first[1])); await r.post('/r/emergencies', { type: 'fire' }); const sos = db.get("SELECT * FROM outbox WHERE event='sos' ORDER BY id DESC LIMIT 1"); assert.ok(sos.send_after <= nowIso()); clock.set(null); await U.resident.post('/notifications/read', {}); assert.equal((await U.resident.get('/notifications')).unread, 0);
});

test('platform support access is audited and can end', async () => {
  const p = await byPassword(DEMO.platform); await p.fails('GET', '/r/residents', 403); await p.fails('POST', `/platform/support/${S.vendor}`, 400, {}); await p.post(`/platform/support/${S.vendor}`, { reason: 'Ticket 42' }); assert.ok((await p.get('/r/residents')).total > 0); await p.del('/platform/support'); await p.fails('GET', '/r/residents', 403); assert.ok(db.val("SELECT COUNT(*) FROM audit_log WHERE action='support access started' AND vendor_id=?", S.vendor)); await p.get('/platform/summary');
});

test('retention removes personal data but keeps the books', async () => {
  const p = await checkedIn(); await U.accounts.post('/r/payments', { resident_id: p.id, date: today(), amount: balance(p.id), mode: 'cash' }); const sid = db.val('SELECT id FROM allotments WHERE resident_id=?', p.id); await U.manager.post(`/r/allotments/${sid}/checkout`, { exit_date: today(), reason: 'personal' }); const rf = db.get("SELECT * FROM refunds WHERE resident_id=? AND kind='deposit'", p.id); await U.admin.post(`/r/refunds/${rf.id}/approve`); await U.admin.post(`/r/refunds/${rf.id}/pay`, { mode: 'cash', reference: 'C1', paid_on: today() }); assert.equal(balance(p.id), 0); clock.set(at(addDays(today(), 400), '03:00').toISOString()); await runJob('retention'); const r = db.get('SELECT * FROM residents WHERE id=?', p.id); assert.equal(r.phone, null); assert.match(r.name, /Former resident/); assert.ok(db.val('SELECT COUNT(*) FROM ledger WHERE resident_id=?', p.id) > 0); clock.set(null);
});

/* ---------- rules found by the requirements audit ---------- */
const staySum = (id) => db.get("SELECT * FROM allotments WHERE resident_id=? AND status='active'", id);
const setIt = async (group, values, scope = S.boys) => (await byPassword(DEMO.admin)).put(`/settings/${group}?scope=${scope}`, values);

test('leave without a parent on record always waits for the warden, and nights count in their own month', async () => {
  await setIt('leave', { parent_approval: true, warden_approval: false, max_days_month: 4 });
  const p = await checkedIn(today(), 'double', { guardian_phone: null, guardian_name: null }); const me = await byOtp(p.phone);
  const body = { type: 'home', destination: 'Home', reason: 'Trip' };
  const l = await me.post('/r/leaves', { ...body, from_at: tomorrow('09:00', 2), to_at: tomorrow('18:00', 3) }); assert.equal(l.status, 'pending_warden');
  // Three nights at the end of one month and three in the next stay inside a limit of four a month.
  const first = addMonths(`${today().slice(0, 7)}-01`, 2); await me.post('/r/leaves', { ...body, from_at: at(addDays(first, -3), '09:00').toISOString(), to_at: at(addDays(first, 3), '18:00').toISOString() });
  await me.fails('POST', '/r/leaves', 400, { ...body, from_at: at(addDays(first, 5), '09:00').toISOString(), to_at: at(addDays(first, 7), '18:00').toISOString() });
  await setIt('leave', { parent_approval: true, warden_approval: true, max_days_month: 10 });
});

test('a parent whose number is removed loses access at once', async () => {
  const p = await newResident(); const parent = await byOtp(p.guardian_phone); assert.equal((await parent.get('/me')).residents.length, 1); parent.signIn = null;
  await U.manager.patch(`/r/residents/${p.id}`, { guardian_phone: null }); await parent.fails('GET', '/me', 401);
  assert.equal(db.val('SELECT COUNT(*) FROM guardians WHERE resident_id=?', p.id), 0);
});

test('unused fees are credited from what was billed, not from today’s plan', async () => {
  const p = await checkedIn(); const stay = staySum(p.id); const pl = db.get('SELECT * FROM fee_plans WHERE id=?', stay.fee_plan_id);
  const inv = db.get("SELECT * FROM invoices WHERE resident_id=? AND source='check_in'", p.id); const fees = JSON.parse(inv.lines).filter((l) => l.from);
  const days = Math.round((Date.parse(fees[0].to) - Date.parse(fees[0].from)) / 864e5) + 1; const want = fees.reduce((s, l) => s + Math.round(((l.amount + l.tax) * (days - 1)) / days), 0);
  db.run("UPDATE fee_plans SET items=jsonb_set(items::jsonb,'{0,amount}','9999900')::text WHERE id=?", pl.id);
  assert.equal((await U.manager.get(`/stays/${stay.id}/settlement?exit_date=${today()}`)).unused, want); db.run('UPDATE fee_plans SET items=? WHERE id=?', pl.items, pl.id);
});

test('a fixed concession is shared out over a part period', async () => {
  const p = await newResident(); const bed = bedsFree(S.boys, 'double')[0]; const first = `${today().slice(0, 7)}-01`; const mid = addDays(first, 15);
  clock.set(at(mid, '11:00').toISOString()); const m = await byPassword(DEMO.manager); await m.post('/r/bookings', { resident_id: p.id, bed_id: bed, fee_plan_id: plan(S.boys, 'double'), check_in: mid });
  const c = await m.post('/r/concessions', { resident_id: p.id, name: 'other', kind: 'fixed', amount: 310000, from_date: first, reason: 'Agreed at booking' }); await m.post(`/r/concessions/${c.id}/approve`);
  await m.post(`/r/bookings/${db.val('SELECT MAX(id) FROM bookings')}/check_in`, { start_date: mid }); const lines = JSON.parse(db.val("SELECT lines FROM invoices WHERE resident_id=? AND source='check_in'", p.id)); clock.set(null);
  const n = Number(addDays(addMonths(first, 1), -1).slice(8)); const cut = -lines.filter((l) => l.amount < 0).reduce((s, l) => s + l.amount, 0); assert.ok(Math.abs(cut - Math.round((310000 * (n - 15)) / n)) <= 2, `concession ${cut}`);
});

test('approval limits count earlier steps, and percentage concessions count in rupees', async () => {
  const p = await checkedIn(); const role = await U.admin.post('/r/roles', { name: 'Junior approver', level: 1, approval_limit: 10000, permissions: { fines: ['view', 'create', 'approve'], billing: ['view', 'create', 'approve'], residents: ['view'] } });
  await U.admin.post('/r/users', { name: 'Junior', email: 'junior@demo.test', phone: '9012345678', role_id: role.id, facility_ids: [S.boys], password: 'Junior1234' }); const j = await byPassword('junior@demo.test', 'Junior1234');
  const fine = await U.warden.post('/r/fines', { resident_id: p.id, type_id: db.val("SELECT id FROM fine_types WHERE facility_id=? AND code='curfew'", S.boys), reason: 'Late' });
  await j.post(`/r/fines/${fine.id}/waive`, { new_amount: 15000, reason: 'First time' }); await j.fails('POST', `/r/fines/${fine.id}/waive`, 403, { new_amount: 6000, reason: 'Again' });
  const c = await j.post('/r/concessions', { resident_id: p.id, name: 'sibling', kind: 'percent', percent: 50, from_date: today(), reason: 'Brother lives here' }); await j.fails('POST', `/r/concessions/${c.id}/approve`, 403); await U.manager.post(`/r/concessions/${c.id}/approve`);
});

test('two credit notes cannot return more than the invoice', async () => {
  const p = await checkedIn(); const inv = db.get("SELECT * FROM invoices WHERE resident_id=? AND source='check_in'", p.id); const ask = await U.accounts.post(`/r/invoices/${inv.id}/credit`, { amount: 200000, reason: 'Billing error' }); assert.ok(ask.ok);
  const cn = db.val("SELECT id FROM credit_notes WHERE invoice_id=? AND status='pending'", inv.id); db.run('UPDATE invoices SET credited=total-100000 WHERE id=?', inv.id); await U.admin.fails('POST', `/r/credit_notes/${cn}/approve`, 409); db.run('UPDATE invoices SET credited=0 WHERE id=?', inv.id); await U.admin.post(`/r/credit_notes/${cn}/approve`); checkBooks();
});

test('attendance: a second scan never makes a person late, and a floor warden cannot close for others', async () => {
  const p = await checkedIn(); const me = await byOtp(p.phone); const w = await byPassword(DEMO.warden); const call = await w.post('/r/roll_calls', { name: 'Scan twice', time: '00:00' }); const { qr } = await me.get('/my/home'); db.run("UPDATE roll_calls SET time=? WHERE id=?", nowIso().slice(0, 0) + new Date(clock.now()).toTimeString().slice(0, 5), call.id);
  assert.equal((await w.post('/attendance/scan', { roll_call_id: call.id, code: qr })).status, 'present'); clock.set(addMinutes(nowIso(), 55)); const w2 = await byPassword(DEMO.warden); assert.equal((await w2.post('/attendance/scan', { roll_call_id: call.id, code: qr })).status, 'present');
  await w2.post('/attendance/mark', { roll_call_id: call.id, marks: [{ resident_id: S.first[0], status: 'present' }] }); assert.equal(db.val('SELECT status FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, S.first[0]), 'present'); clock.set(null);
  const floor = db.val('SELECT ro.floor_id FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=(SELECT bed_id FROM residents WHERE id=?)', p.id); await U.admin.post('/r/users', { name: 'Floor Warden', email: 'floor.boys@demo.test', phone: '9012345679', role_id: db.val("SELECT id FROM roles WHERE name='Warden' AND vendor_id=?", S.vendor), facility_ids: [S.boys], floor_ids: [floor], password: 'Floor12345' });
  const fw = await byPassword('floor.boys@demo.test', 'Floor12345'); db.run('DELETE FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, S.first[0]); await fw.fails('POST', `/r/roll_calls/${call.id}/close`, 409); assert.equal(db.val("SELECT COUNT(*) FROM attendance WHERE roll_call_id=? AND status='absent'", call.id), 0);
  for (const f of ['xlsx', 'pdf', 'csv']) assert.ok((await w.get(`/attendance/month/export?format=${f}`)).length > 100);
});

test('coming back through the gate closes the leave', async () => {
  const p = await checkedIn(); const me = await byOtp(p.phone); const from = addMinutes(nowIso(), 5); const l = await me.post('/r/leaves', { type: 'medical', from_at: from, to_at: addMinutes(from, 2880), destination: 'Clinic', reason: 'Check-up' }); db.run("UPDATE leaves SET status='approved' WHERE id=?", l.id); clock.set(addMinutes(nowIso(), 10));
  const g = await byOtp(DEMO.gate); await g.post('/gate/log', { resident_id: p.id, direction: 'out' }); assert.equal(db.val('SELECT status FROM leaves WHERE id=?', l.id), 'out'); clock.set(addMinutes(nowIso(), 60)); await g.post('/gate/log', { resident_id: p.id, direction: 'in' }); assert.equal(db.val('SELECT status FROM leaves WHERE id=?', l.id), 'returned'); clock.set(null); await runJob('leaves'); assert.equal(db.val('SELECT COALESCE(late,0) FROM leaves WHERE id=?', l.id), 0);
  // A direction chosen offline is kept when the entry is sent later.
  const items = [{ id: 'dir1', at: nowIso(), op: 'scan', code: (await (await byOtp(p.phone)).get('/my/home')).qr, direction: 'in' }]; const r = await (await byOtp(DEMO.gate)).post('/gate/sync', { items }); assert.ok(r.results[0].ok, r.results[0].message); assert.equal(db.val('SELECT direction FROM gate_logs WHERE resident_id=? ORDER BY id DESC LIMIT 1', p.id), 'in');
});

test('a month of meter readings is billed even when one room was empty', async () => {
  const month = today().slice(0, 7); const empty = db.val("SELECT r.id FROM rooms r WHERE r.facility_id=? AND r.number='815'", S.boys); const p = await checkedIn(); const room = db.val('SELECT room_id FROM beds WHERE id=?', staySum(p.id).bed_id);
  db.run("DELETE FROM meter_readings WHERE month=? AND status='draft'", month); await U.accounts.post('/r/meter_readings', { room_id: empty, month, previous: 0, current: 40 }); await U.accounts.post('/r/meter_readings', { room_id: room, month, previous: 0, current: 100 });
  const r = await U.accounts.post('/r/meter_readings/bulk/bill_month', { month }, { facility: S.boys }); assert.match(r.message, /Billed 1 rooms.*815/); assert.ok(db.val("SELECT COUNT(*) FROM invoices WHERE resident_id=? AND source='electricity'", p.id)); checkBooks();
});

test('electricity is charged at check-out and not again at month end', async () => {
  await setIt('electricity', { method: 'meter', rate: 1000, split: 'equal' }); const a = await checkedIn(); const bed = staySum(a.id).bed_id; const room = db.val('SELECT room_id FROM beds WHERE id=?', bed); db.run('DELETE FROM meter_readings WHERE room_id=?', room); const b = await newResident();
  const other = db.val("SELECT id FROM beds WHERE room_id=? AND status='available'", room); await U.manager.post('/r/allotments', { resident_id: b.id, bed_id: other, fee_plan_id: plan(S.boys, 'double'), start_date: today() }); const stay = staySum(a.id); const month = today().slice(0, 7); const prev = addMonths(`${month}-01`, -1).slice(0, 7);
  await U.manager.fails('GET', `/stays/${stay.id}/settlement?exit_date=${today()}&reading=50`, 400); await U.accounts.post('/r/meter_readings', { room_id: room, month: prev, previous: 0, current: 100 });
  const view = await U.manager.get(`/stays/${stay.id}/settlement?exit_date=${today()}&reading=160`); const base = view.power.reduce((s, x) => s + x.amount, 0); assert.equal(base, 30000); // half of 60 units at ₹10
  const out = await U.manager.post(`/r/allotments/${stay.id}/checkout`, { exit_date: today(), reason: 'personal', final_reading: 160, keys_returned: true }); assert.equal(out.settlement.net, view.net); assert.equal(balance(a.id), view.net);
  const m = await U.accounts.post('/r/meter_readings', { room_id: room, month, current: 200 }); await U.accounts.post(`/r/meter_readings/${m.id}/bill`); assert.equal(db.val("SELECT COALESCE(SUM(subtotal),0) FROM invoices WHERE resident_id=? AND source LIKE 'electricity%'", a.id), 30000); assert.equal(db.val("SELECT SUM(subtotal) FROM invoices WHERE resident_id=? AND source='electricity'", b.id), 70000); checkBooks();
});

test('laundry items charged per kg use their own weight', async () => {
  await setIt('laundry', { model: 'per_use' }); const p = await checkedIn(); const kg = await U.admin.post('/r/laundry_rates', { item: 'Blanket', unit: 'kg', rate: 5000 }, { facility: S.boys }); const kg2 = await U.admin.post('/r/laundry_rates', { item: 'Curtain', unit: 'kg', rate: 3000 }, { facility: S.boys });
  const o = await (await byOtp(p.phone)).post('/r/laundry_orders', { pickup_date: today() }); const items = [{ rate_id: kg.id, qty: 1, weight: 2 }, { rate_id: kg2.id, qty: 1 }]; await U.laundry.fails('POST', `/r/laundry_orders/${o.id}/pickup`, 400, { items, weight: 5 });
  items[1].weight = 3; await U.laundry.post(`/r/laundry_orders/${o.id}/pickup`, { items }); assert.equal(db.val('SELECT amount FROM laundry_orders WHERE id=?', o.id), 2 * 5000 + 3 * 3000); assert.equal(db.val('SELECT weight FROM laundry_orders WHERE id=?', o.id), 5);
});

test('moving in from another system: paid-until date and deposit are respected, also by Excel import', async () => {
  const p = await newResident(); const bed = bedsFree(S.boys, 'double')[0]; const start = addMonths(today(), -30); const paid = addDays(addMonths(`${today().slice(0, 7)}-01`, 1), -1);
  await U.manager.post('/r/allotments', { resident_id: p.id, bed_id: bed, fee_plan_id: plan(S.boys, 'double'), start_date: start, billed_before: paid, deposit_collected: true }); assert.equal(balance(p.id), 0); assert.equal(db.val("SELECT status FROM deposits WHERE resident_id=?", p.id), 'held');
  const v = await U.manager.get(`/stays/${staySum(p.id).id}/settlement?exit_date=${today()}`); if (today() < paid) assert.ok(v.unused > 0); assert.ok(v.net < 0);
  const q = await newResident(); const wb = new ExcelJS.Workbook(); await wb.xlsx.load(await U.manager.get('/r/allotments/template')); const ws = wb.worksheets[0]; const head = {}; ws.getRow(1).eachCell((c, i) => { head[c.text.replace(/\s*\*$/, '')] = i; }); ws.spliceRows(2, 5);
  const row = { Resident: q.name, Bed: db.val("SELECT ro.number||'-'||b.code FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=?", bedsFree(S.boys, 'double')[0]), 'Fee plan': db.val('SELECT name FROM fee_plans WHERE id=?', plan(S.boys, 'double')), 'Check-in date': start, 'Fees already paid until': paid, 'Deposit already collected': 'Yes' };
  for (const [k, x] of Object.entries(row)) { assert.ok(head[k], `template has no column ${k}`); ws.getRow(2).getCell(head[k]).value = x; } const res = await U.manager.post('/r/allotments/import', Buffer.from(await wb.xlsx.writeBuffer()), { facility: S.boys }); assert.ok(res.ok, JSON.stringify(res)); assert.equal(balance(q.id), 0); assert.ok(staySum(q.id));
});

test('after moving to another facility a resident keeps old records, notices and lock-in', async () => {
  const p = await newResident({ gender: 'other' }); await U.manager.post('/r/allotments', { resident_id: p.id, bed_id: bedsFree(S.boys, 'double')[0], fee_plan_id: plan(S.boys, 'double'), start_date: addDays(today(), -5), lock_in_months: 6 }); const me = await byOtp(p.phone); const c = await me.post('/r/complaints', { title: 'Tap leaks', category: 'plumbing', description: 'Drips all night' }); await me.post('/r/mandates', { vpa: 'test@upi', max_amount: 2000000 });
  const n = await U.admin.post('/r/notices', { title: 'Welcome to the girls hostel', body: 'House rules', category: 'general', audience: { type: 'facility', ids: [] }, facility_id: S.girls }); const stay = staySum(p.id); await U.manager.post(`/r/allotments/${stay.id}/transfer`, { bed_id: bedsFree(S.girls, 'triple')[0], fee_plan_id: plan(S.girls, 'triple'), date: today(), reason: 'Moved college' });
  assert.ok((await me.get('/r/complaints')).rows.some((x) => x.id === c.id)); assert.ok((await me.get('/r/invoices?size=100')).rows.some((x) => x.facility_id === S.boys)); assert.ok((await me.get('/r/notices')).rows.some((x) => x.id === n.id)); assert.equal(db.val('SELECT facility_id FROM mandates WHERE resident_id=?', p.id), S.girls); assert.equal(staySum(p.id).lock_from, addDays(today(), -5)); await me.get(`/invoices/${db.val('SELECT id FROM invoices WHERE resident_id=? AND facility_id=?', p.id, S.boys)}/pdf`);
});

test('labels are only given to staff whose forms need them', async () => {
  for (const r of ['discipline', 'credit_notes', 'refunds', 'residents']) await U.laundry[r === 'residents' ? 'get' : 'fails'](...(r === 'residents' ? [`/options/${r}`] : ['GET', `/options/${r}`, 403])); await U.maintenance.fails('GET', '/options/payments', 403); await U.gate.get('/options/residents?f_status=active,notice&all=1');
});

test('links in messages open a pass and a receipt without signing in, and cannot be guessed', async () => {
  const me = await byOtp(phoneOf(S.first[0])); await me.post('/r/visitors', { name: 'Link <b>Guest</b>', phone: '9822222299', relation: 'Friend', gender: 'male', visit_date: addDays(today(), 1), from_time: '10:00', to_time: '12:00' }); const sms = db.val("SELECT body FROM outbox WHERE event='visitor_pass' ORDER BY id DESC LIMIT 1"); const pass = /\/api(\/pass\/VS-\w+)/.exec(sms)[1];
  const page = String(await client().get(pass)); assert.match(page, /data:image\/png/); assert.ok(page.includes('Link &#60;b&#62;')); await client().fails('GET', '/pass/VS-AAAAAAAAAA', 404);
  const p = await checkedIn(); await U.accounts.post('/r/payments', { resident_id: p.id, date: today(), amount: 100000, mode: 'cash' }); const msg = db.val("SELECT body FROM outbox WHERE event='payment_received' AND channel='whatsapp' ORDER BY id DESC LIMIT 1"); const link = /\/api(\/receipts\/\S+)/.exec(msg)[1]; assert.equal((await client().get(link)).subarray(0, 4).toString(), '%PDF'); await client().fails('GET', `${link.slice(0, -1)}${link.endsWith('0') ? '1' : '0'}`, 404);
  assert.ok(!db.val("SELECT body FROM notifications WHERE event='payment_received' ORDER BY id DESC LIMIT 1").includes('http'));
});

test('setup lists are copied with the settings, and bulk work and rule resets are audited', async () => {
  const f = await U.admin.post('/r/facilities', { name: 'Third House', code: 'TH', type: 'coliving', address: 'MG Road', city: 'Pune', state: 'MH', pincode: '411001', contact_phone: '9000011111', legal_entity: 'Demo', invoice_prefix: 'TH' }); db.run("UPDATE fine_types SET amount=12300 WHERE facility_id=? AND code='curfew'", S.boys); const r = await U.admin.post(`/r/facilities/${f.id}/copy_settings`, { from: S.boys, lists: ['fee_plans', 'menus', 'fine_types', 'sla_rules'] }); assert.match(r.message, /records copied/);
  for (const t of ['fee_plans', 'menus']) assert.equal(db.val(`SELECT COUNT(*) FROM ${t} WHERE facility_id=?`, f.id), db.val(`SELECT COUNT(*) FROM ${t} WHERE facility_id=?`, S.boys)); assert.equal(db.val("SELECT amount FROM fine_types WHERE facility_id=? AND code='curfew'", f.id), 12300); await U.admin.post(`/r/facilities/${f.id}/copy_settings`, { from: S.boys, lists: ['fee_plans'] }); assert.equal(db.val('SELECT COUNT(*) FROM fee_plans WHERE facility_id=?', f.id), db.val('SELECT COUNT(*) FROM fee_plans WHERE facility_id=?', S.boys));
  await U.warden.post('/r/emergencies/bulk/broadcast', { title: 'Drill', message: 'Fire drill at 5' }, { facility: S.boys }); assert.ok(db.val("SELECT COUNT(*) FROM audit_log WHERE action='emergency broadcast'")); await U.admin.del(`/notification-rules/sos?scope=${S.boys}`); assert.ok(db.val("SELECT COUNT(*) FROM audit_log WHERE action='notification template reset'"));
});

test('staff read and accept their own notices', async () => {
  const role = db.val("SELECT id FROM roles WHERE name='Laundry Staff' AND vendor_id=?", S.vendor); const n = await U.admin.post('/r/notices', { title: 'Uniform rule', body: 'Wear it', category: 'rule', audience: { type: 'role', ids: [role] } }, { facility: S.boys }); const mine = (await U.laundry.get('/notices/mine')).find((x) => x.id === n.id); assert.ok(mine && !mine.ack_at); await U.laundry.post(`/notices/${n.id}/accept`); assert.ok((await U.laundry.get('/notices/mine')).find((x) => x.id === n.id).ack_at); await U.mess.fails('POST', `/notices/${n.id}/accept`, 404);
});

test('an ended subscription blocks staff changes but not residents, reading or emergencies', async () => {
  const old = db.val('SELECT subscription_until FROM vendors WHERE id=?', S.vendor); db.run('UPDATE vendors SET subscription_until=? WHERE id=?', addDays(today(), -1), S.vendor); try { await U.manager.get('/r/residents'); await U.manager.fails('POST', '/r/enquiries', 403, { name: 'New', phone: '9777777777', source: 'phone' }, { facility: S.boys }); const e = await U.resident.post('/r/emergencies', { type: 'medical' }); await U.warden.post(`/r/emergencies/${e.id}/acknowledge`); } finally { db.run('UPDATE vendors SET subscription_until=? WHERE id=?', old, S.vendor); }
});

test('one failing report schedule does not stop the others', async () => {
  db.run('DELETE FROM report_schedules'); const a = await U.manager.post('/r/report_schedules', { report: 'occupancy', frequency: 'daily', format: 'csv', emails: ['a@example.test'], facility_id: S.boys }); const b = await U.warden.post('/r/report_schedules', { report: 'absentees', frequency: 'daily', format: 'csv', emails: ['b@example.test'], facility_id: S.boys }); assert.throws(() => db.run("UPDATE report_schedules SET report='gone' WHERE id=?", a.id), (e) => e.code === 'HM400' && e.column === 'report'); // the database refuses it
  // A row saved by an older version can still name a report that no longer exists.
  db.exec('ALTER TABLE report_schedules DISABLE TRIGGER hm_guard'); db.run("UPDATE report_schedules SET report='gone' WHERE id=?", a.id); db.exec('ALTER TABLE report_schedules ENABLE TRIGGER hm_guard'); const error = await runJob('reports'); assert.match(error, new RegExp(`schedule ${a.id}`)); assert.equal(db.val('SELECT last_run FROM report_schedules WHERE id=?', b.id), today()); db.run('DELETE FROM report_schedules');
});

test('the accounting export balances and includes deposits and refunds', async () => {
  const xml = String(await U.accounts.get(`/reports/tally?from=${addMonths(today(), -1)}&to=${today()}`)); const vouchers = xml.match(/<VOUCHER .*?<\/VOUCHER>/gs); assert.ok(vouchers.length); for (const v of vouchers) { const sum = [...v.matchAll(/<AMOUNT>(-?[\d.]+)/g)].reduce((s, m) => s + Math.round(Number(m[1]) * 100), 0); assert.equal(sum, 0, v.slice(0, 300)); } for (const t of ['Sales', 'Receipt', 'Journal', 'Credit Note', 'Payment']) assert.ok(xml.includes(`VCHTYPE="${t}"`), `no ${t} voucher`);
});

test('mobile boxes keep at most 10 digits and drop +91 or a leading 0', () => {
  for (const [typed, kept] of [['4569876875433223546', '4569876875'], ['+91 98765 43210', '9876543210'], ['919876543210', '9876543210'], ['09876543210', '9876543210'], ['98a7-65', '98765'], ['9198765432', '9198765432']]) assert.equal(phoneInput(typed), kept, typed);
  for (const full of ['9876543210', '9123456789', '0000000000', '0987654321']) for (const more of [`${full}5`, `5${full}`, `${full.slice(0, 4)}5${full.slice(4)}`]) assert.equal(phoneInput(more, full), full, `${more} typed into a full box`);
  assert.equal(phoneInput('+91 98765 43210', '9123456789'), '9876543210', 'a pasted number replaces a full box'); assert.equal(phoneInput('912345678', '9123456789'), '912345678', 'digits can still be deleted');
});

test('breaks: a resident steps out with a printed pass and is back by scanning it or their ID', async () => {
  db.run('DELETE FROM rate_limits'); // the tests before this one sign in as the same guard
  const gate = await byOtp(DEMO.gate); const rid = S.first[2]; const f = { facility: S.boys };
  const b = await gate.post('/r/breaks', { resident_id: rid, reason: 'Pharmacy', minutes: 20 }, f); assert.equal(b.status, 'out'); assert.match(b.pass_code, /^BR-[A-Z0-9]{10}$/);
  assert.equal(db.val("SELECT direction FROM gate_logs WHERE resident_id=? ORDER BY id DESC LIMIT 1", rid), 'out');
  await gate.fails('POST', '/r/breaks', 400, { resident_id: rid, reason: 'Again', minutes: 20 }, f); // already out
  const slip = await gate.get(`/slips/breaks/${b.id}`); assert.equal(slip.code, b.pass_code); assert.equal(slip.label, 'BREAK PASS'); assert.ok(!JSON.stringify(slip).includes(db.val('SELECT phone FROM residents WHERE id=?', rid)));
  const s = await gate.post('/gate/scan', { code: b.pass_code }); assert.deepEqual([s.kind, s.id], ['breaks', b.id]);
  await gate.post(`/r/breaks/${b.id}/back`); assert.equal(db.val('SELECT status FROM breaks WHERE id=?', b.id), 'back');
  await gate.fails('GET', `/slips/breaks/${b.id}`, 409); // a used pass does not print
  // Scanning the resident's own ID on the way in also ends the break.
  const b2 = await gate.post('/r/breaks', { resident_id: rid, reason: 'ATM', minutes: 15 }, f); const { qr } = await (await byOtp(phoneOf(rid))).get(`/my/home?resident_id=${rid}`);
  const log = await gate.post('/gate/log', { resident_id: (await gate.post('/gate/scan', { code: qr })).id, direction: 'in' }); assert.match(log.message, /back from break/); assert.equal(db.val('SELECT status FROM breaks WHERE id=?', b2.id), 'back');
  // Visitor and leave slips; residents and other organisations cannot print.
  const v = db.get("SELECT id FROM visitors WHERE status IN ('approved','expected','waiting','inside') AND vendor_id=? LIMIT 1", S.vendor); if (v) assert.match((await gate.get(`/slips/visitors/${v.id}`)).code, /^VS-/);
  const l = db.get("SELECT id FROM leaves WHERE status IN ('approved','out') AND vendor_id=? LIMIT 1", S.vendor); if (l) assert.match((await U.warden.get(`/slips/leaves/${l.id}`)).code, /^LV-/);
  await (await byOtp(phoneOf(rid))).fails('GET', `/slips/breaks/${b2.id}`, 403); await U.other.fails('GET', `/slips/breaks/${b2.id}`, 404); await gate.fails('GET', `/slips/invoices/1`, 404);
  assert.deepEqual(JSON.parse(db.val("SELECT permissions FROM roles WHERE vendor_id=? AND name='Security'", S.vendor)).breaks, ['view', 'create', 'edit', 'export']);
});

test('break rules: allowed hours, longest break, back-by time, daily limits, wait between breaks and late returns', async () => {
  const was = nowIso(); const day = '2027-06-14'; const time = (hhmm) => clock.set(at(day, hhmm).toISOString());
  const rid = db.val("SELECT id FROM residents WHERE facility_id=? AND status='active' AND id NOT IN (SELECT resident_id FROM leaves WHERE status IN ('out','approved')) AND id NOT IN (SELECT resident_id FROM breaks) ORDER BY id LIMIT 1", S.boys);
  const f = { facility: S.boys }; const says = async (status, body, text) => { const e = await gate.fails('POST', '/r/breaks', status, { resident_id: rid, reason: 'Shop', ...body }, f); assert.match(JSON.stringify(e), text); };
  time('05:30'); const gate = await byOtp(DEMO.gate); const owner = await byPassword(DEMO.admin);
  await says(400, { minutes: 20 }, /allowed only from 06:00 to 22:00/);
  time('21:30'); await says(400, { minutes: 45 }, /at most 30 minutes/); // must be back by 22:00
  time('21:57'); await says(400, { minutes: 5 }, /no break can start now/);
  time('10:00'); await says(400, { minutes: 90 }, /at most 60 minutes/); // longest break
  const back = async (minutes, after) => { const b = await gate.post('/r/breaks', { resident_id: rid, reason: 'Shop', minutes }, f); clock.set(addMinutes(nowIso(), after)); await gate.post(`/r/breaks/${b.id}/back`); return b; };
  await back(50, 50); await back(50, 50); // 100 of 120 minutes used today
  await says(400, { minutes: 30 }, /20 minutes of breaks left today/);
  await back(15, 15); await says(400, { minutes: 5 }, /used all 3 breaks for today/);
  // The owner tightens the rules: a wait between breaks, a different grace and stopping breaks after late returns.
  await owner.put(`/settings/breaks?scope=${S.boys}`, { max_per_day: 0, max_minutes_day: 0, gap_minutes: 30, grace_minutes: 10, block_after_late: 1 });
  await says(400, { minutes: 10 }, /next break from \d\d:\d\d/);
  clock.set(addMinutes(nowIso(), 30)); const ontime = await back(10, 18); assert.equal(Boolean(db.val('SELECT late FROM breaks WHERE id=?', ontime.id)), false); // 8 minutes over, inside the 10-minute grace
  clock.set(addMinutes(nowIso(), 30)); const lateOne = await back(10, 25); assert.equal(Boolean(db.val('SELECT late FROM breaks WHERE id=?', lateOne.id)), true);
  clock.set(addMinutes(nowIso(), 30)); await says(400, { minutes: 10 }, /back late 1 times in 30 days, breaks stopped/);
  await owner.del(`/settings/breaks?scope=${S.boys}`); clock.set(was);
});

test('after gate closing the app is told what is closed, so it hides those steps, and the server refuses them too', async () => {
  const was = nowIso(); const day = '2027-07-05'; const time = (hhmm) => clock.set(at(day, hhmm).toISOString()); const f = { facility: S.boys };
  time('10:00'); const gate = await byOtp(DEMO.gate);
  const rid = db.val("SELECT id FROM residents WHERE facility_id=? AND status='active' AND id NOT IN (SELECT resident_id FROM leaves WHERE status IN ('out','approved')) AND id NOT IN (SELECT resident_id FROM breaks WHERE status='out') ORDER BY id DESC LIMIT 1", S.boys);
  const svc = await gate.post('/r/visitors', { kind: 'service', name: 'Electrician', phone: '9855512399', purpose: 'Wiring', host_id: db.val('SELECT id FROM users WHERE email=?', DEMO.warden) }, f);
  // Daytime: everything is open; the break list gives each resident the longest break they can take now.
  let now = (await gate.get('/gate/now', undefined, f))[S.boys]; assert.deepEqual([now.gate.shut, now.visiting.open, now.breaks.ok], [false, true, true]);
  let row = await gate.get(`/r/visitors/${svc.id}`, undefined, f); assert.ok(row._actions.includes('check_in')); assert.equal(row._blocked, undefined);
  let opts = await gate.get('/options/residents?for=break&all=1', undefined, f); assert.ok(opts.find((o) => o.value === rid).max >= 5);
  // 23:00, after the 22:00 closing: no going out, no new visitors or check-ins, no breaks. Each comes with the reason instead of a button.
  time('23:00'); now = (await gate.get('/gate/now', undefined, f))[S.boys];
  assert.deepEqual([now.gate.shut, now.visiting.open, now.breaks.ok], [true, false, false]); assert.match(now.breaks.why, /only from 06:00 to 22:00/);
  row = await gate.get(`/r/visitors/${svc.id}`, undefined, f); assert.ok(!row._actions.includes('check_in')); assert.match(row._blocked.check_in, /Visit is for|Gate closed until 06:00/);
  await gate.fails('POST', `/r/visitors/${svc.id}/check_in`, 409);
  await gate.fails('POST', '/r/visitors', 409, { kind: 'service', name: 'Late Courier', phone: '9855512398', purpose: 'Delivery', host_id: db.val('SELECT id FROM users WHERE email=?', DEMO.warden) }, f);
  opts = await gate.get('/options/residents?for=break&all=1', undefined, f); assert.ok(opts.length && opts.every((o) => o.why && o.max === undefined));
  await gate.fails('POST', '/r/breaks', 400, { resident_id: rid, reason: 'Shop', minutes: 10 }, f);
  const { qr } = await (await byOtp(phoneOf(rid))).get(`/my/home?resident_id=${rid}`); const scanned = await gate.post('/gate/scan', { code: qr }, f);
  assert.equal(scanned.gate.shut, true); assert.equal(scanned.next, 'in'); // only "Coming in" is offered
  await gate.fails('POST', '/gate/log', 409, { resident_id: rid, direction: 'out' }, f);
  // Next morning a resident already on a break shows the reason in the break list.
  time('10:00'); const b = await gate.post('/r/breaks', { resident_id: rid, reason: 'Shop', minutes: 10 }, f);
  opts = await gate.get('/options/residents?for=break&all=1', undefined, f); assert.equal(opts.find((o) => o.value === rid).why, 'Already out on a break');
  await gate.post(`/r/breaks/${b.id}/back`, undefined, f); db.run("UPDATE visitors SET status='cancelled' WHERE id=?", svc.id); clock.set(was);
});

test('after a new facility: blocks, floors and rooms with beds are set up in one step, all or nothing', async () => {
  const fac = S.girls; const count = (t) => db.val(`SELECT COUNT(*) FROM ${t} WHERE facility_id=?`, fac);
  const before = { blocks: count('blocks'), floors: count('floors'), rooms: count('rooms'), beds: count('beds') };
  const plan = { blocks: [
    { name: 'Tower X', prefix: 'X', floors: [{ name: 'Ground floor', level: 0, rooms: 3, type: 'double', bath: 'attached' }, { name: 'Floor 1', level: 1, rooms: 2, type: 'triple', ac: true }] },
    { name: 'Tower Y', prefix: 'Y', floors: [{ name: 'Ground floor', level: 0, rooms: 1, type: 'dormitory', beds: 8 }, { name: 'Floor 1', level: 1, rooms: 0 }] },
  ] };
  const r = await U.admin.post(`/facilities/${fac}/layout`, plan);
  assert.deepEqual([r.blocks, r.floors, r.rooms, r.beds], [2, 4, 6, 3 * 2 + 2 * 3 + 8]);
  assert.deepEqual(db.all("SELECT number FROM rooms WHERE facility_id=? AND number LIKE 'X%' ORDER BY number", fac).map((x) => x.number), ['X101', 'X102', 'X103', 'X201', 'X202']);
  assert.equal(db.val("SELECT COUNT(*) FROM beds WHERE room_id=(SELECT id FROM rooms WHERE facility_id=? AND number='Y101')", fac), 8);
  assert.equal(Boolean(db.val("SELECT ac FROM rooms WHERE facility_id=? AND number='X201'", fac)), true);
  // The same plan again: the room numbers are taken, so nothing at all is created.
  const after = { blocks: count('blocks'), floors: count('floors'), rooms: count('rooms'), beds: count('beds') };
  const e = await U.admin.fails('POST', `/facilities/${fac}/layout`, 409, plan); assert.match(e.error, /already used: X101/);
  assert.deepEqual({ blocks: count('blocks'), floors: count('floors'), rooms: count('rooms'), beds: count('beds') }, after);
  assert.deepEqual([after.blocks - before.blocks, after.rooms - before.rooms], [2, 6]);
  await U.admin.fails('POST', `/facilities/${fac}/layout`, 400, { blocks: [] });
  await U.admin.fails('POST', `/facilities/${fac}/layout`, 400, { blocks: [{ name: 'Z', floors: [{ name: 'G', level: 0, rooms: 2 }] }] }); // no room type
  await (await byOtp(DEMO.gate)).fails('POST', `/facilities/${fac}/layout`, 403, plan);
  await U.other.fails('POST', `/facilities/${fac}/layout`, 404, plan);
});

test('a facility with only its setup can be deleted; one with history says what it still has', async () => {
  const f = await U.admin.post('/r/facilities', { name: 'Spare House', code: 'SPH', type: 'boys', address: 'FC Road', city: 'Pune', state: 'MH', pincode: '411004', contact_phone: '9000022222', legal_entity: 'Demo', invoice_prefix: 'SPH' });
  await U.admin.post(`/facilities/${f.id}/layout`, { blocks: [{ name: 'A Block', prefix: 'A', floors: [{ name: 'Ground floor', level: 0, rooms: 2, type: 'double' }] }] });
  await U.admin.post(`/r/facilities/${f.id}/copy_settings`, { from: S.boys, lists: ['fee_plans', 'menus', 'sla_rules'] });
  await U.admin.put(`/settings/billing?scope=${f.id}`, { due_days: 4 });
  const mgr = db.get("SELECT id, facility_ids FROM users WHERE email=?", DEMO.manager); db.run('UPDATE users SET facility_ids=? WHERE id=?', JSON.stringify([...JSON.parse(mgr.facility_ids || '[]'), f.id]), mgr.id);
  for (const t of ['beds', 'fine_types', 'fee_plans', 'menus']) assert.ok(db.val(`SELECT COUNT(*) FROM ${t} WHERE facility_id=?`, f.id) > 0, t);
  const meta = await U.admin.get('/meta'); assert.match(meta.resources.facilities.deleteNote, /rooms, beds and settings/);
  await U.admin.del(`/r/facilities/${f.id}`);
  assert.equal(db.val('SELECT COUNT(*) FROM facilities WHERE id=?', f.id), 0);
  for (const t of ['blocks', 'floors', 'rooms', 'beds', 'fine_types', 'fee_plans', 'menus', 'sla_rules', 'settings']) assert.equal(db.val(`SELECT COUNT(*) FROM ${t} WHERE facility_id=?`, f.id), 0, t);
  assert.equal(JSON.parse(db.val('SELECT facility_ids FROM users WHERE id=?', mgr.id)).includes(f.id), false);
  assert.ok(db.val("SELECT COUNT(*) FROM audit_log WHERE action='delete' AND entity='facilities' AND entity_id=?", f.id));
  // A lived-in facility stays, and the message names what it still has.
  const e = await U.admin.fails('DELETE', `/r/facilities/${S.girls}`, 409); assert.match(e.error, /still has \d+ resident.*Deactivate it instead/);
  assert.equal(db.val('SELECT COUNT(*) FROM facilities WHERE id=?', S.girls), 1);
});

test('the last step after a new facility: choose which staff work there', async () => {
  const f = await U.admin.post('/r/facilities', { name: 'Staff House', code: 'STH', type: 'girls', address: 'JM Road', city: 'Pune', state: 'MH', pincode: '411005', contact_phone: '9000044444', legal_entity: 'Demo', invoice_prefix: 'STH' });
  const list = await U.admin.get(`/facilities/${f.id}/staff`); const warden = db.val('SELECT id FROM users WHERE email=?', DEMO.warden);
  assert.ok(list.length > 0 && list.every((u) => !u.here) && !list.some((u) => u.role === 'Owner'), JSON.stringify(list));
  assert.ok(list.find((u) => u.id === warden).elsewhere.length > 0);
  await U.warden.fails('GET', '/r/rooms', 403, undefined, { facility: f.id });
  const r = await U.admin.put(`/facilities/${f.id}/staff`, { user_ids: [warden] }); assert.deepEqual([r.added, r.removed, r.staff], [1, 0, 1]);
  assert.ok(JSON.parse(db.val('SELECT facility_ids FROM users WHERE id=?', warden)).includes(f.id));
  await U.warden.get('/r/rooms', undefined, { facility: f.id });
  assert.ok(db.val("SELECT COUNT(*) FROM audit_log WHERE action='added to facility' AND entity='users' AND entity_id=?", warden));
  // Someone who works only here stays: staff need at least one facility.
  const only = list.find((u) => u.id !== warden); const kept = db.val('SELECT facility_ids FROM users WHERE id=?', only.id); db.run('UPDATE users SET facility_ids=? WHERE id=?', JSON.stringify([f.id]), only.id);
  assert.equal((await U.admin.get(`/facilities/${f.id}/staff`)).find((u) => u.id === only.id).fixed, 'Works only here');
  const off = await U.admin.put(`/facilities/${f.id}/staff`, { user_ids: [] }); assert.deepEqual([off.removed, off.staff], [1, 1]);
  assert.equal(JSON.parse(db.val('SELECT facility_ids FROM users WHERE id=?', warden)).includes(f.id), false);
  db.run('UPDATE users SET facility_ids=? WHERE id=?', kept, only.id);
  await U.admin.fails('PUT', `/facilities/${f.id}/staff`, 400, { user_ids: [999999] });
  await (await byOtp(DEMO.gate)).fails('PUT', `/facilities/${f.id}/staff`, 403, { user_ids: [] });
  await U.other.fails('GET', `/facilities/${f.id}/staff`, 404);
  await U.admin.del(`/r/facilities/${f.id}`);
});

test('cameras: managers add them, gate staff and wardens watch them, residents cannot', async () => {
  const cam = await U.admin.post('/r/cameras', { name: 'Main gate', area: 'main gate', kind: 'hls', url: 'https://cam.example.test/gate/index.m3u8' }, { facility: S.boys });
  await U.admin.post('/r/cameras', { name: 'Mess hall', area: 'mess', kind: 'snapshot', url: 'https://cam.example.test/mess.jpg', position: 2 }, { facility: S.boys });
  await U.admin.fails('POST', '/r/cameras', 409, { name: 'Main gate', area: 'main gate', kind: 'hls', url: 'https://cam.example.test/2.m3u8' }, { facility: S.boys });
  const e = await U.admin.fails('POST', '/r/cameras', 400, { name: 'Bad', area: 'other', kind: 'mjpeg', url: 'rtsp://10.0.0.5/stream' }, { facility: S.boys }); assert.ok(e.fields?.url);
  const gate = await byOtp(DEMO.gate); const seen = await gate.get('/r/cameras?f_status=active', undefined, { facility: S.boys });
  assert.deepEqual(seen.rows.map((c) => c.name), ['Main gate', 'Mess hall']); assert.equal(seen.rows[1].refresh, 2);
  await gate.fails('POST', '/r/cameras', 403, { name: 'X', area: 'other', kind: 'hls', url: 'https://x.test/a.m3u8' }, { facility: S.boys });
  await U.warden.get('/r/cameras', undefined, { facility: S.boys }); await U.accounts.fails('GET', '/r/cameras', 403);
  await U.resident.fails('GET', '/r/cameras', 403);
  assert.ok((await U.admin.get('/meta')).modules.cameras);
  // An owner role saved before cameras existed still has every right.
  const ownerRole = db.get('SELECT id, permissions FROM roles WHERE vendor_id=? AND system=1', S.vendor); const saved = typeof ownerRole.permissions === 'string' ? JSON.parse(ownerRole.permissions) : ownerRole.permissions;
  db.run('UPDATE roles SET permissions=? WHERE id=?', JSON.stringify({ ...saved, cameras: undefined }), ownerRole.id);
  assert.equal((await U.admin.get('/r/cameras', undefined, { facility: S.boys })).total, 2);
  db.run('UPDATE roles SET permissions=? WHERE id=?', JSON.stringify(saved), ownerRole.id);
  await U.admin.del(`/r/cameras/${cam.id}`);
});

test('the owner name and the organisation contact person stay the same', async () => {
  const name = (await U.admin.get('/me')).user.name; const contact = db.val('SELECT contact_name FROM vendors WHERE id=?', S.vendor);
  db.run('UPDATE vendors SET contact_name=? WHERE id=?', 'Someone Else', S.vendor); // names that already differ
  await U.admin.patch(`/r/vendors/${S.vendor}`, { contact_name: 'Raj Mali' }); assert.equal((await U.admin.get('/me')).user.name, 'Raj Mali');
  await U.admin.put('/me/name', { name: 'Meenal Rao' }); assert.equal(db.val('SELECT contact_name FROM vendors WHERE id=?', S.vendor), 'Meenal Rao');
  assert.equal((await U.manager.get('/me')).user.name === 'Meenal Rao', false); // only the owner's login follows
  await U.admin.put('/me/name', { name }); db.run('UPDATE vendors SET contact_name=? WHERE id=?', contact, S.vendor);
});

test('residents can be found by their room and bed', async () => {
  const p = await checkedIn(); const bed = db.get('SELECT b.code, r.number FROM residents x JOIN beds b ON b.id=x.bed_id JOIN rooms r ON r.id=b.room_id WHERE x.id=?', p.id); const ids = async (q) => (await U.admin.get(`/options/residents?q=${encodeURIComponent(q)}`)).map((o) => o.value);
  assert.ok((await ids(bed.number)).includes(p.id)); assert.ok((await U.admin.get(`/r/residents?q=${encodeURIComponent(bed.number)}`)).rows.some((r) => r.id === p.id)); assert.ok(!(await ids('no such room')).includes(p.id));
});

test('all scheduled jobs finish without errors and the books balance', async () => {
  db.run("DELETE FROM outbox WHERE event='report_ready'"); await U.admin.post('/r/report_schedules', { report: 'occupancy', frequency: 'daily', format: 'pdf', emails: ['boss@demo.test'] }); for (const j of Object.keys(JOBS)) assert.equal(await runJob(j), null, j); assert.equal(db.val("SELECT COUNT(*) FROM outbox WHERE event='report_ready'"), 1); assert.equal(db.val("SELECT COUNT(*) FROM outbox WHERE status='failed'"), 0); checkBooks(); assert.deepEqual(db.all("SELECT conname FROM pg_constraint WHERE contype='f' AND NOT convalidated"), []);
});

test('searches, list filters and every report with every option run on Postgres', async () => {
  const f = { facility: S.boys }; const from = addDays(today(), -90); const to = today();
  const beds = await U.admin.get('/occupancy/search', undefined, f); assert.ok(beds.length > 0 && beds.every((b) => 'price' in b && 'sharing' in b));
  const one = beds[0]; const some = await U.admin.get(`/occupancy/search?type=${one.type}&ac=0&gender=male&max=99999999&sharing=${one.sharing}`, undefined, f);
  assert.ok(some.every((b) => b.type === one.type && b.sharing === one.sharing));
  assert.deepEqual(await U.admin.get('/occupancy/search?max=1', undefined, f), []);
  for (const k of Object.keys(REPORTS)) await U.admin.get(`/reports/${k}?from=${from}&to=${to}&status=active&block=1`, undefined, f);
  await U.admin.get(`/analytics?from=${from}&to=${to}`, undefined, f); await U.admin.get('/occupancy/summary', undefined, f); await U.admin.get('/occupancy/map', undefined, f);
  await U.admin.get('/audit?q=SIGN&entity=users&entity_id=1');
  assert.ok((await U.manager.get('/r/residents?q=test person', undefined, f)).total > 0, 'search ignores case');
  await U.manager.get('/r/residents?q=5', undefined, f);
  assert.ok((await U.admin.get(`/r/users?f_facility_ids=${S.boys}`)).total > 0, 'filter on a list of ids');
  await U.admin.get('/r/report_schedules?f_emails=a@example.test');
});

test('subscription plans: the platform manages them and they limit what a customer can use', async () => {
  const p = U.platform; const blue = db.val("SELECT id FROM vendors WHERE name LIKE 'Blue Gate%'"); const was = db.val('SELECT plan_id FROM vendors WHERE id=?', blue);
  const plans = await p.get('/r/plans?size=50'); assert.deepEqual(plans.rows.map((x) => x.code).sort(), ['premium', 'standard', 'trial']);
  await U.admin.fails('GET', '/r/plans', 403); await U.admin.fails('POST', '/r/plans', 403, { name: 'Free for all', code: 'free', price_monthly: 0 });
  const basic = await p.post('/r/plans', { name: 'Basic test', code: 'basic_test', price_monthly: 99900, max_facilities: 1, modules: ['complaints'] });
  await p.fails('POST', '/r/plans', 409, { name: 'Again', code: 'basic_test', price_monthly: 1 });
  await p.patch(`/r/plans/${basic.id}`, { description: 'Only complaints' });
  // An owner cannot move their own company to another plan.
  await U.other.patch(`/r/vendors/${blue}`, { plan_id: basic.id }); assert.equal(db.val('SELECT plan_id FROM vendors WHERE id=?', blue), was);
  assert.ok((await U.other.get('/r/cameras')).rows, 'the trial plan has every feature');
  await p.patch(`/r/vendors/${blue}`, { plan_id: basic.id }); assert.equal(db.val('SELECT plan FROM vendors WHERE id=?', blue), 'basic_test');
  const me = await U.other.get('/me'); assert.ok(!me.plan_modules.includes('cameras') && me.plan_modules.includes('complaints') && me.plan_modules.includes('residents'));
  assert.equal(me.permissions.cameras, undefined); await U.other.fails('GET', '/r/cameras', 403); await U.other.get('/r/residents?size=1');
  await p.fails('DELETE', `/r/plans/${basic.id}`, 409);
  await p.patch(`/r/vendors/${blue}`, { plan_id: was }); await U.other.get('/r/cameras'); await p.del(`/r/plans/${basic.id}`);
  const s = await p.get('/platform/summary'); assert.ok(s.mrr > 0 && s.plans.length === 3 && Array.isArray(s.jobs));
});

test('platform team: sub-admins only get what their role allows', async () => {
  const p = U.platform; const email = 'helper@platform.test'; const password = 'Helper#2026pass';
  await U.admin.fails('GET', '/platform/team', 403);
  await p.fails('POST', '/platform/team', 400, { name: 'H', email: 'bad', role: 'nobody', password });
  const h = await p.post('/platform/team', { name: 'Help Desk', email, role: 'support', password }); assert.equal(h.role, 'support');
  await p.fails('POST', '/platform/team', 400, { name: 'Help Desk', email, role: 'support', password });
  const helper = await byPassword(email, password); const me = await helper.get('/me'); assert.equal(me.platform.role, 'support'); assert.ok(me.platform.can.includes('support') && !me.platform.can.includes('team'));
  await helper.get('/platform/summary'); assert.equal((await helper.get('/platform/summary')).jobs, null);
  await helper.get('/r/vendors?size=5'); await helper.fails('PATCH', `/r/vendors/${S.vendor}`, 403, { name: 'Renamed' }); await helper.fails('POST', '/r/plans', 403, { name: 'X', code: 'x', price_monthly: 1 });
  await helper.fails('GET', '/platform/team', 403); await helper.fails('GET', '/platform/activity', 403);
  helper.signIn = null; await p.patch(`/platform/team/${h.id}`, { role: 'billing' }); await helper.fails('GET', '/me', 401); // a new role signs them out
  const again = await byPassword(email, password); await again.patch(`/r/vendors/${S.vendor}`, { legal_name: 'Nestway Living Pvt Ltd' }); await again.get('/platform/activity');
  await again.fails('POST', `/platform/support/${S.vendor}`, 403, { reason: 'Ticket 7' });
  const self = (await p.get('/me')).user.id; await p.fails('PATCH', `/platform/team/${self}`, 409, { status: 'inactive' }); await p.fails('PATCH', `/platform/team/${self}`, 409, { role: 'viewer' });
  again.signIn = null; await p.patch(`/platform/team/${h.id}`, { status: 'inactive' }); await again.fails('GET', '/me', 401);
  assert.ok((await p.get('/platform/activity')).rows.some((a) => a.action === 'team member added'));
});

/* ---------- database guards (src/core/guards.js) ---------- */
const { translate } = await import('../src/core/engine.js');
const { withErasure } = await import('../src/core/guards.js');
const { savepoint } = await import('../src/core/db.js');
/** Runs raw SQL that the database must refuse with the API's own message for that column. */
const refused = (column, message, sql, ...params) => assert.throws(() => db.run(sql, ...params), (e) => {
  assert.equal(e.code, 'HM400', `${sql} → ${e.code} ${e.message}`); assert.equal(e.column, column); if (message) assert.equal(e.message, message); return true;
});
const camera = (extra = {}) => ({ vendor_id: S.vendor, facility_id: S.boys, name: `Guard test ${++serial}`, area: 'outside', kind: 'mjpeg', url: 'https://cam.example.test/live', refresh: 2, position: 0, status: 'active', created_at: nowIso(), updated_at: nowIso(), ...extra });
const cameras = () => db.val('SELECT COUNT(*) FROM cameras');

test('database guards: every table gets one, valid rows pass and invalid ones are refused with the API message', async () => {
  const tables = db.all("SELECT event_object_table t FROM information_schema.triggers WHERE trigger_name='hm_guard' GROUP BY 1").map((r) => r.t);
  for (const t of ['cameras', 'residents', 'users', 'payments', 'invoices', 'plans', 'vendors', 'facilities']) assert.ok(tables.includes(t), `no guard on ${t}`);
  const id = db.insert('cameras', camera()); assert.ok(id > 0);
  const ins = (x) => [`INSERT INTO cameras (${Object.keys(x).join(',')}) VALUES (${Object.keys(x).map(() => '?').join(',')})`, ...Object.values(x)];
  refused('name', 'Camera name is required', ...ins(camera({ name: null })));
  refused('name', 'Camera name is required', ...ins(camera({ name: '   ' }))); // empty after trimming
  refused('name', 'Camera name must be at most 60 characters', ...ins(camera({ name: 'x'.repeat(61) })));
  refused('area', 'Area is not a valid choice', ...ins(camera({ area: 'roof; DROP TABLE cameras' })));
  refused('url', 'Stream address must be a web address starting with https:// (or http://)', ...ins(camera({ url: 'javascript:alert(1)' })));
  refused('refresh', 'Refresh every (seconds) must be at least 1', ...ins(camera({ refresh: 0 })));
  refused('refresh', 'Refresh every (seconds) must be a whole number', ...ins(camera({ refresh: 1.5 })));
  refused('refresh', 'Refresh every (seconds) must be at most 60', ...ins(camera({ refresh: 61 })));
  const r = (await newResident()).id;
  refused('phone', 'Mobile must be a 10-digit Indian mobile number', 'UPDATE residents SET phone=? WHERE id=?', '12345', r);
  refused('email', 'Email must be a valid email address', 'UPDATE residents SET email=? WHERE id=?', 'not-an-email', r);
  refused('dob', null, 'UPDATE residents SET dob=? WHERE id=?', '2024-02-30', r);
  refused('name', 'Full name must be at least 2 characters', 'UPDATE residents SET name=? WHERE id=?', 'A', r);
  // The API answers with exactly the same words.
  const api = await U.manager.fails('POST', '/r/cameras', 400, { name: 'Bad address', kind: 'mjpeg', url: 'javascript:alert(1)' }, { facility: S.boys });
  assert.equal(api.fields.url, 'Stream address must be a web address starting with https:// (or http://)');
  // A guard error that reaches the API answers like the API's own validation.
  const t = translate(Object.assign(new Error('Camera name is required'), { code: 'HM400', column: 'name' }));
  assert.deepEqual([t.status, t.message, t.fields], [400, 'Please check the highlighted fields', { name: 'Camera name is required' }]);
  db.run('DELETE FROM cameras WHERE id=?', id);
});

test('database guards: references and facilities must belong to the same customer', async () => {
  const otherFacility = db.val('SELECT id FROM facilities WHERE vendor_id=? ORDER BY id LIMIT 1', S.other); const otherRole = db.val('SELECT id FROM roles WHERE vendor_id=? ORDER BY id LIMIT 1', S.other);
  const manager = db.val('SELECT id FROM users WHERE email=?', DEMO.manager);
  refused('facility_id', 'Select a facility you can access', 'INSERT INTO cameras (vendor_id, facility_id, name, area, kind, url, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', S.vendor, otherFacility, 'Not mine', 'outside', 'hls', 'https://x.test/a', nowIso(), nowIso());
  refused('role_id', 'Role is not a valid choice', 'UPDATE users SET role_id=? WHERE id=?', otherRole, manager);
  refused('facility_ids', 'Facilities has an invalid choice', 'UPDATE users SET facility_ids=? WHERE id=?', JSON.stringify([S.boys, otherFacility]), manager);
  refused('facility_ids', 'Facilities has an invalid choice', 'UPDATE users SET facility_ids=? WHERE id=?', '[1, "1 OR 1=1"]', manager);
  // A record id that does not exist at all is still caught by its foreign key.
  assert.throws(() => db.run('UPDATE users SET role_id=? WHERE id=?', 99999999, manager), (e) => ['HM400', '23503'].includes(e.code));
});

test('database guards: an update checks only what changed, and older rows keep working', async () => {
  const id = db.insert('cameras', camera());
  db.exec('ALTER TABLE cameras DISABLE TRIGGER hm_guard'); db.run("UPDATE cameras SET url='rtsp://old-style' WHERE id=?", id); db.exec('ALTER TABLE cameras ENABLE TRIGGER hm_guard');
  db.run('UPDATE cameras SET position=5 WHERE id=?', id); assert.equal(db.val('SELECT position FROM cameras WHERE id=?', id), 5);
  refused('url', null, 'UPDATE cameras SET url=? WHERE id=?', 'rtsp://still-bad', id);
  db.run('DELETE FROM cameras WHERE id=?', id);
});

test('database guards: a failed step rolls back the whole transaction', async () => {
  const before = cameras();
  assert.throws(() => tx(() => { db.insert('cameras', camera()); db.insert('cameras', camera({ kind: 'telnet' })); }), (e) => e.code === 'HM400' && e.column === 'kind');
  assert.equal(cameras(), before, 'the first, valid camera was rolled back too');
  // Through the API: the facility layout is all or nothing, and a duplicate camera name is a conflict.
  const first = await U.manager.post('/r/cameras', { name: 'Duplicate check', kind: 'mjpeg', url: 'https://cam.test/1' }, { facility: S.boys });
  const dup = await U.manager.fails('POST', '/r/cameras', 409, { name: 'Duplicate check', kind: 'mjpeg', url: 'https://cam.test/2' }, { facility: S.boys }); assert.ok(dup.error);
  assert.throws(() => db.insert('cameras', camera({ name: 'Duplicate check' })), (e) => e.code === '23505');
  await U.manager.del(`/r/cameras/${first.id}`);
});

test('database guards: the privacy clean-up may blank personal fields, and nothing else can', async () => {
  const r = (await newResident()).id;
  refused('phone', 'Mobile is required', 'UPDATE residents SET phone=NULL WHERE id=?', r);
  tx(() => withErasure(db, () => { db.run('UPDATE residents SET phone=NULL, guardian_phone=NULL WHERE id=?', r); assert.throws(() => savepoint(() => db.run("UPDATE residents SET phone='123' WHERE id=?", r)), (e) => e.code === 'HM400'); }));
  assert.equal(db.val('SELECT phone FROM residents WHERE id=?', r), null);
  assert.equal(db.val('SELECT hm_erasing()'), false, 'the permission ends with the clean-up');
  refused('name', 'Full name is required', "UPDATE residents SET name='' WHERE id=?", r);
});

test('SQL injection attempts are treated as plain text everywhere', async () => {
  const f = { facility: S.boys }; const evil = ["' OR '1'='1", "1; DROP TABLE cameras; --", "x') UNION SELECT password_hash, email FROM users --", '%_\\', "1 OR 1=1"];
  const cam = await U.manager.post('/r/cameras', { name: "Robert'); DROP TABLE cameras;--", kind: 'mjpeg', url: "https://cam.test/a'--" }, f);
  assert.equal((await U.manager.get(`/r/cameras/${cam.id}`, undefined, f)).name, "Robert'); DROP TABLE cameras;--");
  for (const x of evil) {
    const q = encodeURIComponent(x);
    for (const path of [`/r/cameras?q=${q}`, `/r/cameras?sort=${q}`, `/r/cameras?f_name=${q}`, `/r/cameras?f_id=${q}`, `/r/residents?q=${q}`, `/r/residents?f_status=${q}`, `/options/residents?q=${q}`, `/audit?q=${q}`]) {
      const res = await U.manager.call('GET', path, undefined, f); assert.ok(res.status < 500, `${path} → ${res.status}`);
      if (res.status === 200 && res.data.rows) assert.ok(res.data.rows.every((row) => !('password_hash' in row) && (row.vendor_id === undefined || row.vendor_id === S.vendor)), path);
    }
    assert.equal((await U.manager.call('GET', `/r/${encodeURIComponent(`cameras${x}`)}`, undefined, f)).status, 404);
    assert.ok((await U.manager.call('POST', '/auth/login', { email: x, password: x })).status < 500);
  }
  assert.equal((await U.manager.get(`/r/cameras?q=${encodeURIComponent("' OR '1'='1")}`, undefined, f)).total, 0, 'a quote is searched for, not run');
  assert.ok(db.val('SELECT COUNT(*) FROM cameras') >= 1 && db.val('SELECT COUNT(*) FROM users') > 1, 'tables are intact');
  assert.equal((await U.other.get('/r/cameras')).rows.some((c) => c.id === cam.id), false, 'another customer still cannot see it');
  await U.manager.del(`/r/cameras/${cam.id}`, undefined, f);
});

test('live updates: the account version moves only for account changes, and platform team work does not reload customers', async () => {
  const v = async (c) => c.get('/changes');
  const before = await v(U.resident); assert.ok('me' in before);
  await U.manager.post('/r/notices', { title: 'Water off at 3', body: 'Maintenance on the tank', audience: { type: 'facility', ids: [] } }, { facility: S.boys });
  const after = await v(U.resident); assert.notEqual(after.v, before.v, 'screens reload'); assert.equal(after.me, before.me, 'but the account does not');
  await new Promise((r) => setTimeout(r, 5)); await U.manager.patch(`/r/residents/${S.first[0]}`, { institute: 'City College' }, { facility: S.boys });
  assert.notEqual((await v(U.resident)).me, after.me, 'a change to the resident moves the account version');
  // The platform team: team changes reload no customer; a plan change reloads every customer.
  const quiet = await v(U.admin);
  await U.platform.post('/platform/team', { name: 'Live Check', email: 'live@platform.test', role: 'viewer', password: 'Live#2026pass' });
  assert.equal((await v(U.admin)).v.split('|')[3], quiet.v.split('|')[3], 'team work does not move the customer counter');
  const plan = (await U.platform.get('/r/plans?size=50')).rows.find((p) => p.code === 'premium');
  await U.platform.patch(`/r/plans/${plan.id}`, { description: 'Every feature, for groups of hostels.' });
  assert.notEqual((await v(U.admin)).v.split('|')[3], quiet.v.split('|')[3], 'a plan change does');
});

test('sign-in: a wrong password and an unknown email get the same answer', async () => {
  const a = await client().fails('POST', '/auth/login', 401, { email: DEMO.manager, password: 'Wrong#2026pass' });
  const b = await client().fails('POST', '/auth/login', 401, { email: 'nobody-here@demo.test', password: 'Wrong#2026pass' });
  assert.equal(a.error, b.error);
  await client().post('/auth/login', { email: DEMO.manager, password: DEMO.password });
});
