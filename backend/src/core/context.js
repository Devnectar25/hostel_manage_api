import { db } from './db.js';
import { AppError, forbidden, nowIso } from './util.js';
import { ACTIONS, CORE_MODULES, MODULES, PLATFORM_ROLES } from './permissions.js';

// The owner role can do everything, including modules added after the role was saved.
const EVERYTHING = Object.fromEntries(Object.keys(MODULES).map((m) => [m, [...ACTIONS]]));

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const ids = (rows) => rows.map((r) => r.id);
/** Matches a column against a JSON list of ids passed as one parameter. */
export const IN = '= ANY(json_ids(?))';
/** The same for a list of text values. */
export const IN_TEXT = '= ANY(json_texts(?))';

/** Who is asking and which data they may touch. Every query is filtered through this object. */
/** `plan`: the customer's plan modules when the caller already has them (the sign-in check loads them with the user). */
export function buildContext(user, { facility, ip, vendorOverride, plan } = {}) {
  const ctx = { user, ip, portal: user.portal, vendorId: user.vendor_id, facilityIds: [], active: [], floorIds: null, residentIds: [], perms: {}, level: 0, limit: 0, roleName: '' };
  if (user.portal === 'platform') {
    // Platform logins made before roles existed are super admins.
    ctx.platformRole = Object.hasOwn(PLATFORM_ROLES, user.platform_role ?? '') ? user.platform_role : 'owner';
    ctx.platformCan = new Set(PLATFORM_ROLES[ctx.platformRole].can);
    if (!vendorOverride) return ctx;
    ctx.portal = 'staff'; ctx.vendorId = vendorOverride; ctx.support = true;
  }
  if (ctx.portal === 'staff') {
    // The role comes with the customer's facility ids, to save a round trip on every request.
    const fac = "(SELECT string_agg(id::text, ',' ORDER BY id) FROM facilities WHERE vendor_id=r.vendor_id) AS facility_list_";
    const role = ctx.support
      ? db.get(`SELECT r.*, ${fac} FROM roles r WHERE r.vendor_id=? AND r.system=1`, ctx.vendorId)
      : db.get(`SELECT r.*, ${fac} FROM roles r WHERE r.id=? AND r.vendor_id=?`, user.role_id, ctx.vendorId);
    if (!role) throw forbidden('Your account has no role. Ask your administrator.');
    Object.assign(ctx, {
      perms: role.system ? EVERYTHING : parse(role.permissions, {}), roleName: role.name, roleId: role.id, home: role.home, level: role.level ?? 0,
      limit: role.approval_limit, assignedOnly: Boolean(role.assigned_only), owner: Boolean(role.system),
    });
    // The customer's subscription plan decides which features (modules) its staff can use at all.
    const planned = plan !== undefined && !ctx.support ? plan : db.val('SELECT p.modules FROM vendors v JOIN plans p ON p.id=v.plan_id WHERE v.id=?', ctx.vendorId);
    if (planned != null) {
      const allowed = new Set([...CORE_MODULES, ...(Array.isArray(planned) ? planned : parse(planned, []))]);
      ctx.perms = Object.fromEntries(Object.entries(ctx.perms).filter(([m]) => allowed.has(m))); ctx.planModules = [...allowed];
    }
    const mine = parse(user.facility_ids, []);
    ctx.facilityIds = (role.facility_list_ ? String(role.facility_list_).split(',').map(Number) : []).filter((id) => ctx.owner || mine.includes(id));
    const blocks = user.block_ids ?? '[]'; const floors = user.floor_ids ?? '[]';
    if (!ctx.owner && (parse(blocks, []).length || parse(floors, []).length)) {
      ctx.floorIds = ids(db.all(`SELECT id FROM floors WHERE vendor_id=? AND (id ${IN} OR block_id ${IN})`, ctx.vendorId, floors, blocks));
    }
  } else {
    ctx.residentIds = ctx.portal === 'resident' ? [user.resident_id] : db.all('SELECT resident_id id FROM guardians WHERE user_id=?', user.id).map((r) => r.id);
    ctx.facilityIds = db.all(`SELECT DISTINCT facility_id id FROM residents WHERE id ${IN}`, JSON.stringify(ctx.residentIds)).map((r) => r.id);
  }
  ctx.active = ctx.facilityIds;
  if (facility && facility !== 'all') {
    const id = Number(facility);
    if (!ctx.facilityIds.includes(id)) throw new AppError(403, 'You do not have access to this facility');
    ctx.active = [id];
  }
  return ctx;
}

/** True when a platform login's role includes `cap` (see PLATFORM_ROLES). */
export const platformCan = (ctx, cap) => ctx.portal === 'platform' && Boolean(ctx.platformCan?.has(cap));
export function needPlatform(ctx, cap) { if (!platformCan(ctx, cap)) throw forbidden(ctx.portal === 'platform' ? 'Your platform role does not allow this' : undefined); }

/** Context for background jobs and system-generated records. */
export function systemContext(vendorId, facilityIds) {
  const list = facilityIds ?? ids(db.all('SELECT id FROM facilities WHERE vendor_id=?', vendorId));
  return { system: true, portal: 'staff', owner: true, user: { id: null, name: 'System' }, vendorId, facilityIds: list, active: list, floorIds: null, residentIds: [], perms: {}, level: 9, limit: null };
}

export const isClient = (ctx) => ctx.portal === 'resident' || ctx.portal === 'parent';
export const can = (ctx, module, action = 'view') => Boolean(ctx.system || (ctx.portal === 'staff' && ctx.perms[module]?.includes(action)));
export function need(ctx, module, action = 'view') { if (!can(ctx, module, action)) throw forbidden(); }
/** Enforces the configurable approval limit of a role (FR-ROLE-05). */
export function needLimit(ctx, amount) {
  if (ctx.system || ctx.limit == null) return;
  if (amount > ctx.limit) throw forbidden(`This amount is above your approval limit of ₹${ctx.limit / 100}. Ask someone with a higher limit.`);
}

export function audit(ctx, action, entity, entityId, before, after, facilityId) {
  db.insert('audit_log', {
    vendor_id: ctx.vendorId ?? null, facility_id: facilityId ?? after?.facility_id ?? before?.facility_id ?? null, user_id: ctx.user?.id ?? null,
    user_name: `${ctx.user?.name ?? 'System'}${ctx.support ? ' (support access)' : ''}`, action, entity, entity_id: entityId ?? null,
    before: before ? JSON.stringify(before) : null, after: after ? JSON.stringify(after) : null, ip: ctx.ip ?? null, at: nowIso(),
  });
}
export function activity(ctx, entity, id, text, note = null, files = null) {
  db.insert('activity', { entity, entity_id: id, user_id: ctx.user?.id ?? null, user_name: ctx.user?.name ?? 'System', text, note: note || null, files: files?.length ? files : null, at: nowIso() });
}
