// Notices, food menu, suggestions and feedback surveys.
import { f, validate } from '../../../shared/fields.js';
import { resource, resources, hydrate } from '../core/registry.js';
import { db } from '../core/db.js';
import { change, insert, transition } from '../core/engine.js';
import { IN, isClient } from '../core/context.js';
import { MEALS, getSettings } from '../core/settings.js';
import { notify, parentUsers, residentUsers, ruleFor } from '../core/notify.js';
import { addDays, at, bad, clock, conflict, dateOf, daysBetween, fieldError, notFound, nowIso, today } from '../core/util.js';
import { residentInfo, tell } from './billing.js';

const j = JSON.stringify;

/* ---------- audiences ---------- */
/** Current residents matching an audience, limited to facilities the sender may use. */
export function audienceResidents(ctx, a, facilityId) {
  const base = "SELECT r.id FROM residents r LEFT JOIN beds b ON b.id=r.bed_id LEFT JOIN rooms ro ON ro.id=b.room_id LEFT JOIN floors fl ON fl.id=ro.floor_id WHERE r.status IN ('active','notice') AND r.vendor_id=?";
  const facs = j(a.type === 'vendor' ? ctx.facilityIds : facilityId ? [facilityId] : ctx.facilityIds); const q = (sql, ...p) => db.all(`${base} AND r.facility_id ${IN} ${sql}`, ctx.vendorId, facs, ...p).map((r) => r.id);
  const col = { block: 'fl.block_id', floor: 'fl.id', room: 'ro.id', residents: 'r.id' }[a.type];
  return a.type === 'role' ? [] : col ? q(`AND ${col} ${IN}`, j(a.ids)) : q('');
}
function audienceUsers(ctx, a, facilityId, parents) {
  if (a.type === 'role') return db.all(`SELECT id, facility_ids, (SELECT system FROM roles WHERE id=role_id) sys FROM users WHERE vendor_id=? AND portal='staff' AND status='active' AND role_id ${IN}`, ctx.vendorId, j(a.ids)).filter((u) => u.sys || !facilityId || JSON.parse(u.facility_ids || '[]').includes(facilityId)).map((u) => u.id);
  const ids = j(audienceResidents(ctx, a, facilityId));
  return [...db.all(`SELECT id FROM users WHERE portal='resident' AND resident_id ${IN}`, ids), ...(parents ? db.all(`SELECT DISTINCT user_id id FROM guardians WHERE resident_id ${IN}`, ids) : [])].map((u) => u.id);
}

/* ---------- notices (FR-NOT) ---------- */
const mine = { view: true, anyFacility: true, where: (ctx) => ["t.status='published' AND t.id IN (SELECT notice_id FROM notice_receipts WHERE user_id=?)", ctx.user.id], hide: ['audience', 'recipients', 'reads', 'acks', 'extra_channels', 'copy_parents'] };
resource('notices', {
  title: 'Notice', plural: 'Notices', module: 'notices', label: 't.title', search: ['body'], sort: 't.pinned DESC, t.publish_at DESC, t.id DESC', dateField: 'publish_at', facilityOptional: true, portal: { resident: mine, parent: mine }, locked: (r) => r.status === 'published',
  fields: {
    title: f.text('Title', { required: true, max: 120, list: true }), body: f.textarea('Message', { required: true }), category: f.select('Category', ['general', 'maintenance', 'event', { value: 'rule', label: 'Rule (needs acknowledgement)' }, 'fee'], { required: true, default: 'general', list: true, filter: true }),
    audience: f.audience('Send to', { required: true, default: { type: 'facility', ids: [] }, types: ['vendor', 'facility', 'block', 'floor', 'room', 'role', 'residents'] }), attachments: f.files('Attachments (PDF or image)'), publish_at: f.datetime('Publish at', { list: true, help: 'Leave blank to publish now' }), expires_on: f.date('Expires on', { list: true }),
    pinned: f.bool('Pin to the top', { list: true }), extra_channels: f.multi('Also send by', [{ value: 'sms', label: 'SMS' }, 'email', { value: 'whatsapp', label: 'WhatsApp' }]), copy_parents: f.bool('Send a copy to parents'), status: f.select('Status', ['scheduled', 'published'], { form: false, list: true, filter: true }),
  },
  computed: {
    recipients: { label: 'Recipients', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM notice_receipts WHERE notice_id=t.id' }, reads: { label: 'Read', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM notice_receipts WHERE notice_id=t.id AND read_at IS NOT NULL' }, acks: { label: 'Acknowledged', type: 'number', sql: 'SELECT COUNT(*) FROM notice_receipts WHERE notice_id=t.id AND ack_at IS NOT NULL' },
  },
  present(row, ctx) { if (isClient(ctx)) { const r = db.get('SELECT read_at, ack_at FROM notice_receipts WHERE notice_id=? AND user_id=?', row.id, ctx.user.id); row.read = Boolean(r?.read_at); row.acknowledged = Boolean(r?.ack_at); row.expired = Boolean(row.expires_on && row.expires_on < today()); } },
  hooks: {
    before(ctx, d, prev) {
      const m = { ...prev, ...d }; if (m.audience.type === 'vendor' && !ctx.owner) throw fieldError('audience', 'Only the Vendor Admin can send to all facilities'); if (m.audience.type === 'vendor') d.facility_id = null; else if (!m.facility_id && m.audience.type === 'facility') throw fieldError('facility_id', 'Select a facility, or send to all facilities');
      const publish_at = m.publish_at ?? nowIso(); if (m.expires_on && m.expires_on < dateOf(publish_at)) throw fieldError('expires_on', 'Expiry must be after the publish date'); return { publish_at, status: 'scheduled' };
    },
    created: (ctx, n) => { if (n.publish_at <= nowIso()) publish(ctx, n); }, updated: (ctx, n) => { if (n.publish_at <= nowIso()) publish(ctx, n); },
  },
  actions: {
    publish: { label: 'Publish now', tone: 'success', when: (r) => r.status === 'scheduled', run: (ctx, r) => { publish(ctx, r); } }, pin: { label: 'Pin or unpin', when: (r) => r.status === 'published', run: (ctx, r) => { change(ctx, 'notices', r.id, { pinned: !r.pinned }); } },
    acknowledge: { label: 'I have read and accept this', tone: 'success', staff: false, portals: ['resident', 'parent'], when: (r, ctx) => r.category === 'rule' && !db.val('SELECT ack_at FROM notice_receipts WHERE notice_id=? AND user_id=?', r.id, ctx.user.id), run: (ctx, r) => { db.run('UPDATE notice_receipts SET ack_at=?, read_at=COALESCE(read_at,?) WHERE notice_id=? AND user_id=?', nowIso(), nowIso(), r.id, ctx.user.id); } },
  },
});
function publish(ctx, n) {
  const users = [...new Set(audienceUsers(ctx, n.audience, n.facility_id, n.copy_parents))];
  for (const u of users) db.run('INSERT INTO notice_receipts (notice_id, user_id) VALUES (?,?) ON CONFLICT DO NOTHING', n.id, u);
  change(ctx, 'notices', n.id, { status: 'published', publish_at: n.publish_at > nowIso() ? nowIso() : n.publish_at }, 'publish');
  notify({ vendorId: ctx.vendorId, facilityId: n.facility_id, event: 'notice_published', users, channels: [...new Set([...ruleFor(ctx.vendorId, n.facility_id, 'notice_published').channels, ...(n.extra_channels ?? [])])], data: { title: n.title, body: n.body.slice(0, 280) }, link: '/notices' });
}
/** Puts notices that are still valid on the board of someone who has just moved in (FR-NOT-06). */
export function addLiveNotices(ctx, residentId) {
  const r = residentInfo(residentId); const here = db.get('SELECT ro.id room, ro.floor_id floor, fl.block_id block FROM residents x JOIN beds b ON b.id=x.bed_id JOIN rooms ro ON ro.id=b.room_id JOIN floors fl ON fl.id=ro.floor_id WHERE x.id=?', residentId);
  for (const n of db.all("SELECT id, audience, copy_parents FROM notices WHERE vendor_id=? AND status='published' AND (facility_id IS NULL OR facility_id=?) AND (expires_on IS NULL OR expires_on>=?)", ctx.vendorId, r.facility_id, today())) {
    const a = JSON.parse(n.audience); if (!(['vendor', 'facility'].includes(a.type) || a.ids?.includes(here?.[a.type]))) continue;
    for (const u of [...residentUsers(residentId), ...(n.copy_parents ? parentUsers(residentId) : [])]) db.run('INSERT INTO notice_receipts (notice_id, user_id) VALUES (?,?) ON CONFLICT DO NOTHING', n.id, u);
  }
}
/** Notices sent to the signed-in person, for staff as well as residents. */
export const myNotices = (ctx) => db.all("SELECT n.id, n.title, n.body, n.category, n.publish_at, n.expires_on, n.pinned, n.attachments, r.read_at, r.ack_at FROM notice_receipts r JOIN notices n ON n.id=r.notice_id WHERE r.user_id=? AND n.status='published' ORDER BY n.pinned DESC, n.publish_at DESC LIMIT 200", ctx.user.id).map((n) => ({ ...n, read: Boolean(n.read_at), acknowledged: Boolean(n.ack_at), attachments: JSON.parse(n.attachments || '[]') }));
export function acceptNotice(ctx, id) { if (!db.run('UPDATE notice_receipts SET ack_at=COALESCE(ack_at,?), read_at=COALESCE(read_at,?) WHERE notice_id=? AND user_id=?', nowIso(), nowIso(), Number(id), ctx.user.id).changes) throw notFound('Notice not found'); }
export const readNotice = (ctx, id) => db.run('UPDATE notice_receipts SET read_at=COALESCE(read_at,?) WHERE notice_id=? AND user_id=?', nowIso(), Number(id), ctx.user.id);
export const noticeReceipts = (id) => db.all('SELECT u.name, u.portal, n.read_at, n.ack_at FROM notice_receipts n JOIN users u ON u.id=n.user_id WHERE n.notice_id=? ORDER BY n.read_at IS NULL, u.name LIMIT 1000', id);
export function runNotices(ctx) { for (const n of db.all("SELECT * FROM notices WHERE vendor_id=? AND status='scheduled' AND publish_at<=?", ctx.vendorId, nowIso())) publish(ctx, hydrate(resources.notices, n)); }

/* ---------- food (FR-FOOD) ---------- */
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((label, i) => ({ value: String(i + 1), label }));
const weekday = (d) => String(((new Date(`${d}T12:00:00`).getDay() + 6) % 7) + 1);
resource('menus', {
  title: 'Menu', plural: 'Menu', module: 'food', label: "t.meal||' – '||COALESCE(t.date, 'day '||t.weekday)", sort: 't.kind, t.week, t.weekday, t.date, t.id', portal: { resident: { view: true, where: () => ['TRUE'] }, parent: { view: true, where: () => ['TRUE'] } },
  fields: {
    kind: f.select('Menu type', [{ value: 'cycle', label: 'Weekly (repeats)' }, { value: 'special', label: 'Special day' }], { required: true, default: 'cycle', list: true, filter: true }), week: f.number('Week of the cycle', { min: 1, max: 4, integer: true, default: 1, when: { kind: 'cycle' }, list: true }), weekday: f.select('Day', DAYS, { required: true, when: { kind: 'cycle' }, list: true, filter: true }),
    date: f.date('Date', { required: true, when: { kind: 'special' }, list: true }), occasion: f.text('Occasion', { required: true, when: { kind: 'special' }, list: true }), meal: f.select('Meal', MEALS, { required: true, list: true, filter: true }),
    dishes: f.items('Dishes', { required: true, max: 20, fields: { name: f.text('Dish', { required: true, max: 80 }), tag: f.select('Type', ['veg', { value: 'non_veg', label: 'Non-veg' }, 'jain'], { required: true, default: 'veg' }) } }),
  },
  hooks: { before(ctx, d, prev) { const m = { ...prev, ...d }; if (db.get('SELECT 1 x FROM menus WHERE facility_id=? AND meal=? AND kind=? AND id<>? AND COALESCE(date,?)=? AND COALESCE(week,0)=? AND COALESCE(weekday,?)=?', m.facility_id, m.meal, m.kind, prev?.id ?? 0, '', m.date ?? '', m.kind === 'cycle' ? m.week ?? 1 : 0, '', m.kind === 'cycle' ? m.weekday : '')) throw conflict('This meal already has a menu for that day. Edit it instead.'); } },
});
/** Menu for a date: a special menu wins over the repeating cycle. */
export function menuFor(vendorId, facilityId, date) {
  const s = getSettings(vendorId, facilityId, 'food'); const week = (Math.floor(daysBetween('2024-01-01', date) / 7) % s.cycle_weeks) + 1;
  return MEALS.map((meal) => { const m = db.get("SELECT * FROM menus WHERE facility_id=? AND meal=? AND ((kind='special' AND date=?) OR (kind='cycle' AND week=? AND weekday=?)) ORDER BY kind DESC LIMIT 1", facilityId, meal, date, week, weekday(date)); return { id: m?.id ?? null, week, meal, time: s[`${meal}_time`], occasion: m?.occasion ?? null, dishes: m ? JSON.parse(m.dishes) : [] }; });
}
const skipDeadline = (ctx, facilityId, date) => new Date(at(date, '00:00').getTime() - getSettings(ctx.vendorId, facilityId, 'food').cutoff_hours * 36e5);
resource('meal_skips', {
  title: 'Meal skip', plural: 'Meal skips', module: 'food', label: "t.meal||' – '||t.date", search: ['resident_id'], dateField: 'date', sort: 't.date DESC', no: ['edit'], unique: ['resident_id, date, meal'], duplicate: 'This meal is already skipped', portal: { resident: { view: true, create: true, delete: true, fields: ['date', 'meal'] } },
  fields: { resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), date: f.date('Date', { required: true, list: true }), meal: f.select('Meal', MEALS, { required: true, list: true, filter: true }), from_leave: f.bool('From leave', { form: false, list: true }), rebated: f.bool('Rebate given', { form: false, list: true }) },
  hooks: { before(ctx, d) { if (clock.now() > skipDeadline(ctx, d.facility_id, d.date)) throw fieldError('date', 'The cut-off time for this day has passed'); return { from_leave: false, rebated: false }; }, remove(ctx, r) { if (clock.now() > skipDeadline(ctx, r.facility_id, r.date)) throw conflict('The cut-off time for this day has passed'); } },
});
/** Skips meals served while a resident is away on approved leave (FR-LV-06). */
export function skipMeals(ctx, residentId, facilityId, fromIso, toIso) {
  const s = getSettings(ctx.vendorId, facilityId, 'food');
  for (let d = dateOf(fromIso); d <= dateOf(toIso); d = addDays(d, 1)) for (const meal of MEALS) {
    const start = /([01]\d|2[0-3]):[0-5]\d/.exec(s[`${meal}_time`] ?? '')?.[0]; const when = start && at(d, start).toISOString();
    if (when && when >= fromIso && when < toIso && !db.get('SELECT 1 x FROM meal_skips WHERE resident_id=? AND date=? AND meal=?', residentId, d, meal)) insert(ctx, 'meal_skips', { facility_id: facilityId, resident_id: residentId, date: d, meal, from_leave: true, rebated: false });
  }
}
resource('meal_ratings', {
  title: 'Meal rating', plural: 'Meal ratings', module: 'food', label: "t.meal||' – '||t.date", search: ['resident_id', 'comment', 'dish'], dateField: 'date', no: ['create', 'edit', 'delete'], portal: { resident: { view: true, create: true, fields: ['date', 'meal', 'rating', 'dish', 'comment'] } },
  fields: { resident_id: f.ref('Resident', 'residents', { list: true, filter: true }), date: f.date('Date', { required: true, list: true }), meal: f.select('Meal', MEALS, { required: true, list: true, filter: true }), rating: f.rating('Rating', { required: true, list: true, filter: true }), dish: f.text('Dish', { list: true, max: 80 }), comment: f.text('Comment', { list: true, max: 300 }) },
  hooks: { before(ctx, d) { if (d.date > today() || d.date < addDays(today(), -2)) throw fieldError('date', 'You can rate meals from the last two days'); if (db.get("SELECT 1 x FROM meal_ratings WHERE resident_id=? AND date=? AND meal=? AND COALESCE(dish,'')=?", d.resident_id, d.date, d.meal, d.dish ?? '')) throw conflict('You already rated this'); } },
});
export function headcount(ctx, facilityId, date) {
  const total = db.val("SELECT COUNT(*) FROM residents WHERE facility_id=? AND status IN ('active','notice')", facilityId);
  const prefs = db.all("SELECT COALESCE(food_pref,'veg') pref, COUNT(*) n FROM residents WHERE facility_id=? AND status IN ('active','notice') GROUP BY 1", facilityId);
  return { total, prefs, meals: MEALS.map((meal) => { const skipped = db.val("SELECT COUNT(*) FROM meal_skips s JOIN residents r ON r.id=s.resident_id WHERE s.facility_id=? AND s.date=? AND s.meal=? AND r.status IN ('active','notice')", facilityId, date, meal); return { meal, skipped, expected: total - skipped }; }) };
}

/* ---------- suggestions (FR-SUG) ---------- */
const ANON = { id: null, name: 'Anonymous' };
resource('suggestions', {
  title: 'Suggestion', plural: 'Suggestions', module: 'suggestions', label: 't.title', search: ['details'], no: ['create', 'edit', 'delete'], portal: { resident: { view: true, create: true, fields: ['title', 'category', 'details', 'anonymous'], where: () => ['TRUE'] } },
  // Anonymous authors are kept out of the list, audit log and timeline.
  createWith: (ctx, d) => insert(d.anonymous ? { ...ctx, user: ANON, ip: null } : ctx, 'suggestions', { ...d, status: 'under_review' }),
  fields: {
    title: f.text('Suggestion', { required: true, min: 5, max: 120, list: true }), category: f.select('Category', ['food', 'cleanliness', 'facilities', 'staff', 'events', 'other'], { required: true, list: true, filter: true }), details: f.textarea('Details', { max: 1000 }), anonymous: f.bool('Submit anonymously'), resident_id: f.ref('', 'residents', { form: false, secret: true }),
    status: f.select('Status', ['under_review', 'accepted', 'implemented', 'declined'], { form: false, list: true, filter: true }), response: f.textarea('Response', { form: false }),
  },
  computed: { by: { label: 'From', type: 'text', list: true, sql: "CASE WHEN COALESCE(t.anonymous,0)=1 THEN 'Anonymous' ELSE (SELECT name FROM residents WHERE id=t.resident_id) END" }, votes: { label: 'Votes', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM suggestion_votes WHERE suggestion_id=t.id' } },
  present(row, ctx) { delete row.resident_id__label; if (isClient(ctx)) { row.mine = db.val('SELECT resident_id FROM suggestions WHERE id=?', row.id) === ctx.user.resident_id; row.voted = Boolean(db.get('SELECT 1 x FROM suggestion_votes WHERE suggestion_id=? AND user_id=?', row.id, ctx.user.id)); if (!row.mine) row.by = row.anonymous ? 'Anonymous' : 'A resident'; } },
  actions: {
    vote: { label: 'Upvote', staff: false, portals: ['resident'], when: (r, ctx) => !['implemented', 'declined'].includes(r.status) && getSettings(ctx.vendorId, r.facility_id, 'community').upvotes, run(ctx, r) { if (!db.run('INSERT INTO suggestion_votes VALUES (?,?) ON CONFLICT DO NOTHING', r.id, ctx.user.id).changes) db.run('DELETE FROM suggestion_votes WHERE suggestion_id=? AND user_id=?', r.id, ctx.user.id); } },
    respond: {
      label: 'Respond', tone: 'success', fields: { status: f.select('Status', ['under_review', 'accepted', 'implemented', 'declined'], { required: true }), response: f.textarea('Response shown to the resident', { required: true }) },
      run(ctx, r, d) { transition(ctx, 'suggestions', r, d, `Marked ${d.status.replace('_', ' ')}`, { note: d.response }); tell(ctx, db.val('SELECT resident_id FROM suggestions WHERE id=?', r.id), 'suggestion_update', { title: r.title, status: d.status.replace('_', ' ') }, { link: '/suggestions' }); },
    },
  },
});

/* ---------- surveys (FR-FBK) ---------- */
const TRIGGERS = [{ value: 'none', label: 'Send to an audience' }, { value: 'complaint_closed', label: 'After a complaint is closed' }, { value: 'check_out', label: 'At check-out (exit survey)' }, { value: 'guest_stay', label: 'After a guest house stay' }];
const STANDARD = ['Cleanliness', 'Food', 'Staff behaviour', 'Safety', 'Wi-Fi', 'Overall satisfaction'].map((q) => ({ question: q, type: 'rating', options: null }));
resource('surveys', {
  title: 'Survey', plural: 'Surveys', module: 'feedback', label: 't.title', dateField: 'from_date', locked: (r) => r.answers > 0,
  fields: {
    title: f.text('Title', { required: true, max: 120, list: true }), trigger: f.select('When to send', TRIGGERS, { required: true, default: 'none', list: true, filter: true }), audience: f.audience('Send to', { required: true, default: { type: 'facility', ids: [] }, when: { trigger: 'none' }, types: ['facility', 'block', 'floor', 'room', 'residents'] }),
    from_date: f.date('Opens on', { required: true, list: true }), to_date: f.date('Closes on', { list: true }), questions: f.items('Questions', { required: true, max: 30, fields: { question: f.text('Question', { required: true, max: 200 }), type: f.select('Answer type', [{ value: 'rating', label: 'Rating 1–5' }, { value: 'choice', label: 'Multiple choice' }, { value: 'text', label: 'Text' }], { required: true, default: 'rating' }), options: f.tags('Choices', { required: true, when: { type: 'choice' } }) } }),
    standard: f.bool('Standard monthly survey', { form: false, list: true, filter: true }), sent: f.bool('Sent', { form: false }), status: f.select('Status', ['active', 'closed'], { form: false, list: true, filter: true }),
  },
  computed: { invited: { label: 'Invited', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM survey_invites WHERE survey_id=t.id' }, answers: { label: 'Answered', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM survey_responses WHERE survey_id=t.id' } },
  hooks: { before(ctx, d, prev) { const m = { ...prev, ...d }; if (m.to_date && m.to_date < m.from_date) throw fieldError('to_date', 'Closing date must be after the opening date'); return prev ? {} : { status: 'active', standard: false, sent: false }; }, created: (ctx, s) => sendSurvey(ctx, s) },
  actions: { close: { label: 'Close survey', confirm: true, when: (r) => r.status === 'active', run: (ctx, r) => { transition(ctx, 'surveys', r, { status: 'closed' }, 'Closed'); } } },
});
resource('survey_responses', { title: 'Survey response', plural: 'Survey responses', module: 'feedback', label: "'Response #'||t.id", no: ['create', 'edit', 'delete'], fields: { survey_id: f.ref('Survey', 'surveys', { list: true, filter: true }), resident_id: f.ref('Resident', 'residents', { list: true }), answers: f.json('Answers'), context: f.text('Context') } });
function invite(ctx, s, userIds, context = '') { const fresh = userIds.filter((u) => db.run('INSERT INTO survey_invites (survey_id, user_id, context) VALUES (?,?,?) ON CONFLICT DO NOTHING', s.id, u, context).changes); notify({ vendorId: ctx.vendorId, facilityId: s.facility_id, event: 'survey_invite', users: fresh, data: { title: s.title }, link: '/feedback' }); }
function sendSurvey(ctx, s) { if (s.trigger !== 'none' || s.sent || s.from_date > today()) return; invite(ctx, s, audienceUsers(ctx, s.audience, s.facility_id, false)); change(ctx, 'surveys', s.id, { sent: true }); }
export function triggerSurvey(ctx, event, residentId, context) {
  const r = residentInfo(residentId); const user = db.val("SELECT id FROM users WHERE portal='resident' AND resident_id=?", residentId);
  for (const s of db.all("SELECT * FROM surveys WHERE facility_id=? AND trigger=? AND status='active' AND from_date<=? AND (to_date IS NULL OR to_date>=?)", r.facility_id, event, today(), today())) if (user) invite(ctx, s, [user], context);
}
export function runSurveys(ctx, facilityId) {
  for (const s of db.all("SELECT * FROM surveys WHERE facility_id=? AND status='active' AND trigger='none' AND COALESCE(sent,0)=0 AND from_date<=?", facilityId, today())) sendSurvey(ctx, hydrate(resources.surveys, s));
  for (const s of db.all("SELECT id FROM surveys WHERE facility_id=? AND status='active' AND to_date<?", facilityId, today())) change(ctx, 'surveys', s.id, { status: 'closed' });
  const month = today().slice(0, 7);
  if (getSettings(ctx.vendorId, facilityId, 'community').monthly_survey && audienceResidents(ctx, { type: 'facility', ids: [] }, facilityId).length && !db.get('SELECT 1 x FROM surveys WHERE facility_id=? AND standard=1 AND from_date LIKE ?', facilityId, `${month}%`)) sendSurvey(ctx, insert(ctx, 'surveys', { facility_id: facilityId, title: `Monthly feedback – ${new Date(`${month}-01T12:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}`, trigger: 'none', audience: { type: 'facility', ids: [] }, from_date: today(), to_date: addDays(today(), 10), questions: STANDARD, standard: true, sent: false, status: 'active' }));
}
export const mySurveys = (ctx) => db.all("SELECT s.id, s.title, s.questions, s.to_date, i.context FROM survey_invites i JOIN surveys s ON s.id=i.survey_id WHERE i.user_id=? AND i.answered_at IS NULL AND s.status='active' AND (s.to_date IS NULL OR s.to_date>=?) ORDER BY s.id DESC", ctx.user.id, today()).map((s) => ({ ...s, questions: JSON.parse(s.questions) }));
export function answerSurvey(ctx, id, context, answers) {
  const s = mySurveys(ctx).find((x) => x.id === Number(id) && x.context === (context ?? '')); if (!s) throw notFound('This survey is closed or already answered'); if (!Array.isArray(answers)) throw bad('Answers are missing');
  const defs = Object.fromEntries(s.questions.map((q, i) => [i, q.type === 'rating' ? f.rating(q.question, { required: true }) : q.type === 'choice' ? f.select(q.question, q.options.map((o) => ({ value: o, label: o })), { required: true }) : f.textarea(q.question, { max: 1000 })]));
  const { data, errors } = validate(defs, { ...answers }); if (Object.keys(errors).length) throw bad('Please answer the highlighted questions', errors);
  const fac = db.val('SELECT facility_id FROM surveys WHERE id=?', s.id); insert(ctx, 'survey_responses', { facility_id: fac, survey_id: s.id, resident_id: ctx.user.resident_id, answers: s.questions.map((_, i) => data[i]), context: s.context });
  db.run('UPDATE survey_invites SET answered_at=? WHERE survey_id=? AND user_id=? AND context=?', nowIso(), s.id, ctx.user.id, s.context);
}
export function surveyResults(ctx, s) {
  const rows = db.all('SELECT answers FROM survey_responses WHERE survey_id=?', s.id).map((r) => JSON.parse(r.answers)); const invited = db.val('SELECT COUNT(*) FROM survey_invites WHERE survey_id=?', s.id); const avg = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
  const questions = s.questions.map((q, i) => { const v = rows.map((r) => r[i]).filter((x) => x != null); if (q.type === 'rating') return { ...q, average: avg(v), counts: [1, 2, 3, 4, 5].map((n) => ({ label: String(n), n: v.filter((x) => x === n).length })) }; if (q.type === 'choice') return { ...q, counts: q.options.map((o) => ({ label: o, n: v.filter((x) => x === o).length })) }; return { ...q, texts: v.slice(0, 200) }; });
  const trend = s.standard ? db.all('SELECT id, from_date, questions FROM surveys WHERE facility_id=? AND standard=1 ORDER BY from_date DESC LIMIT 12', s.facility_id).reverse().map((x) => { const a = db.all('SELECT answers FROM survey_responses WHERE survey_id=?', x.id).map((r) => JSON.parse(r.answers)); return { month: x.from_date.slice(0, 7), ...Object.fromEntries(JSON.parse(x.questions).map((q, i) => [q.question, avg(a.map((r) => r[i]).filter((n) => n != null))])) }; }) : [];
  return { invited, answered: rows.length, rate: invited ? Math.round((rows.length / invited) * 100) : 0, questions, trend };
}
