import { f } from '../../../shared/fields.js';
import { hydrate, resource, resources } from '../core/registry.js';
import { db } from '../core/db.js';
import { change, insert } from '../core/engine.js';
import { audit } from '../core/context.js';
import { checkNewPassword, endUserSessions } from '../core/auth.js';
import { ROLE_TEMPLATES, MODULES, ACTIONS } from '../core/permissions.js';
import { copySettings } from '../core/settings.js';
import { bad, conflict, fieldError, forbidden } from '../core/util.js';
import { DEFAULT_HEADS } from './billing-defaults.js';
import { DEFAULT_FINES } from './charges.js';

/** The organisation's owner logins: staff with its built-in Owner role. */
export const ownerLogins = (vendorId) => db.all("SELECT u.id, u.name FROM users u JOIN roles r ON r.id=u.role_id WHERE u.vendor_id=? AND u.portal='staff' AND r.vendor_id=? AND r.system=1", vendorId, vendorId);

export const GST_RE = '^\\d{2}[A-Z]{5}\\d{4}[A-Z][A-Z\\d]Z[A-Z\\d]$';
/** Setup lists that can be copied between facilities: which columns identify a record, and whether the copy replaces an existing one. */
const COPIES = {
  fee_plans: { label: 'Fee plans', by: ['name'] }, menus: { label: 'Food menu', by: ['kind', 'week', 'weekday', 'date', 'meal'] }, amenities: { label: 'Amenities', by: ['name'] }, sla_rules: { label: 'Complaint rules', by: ['category', 'priority'], replace: true }, fine_types: { label: 'Fine types', by: ['code'], replace: true },
  laundry_rates: { label: 'Laundry rates', by: ['item'] }, laundry_plans: { label: 'Laundry plans', by: ['name'] }, response_checklists: { label: 'Emergency checklists', by: ['type'], replace: true }, emergency_contacts: { label: 'Emergency contacts', by: ['name'] },
};
function copyLists(ctx, names, from, to) {
  let n = 0;
  for (const name of names) {
    const { by, replace } = COPIES[name]; const keys = resources[name].columns.map(([k]) => k);
    for (const row of db.all(`SELECT * FROM ${name} WHERE facility_id=?`, from)) {
      const data = hydrate(resources[name], Object.fromEntries(keys.map((k) => [k, row[k]])));
      // A rule can only name staff who work in the new facility.
      if (data.assignee && !JSON.parse(db.val('SELECT facility_ids FROM users WHERE id=?', data.assignee) || '[]').includes(to)) data.assignee = null;
      const old = db.val(`SELECT id FROM ${name} WHERE facility_id=? AND ${by.map((k) => `${k} IS NOT DISTINCT FROM ?`).join(' AND ')}`, to, ...by.map((k) => row[k]));
      if (old && !replace) continue;
      if (old) change(ctx, name, old, data, 'copy settings'); else insert(ctx, name, { ...data, facility_id: to }); n++;
    }
  }
  return n;
}
export const ROOM_TYPES = ['single', 'double', 'triple', 'dormitory'];
const ACTIVE = f.select('Status', ['active', 'inactive'], { default: 'active', list: true, filter: true });

resource('vendors', {
  title: 'Organisation', plural: 'Organisations', scope: 'platform', module: 'platform', label: 't.name', search: ['email', 'phone'],
  fields: {
    name: f.text('Business name', { required: true, list: true }), legal_name: f.text('Legal name'), contact_name: f.text('Contact person', { required: true, list: true }),
    email: f.email('Email', { required: true, list: true }), phone: f.phone('Phone', { required: true, list: true }),
    logo: f.file('Logo'), brand_color: f.color('Brand colour', { default: '#1557c7' }),
    plan_id: f.ref('Subscription plan', 'plans', { required: true, list: true, filter: true, platformEdit: true, help: 'The plan sets the features, the facility limit and any free trial' }),
    plan: f.text('', { form: false, secret: true }), // the plan's code, kept for older reports
    subscription_until: f.date('Subscription valid until', { list: true, platformEdit: true, help: 'Blank: the free trial length of the plan, or no end date' }),
    max_facilities: f.number('Facility limit', { min: 1, integer: true, platformEdit: true, help: 'Blank: the limit of the plan' }),
    status: f.select('Status', ['active', 'suspended'], { default: 'active', list: true, filter: true, platformEdit: true }),
    admin_name: f.text('Admin name', { required: true, create: true, virtual: true }), admin_email: f.email('Admin login email', { required: true, create: true, virtual: true }),
    admin_password: f.password('Admin password', { required: true, create: true, virtual: true, help: 'At least 8 characters with a letter and a number' }),
  },
  computed: { facilities: { label: 'Facilities', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM facilities WHERE vendor_id=t.id' } },
  hooks: {
    // A vendor may edit its own profile and branding, but not its subscription.
    before(ctx, data, prev) {
      if (prev && ctx.portal !== 'platform') return { plan_id: prev.plan_id, plan: prev.plan, status: prev.status, max_facilities: prev.max_facilities, subscription_until: prev.subscription_until };
      // A new plan brings its code, its facility limit and (for a new customer) its free trial, unless they were typed in.
      const planId = data.plan_id ?? prev?.plan_id; if (!planId || (prev && data.plan_id == null)) return {};
      const plan = db.get('SELECT * FROM plans WHERE id=?', planId); if (!plan) throw fieldError('plan_id', 'Choose a plan');
      if (plan.status !== 'active' && plan.id !== prev?.plan_id) throw fieldError('plan_id', 'This plan is archived. Choose another plan.');
      const out = { plan: plan.code };
      if (data.max_facilities == null && (!prev || plan.id !== prev.plan_id)) out.max_facilities = plan.max_facilities;
      if (!prev && data.subscription_until == null && plan.trial_days > 0) out.subscription_until = new Date(Date.now() + plan.trial_days * 864e5).toISOString().slice(0, 10);
      return out;
    },
    created(ctx, vendor, data) {
      const vctx = { ...ctx, vendorId: vendor.id };
      let adminRole;
      for (const r of ROLE_TEMPLATES) { const role = insert(vctx, 'roles', r); adminRole ??= role.id; }
      for (const h of DEFAULT_HEADS) insert(vctx, 'charge_heads', h);
      if (db.get("SELECT 1 x FROM users WHERE email=? AND portal IN ('staff','platform')", data.admin_email)) throw fieldError('admin_email', 'This email already has an account');
      insert(vctx, 'users', { name: data.admin_name, email: data.admin_email, password_hash: checkNewPassword(data.admin_password), portal: 'staff', role_id: adminRole, status: 'active' });
    },
    // The contact person is the owner: their name and the owner's login name are kept the same. Saving the organisation
    // renames the owner's login (with several owner logins, only the one still carrying the old contact name).
    updated(ctx, vendor, prev) {
      const name = vendor.contact_name?.trim(); if (!name) return;
      const owners = ownerLogins(vendor.id); const rename = owners.length === 1 ? owners : owners.filter((o) => o.name === prev.contact_name);
      for (const o of rename) if (o.name !== name) db.run('UPDATE users SET name=? WHERE id=?', name, o.id);
    },
  },
});

/**
 * Setup that belongs only to a facility and goes with it when it is deleted, children before parents.
 * Everything else facility-scoped (residents, money, gate records and so on) is history, and keeps a facility from being deleted.
 */
const FACILITY_SETUP = ['beds', 'rooms', 'floors', 'blocks', 'fee_revisions', 'fee_plans', 'menus', 'fine_types', 'laundry_rates', 'laundry_plans', 'sla_rules',
  'emergency_contacts', 'response_checklists', 'amenities', 'guest_rooms', 'devices', 'stock_items', 'report_schedules', 'cameras'];
const listOf = (parts) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]);
function removeFacility(ctx, fac) {
  const kept = []; const first = ['residents', 'allotments', 'invoices', 'payments'];
  const order = [...first.map((n) => resources[n]), ...Object.values(resources).filter((d) => !first.includes(d.name))];
  for (const d of order) {
    if (d.scope !== 'facility' || FACILITY_SETUP.includes(d.name)) continue;
    const n = Number(db.val(`SELECT COUNT(*) FROM ${d.table} WHERE facility_id=?`, fac.id));
    if (n) kept.push(`${n} ${(n === 1 ? d.title : d.plural).toLowerCase()}`);
  }
  const ledger = Number(db.val('SELECT COUNT(*) FROM ledger WHERE facility_id=?', fac.id));
  if (ledger) kept.push(`${ledger} account ${ledger === 1 ? 'entry' : 'entries'}`);
  if (kept.length) throw conflict(`${fac.name} still has ${listOf(kept.length > 4 ? [...kept.slice(0, 4), 'other records'] : kept)}. Deactivate it instead, so this history is kept.`);
  for (const t of FACILITY_SETUP) db.run(`DELETE FROM ${resources[t].table} WHERE facility_id=?`, fac.id);
  db.run('DELETE FROM settings WHERE facility_id=?', fac.id);
  db.run('DELETE FROM notification_rules WHERE facility_id=?', fac.id);
  for (const u of db.all("SELECT id, facility_ids FROM users WHERE vendor_id=? AND facility_ids LIKE ?", ctx.vendorId, `%${fac.id}%`)) {
    let ids; try { ids = JSON.parse(u.facility_ids || '[]'); } catch { continue; }
    if (ids.includes(fac.id)) db.run('UPDATE users SET facility_ids=? WHERE id=?', JSON.stringify(ids.filter((x) => x !== fac.id)), u.id);
  }
  ctx.facilityIds = ctx.facilityIds.filter((x) => x !== fac.id);
}

/**
 * Staff who can work in a facility (the last step after creating one). Owners see every facility, so they are not listed.
 * `fixed` says why a box cannot be changed: a manager can only move staff below their own role, and staff need at least one facility.
 */
export function facilityStaff(ctx, facilityId) {
  const rows = db.all(`SELECT u.id, u.name, u.email, u.phone, u.facility_ids, u.block_ids, u.floor_ids, r.name role, r.level
    FROM users u JOIN roles r ON r.id=u.role_id WHERE u.vendor_id=? AND u.portal='staff' AND u.status='active' AND COALESCE(r.system, 0)=0 ORDER BY r.level DESC, r.name, u.name`, ctx.vendorId);
  const names = Object.fromEntries(db.all('SELECT id, name FROM facilities WHERE vendor_id=?', ctx.vendorId).map((x) => [x.id, x.name]));
  return rows.map((u) => {
    const ids = parseIds(u.facility_ids); const here = ids.includes(facilityId);
    const fixed = !ctx.owner && (u.level ?? 0) >= ctx.level ? 'Same or higher role than yours' : here && ids.length === 1 ? 'Works only here' : null;
    return { id: u.id, name: u.name, role: u.role, contact: u.email ?? u.phone, here, fixed, elsewhere: ids.filter((x) => x !== facilityId).map((x) => names[x]).filter(Boolean),
      limited: parseIds(u.block_ids).length > 0 || parseIds(u.floor_ids).length > 0 };
  });
}
const parseIds = (v) => { try { const x = typeof v === 'string' ? JSON.parse(v || '[]') : v ?? []; return Array.isArray(x) ? x.map(Number) : []; } catch { return []; } };
/** Gives exactly the chosen staff this facility, leaving their other facilities as they are. */
export function setFacilityStaff(ctx, facilityId, userIds) {
  if (!Array.isArray(userIds) || userIds.some((x) => !Number.isInteger(Number(x)))) throw bad('Choose staff from the list');
  const want = new Set(userIds.map(Number)); let added = 0; let removed = 0;
  const list = facilityStaff(ctx, facilityId); const known = new Set(list.map((u) => u.id));
  if ([...want].some((x) => !known.has(x))) throw bad('Choose staff from the list');
  for (const u of list) {
    if (want.has(u.id) === u.here || u.fixed) continue;
    const ids = parseIds(db.val('SELECT facility_ids FROM users WHERE id=?', u.id));
    change(ctx, 'users', u.id, { facility_ids: u.here ? ids.filter((x) => x !== facilityId) : [...ids, facilityId] }, u.here ? 'removed from facility' : 'added to facility');
    if (u.here) removed++; else added++;
  }
  const now = facilityStaff(ctx, facilityId).filter((u) => u.here).length;
  return { added, removed, staff: now, message: added || removed ? `${now} staff ${now === 1 ? 'works' : 'work'} here now` : 'No change to staff' };
}

resource('facilities', {
  title: 'Facility', plural: 'Facilities', scope: 'vendor', module: 'facilities', label: 't.name', search: ['code', 'city'], sort: 't.name', optionsWhere: "t.status='active'",
  unique: ['vendor_id, code', 'vendor_id, invoice_prefix'], duplicate: 'Another facility already uses this code or invoice prefix',
  deleteNote: 'Its blocks, floors, rooms, beds and settings are deleted with it. This cannot be undone. A facility with residents, payments or other history cannot be deleted.',
  portal: { resident: { options: true }, parent: { options: true } },
  fields: {
    name: f.text('Facility name', { required: true, list: true }), code: f.text('Short code', { required: true, max: 10, pattern: '^[A-Za-z0-9-]+$', patternHint: 'can use letters, numbers and hyphens', list: true }),
    type: f.select('Type', [{ value: 'boys', label: 'Boys' }, { value: 'girls', label: 'Girls' }, { value: 'coliving', label: 'Co-living' }, { value: 'working', label: 'Working professionals' }], { required: true, list: true, filter: true }),
    capacity: f.number('Planned capacity (beds)', { min: 1, integer: true }), address: f.textarea('Address', { required: true }), city: f.text('City', { required: true, list: true }),
    state: f.text('State', { required: true }), pincode: f.text('PIN code', { pattern: '^[1-9]\\d{5}$', patternHint: 'must be 6 digits', required: true }),
    contact_phone: f.phone('Contact phone', { required: true }), contact_email: f.email('Contact email'), logo: f.file('Logo'),
    legal_entity: f.text('Legal entity on invoices', { required: true }), gstin: f.text('GSTIN', { pattern: GST_RE, patternHint: 'must be a valid 15-character GSTIN' }),
    invoice_prefix: f.text('Invoice prefix', { required: true, max: 6, pattern: '^[A-Z0-9]+$', patternHint: 'can use capital letters and numbers' }),
    latitude: f.number('Latitude', { min: -90, max: 90, help: 'Fill both with "Use my current location" below' }), longitude: f.number('Longitude', { min: -180, max: 180 }), status: ACTIVE,
  },
  computed: {
    beds: { label: 'Beds', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM beds WHERE facility_id=t.id' },
    occupied: { label: 'Occupied', type: 'number', list: true, sql: "SELECT COUNT(*) FROM beds WHERE facility_id=t.id AND status='occupied'" },
  },
  hooks: {
    before(ctx, data, prev) {
      if (!prev) {
        if (!ctx.owner) throw forbidden('Only the owner can create facilities');
        const max = db.val('SELECT max_facilities FROM vendors WHERE id=?', ctx.vendorId);
        if (max && db.val('SELECT COUNT(*) FROM facilities WHERE vendor_id=?', ctx.vendorId) >= max) throw conflict(`Your plan allows ${max} facilities. Contact support to add more.`);
        ctx.facilityIds = [...ctx.facilityIds];
      } else if (data.status === 'inactive' && prev.status === 'active' && db.val("SELECT COUNT(*) FROM allotments WHERE facility_id=? AND status='active'", prev.id)) throw conflict('Residents still live here. Move or check them out first.');
    },
    remove: removeFacility,
    created(ctx, row) { ctx.facilityIds.push(row.id); for (const [code, name, amount] of DEFAULT_FINES) insert(ctx, 'fine_types', { facility_id: row.id, code, name, amount, status: 'active' }); },
  },
  actions: {
    copy_settings: { label: 'Copy settings from…', fields: { from: f.ref('Copy from facility', 'facilities', { required: true }), lists: f.multi('Also copy', Object.entries(COPIES).map(([value, x]) => ({ value, label: x.label })), { default: Object.keys(COPIES), help: 'Records with the same name are kept. Complaint rules, fine types and checklists are replaced.' }) }, run(ctx, row, d) { if (d.from === row.id) throw fieldError('from', 'Choose a different facility'); copySettings(ctx.vendorId, d.from, row.id); const n = copyLists(ctx, d.lists ?? [], d.from, row.id); audit(ctx, 'copy settings', 'facilities', row.id, null, { from: d.from, lists: d.lists, records: n }, row.id); return { message: `Settings and ${n} records copied` }; } },
  },
});

resource('blocks', { title: 'Block', plural: 'Blocks', module: 'facilities', label: 't.name', sort: 't.name', importable: true, unique: ['facility_id, name'], duplicate: 'This block already exists', fields: { name: f.text('Block name', { required: true, max: 50, list: true }) }, computed: { rooms: { label: 'Rooms', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM rooms r JOIN floors fl ON fl.id=r.floor_id WHERE fl.block_id=t.id' } } });
resource('floors', {
  title: 'Floor', plural: 'Floors', module: 'facilities', label: "(SELECT name FROM blocks WHERE id=t.block_id)||' / '||t.name", sort: 't.block_id, t.level', importable: true, unique: ['block_id, name'], duplicate: 'This floor already exists in the block',
  fields: { block_id: f.ref('Block', 'blocks', { required: true, list: true, filter: true }), name: f.text('Floor name', { required: true, max: 50, list: true }), level: f.number('Level (0 = ground)', { required: true, min: -3, max: 100, integer: true, list: true }) },
});

const roomFields = {
  type: f.select('Room type', ROOM_TYPES, { required: true, list: true, filter: true }), ac: f.bool('Air conditioned', { list: true, filter: true }),
  bath: f.select('Bathroom', ['attached', 'common'], { default: 'common', list: true, filter: true }),
};
const bedsFor = { single: 1, double: 2, triple: 3 };
function makeRoom(ctx, data, beds) {
  const room = insert(ctx, 'rooms', { status: 'active', ...data });
  for (let i = 0; i < beds; i++) insert(ctx, 'beds', { facility_id: room.facility_id, room_id: room.id, code: i < 26 ? String.fromCharCode(65 + i) : `B${i + 1}`, status: 'available' });
  return room;
}
resource('rooms', {
  title: 'Room', plural: 'Rooms', module: 'facilities', label: 't.number', sort: 't.floor_id, t.number', importable: true, unique: ['facility_id, number'], duplicate: 'This room number already exists in the facility',
  portal: { resident: { options: true }, parent: {} },
  fields: {
    floor_id: f.ref('Floor', 'floors', { required: true, list: true, filter: true }), number: f.text('Room number', { required: true, max: 20, list: true }), ...roomFields,
    beds_count: f.number('Beds to create', { create: true, virtual: true, min: 0, max: 60, integer: true, help: 'Leave blank to use the room type' }), status: ACTIVE, notes: f.textarea('Notes'),
  },
  computed: { beds: { label: 'Beds', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM beds WHERE room_id=t.id' }, free: { label: 'Free', type: 'number', list: true, sql: "SELECT COUNT(*) FROM beds WHERE room_id=t.id AND status='available'" } },
  hooks: {
    created(ctx, room, data) { const n = data.beds_count ?? bedsFor[data.type] ?? 4; for (let i = 0; i < n; i++) insert(ctx, 'beds', { facility_id: room.facility_id, room_id: room.id, code: i < 26 ? String.fromCharCode(65 + i) : `B${i + 1}`, status: 'available' }); },
    before(ctx, data, prev) { if (prev && data.status === 'inactive' && prev.status === 'active' && db.val("SELECT COUNT(*) FROM beds WHERE room_id=? AND status IN ('occupied','reserved')", prev.id)) throw conflict('This room has occupied or reserved beds'); },
    remove(ctx, room) { if (db.val("SELECT COUNT(*) FROM beds WHERE room_id=? AND status<>'available'", room.id)) throw conflict('Only rooms whose beds are all available can be deleted'); if (db.val('SELECT COUNT(*) FROM allotments WHERE bed_id IN (SELECT id FROM beds WHERE room_id=?)', room.id)) throw conflict('This room has stay history. Deactivate it instead.'); db.run('DELETE FROM beds WHERE room_id=?', room.id); },
  },
  bulk: {
    generate: {
      label: 'Generate rooms', help: 'Creates a range of rooms with beds, for example 101 to 110.',
      fields: {
        floor_id: f.ref('Floor', 'floors', { required: true }), prefix: f.text('Number prefix', { max: 10 }), from: f.number('From number', { required: true, min: 0, max: 99999, integer: true }), to: f.number('To number', { required: true, min: 0, max: 99999, integer: true }),
        ...Object.fromEntries(Object.entries(roomFields).map(([k, x]) => [k, { ...x, list: undefined }])), beds: f.number('Beds per room', { min: 1, max: 60, integer: true, help: 'Leave blank to use the room type' }),
      },
      run(ctx, d) {
        if (d.to < d.from) throw fieldError('to', 'Must be the same as or after the first number');
        if (d.to - d.from >= 200) throw bad('Create up to 200 rooms at a time');
        const n = d.beds ?? bedsFor[d.type] ?? 4;
        for (let i = d.from; i <= d.to; i++) makeRoom(ctx, { facility_id: d.facility_id, floor_id: d.floor_id, number: `${d.prefix ?? ''}${i}`, type: d.type, ac: d.ac, bath: d.bath }, n);
        return { message: `Created ${d.to - d.from + 1} rooms with ${n} beds each` };
      },
    },
  },
});

/** Whether a hostel (type column) is not for a resident (gender column): women in a boys hostel, men in a girls hostel. */
export const wrongHostel = (type, gender) => `((${type}='boys' AND ${gender}='female') OR (${type}='girls' AND ${gender}='male'))`;
/* ---------- building layout: blocks, floors and rooms in one go (the step after creating a facility) ---------- */
/** Room numbers by floor: ground floor 101, 102…, floor 1 201…, with the block's prefix (A101) when a facility has several blocks. */
export const roomNumber = (prefix, level, i) => `${prefix ?? ''}${(level + 1) * 100 + i}`;
const text = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);
const int = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
/**
 * Creates the blocks, floors and rooms (with beds) of a facility from a plan:
 * { blocks: [{ name, prefix, floors: [{ name, level, rooms, type, ac, bath, beds }] }] }.
 * Blocks and floors that already exist (same name) are reused. All or nothing: a room number already in use stops it.
 */
export function buildLayout(ctx, facilityId, plan) {
  const blocks = Array.isArray(plan?.blocks) ? plan.blocks : [];
  if (!blocks.length || blocks.length > 20) throw bad('Add between 1 and 20 blocks');
  const numbers = new Set(db.all('SELECT number FROM rooms WHERE facility_id=?', facilityId).map((r) => r.number.toUpperCase()));
  const clash = []; const work = []; let rooms = 0; let beds = 0;
  for (const [bi, b] of blocks.entries()) {
    const name = text(b.name, 50); if (!name) throw bad(`Block ${bi + 1}: enter a name of up to 50 characters`);
    const prefix = b.prefix ? text(String(b.prefix).toUpperCase(), 6) : ''; if (prefix === null || (prefix && !/^[A-Z0-9-]+$/.test(prefix))) throw bad(`${name}: the room number prefix can use letters, numbers and hyphens`);
    const floors = Array.isArray(b.floors) ? b.floors : []; if (!floors.length || floors.length > 60) throw bad(`${name}: add between 1 and 60 floors`);
    const seen = new Set();
    for (const fl of floors) {
      const fname = text(fl.name, 50); const level = int(fl.level, 0, 59); const count = int(fl.rooms ?? 0, 0, 99);
      if (!fname || level === null || count === null) throw bad(`${name}: check the floors (levels 0 to 59, up to 99 rooms a floor)`);
      if (seen.has(level)) throw bad(`${name}: two floors have level ${level}`); seen.add(level);
      if (count && !ROOM_TYPES.includes(fl.type)) throw bad(`${name}, ${fname}: choose a room type`);
      const per = fl.beds == null ? bedsFor[fl.type] ?? 4 : int(fl.beds, 1, 60); if (count && per === null) throw bad(`${name}, ${fname}: beds per room must be 1 to 60`);
      for (let i = 1; i <= count; i++) { const n = roomNumber(prefix, level, i); if (numbers.has(n.toUpperCase())) clash.push(n); numbers.add(n.toUpperCase()); }
      rooms += count; beds += count * (per ?? 0);
      work.push({ block: name, floor: fname, level, count, prefix, type: fl.type, ac: Boolean(fl.ac), bath: fl.bath === 'attached' ? 'attached' : 'common', per });
    }
  }
  if (rooms > 1000) throw bad('Create up to 1000 rooms at a time');
  if (clash.length) throw conflict(`These room numbers are already used: ${clash.slice(0, 8).join(', ')}${clash.length > 8 ? ` and ${clash.length - 8} more` : ''}. Change the prefix.`);
  const blockIds = new Map(); let newBlocks = 0; let newFloors = 0;
  for (const w of work) {
    if (!blockIds.has(w.block)) {
      let id = db.val('SELECT id FROM blocks WHERE facility_id=? AND lower(name)=lower(?)', facilityId, w.block);
      if (!id) { id = insert(ctx, 'blocks', { facility_id: facilityId, name: w.block }).id; newBlocks++; }
      blockIds.set(w.block, id);
    }
    const blockId = blockIds.get(w.block);
    let floorId = db.val('SELECT id FROM floors WHERE block_id=? AND lower(name)=lower(?)', blockId, w.floor);
    if (!floorId) { floorId = insert(ctx, 'floors', { facility_id: facilityId, block_id: blockId, name: w.floor, level: w.level }).id; newFloors++; }
    for (let i = 1; i <= w.count; i++) makeRoom(ctx, { facility_id: facilityId, floor_id: floorId, number: roomNumber(w.prefix, w.level, i), type: w.type, ac: w.ac, bath: w.bath }, w.per);
  }
  return { blocks: newBlocks, floors: newFloors, rooms, beds, message: `Created ${rooms} rooms with ${beds} beds` };
}

resource('beds', {
  title: 'Bed', plural: 'Beds', module: 'facilities', label: "(SELECT number FROM rooms WHERE id=t.room_id)||'-'||t.code", sort: 't.room_id, t.code', importable: true, unique: ['room_id, code'], duplicate: 'This bed already exists in the room',
  optionsFit: { resident: `NOT EXISTS (SELECT 1 FROM residents p JOIN facilities fa ON fa.id=t.facility_id WHERE p.id=? AND p.vendor_id=t.vendor_id AND ${wrongHostel('fa.type', 'p.gender')})` },
  fields: {
    room_id: f.ref('Room', 'rooms', { required: true, list: true, filter: true }), code: f.text('Bed code', { required: true, max: 10, list: true }),
    status: f.select('Status', ['available', 'occupied', 'reserved', { value: 'maintenance', label: 'Under maintenance' }, 'blocked'], { default: 'available', form: false, list: true, filter: true }),
  },
  computed: { resident: { label: 'Resident', type: 'text', list: true, sql: 'SELECT name FROM residents WHERE bed_id=t.id' }, floor: { label: 'Floor', type: 'text', list: true, sql: 'SELECT fl.name FROM rooms r JOIN floors fl ON fl.id=r.floor_id WHERE r.id=t.room_id' } },
  hooks: { remove(ctx, bed) { if (bed.status !== 'available') throw conflict('Only an available bed can be deleted'); } },
  actions: {
    set_status: { label: 'Change status', when: (r) => !['occupied', 'reserved'].includes(r.status), fields: { status: f.select('Status', ['available', { value: 'maintenance', label: 'Under maintenance' }, 'blocked'], { required: true }) }, run: (ctx, row, d) => { change(ctx, 'beds', row.id, d); } },
  },
});

resource('roles', {
  title: 'Role', plural: 'Roles', scope: 'vendor', module: 'users', label: 't.name', sort: 't.level DESC, t.name', unique: ['vendor_id, name'], duplicate: 'A role with this name already exists',
  fields: {
    name: f.text('Role name', { required: true, max: 60, list: true }), level: f.number('Seniority (0 staff, 1 warden, 2 manager)', { required: true, min: 0, max: 2, serverMax: 3, integer: true, default: 0, list: true }), // 3: the built-in Owner role
    approval_limit: f.money('Approval limit per item (blank = unlimited)', { list: true, help: 'For waivers, refunds, credit notes and concessions' }),
    assigned_only: f.bool('Sees only tasks assigned to them'), home: f.select('Start screen', [{ value: 'dashboard', label: 'Dashboard' }, { value: 'gate', label: 'Gate console' }], { default: 'dashboard' }),
    permissions: f.json('Permissions', { required: true }), system: f.number('System role', { form: false }),
  },
  computed: { users: { label: 'Users', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM users WHERE role_id=t.id' } },
  locked: (r) => Boolean(r.system),
  hooks: {
    before(ctx, data) {
      if (!ctx.owner) throw forbidden('Only the owner can manage roles');
      if (!data.permissions) return;
      const clean = {};
      for (const [m, acts] of Object.entries(data.permissions)) if (Object.hasOwn(MODULES, m) && Array.isArray(acts)) { const ok = ACTIONS.filter((a) => acts.includes(a)); if (ok.length) clean[m] = ok.includes('view') ? ok : ['view', ...ok]; }
      if (!Object.keys(clean).length) throw fieldError('permissions', 'Select at least one permission');
      return { permissions: clean };
    },
  },
});

resource('users', {
  title: 'Staff user', plural: 'Staff users', scope: 'vendor', vendorOptional: true, module: 'users', label: 't.name', search: ['email', 'phone'], sort: 't.name',
  staffWhere: (ctx) => (ctx.owner ? ["t.portal='staff'"] : ["t.portal='staff' AND json_ids(t.facility_ids) && json_ids(?)", JSON.stringify(ctx.facilityIds)]),
  optionsWhere: "t.status='active'", duplicate: 'This email already has an account',
  fields: {
    name: f.text('Full name', { required: true, list: true }), email: f.email('Login email', { required: true, serverOptional: true, list: true }), phone: f.phone('Mobile', { required: true, serverOptional: true, list: true }), photo: f.file('Profile photo', { accept: 'image/*' }),
    role_id: f.ref('Role', 'roles', { required: true, serverOptional: true, list: true, filter: true }), facility_ids: f.refs('Facilities', 'facilities', { list: true, help: 'Owners always see every facility' }),
    block_ids: f.refs('Limit to blocks (optional)', 'blocks'), floor_ids: f.refs('Limit to floors (optional)', 'floors'), status: ACTIVE,
    password: f.password('Password', { virtual: true, secret: true, help: 'Required for new users. Leave blank to keep the current password.' }),
    password_hash: f.text('', { secret: true, form: false }), totp_secret: f.text('', { secret: true, form: false }), totp_on: f.bool('Two-factor on', { form: false, list: true }),
    portal: f.text('', { form: false, secret: true }), platform_role: f.text('', { form: false, secret: true }), resident_id: f.ref('Resident', 'residents', { form: false, secret: true, foreign: true }), last_login: f.datetime('Last sign-in', { form: false, list: true }), consent_at: f.datetime('Privacy consent', { form: false }),
  },
  hooks: {
    before(ctx, data, prev) {
      const role = db.get('SELECT system, level FROM roles WHERE id=?', data.role_id ?? prev?.role_id);
      const prevRole = prev && db.get('SELECT system, level FROM roles WHERE id=?', prev.role_id);
      if (!ctx.owner && (role.system || (role.level ?? 0) >= ctx.level || (prevRole && (prevRole.level ?? 0) >= ctx.level))) throw forbidden('You can only manage users with a lower role than yours');
      if (!role.system && !(data.facility_ids ?? prev?.facility_ids ?? []).length) throw fieldError('facility_ids', 'Assign at least one facility');
      if (prev?.id === ctx.user.id && (data.status === 'inactive' || (data.role_id && data.role_id !== prev.role_id))) throw conflict('You cannot change your own role or deactivate yourself');
      const email = data.email ?? prev?.email;
      const clash = db.get("SELECT id FROM users WHERE email=? AND portal IN ('staff','platform') AND id<>?", email, prev?.id ?? 0);
      if (clash) throw fieldError('email', 'This email already has an account');
      if (!prev && !data.password) throw fieldError('password', 'Password is required');
      return { ...(data.password ? { password_hash: checkNewPassword(data.password) } : {}), ...(prev ? {} : { portal: 'staff' }) };
    },
    updated(ctx, row, prev, data) { if (data.status === 'inactive' || data.password || (data.role_id && data.role_id !== prev.role_id)) endUserSessions(row.id); },
    remove(ctx, row) { if (row.id === ctx.user.id) throw conflict('You cannot delete yourself'); db.run('DELETE FROM sessions WHERE user_id=?', row.id); },
  },
});
