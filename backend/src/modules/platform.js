// The company's own console: subscription plans, its team (platform logins with roles) and its activity log.
import { f } from '../../../shared/fields.js';
import { resource } from '../core/registry.js';
import { db } from '../core/db.js';
import { CORE_MODULES, MODULES, PLATFORM_ROLES } from '../core/permissions.js';
import { audit } from '../core/context.js';
import { checkNewPassword, endUserSessions } from '../core/auth.js';
import { bad, conflict, fieldError, notFound, nowIso } from '../core/util.js';

/** Features a plan can switch on or off. The core ones are in every plan. */
export const PLAN_FEATURES = Object.entries(MODULES).filter(([m]) => !CORE_MODULES.includes(m)).map(([value, label]) => ({ value, label }));
const ALL = PLAN_FEATURES.map((x) => x.value);

resource('plans', {
  title: 'Subscription plan', plural: 'Subscription plans', scope: 'platform', platform: 'plans', platformOnly: true, platformDelete: true,
  module: 'platform', label: 't.name', search: ['code', 'description'], sort: 't.position, t.price_monthly', optionsWhere: "t.status='active'",
  unique: ['code'], duplicate: 'Another plan already uses this code',
  fields: {
    name: f.text('Plan name', { required: true, max: 40, list: true }),
    code: f.text('Code', { required: true, max: 20, pattern: '^[a-z0-9_-]+$', patternHint: 'can use small letters, numbers, - and _', list: true, help: 'A short fixed name, for example "standard"' }),
    description: f.textarea('Description', { max: 300 }),
    price_monthly: f.money('Price per month', { required: true, list: true }), price_yearly: f.money('Price per year', { help: 'Leave blank when there is no yearly price' }),
    trial_days: f.number('Free trial (days)', { min: 0, max: 365, integer: true, default: 0, list: true, help: 'New customers on this plan get this many days before they must pay' }),
    max_facilities: f.number('Facility limit', { required: true, min: 1, max: 1000, integer: true, default: 1, list: true }),
    modules: f.multi('Features included', PLAN_FEATURES, { default: ALL, help: `Always included: ${CORE_MODULES.map((m) => MODULES[m]).join(', ')}` }),
    highlight: f.bool('Mark as recommended'),
    position: f.number('Order', { min: 0, max: 999, integer: true, default: 0 }),
    status: f.select('Status', ['active', { value: 'archived', label: 'Archived (no new customers)' }], { default: 'active', list: true, filter: true }),
  },
  computed: {
    customers: { label: 'Customers', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM vendors WHERE plan_id=t.id' },
    features: { label: 'Features', type: 'number', sql: 'cardinality(json_texts(t.modules))' },
  },
  hooks: {
    remove(ctx, plan) { if (db.val('SELECT COUNT(*) FROM vendors WHERE plan_id=?', plan.id)) throw conflict('Customers are on this plan. Move them to another plan, or archive it instead.'); },
  },
});

/** The plans every new installation starts with. Trial and Premium include every feature, as before plans existed. */
export const DEFAULT_PLANS = [
  { code: 'trial', name: 'Trial', description: 'Every feature, free for 14 days, for one facility.', price_monthly: 0, trial_days: 14, max_facilities: 1, modules: ALL, position: 1 },
  { code: 'standard', name: 'Standard', description: 'Everything a hostel needs day to day.', price_monthly: 299900, price_yearly: 2999000, max_facilities: 3, modules: ALL.filter((m) => !['cameras', 'analytics', 'guesthouse'].includes(m)), position: 2 },
  { code: 'premium', name: 'Premium', description: 'Every feature, for groups of hostels.', price_monthly: 699900, price_yearly: 6999000, max_facilities: 10, modules: ALL, highlight: true, position: 3 },
];
/** Creates the default plans once, and links customers saved before plans existed to the plan with their old plan name. */
export function setupPlans() {
  if (!db.val('SELECT COUNT(*) FROM plans')) for (const p of DEFAULT_PLANS) db.insert('plans', { status: 'active', price_yearly: null, highlight: false, ...p, created_at: nowIso(), updated_at: nowIso() });
  db.run('UPDATE vendors SET plan_id=(SELECT id FROM plans p WHERE p.code=vendors.plan) WHERE plan_id IS NULL AND plan IS NOT NULL');
}

/* ---------- Team: platform logins and their roles ---------- */

const ROLE_KEYS = Object.keys(PLATFORM_ROLES);
const roleOf = (u) => (ROLE_KEYS.includes(u.platform_role ?? '') ? u.platform_role : 'owner');
export const teamList = () => db.all("SELECT id, name, email, phone, platform_role, status, last_login, totp_on, created_at FROM users WHERE portal='platform' ORDER BY status, name")
  .map((u) => ({ ...u, role: roleOf(u), role_label: PLATFORM_ROLES[roleOf(u)].label, totp_on: Boolean(u.totp_on) }));
const owners = () => teamList().filter((u) => u.role === 'owner' && u.status === 'active');

export function addTeamMember(ctx, body) {
  const name = String(body?.name ?? '').trim(); const email = String(body?.email ?? '').trim().toLowerCase(); const role = String(body?.role ?? '');
  const errors = {};
  if (name.length < 2) errors.name = 'Enter their name';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Enter a valid email';
  if (!ROLE_KEYS.includes(role)) errors.role = 'Choose a role';
  if (Object.keys(errors).length) throw bad('Please check the highlighted fields', errors);
  if (db.get("SELECT 1 x FROM users WHERE email=? AND portal IN ('staff','platform')", email)) throw fieldError('email', 'This email already has an account');
  const hash = checkNewPassword(body.password);
  const id = db.insert('users', { name, email, phone: body.phone ? String(body.phone).replace(/\D/g, '').slice(-10) || null : null, portal: 'platform', platform_role: role, password_hash: hash, status: 'active', created_at: nowIso(), updated_at: nowIso(), created_by: ctx.user.id });
  audit(ctx, 'team member added', 'platform_team', id, null, { name, email, role });
  return { ...teamList().find((u) => u.email === email), message: `${name} can now sign in as ${PLATFORM_ROLES[role].label}` };
}

export function changeTeamMember(ctx, id, body) {
  const u = teamList().find((x) => x.id === Number(id)); if (!u) throw notFound('This team member was not found');
  const patch = {};
  if (body.name != null) { const n = String(body.name).trim(); if (n.length < 2) throw fieldError('name', 'Enter their name'); patch.name = n; }
  if (body.role != null) { if (!ROLE_KEYS.includes(body.role)) throw fieldError('role', 'Choose a role'); patch.platform_role = body.role; }
  if (body.status != null) { if (!['active', 'inactive'].includes(body.status)) throw bad('Choose active or inactive'); patch.status = body.status; }
  if (body.password) patch.password_hash = checkNewPassword(body.password);
  const self = u.id === ctx.user.id;
  if (self && ((patch.platform_role && patch.platform_role !== u.role) || patch.status === 'inactive')) throw conflict('You cannot change your own role or turn off your own login');
  const losingOwner = u.role === 'owner' && u.status === 'active' && ((patch.platform_role && patch.platform_role !== 'owner') || patch.status === 'inactive');
  if (losingOwner && owners().length <= 1) throw conflict('There must always be at least one active super admin');
  if (!Object.keys(patch).length) return { ...u, message: 'No change' };
  db.update('users', u.id, { ...patch, updated_at: nowIso() });
  // A new role, a turned-off login or a new password signs them out everywhere.
  if (patch.platform_role || patch.status === 'inactive' || patch.password_hash) endUserSessions(u.id);
  audit(ctx, 'team member changed', 'platform_team', u.id, { role: u.role, status: u.status, name: u.name }, { role: patch.platform_role, status: patch.status, name: patch.name, password: patch.password_hash ? 'changed' : undefined });
  return { ...teamList().find((x) => x.id === u.id), message: 'Saved' };
}

/* ---------- Overview and activity ---------- */

export function platformOverview() {
  const soon = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10); const today = new Date().toISOString().slice(0, 10);
  const plans = db.all(`SELECT p.id, p.name, p.code, p.price_monthly, p.status, COUNT(v.id) customers, COUNT(v.id) FILTER (WHERE v.status='active') active
    FROM plans p LEFT JOIN vendors v ON v.plan_id=p.id GROUP BY p.id ORDER BY p.position, p.price_monthly`);
  return {
    vendors: db.val("SELECT COUNT(*) FROM vendors WHERE status='active'"), suspended: db.val("SELECT COUNT(*) FROM vendors WHERE status<>'active'"),
    facilities: db.val('SELECT COUNT(*) FROM facilities'), beds: db.val('SELECT COUNT(*) FROM beds'), residents: db.val("SELECT COUNT(*) FROM residents WHERE status IN ('active','notice')"),
    // Monthly revenue if every active, paid-up customer pays its plan's monthly price.
    mrr: db.val("SELECT COALESCE(SUM(p.price_monthly),0) FROM vendors v JOIN plans p ON p.id=v.plan_id WHERE v.status='active' AND (v.subscription_until IS NULL OR v.subscription_until>=?)", today),
    newThisMonth: db.val('SELECT COUNT(*) FROM vendors WHERE created_at>=?', new Date(Date.now() - 30 * 864e5).toISOString()),
    plans,
    ending: db.all(`SELECT v.id, v.name, v.contact_name, v.email, v.subscription_until, p.name plan FROM vendors v LEFT JOIN plans p ON p.id=v.plan_id
      WHERE v.status='active' AND v.subscription_until IS NOT NULL AND v.subscription_until<=? ORDER BY v.subscription_until LIMIT 20`, soon),
  };
}

/** What the platform team did: support access, customer and plan changes, team changes. */
export function platformActivity(q) {
  const size = Math.min(Math.max(Number(q.size) || 25, 1), 100); const page = Math.max(Number(q.page) || 1, 1);
  const where = "a.user_id IN (SELECT id FROM users WHERE portal='platform')";
  const rows = db.all(`SELECT a.id, a.at, a.user_name, a.action, a.entity, a.entity_id, a.vendor_id, v.name vendor, a.after FROM audit_log a LEFT JOIN vendors v ON v.id=a.vendor_id WHERE ${where} ORDER BY a.id DESC LIMIT ? OFFSET ?`, size, (page - 1) * size);
  return { rows, total: db.val(`SELECT COUNT(*) FROM audit_log a WHERE ${where}`), page, size };
}
