// Creates local demo data through the same services the app uses. Refuses to run on a database that already has vendors.
import './app.js';
import { config } from './config.js';
import { db, tx } from './core/db.js';
import { resources } from './core/registry.js';
import { act, bulkAct, create } from './core/engine.js';
import { buildContext, systemContext } from './core/context.js';
import { checkNewPassword } from './core/auth.js';
import { addDays, addMinutes, addMonths, at, clock, nowIso, today } from './core/util.js';
import { recordPayment } from './modules/billing.js';
import { closeRollCall, mark } from './modules/operations.js';
import { runRecurring } from './modules/residents.js';
import { answerSurvey, mySurveys, runSurveys } from './modules/community.js';
import { saveSettings } from './core/settings.js';
import { flushOutbox } from './core/notify.js';

export const DEMO = { password: 'Demo@1234', platform: 'platform@demo.test', admin: 'owner@demo.test', manager: 'manager@demo.test', warden: 'warden@demo.test', accounts: 'accounts@demo.test', maintenance: 'maintenance@demo.test', laundry: 'laundry@demo.test', mess: 'mess@demo.test', gate: '9000000001', resident: '9100000001', parent: '9200000001' };
const R = (n) => Math.round(n * 100);
const FIRST = ['Aarav', 'Vihaan', 'Aditya', 'Arjun', 'Rohan', 'Karthik', 'Ishaan', 'Rahul', 'Nikhil', 'Varun', 'Siddharth', 'Manav', 'Yash', 'Dev', 'Harsh', 'Kunal']; const GIRLS = ['Ananya', 'Diya', 'Isha', 'Kavya', 'Meera', 'Nisha', 'Pooja', 'Riya', 'Sneha', 'Tara', 'Priya', 'Shruti']; const LAST = ['Sharma', 'Patel', 'Reddy', 'Nair', 'Gupta', 'Singh', 'Joshi', 'Iyer', 'Khan', 'Das'];

export function seed({ small = false } = {}) {
  if (config.production) throw new Error('Demo data is not available in production');
  if (db.val('SELECT COUNT(*) FROM vendors')) return false;
  const now = nowIso(); const day0 = today();
  const run = (ctx, name, data) => create(ctx, resources[name], data); const action = (ctx, name, id, a, data = {}) => act(ctx, resources[name], id, a, data);
  const pid = db.insert('users', { name: 'Platform Owner', email: DEMO.platform, password_hash: checkNewPassword(DEMO.password), portal: 'platform', status: 'active', vendor_id: null, created_at: now, updated_at: now });
  const platform = buildContext(db.get('SELECT * FROM users WHERE id=?', pid));
  const planId = (code) => db.val('SELECT id FROM plans WHERE code=?', code);
  const vendor = run(platform, 'vendors', { name: 'Nestway Living', legal_name: 'Nestway Living Pvt Ltd', contact_name: 'Meenal Rao', email: 'hello@demo.test', phone: '9000000000', plan_id: planId('premium'), max_facilities: 10, subscription_until: addMonths(day0, 12), admin_name: 'Meenal Rao', admin_email: DEMO.admin, admin_password: DEMO.password });
  const other = run(platform, 'vendors', { name: 'Blue Gate PG', contact_name: 'Farhan Ali', email: 'info@bluegate.test', phone: '9000000099', plan_id: planId('trial'), subscription_until: addMonths(day0, 12), admin_name: 'Farhan Ali', admin_email: 'owner@bluegate.test', admin_password: DEMO.password });
  const login = (sql, ...p) => buildContext(db.get(`SELECT * FROM users WHERE ${sql}`, ...p));
  let owner = login('email=?', DEMO.admin);
  const fac = (d) => run(owner, 'facilities', { state: 'Karnataka', contact_phone: '9000000010', legal_entity: 'Nestway Living Pvt Ltd', status: 'active', ...d }).id;
  const boys = fac({ name: 'Nestway Boys Hostel', code: 'NBH', type: 'boys', address: '14, 5th Cross, Koramangala', city: 'Bengaluru', pincode: '560034', invoice_prefix: 'NBH', gstin: '29ABCDE1234F1Z5', latitude: 12.9352, longitude: 77.6245, capacity: 60 }); const girls = fac({ name: 'Nestway Girls Hostel', code: 'NGH', type: 'girls', address: '22, 80 Feet Road, Indiranagar', city: 'Bengaluru', pincode: '560038', invoice_prefix: 'NGH', legal_entity: 'Nestway Girls Stay LLP', gstin: '29ABCDE5678G1Z2', latitude: 12.9719, longitude: 77.6412, capacity: 40 });
  const bg = login('email=?', 'owner@bluegate.test'); run(bg, 'facilities', { name: 'Blue Gate PG', code: 'BG1', type: 'coliving', address: '1 Lake Road', city: 'Pune', state: 'Maharashtra', pincode: '411001', contact_phone: '9000000099', legal_entity: 'Blue Gate', invoice_prefix: 'BG', status: 'active' });
  owner = login('email=?', DEMO.admin); const role = (n) => db.val('SELECT id FROM roles WHERE vendor_id=? AND name=?', vendor.id, n);
  const staff = (name, email, phone, r, facs = [boys, girls]) => run(owner, 'users', { name, email, phone, role_id: role(r), facility_ids: facs, status: 'active', password: DEMO.password }).id;
  staff('Rajiv Menon', DEMO.manager, '9000000002', 'Facility Manager'); staff('Suresh Pillai', DEMO.warden, '9000000003', 'Warden', [boys]); staff('Latha Krishnan', 'warden.girls@demo.test', '9000000004', 'Warden', [girls]); staff('Anil Verma', DEMO.accounts, '9000000005', 'Accountant'); staff('Bahadur Thapa', 'gate@demo.test', DEMO.gate, 'Security', [boys]); const fixer = staff('Ramesh Kumar', DEMO.maintenance, '9000000006', 'Maintenance Staff'); staff('Geeta Laundry', DEMO.laundry, '9000000007', 'Laundry Staff'); staff('Chef Mohan', DEMO.mess, '9000000008', 'Mess Staff');
  saveSettings(vendor.id, null, 'electricity', { method: 'meter', rate: 800, split: 'days', abnormal_percent: 50 });

  const head = (c) => db.val('SELECT id FROM charge_heads WHERE vendor_id=? AND code=?', vendor.id, c); const plans = {}; const beds = {};
  const PRICES = { single: [12000, 4000], 'single-ac': [13500, 4000], double: [8500, 4000], 'double-ac': [10000, 4000], triple: [6500, 4000], dormitory: [4500, 4000] };
  for (const id of [boys, girls]) {
    const c = { ...owner, active: [id] };
    for (const [b, levels] of small ? [['A Block', 1]] : [['A Block', 3], ['B Block', 2]]) {
      const block = run(c, 'blocks', { name: b });
      for (let l = 0; l < levels; l++) { const floor = run(c, 'floors', { block_id: block.id, name: l ? `Floor ${l}` : 'Ground floor', level: l }); const base = (b[0] === 'A' ? 100 : 500) + l * 100; const kinds = [['double', base + 1, base + 3, l > 0], ['triple', base + 4, base + 5, false], ['single', base + 6, base + 6, true]]; for (const [type, from, to, ac] of kinds) bulkAct(c, resources.rooms, 'generate', { floor_id: floor.id, from, to, type, ac, bath: type === 'single' ? 'attached' : 'common' }); }
    }
    plans[id] = {};
    for (const [key, [rent, mess]] of Object.entries(PRICES)) { const [type, ac] = key.split('-'); plans[id][key] = run(c, 'fee_plans', { name: `${type[0].toUpperCase()}${type.slice(1)}${ac ? ' AC' : ''} – monthly`, room_type: type, ac: Boolean(ac), frequency: 'monthly', items: [{ head_id: head('rent'), amount: R(rent) }, { head_id: head('mess'), amount: R(mess) }], deposit: R(rent), one_time: [{ head_id: head('admission'), amount: R(1000) }], status: 'active' }).id; }
    beds[id] = db.all("SELECT b.id, r.type, r.ac FROM beds b JOIN rooms r ON r.id=b.room_id WHERE b.facility_id=? ORDER BY r.number, b.code", id);
    for (const [category, hours] of [['electrical', 24], ['plumbing', 24], ['cleaning', 12], ['wifi', 8], ['furniture', 72]]) run(c, 'sla_rules', { category, priority: 'medium', hours, assignee: ['electrical', 'plumbing', 'furniture'].includes(category) ? fixer : null });
    for (const [name, capacity, slot, price] of [['Gym', 8, 60, 0], ['Study room', 12, 120, 0], ['Washing machine', 2, 60, 30], ['Music room', 4, 60, 50]]) run(c, 'amenities', { name, capacity, slot_minutes: slot, open: '06:00', close: '22:00', daily_limit: 1, weekly_limit: 5, price: R(price), cancel_hours: 2, rules: 'Leave the place clean for the next person.' });
    for (const [kind, name, phone] of [['ambulance', 'City Ambulance', '108'], ['police', 'Police control room', '112'], ['fire', 'Fire station', '101'], ['hospital', 'Lakeside Hospital', '080-40001234'], ['doctor', 'Dr. Kamala (on call)', '9880000000']]) run(c, 'emergency_contacts', { kind, name, phone });
    for (const [item, unit, rate] of [['Shirt / T-shirt', 'piece', 12], ['Trousers', 'piece', 15], ['Bed sheet', 'piece', 20], ['Mixed wash', 'kg', 60]]) run(c, 'laundry_rates', { item, unit, rate: R(rate) }); run(c, 'laundry_plans', { name: 'Monthly 40', price: R(450), unit: 'piece', limit_qty: 40, extra_rate: R(12) });
    for (const [name, category, unit, level, qty] of [['Floor cleaner', 'cleaning', 'litre', 10, 25], ['Bed sheets', 'linen', 'pcs', 20, 60], ['Hand wash', 'toiletries', 'bottle', 15, 18]]) { const s = run(c, 'stock_items', { name, category, unit, reorder_level: level }); action(c, 'stock_items', s.id, 'stock_in', { qty, note: 'Opening stock' }); }
    run(c, 'guest_rooms', { name: 'Guest room 1', type: 'standard', capacity: 2, tariff: R(1200) }); run(c, 'guest_rooms', { name: 'Guest room 2', type: 'family', capacity: 4, tariff: R(2000) });
    const MENU = { breakfast: [['Idli and sambar', 'Boiled eggs'], ['Poha', 'Fruit bowl'], ['Aloo paratha', 'Curd'], ['Masala dosa', 'Chutney'], ['Upma', 'Banana'], ['Puri bhaji', 'Tea'], ['Bread omelette', 'Juice']], lunch: [['Dal, rice and roti', 'Aloo gobi'], ['Rajma rice', 'Salad'], ['Sambar rice', 'Beans poriyal'], ['Chole and roti', 'Jeera rice'], ['Veg pulao', 'Raita'], ['Kadhi rice', 'Bhindi fry'], ['Veg biryani', 'Salan']], snacks: [['Samosa'], ['Bhel puri'], ['Vada pav'], ['Biscuits and tea'], ['Onion pakora'], ['Sandwich'], ['Cake']], dinner: [['Paneer butter masala', 'Roti'], ['Egg curry', 'Rice'], ['Mixed veg', 'Dal'], ['Chicken curry', 'Roti'], ['Veg fried rice', 'Manchurian'], ['Dal makhani', 'Naan'], ['Khichdi', 'Papad']] };
    for (const [meal, week] of Object.entries(MENU)) week.forEach((d, i) => run(c, 'menus', { kind: 'cycle', week: 1, weekday: String(i + 1), meal, dishes: d.map((name) => ({ name, tag: /egg|chicken|omelette/i.test(name) ? 'non_veg' : 'veg' })) }));
    db.all('SELECT id, number FROM rooms WHERE facility_id=? ORDER BY number', id).slice(0, small ? 2 : 12).forEach((r) => { for (const cat of ['fan', 'almirah']) run(c, 'assets', { category: cat, tag: `${id === boys ? 'NBH' : 'NGH'}-${cat.toUpperCase()}-${r.number}`, room_id: r.id, condition: 'good', cost: R(cat === 'fan' ? 1800 : 6500), purchase_date: addMonths(day0, -14), warranty_until: addMonths(day0, 10) }); });
  }

  // Residents join over the past months, so ledgers, history and trends have real content.
  let n = 0; const people = [];
  for (const id of [boys, girls]) {
    const names = id === boys ? FIRST : GIRLS; const count = small ? 3 : id === boys ? 30 : 16;
    for (let i = 0; i < count; i++) {
      n++; const c = { ...owner, active: [id] }; const bed = beds[id][i]; const start = i === 0 ? addMonths(day0, -2) : addDays(day0, -((i * 17) % 110) - 4);
      const r = run(c, 'residents', { name: `${names[i % names.length]} ${LAST[(i * 3 + n) % LAST.length]}`, phone: `91${String(n).padStart(8, '0')}`, email: `resident${n}@demo.test`, gender: id === boys ? 'male' : 'female', dob: addDays(addMonths(day0, -12 * 20), i * 9), occupation: i % 4 ? 'student' : 'working', institute: i % 4 ? 'Christ College' : 'Infotech Park', address: 'Permanent address on record', guardian_name: `Parent of ${names[i % names.length]}`, guardian_phone: `92${String(n).padStart(8, '0')}`, guardian_relation: 'Father', emergency_name: 'Family contact', emergency_phone: `93${String(n).padStart(8, '0')}`, emergency_relation: 'Uncle', food_pref: ['veg', 'non_veg', 'veg', 'jain'][i % 4] });
      clock.set(at(start, '11:00').toISOString()); run({ ...systemContext(vendor.id), active: [id] }, 'allotments', { resident_id: r.id, bed_id: bed.id, fee_plan_id: plans[id][bed.ac ? `${bed.type}-ac` : bed.type], start_date: start, lock_in_months: 3 });
      for (let m = `${addMonths(`${start.slice(0, 7)}-01`, 1)}`; m <= day0; m = addMonths(m, 1)) people.push({ m, id });
      people[r.id] = { r, id, start }; clock.set(null);
    }
  }
  // Monthly bills and payments, replayed in date order.
  const months = [...new Set(people.filter((p) => p?.m).map((p) => p.m))].sort();
  for (const m of months) for (const id of [boys, girls]) { clock.set(at(m, '10:00').toISOString()); runRecurring(systemContext(vendor.id, [id]), id, m); }
  clock.set(null); const ids = people.map((p, k) => (p?.r ? k : 0)).filter(Boolean);
  ids.forEach((rid, k) => { for (const inv of db.all('SELECT id, date, total FROM invoices WHERE resident_id=? ORDER BY id', rid)) { const last = inv.date >= addDays(day0, -25); if (k === 0 ? last : last ? k % 3 === 0 : k % 7 === 0 && inv.date > addDays(day0, -60)) continue; const pay = addDays(inv.date, 2 + (k % 5)); const d = pay > day0 ? day0 : pay; clock.set(at(d, '12:00').toISOString()); recordPayment(systemContext(vendor.id), { residentId: rid, facilityId: people[rid].id, amount: inv.total, mode: ['upi', 'bank_transfer', 'cash', 'card'][k % 4], reference: k % 4 === 2 ? null : `SEED${rid}${inv.id}`, date: d, invoiceIds: [inv.id] }); } });
  clock.set(null);

  // Two weeks of night roll calls.
  for (let d = small ? 2 : 14; d >= 1; d--) for (const id of [boys, girls]) {
    const date = addDays(day0, -d); clock.set(at(date, '21:35').toISOString()); const c = systemContext(vendor.id, [id]); const call = db.insert('roll_calls', { vendor_id: vendor.id, facility_id: id, name: 'Night roll call', date, time: '21:30', status: 'open', created_at: nowIso(), updated_at: nowIso() }); const row = db.get('SELECT * FROM roll_calls WHERE id=?', call);
    for (const p of db.all("SELECT r.id FROM residents r JOIN allotments a ON a.resident_id=r.id AND a.status='active' WHERE r.facility_id=? AND a.start_date<=?", id, date)) if ((p.id * 7 + d * 3) % 19) mark(c, row, p.id, (p.id + d) % 13 ? 'present' : 'late', 'manual'); closeRollCall(c, row);
  }
  clock.set(null);
  const client = (rid) => login("portal='resident' AND resident_id=?", rid); const first = ids.filter((x) => people[x].id === boys);
  const wardenCtx = login('email=?', DEMO.warden); const fixerCtx = login('email=?', DEMO.maintenance);
  const back = (days, fn) => { clock.set(addMinutes(nowIso(), -days * 1440)); try { return fn(); } finally { clock.set(null); } };
  [['Fan makes a loud noise', 'electrical', 9], ['Tap is leaking', 'plumbing', 7], ['Wi-Fi drops every evening', 'wifi', 5], ['Cupboard door is broken', 'furniture', 3], ['Corridor light is off', 'electrical', 1]].forEach(([title, category, days], k) => {
    const c = client(first[k % first.length]); const row = back(days, () => run(c, 'complaints', { title, category, description: `${title}. Please check it soon.`, priority: 'medium', location: 'room' }));
    if (k < 2) { back(days - 1, () => action(fixerCtx, 'complaints', row.id, 'resolve', { note: 'Repaired and tested' })); back(days - 2, () => action(c, 'complaints', row.id, 'rate', { rating: 5 - k, note: 'Quick work' })); } else if (k === 3) back(2, () => action(fixerCtx, 'complaints', row.id, 'start', { note: 'Ordered a new hinge' }));
  });
  const leave = run(client(first[1]), 'leaves', { type: 'home', from_at: at(addDays(day0, 1), '09:00').toISOString(), to_at: at(addDays(day0, 3), '18:00').toISOString(), destination: 'Mysuru', reason: 'Family function', meal_optout: true });
  action(login("portal='parent' AND id=(SELECT user_id FROM guardians WHERE resident_id=?)", first[1]), 'leaves', leave.id, 'parent_approve');
  run(wardenCtx, 'parcels', { resident_id: first[0], courier: 'BlueDart', tracking: 'BD88213', shelf: 'A2' }); run(wardenCtx, 'parcels', { resident_id: first[2], courier: 'Amazon', shelf: 'B1' });
  run(client(first[0]), 'visitors', { name: 'Sunita Sharma', phone: '9811111111', relation: 'Parent', gender: 'female', visit_date: addDays(day0, 1), from_time: '10:00', to_time: '12:00', save: true });
  run(client(first[0]), 'suggestions', { title: 'Add a water cooler on floor 2', category: 'facilities', details: 'The ground floor cooler is always crowded.' }); run(client(first[2]), 'suggestions', { title: 'More fruit at breakfast', category: 'food', anonymous: true });
  for (const id of [boys, girls]) { const c = { ...owner, active: [id] }; run(c, 'notices', { title: 'Water tank cleaning on Sunday', body: 'Water supply will be off from 10 am to 1 pm on Sunday. Please store water in advance.', category: 'maintenance', audience: { type: 'facility', ids: [] }, pinned: true }); run(c, 'notices', { title: 'Updated gate timings', body: 'The gate closes at 10 pm every day. Please carry your gate pass if you return later.', category: 'rule', audience: { type: 'facility', ids: [] } }); runSurveys(systemContext(vendor.id, [id]), id); run(c, 'enquiries', { name: 'Sanjay Bhat', phone: '9844444444', source: 'website', room_type: 'double', follow_up: day0 }); }
  ids.slice(0, small ? 2 : 18).forEach((rid, k) => { const c = client(rid); const s = mySurveys(c)[0]; if (s) answerSurvey(c, s.id, '', s.questions.map((_, q) => 3 + ((k + q) % 3))); for (let d = 0; d < 2; d++) for (const [m, dish] of [['breakfast', 'Idli and sambar'], ['dinner', 'Paneer butter masala']]) run(c, 'meal_ratings', { date: addDays(day0, -d), meal: m, rating: 3 + ((k + d) % 3), dish }); });
  const prev = addMonths(`${day0.slice(0, 7)}-01`, -1).slice(0, 7); db.all('SELECT DISTINCT room_id FROM beds WHERE facility_id=? ORDER BY room_id LIMIT 5', boys).forEach((b, k) => run({ ...owner, active: [boys] }, 'meter_readings', { room_id: b.room_id, month: prev, previous: 1000 + k * 40, current: 1090 + k * 55 }));
  run({ ...owner, active: [boys] }, 'discipline', { resident_id: first[3 % first.length], incident_date: addDays(day0, -1), category: 'noise', description: 'Loud music after midnight despite a reminder.' });
  flushOutbox(5000);
  return { vendor: vendor.id, other: other.id, boys, girls, first };
}

if (process.argv[1]?.endsWith('seed.js')) {
  const done = tx(() => seed());
  console.log(done ? `Demo data created.\n\nEmail sign-in (password ${DEMO.password}):\n  ${[DEMO.platform, DEMO.admin, DEMO.manager, DEMO.warden, DEMO.accounts, DEMO.maintenance, DEMO.laundry, DEMO.mess].join('\n  ')}\n\nMobile OTP sign-in (the code is shown on screen):\n  resident ${DEMO.resident}\n  parent ${DEMO.parent}\n  gate ${DEMO.gate}` : 'The database already has data. Delete the data folder to start again.');
}
