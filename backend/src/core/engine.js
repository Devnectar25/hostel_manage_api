// Generic, scoped CRUD + workflow engine for every registered resource.
import { validate, optionLabel, optionValue, humanize } from '../../../shared/fields.js';
import { GUARD_ERROR } from './guards.js';
import { resources, hydrate } from './registry.js';
import { db, tx } from './db.js';
import { IN, IN_TEXT, activity, audit, can, isClient, need } from './context.js';
import { AppError, bad, conflict, dateOf, fieldError, forbidden, notFound, nowIso, timeOf } from './util.js';

const j = JSON.stringify;
export const getResource = (name) => { if (!Object.hasOwn(resources, name)) throw notFound('Unknown resource'); return resources[name]; };
export const labelSql = (name, alias) => resources[name].label.replace(/\bt\./g, `${alias}.`);

/** The WHERE clause that keeps a user inside their vendor, facilities, floors and own records. */
export function scopeWhere(d, ctx, { active = false } = {}) {
  const w = []; const p = [];
  const add = (sql, ...v) => { w.push(`(${sql})`); p.push(...v); };
  if (d.scope === 'platform') {
    if (ctx.portal !== 'platform') add('t.id=?', ctx.vendorId);
    return { sql: w.join(' AND ') || 'TRUE', params: p };
  }
  add('t.vendor_id=?', ctx.vendorId ?? -1);
  const facs = j(active ? ctx.active : ctx.facilityIds);
  // Residents and parents keep their own records after moving to another facility.
  const portalView = isClient(ctx) && d.portal[ctx.portal]; const anywhere = isClient(ctx) && (portalView?.anyFacility || (!portalView?.where && (d.name === 'residents' || d.fields.resident_id)));
  if (d.name === 'facilities') add(`t.id ${IN}`, facs);
  else if (d.scope === 'facility' && !anywhere) add(d.facilityOptional ? `t.facility_id ${IN} OR t.facility_id IS NULL` : `t.facility_id ${IN}`, facs);
  if (isClient(ctx)) {
    const portal = d.portal[ctx.portal];
    if (portal?.where) add(...portal.where(ctx));
    else if (d.name === 'residents') add(`t.id ${IN}`, j(ctx.residentIds));
    else if (d.fields.resident_id) add(`t.resident_id ${IN}`, j(ctx.residentIds));
    return { sql: w.join(' AND '), params: p };
  }
  const extra = d.staffWhere?.(ctx);
  if (extra) add(...extra);
  if (ctx.assignedOnly && d.assignedField) add(`t.${d.assignedField}=?`, ctx.user.id);
  if (ctx.floorIds) {
    const rooms = `SELECT id FROM rooms WHERE floor_id ${IN}`; const beds = `SELECT id FROM beds WHERE room_id IN (${rooms})`; const fl = j(ctx.floorIds);
    if (d.name === 'floors') add(`t.id ${IN}`, fl);
    else if (d.name === 'rooms') add(`t.floor_id ${IN}`, fl);
    else if (d.name === 'beds') add(`t.room_id IN (${rooms})`, fl);
    else if (d.name === 'residents') add(`t.bed_id IN (${beds})`, fl);
    else if (d.fields.resident_id) add(`t.resident_id IS NULL OR t.resident_id IN (SELECT id FROM residents WHERE bed_id IN (${beds}))`, fl);
  }
  return { sql: w.join(' AND '), params: p };
}

export function access(d, ctx, action = 'view') {
  if (ctx.system) return true;
  if (isClient(ctx)) return Boolean(d.portal[ctx.portal]?.[action]);
  // Platform logins: each platform resource names the capability it needs (`platform: 'customers'` needs customers,
  // and customers.edit to change anything). Customers are never deleted from here.
  if (ctx.portal === 'platform') {
    if (d.scope !== 'platform') return false;
    const cap = d.platform ?? 'customers';
    if (action === 'view' || action === 'export') return Boolean(ctx.platformCan?.has(cap));
    if (action === 'delete' && !d.platformDelete) return false;
    return Boolean(ctx.platformCan?.has(`${cap}.edit`));
  }
  if (d.scope === 'platform') return !d.platformOnly && ctx.owner && ['view', 'edit'].includes(action);
  if ((d.no ?? []).includes(action)) return false;
  return can(ctx, d.module, action);
}
const allow = (d, ctx, action) => { if (!access(d, ctx, action)) throw forbidden(); };

function selectSql(d) {
  const refs = d.columns.filter(([, x]) => x.type === 'ref').map(([c, x]) => `(SELECT ${labelSql(x.ref, 'r')} FROM ${resources[x.ref].table} r WHERE r.id=t.${c}) AS ${c}__label`);
  if (d.scope === 'facility') refs.push('(SELECT r.name FROM facilities r WHERE r.id=t.facility_id) AS facility_id__label');
  const computed = Object.entries(d.computed ?? {}).map(([c, x]) => `(${x.sql}) AS ${c}`);
  return `SELECT t.*, ${d.label} AS _label${[...refs, ...computed].map((s) => `, ${s}`).join('')} FROM ${d.table} t`;
}

function actionAllowed(d, ctx, a) {
  if (ctx.system) return true;
  if (isClient(ctx)) return Boolean(a.portals?.includes(ctx.portal));
  if (ctx.portal === 'platform') return d.scope === 'platform' && Boolean(ctx.platformCan?.has(`${d.platform ?? 'customers'}.edit`));
  return a.staff !== false && d.scope !== 'platform' && can(ctx, a.module ?? d.module, a.perm ?? 'edit');
}
function present(d, ctx, row) {
  hydrate(d, row);
  for (const [c, x] of d.columns) {
    if (x.type === 'refs' && row[c]?.length) row[`${c}__label`] = db.all(`SELECT ${labelSql(x.ref, 'r')} l FROM ${resources[x.ref].table} r WHERE r.id ${IN}`, j(row[c])).map((r) => r.l).join(', ');
  }
  // An action can be right for the status but not for now (gate hours, a pass's time window). `blocked` names the reason:
  // the action is then left out of the buttons and the reason is shown instead, so nobody presses it and gets an error.
  const blocked = {};
  row._actions = Object.entries(d.actions).filter(([k, a]) => {
    if (!actionAllowed(d, ctx, a) || (a.when && !a.when(row, ctx))) return false;
    const why = a.blocked?.(row, ctx); if (why) blocked[k] = why; return !why;
  }).map(([k]) => k);
  if (Object.keys(blocked).length) row._blocked = blocked;
  const locked = d.locked?.(row, ctx);
  row._edit = access(d, ctx, 'edit') && !locked;
  row._delete = access(d, ctx, 'delete') && !locked;
  const out = d.present?.(row, ctx) ?? row;
  if (isClient(ctx)) for (const h of d.portal[ctx.portal]?.hide ?? []) { delete out[h]; delete out[`${h}__label`]; }
  return out;
}

function buildQuery(d, ctx, q, { active = true } = {}) {
  const s = scopeWhere(d, ctx, { active });
  const w = [s.sql]; const p = [...s.params];
  for (const [k, v] of Object.entries(q)) {
    if (!k.startsWith('f_') || v === '' || v == null) continue;
    const c = k.slice(2); const x = d.fields[c];
    const builtIn = c === 'id' || (c === 'facility_id' && d.scope === 'facility');
    if (!builtIn && (!x || x.virtual || x.secret)) continue;
    const vals = String(v).split(',');
    if (x && ['multi', 'refs', 'tags'].includes(x.type)) { w.push(`json_texts(t.${c}) && json_texts(?)`); p.push(j(vals)); }
    else if (x?.type === 'bool') { w.push(`COALESCE(t.${c},0)=?`); p.push(v === 'true' || v === '1' ? 1 : 0); }
    else if (!x || ['ref', 'number', 'rating', 'money'].includes(x.type)) { w.push(`t.${c} ${IN}`); p.push(j(vals.map(Number))); }
    else { w.push(`t.${c} ${IN_TEXT}`); p.push(j(vals)); }
  }
  const df = d.dateField ?? 'created_at'; const isDate = d.fields[df]?.type === 'date';
  const bound = (v, end) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw bad('Use a valid date range');
    return isDate ? v : new Date(`${v}T${end ? '23:59:59.999' : '00:00:00'}`).toISOString();
  };
  if (q.from) { w.push(`t.${df}>=?`); p.push(bound(q.from)); }
  if (q.to) { w.push(`t.${df}<=?`); p.push(bound(q.to, true)); }
  if (q.q) {
    const cols = [d.label, ...d.search.map((c) => (d.fields[c]?.type === 'ref' ? `(SELECT ${labelSql(d.fields[c].ref, 'r')} FROM ${resources[d.fields[c].ref].table} r WHERE r.id=t.${c})` : `t.${c}`))];
    w.push(`(${cols.map((c) => `CAST(${c} AS TEXT) LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    p.push(...cols.map(() => `%${String(q.q).slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`));
  }
  let order = d.sort;
  const [, dir, col] = /^(-?)(\w+)$/.exec(q.sort ?? '') ?? [];
  if (col && (d.columns.some(([c]) => c === col) || ['id', 'created_at'].includes(col))) order = `t.${col} ${dir ? 'DESC' : 'ASC'}, t.id DESC`;
  else if (col && Object.hasOwn(d.computed ?? {}, col)) order = `${col} ${dir ? 'DESC' : 'ASC'}`;
  return { where: w.join(' AND '), params: p, order };
}

export function list(ctx, d, q = {}, { limit } = {}) {
  allow(d, ctx, 'view');
  const { where, params, order } = buildQuery(d, ctx, q);
  const size = limit ?? Math.min(Math.max(Math.floor(Number(q.size)) || 25, 1), 200); const page = Math.max(Math.floor(Number(q.page)) || 1, 1);
  const rows = db.all(`${selectSql(d)} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size).map((r) => present(d, ctx, r));
  return { rows, total: db.val(`SELECT COUNT(*) FROM ${d.table} t WHERE ${where}`, ...params), page, size };
}
export function find(ctx, d, id) {
  const s = scopeWhere(d, ctx);
  const row = db.get(`${selectSql(d)} WHERE t.id=? AND ${s.sql}`, Number(id), ...s.params);
  if (!row) throw notFound(`${d.title ?? 'Record'} not found`);
  return row;
}
/** Fetches any record with labels, ignoring scope. For trusted server code only. */
export const load = (name, id) => hydrate(resources[name], db.get(`${selectSql(resources[name])} WHERE t.id=?`, id));
export const read = (ctx, d, id) => { allow(d, ctx, 'view'); return present(d, ctx, find(ctx, d, id)); };
export function history(ctx, d, id) {
  allow(d, ctx, 'view'); find(ctx, d, id);
  return db.all('SELECT id, user_name, text, note, files, at FROM activity WHERE entity=? AND entity_id=? ORDER BY id', d.name, Number(id)).map((a) => ({ ...a, files: a.files ? JSON.parse(a.files) : [] }));
}

const AUDIENCE = ['blocks', 'floors', 'rooms', 'roles', 'residents'];
/** Resources a staff member may pick from because a form, filter or list they can open refers to them. */
function pickable(ctx) {
  const out = new Set(); const take = (fields, top) => { for (const x of Object.values(fields ?? {})) { if (top && x.form === false && !x.filter && !x.list) continue; if (x.ref) out.add(x.ref); if (x.type === 'audience') AUDIENCE.forEach((n) => out.add(n)); if (x.fields) take(x.fields); } };
  for (const d of Object.values(resources)) {
    if (access(d, ctx, 'view') || access(d, ctx, 'create')) take(d.fields, true);
    for (const a of Object.values(d.actions)) if (actionAllowed(d, ctx, a)) take(a.fields);
    for (const a of Object.values(d.bulk)) if (can(ctx, d.module, a.perm ?? 'create')) take(a.fields);
  }
  return out;
}
/**
 * Labels for dropdowns, limited to the caller's scope. `ids` returns specific records regardless of the active facility.
 * A resource can fit its list to another choice in the form, given as an id in the query: `optionsFit` leaves records out,
 * `optionsWhy` keeps them with the reason they cannot be picked. Each is SQL with one placeholder for that id.
 */
export function options(ctx, d, q = {}) {
  if (isClient(ctx) ? !(d.portal[ctx.portal]?.view || d.portal[ctx.portal]?.options) : (d.scope === 'platform' && ctx.portal !== 'platform') || !(ctx.system || access(d, ctx, 'view') || pickable(ctx).has(d.name))) throw forbidden();
  const byId = q.ids ? { f_id: q.ids } : q;
  const { where, params } = buildQuery(d, ctx, byId, { active: !q.ids });
  const given = (rules) => (q.ids ? [] : Object.entries(rules ?? {}).filter(([k]) => Number(q[k]) > 0)); const fit = given(d.optionsFit); const [why] = given(d.optionsWhy); const id = ([k]) => Number(q[k]);
  const rows = db.all(`SELECT t.id AS value, ${d.label} AS label${why ? `, (${why[1]}) AS why` : ''} FROM ${d.table} t WHERE ${where} ${!q.ids && d.optionsWhere ? `AND ${d.optionsWhere}` : ''} ${fit.map(([, sql]) => `AND ${sql}`).join(' ')} ORDER BY label LIMIT ?`, ...(why ? [id(why)] : []), ...params, ...fit.map(id), q.all && !isClient(ctx) ? 5000 : 100);
  return why ? rows.map(({ why: reason, ...o }) => (reason ? { ...o, why: reason } : o)) : rows;
}

function checkRefs(ctx, fields, data, errors) {
  for (const [c, x] of Object.entries(fields)) {
    if (!['ref', 'refs'].includes(x.type) || data[c] == null || errors[c]) continue;
    const target = resources[x.ref]; const s = scopeWhere(target, ctx); const want = [].concat(data[c]);
    if (db.val(`SELECT COUNT(*) FROM ${target.table} t WHERE t.id ${IN} AND ${s.sql}`, j(want), ...s.params) !== want.length) errors[c] = `${x.label} is not a valid choice`;
  }
}
export function checkInput(ctx, fields, input, opts) {
  const { data, errors } = validate(fields, input ?? {}, opts);
  checkRefs(ctx, fields, data, errors);
  if (Object.keys(errors).length) throw bad('Please check the highlighted fields', errors);
  return data;
}
/** Facility comes from a linked record, the form, or the facility selected in the header. */
function resolveFacility(ctx, fields, optional, input, data) {
  for (const [c, x] of Object.entries(fields)) {
    if (x.type !== 'ref' || !data[c] || x.foreign || resources[x.ref].scope !== 'facility') continue;
    const fid = db.val(`SELECT facility_id FROM ${resources[x.ref].table} WHERE id=?`, data[c]);
    if (fid) return fid;
  }
  if (input?.facility_id) {
    const id = Number(input.facility_id);
    if (!ctx.facilityIds.includes(id)) throw fieldError('facility_id', 'Select a facility you can access');
    return id;
  }
  if (optional && input && 'facility_id' in input) { if (!ctx.owner) throw fieldError('facility_id', 'Select a facility'); return null; }
  if (ctx.active.length === 1) return ctx.active[0];
  if (optional && ctx.owner) return null;
  throw fieldError('facility_id', 'Select a facility');
}
export function translate(e, d) {
  if (e instanceof AppError) return e;
  // A database guard (guards.js) refused a value: answer as the API's own validation does.
  if (e.code === GUARD_ERROR) return bad('Please check the highlighted fields', { [e.column || 'form']: e.message });
  if (e.code === '23505') return conflict(d?.duplicate ?? 'This record already exists');
  if (e.code === '23503') return conflict('This record is used elsewhere, so it cannot be deleted. Deactivate it instead.');
  return e;
}
/** Fields a user may fill in. `platformEdit` fields (a customer's plan, for example) only the platform team can change. */
const formFields = (d, ctx, mode) => {
  const only = isClient(ctx) && d.portal[ctx.portal]?.fields;
  return Object.fromEntries(Object.entries(d.fields).filter(([k, x]) => x.form !== false && !(x.staffHidden && !isClient(ctx)) && !(x.platformEdit && ctx.portal !== 'platform') && (mode === 'create' || !x.create) && (!only || only.includes(k))));
};
const columnsOnly = (d, data) => Object.fromEntries(Object.entries(data).filter(([k]) => k === 'facility_id' || (d.fields[k] && !d.fields[k].virtual)));

/** Inserts a validated or system-made record. Used by the API and by services. */
export function insert(ctx, name, data) {
  const d = resources[name]; const now = nowIso();
  const row = { ...columnsOnly(d, data), created_at: now, updated_at: now, created_by: ctx.user?.id ?? null };
  if (d.scope !== 'platform') row.vendor_id = ctx.vendorId;
  let id;
  try { id = db.insert(d.table, row); } catch (e) { throw translate(e, d); }
  const saved = load(name, id);
  audit(ctx, 'create', name, id, null, hydrate(d, db.get(`SELECT * FROM ${d.table} WHERE id=?`, id)));
  return saved;
}
const diff = (x, y) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'updated_at' && j(x[k]) !== j(y[k])));
export function change(ctx, name, id, patch, action = 'update') {
  const d = resources[name]; const raw = () => hydrate(d, db.get(`SELECT * FROM ${d.table} WHERE id=?`, id));
  const before = raw();
  try { db.update(d.table, id, { ...columnsOnly(d, patch), updated_at: nowIso() }); } catch (e) { throw translate(e, d); }
  const after = raw();
  audit(ctx, action, name, id, diff(before, after), diff(after, before), after.facility_id);
  return load(name, id);
}

export function create(ctx, d, input = {}) {
  allow(d, ctx, 'create');
  return tx(() => {
    const fields = formFields(d, ctx, 'create');
    if (isClient(ctx) && d.fields.resident_id) {
      input = { ...input, resident_id: Number(input.resident_id) || ctx.residentIds[0] };
      fields.resident_id = d.fields.resident_id;
      if (!ctx.residentIds.includes(input.resident_id)) throw forbidden();
    }
    if (isClient(ctx)) input = { ...input, ...d.portal[ctx.portal].preset };
    const data = checkInput(ctx, fields, input);
    if (d.scope === 'facility') data.facility_id = resolveFacility(ctx, fields, d.facilityOptional, input, data);
    Object.assign(data, d.hooks.before?.(ctx, data, null));
    const row = d.createWith ? d.createWith(ctx, data) : insert(ctx, d.name, data);
    d.hooks.created?.(ctx, row, data);
    return access(d, ctx, 'view') ? read(ctx, d, row.id) : { id: row.id };
  });
}
export function update(ctx, d, id, input = {}) {
  allow(d, ctx, 'edit');
  return tx(() => {
    const prev = hydrate(d, find(ctx, d, id), { keepSecrets: true });
    if (d.locked?.(prev, ctx)) throw conflict('This record can no longer be edited');
    const fields = formFields(d, ctx, 'edit'); const merged = { ...prev, ...input };
    // Conditional fields are re-checked against the merged record so stale values are cleared.
    const subset = Object.fromEntries(Object.entries(fields).filter(([k, x]) => k in input || x.when));
    const data = checkInput(ctx, Object.fromEntries(Object.entries(subset).map(([k, x]) => [k, x])), { ...merged }, { partial: true });
    Object.assign(data, d.hooks.before?.(ctx, { ...data }, prev));
    change(ctx, d.name, prev.id, data);
    d.hooks.updated?.(ctx, load(d.name, prev.id), prev, data);
    return read(ctx, d, prev.id);
  });
}
export function remove(ctx, d, id) {
  allow(d, ctx, 'delete');
  return tx(() => {
    const row = hydrate(d, find(ctx, d, id));
    if (d.locked?.(row, ctx)) throw conflict('This record can no longer be deleted');
    d.hooks.remove?.(ctx, row);
    try { db.run(`DELETE FROM ${d.table} WHERE id=?`, row.id); } catch (e) { throw translate(e, d); }
    audit(ctx, 'delete', d.name, row.id, row, null);
    return { ok: true };
  });
}
export function act(ctx, d, id, name, input) {
  const a = Object.hasOwn(d.actions, name) && d.actions[name];
  if (!a) throw notFound('Unknown action');
  if (!actionAllowed(d, ctx, a)) throw forbidden();
  return tx(() => {
    const row = hydrate(d, find(ctx, d, id), { keepSecrets: true });
    if (a.when && !a.when(row, ctx)) throw conflict('This step is not available in the current status');
    const why = a.blocked?.(row, ctx); if (why) throw conflict(why);
    return { ok: true, ...(a.run(ctx, row, checkInput(ctx, a.fields ?? {}, input)) ?? {}) };
  });
}
export function bulkAct(ctx, d, name, input) {
  const a = Object.hasOwn(d.bulk, name) && d.bulk[name];
  if (!a) throw notFound('Unknown action');
  if (isClient(ctx)) throw forbidden();
  need(ctx, d.module, a.perm ?? 'create');
  return tx(() => {
    const data = checkInput(ctx, a.fields ?? {}, input);
    if (d.scope === 'facility' && !a.anyFacility) data.facility_id = resolveFacility(ctx, a.fields ?? {}, false, input, data);
    const out = a.run(ctx, data) ?? {}; audit(ctx, `bulk: ${a.label.toLowerCase()}`, d.name, null, null, data);
    return { ok: true, ...out };
  });
}
/** Moves a record to a new status with audit and timeline entries. */
export function transition(ctx, name, row, patch, text, { note, files, action } = {}) {
  const after = change(ctx, name, row.id, patch, action ?? (patch.status ? `status: ${patch.status}` : 'update'));
  activity(ctx, name, row.id, text, note, files);
  return after;
}

const publicFields = (fields = {}) => Object.fromEntries(Object.entries(fields).map(([k, { virtual, secret, foreign, ...x }]) => [k, x.fields ? { ...x, fields: publicFields(x.fields) } : x]));
/** Everything the web app needs to render lists, forms and workflow buttons for this user. */
export function describe(ctx) {
  const out = {};
  for (const d of Object.values(resources)) {
    if (!access(d, ctx, 'view') && !access(d, ctx, 'create')) continue;
    const creatable = formFields(d, ctx, 'create'); const hide = isClient(ctx) ? d.portal[ctx.portal]?.hide ?? [] : [];
    const fields = Object.fromEntries(Object.entries(d.fields).filter(([k, x]) => !hide.includes(k) && !(x.secret && x.form === false)));
    out[d.name] = {
      title: d.title, plural: d.plural, deleteNote: d.deleteNote, module: d.module, scope: d.scope, facilityOptional: Boolean(d.facilityOptional), dateField: d.dateField ?? null, preset: isClient(ctx) ? d.portal[ctx.portal]?.preset : undefined,
      importable: Boolean(d.importable) && !isClient(ctx) && access(d, ctx, 'create'),
      can: Object.fromEntries(['create', 'edit', 'delete', 'export'].map((a) => [a, access(d, ctx, a)])),
      fields: Object.fromEntries(Object.entries(publicFields(fields)).map(([k, x]) => [k, { ...x, form: k in creatable }])),
      computed: Object.fromEntries(Object.entries(d.computed ?? {}).filter(([k]) => !hide.includes(k)).map(([k, { sql, ...x }]) => [k, x])),
      actions: Object.fromEntries(Object.entries(d.actions).filter(([, a]) => actionAllowed(d, ctx, a)).map(([k, a]) => [k, { label: a.label, tone: a.tone, confirm: a.confirm, fields: publicFields(a.fields) }])),
      bulk: isClient(ctx) ? {} : Object.fromEntries(Object.entries(d.bulk).filter(([, a]) => can(ctx, d.module, a.perm ?? 'create')).map(([k, a]) => [k, { label: a.label, confirm: a.confirm, help: a.help, fields: publicFields(a.fields), anyFacility: Boolean(a.anyFacility) }])),
    };
  }
  return out;
}

/** Display text for exports. */
export function displayValue(x, row, c) {
  const v = row[c];
  if (v == null || v === '') return '';
  switch (x.type) {
    case 'ref': case 'refs': return row[`${c}__label`] ?? '';
    case 'money': return v / 100;
    case 'bool': return v ? 'Yes' : 'No';
    case 'select': { const o = x.options.find((y) => optionValue(y) === v); return o ? optionLabel(o) : humanize(v); }
    case 'multi': return v.map(humanize).join(', ');
    case 'tags': return v.join(', ');
    case 'datetime': return `${dateOf(v)} ${timeOf(v)}`;
    case 'file': return 'Attached';
    case 'files': return v.length ? `${v.length} file(s)` : '';
    case 'items': return v.map((r) => Object.entries(x.fields).map(([k, y]) => displayValue(y, r, k)).filter((s) => s !== '').join(' ')).join('; ');
    case 'audience': return humanize(v.type);
    default: return typeof v === 'object' ? j(v) : v;
  }
}
export function exportColumns(d, ctx) {
  const hide = isClient(ctx) ? d.portal[ctx.portal]?.hide ?? [] : [];
  return [['id', { label: 'ID', type: 'number' }], ...(d.scope === 'facility' ? [['facility_id', { label: 'Facility', type: 'ref' }]] : []),
    ...Object.entries(d.fields).filter(([k, x]) => !x.virtual && !x.secret && !hide.includes(k) && !['file', 'files', 'json', 'password'].includes(x.type)),
    ...Object.entries(d.computed ?? {}).filter(([k]) => !hide.includes(k)), ['created_at', { label: 'Created', type: 'datetime' }]];
}
