// Complaints, leave, attendance and gate log, emergency, inventory.
import { f, humanize } from '../../../shared/fields.js';
import { resource } from '../core/registry.js';
import { db } from '../core/db.js';
import { change, insert, load, transition } from '../core/engine.js';
import { IN, activity, audit, isClient } from '../core/context.js';
import { checkOtp, issueOtp } from '../core/auth.js';
import { getSettings } from '../core/settings.js';
import { notify, staffWith } from '../core/notify.js';
import { addDays, addMinutes, at, bad, clock, conflict, dateOf, daysBetween, fieldError, fmtDate, fmtDateTime, nowIso, randomCode, rupees, sha, timeOf, today } from '../core/util.js';
import { createInvoice, residentInfo, tell, tellStaff } from './billing.js';
import { raiseFine } from './charges.js';
import { skipMeals, triggerSurvey } from './community.js';

const own = { resident: { view: true }, parent: { view: true } };
/** Pass codes are shown only to the resident or parent who owns them, never to staff. */
export const codeFor = (table, prefix) => (row, ctx) => {
  const code = isClient(ctx) && db.val(`SELECT code FROM ${table} WHERE id=?`, row.id);
  if (code) row.pass_code = prefix + code;
};

/* ---------- complaints (FR-CMP) ---------- */
export const CATEGORIES = ['electrical', 'plumbing', 'furniture', 'cleaning', { value: 'wifi', label: 'Wi-Fi' }, 'food', 'other'];
const PRIORITIES = ['low', 'medium', 'high'];
resource('sla_rules', {
  title: 'Complaint rule', plural: 'Complaint rules', module: 'complaints', label: "t.category||' / '||t.priority", unique: ['facility_id, category, priority'], duplicate: 'A rule for this category and priority already exists',
  fields: {
    category: f.select('Category', CATEGORIES, { required: true, list: true, filter: true }),
    priority: f.select('Priority', PRIORITIES, { required: true, default: 'medium', list: true, filter: true }),
    hours: f.number('Resolve within (hours)', { required: true, min: 1, max: 720, list: true }),
    assignee: f.ref('Assign automatically to', 'users', { list: true, foreign: true }),
  },
});

const openC = ['open', 'assigned', 'in_progress', 'reopened'];
const tellC = (ctx, c, status) => c.resident_id && tell(ctx, c.resident_id, 'complaint_update', { id: c.id, title: c.title, status }, { link: '/complaints' });
const place = (c) => (c.resident_id ? residentInfo(c.resident_id).room : c.area || 'Common area');
function tellAssignee(ctx, c, userId) {
  notify({ vendorId: ctx.vendorId, facilityId: c.facility_id, event: 'complaint_assigned', users: [userId], data: { id: c.id, title: c.title, room: place(c), due: fmtDateTime(c.due_at) }, link: '/r/complaints' });
}
resource('complaints', {
  title: 'Complaint', plural: 'Complaints', module: 'complaints', label: "'#'||t.id||' '||t.title", search: ['resident_id', 'description', 'area'], assignedField: 'assigned_to', no: ['delete'],
  portal: { resident: { view: true, create: true, fields: ['title', 'category', 'description', 'files', 'preferred_time', 'location', 'area', 'priority'] }, parent: { view: true } },
  locked: (r) => !openC.includes(r.status),
  fields: {
    title: f.text('Title', { required: true, min: 3, max: 120, list: true }),
    category: f.select('Category', CATEGORIES, { required: true, list: true, filter: true }),
    priority: f.select('Priority', PRIORITIES, { default: 'medium', list: true, filter: true }),
    location: f.select('Where', [{ value: 'room', label: 'Room' }, { value: 'common', label: 'Common area' }], { default: 'room' }),
    area: f.text('Which area', { required: true, when: { location: 'common' } }),
    resident_id: f.ref('Resident', 'residents', { list: true, filter: true, help: 'Leave blank for a common-area complaint' }),
    description: f.textarea('Describe the problem', { required: true }),
    files: f.files('Photos or video'),
    preferred_time: f.datetime('Preferred visit time'),
    asset_id: f.ref('Related asset', 'assets'),
    assigned_to: f.ref('Assigned to', 'users', { form: false, list: true, filter: true, foreign: true }),
    status: f.select('Status', ['open', 'assigned', 'in_progress', 'resolved', 'closed', 'reopened', 'merged'], { form: false, list: true, filter: true }),
    due_at: f.datetime('Due by', { form: false, list: true }),
    level: f.number('Escalation level', { form: false }),
    resolved_at: f.datetime('Resolved at', { form: false }),
    after_photos: f.files('After photos', { form: false }),
    rating: f.rating('Rating', { form: false }),
    merged_into: f.ref('Merged into', 'complaints', { form: false }),
    breached: f.bool('Overdue', { form: false, filter: true }),
  },
  hooks: {
    before(ctx, d, prev) {
      if (prev) return {};
      if ((d.location ?? 'room') === 'room' && !d.resident_id) throw fieldError('resident_id', 'Select the resident, or choose common area');
      const rule = db.get('SELECT * FROM sla_rules WHERE facility_id=? AND category=? ORDER BY priority=? DESC LIMIT 1', d.facility_id, d.category, d.priority ?? 'medium');
      const hours = rule?.hours ?? getSettings(ctx.vendorId, d.facility_id, 'complaints').default_hours;
      const who = rule?.assignee && db.get("SELECT id FROM users WHERE id=? AND status='active'", rule.assignee)?.id;
      return { status: who ? 'assigned' : 'open', assigned_to: who || null, due_at: addMinutes(nowIso(), hours * 60), level: 0, breached: false };
    },
    created(ctx, c) {
      activity(ctx, 'complaints', c.id, 'Complaint raised', null, c.files);
      if (c.assigned_to) {
        activity({ ...ctx, user: { name: 'System' } }, 'complaints', c.id, `Assigned to ${c.assigned_to__label}`);
        tellAssignee(ctx, c, c.assigned_to);
      } else tellStaff(ctx, c.facility_id, 'complaints', 'approve', 1, 'approval_needed', { message: `New complaint: ${c.title} (${place(c)})` }, '/r/complaints');
    },
  },
  actions: {
    assign: {
      label: 'Assign', perm: 'approve', when: (r) => openC.includes(r.status), fields: { user_id: f.ref('Staff member', 'users', { required: true }), note: f.text('Note') },
      run(ctx, r, d) {
        transition(ctx, 'complaints', r, { assigned_to: d.user_id, status: 'assigned' }, `Assigned to ${db.val('SELECT name FROM users WHERE id=?', d.user_id)}`, { note: d.note });
        tellAssignee(ctx, r, d.user_id); tellC(ctx, r, 'assigned');
      },
    },
    start: {
      label: 'Start work', when: (r) => ['assigned', 'open', 'reopened'].includes(r.status), fields: { note: f.text('Note') },
      run(ctx, r, d) { transition(ctx, 'complaints', r, { status: 'in_progress', assigned_to: r.assigned_to ?? ctx.user.id }, 'Work started', { note: d.note }); tellC(ctx, r, 'in progress'); },
    },
    resolve: {
      label: 'Mark resolved', tone: 'success', when: (r) => openC.includes(r.status), fields: { note: f.textarea('What was done', { required: true }), photos: f.files('After photos') },
      run(ctx, r, d) { transition(ctx, 'complaints', r, { status: 'resolved', resolved_at: nowIso(), after_photos: d.photos }, 'Resolved', { note: d.note, files: d.photos }); tellC(ctx, r, 'resolved'); },
    },
    rate: {
      label: 'Rate and close', tone: 'success', staff: false, portals: ['resident'], when: (r) => r.status === 'resolved' || (r.status === 'closed' && !r.rating), fields: { rating: f.rating('How was it handled?', { required: true }), note: f.text('Comment') },
      run(ctx, r, d) { transition(ctx, 'complaints', r, { status: 'closed', rating: d.rating }, `${r.status === 'closed' ? 'Rated' : 'Closed with a rating of'} ${d.rating}/5`, { note: d.note }); if (r.status !== 'closed') triggerSurvey(ctx, 'complaint_closed', r.resident_id, `complaint:${r.id}`); },
    },
    reopen: {
      label: 'Reopen', tone: 'danger', portals: ['resident'], when: (r) => ['resolved', 'closed'].includes(r.status), fields: { reason: f.text('What is still wrong?', { required: true }) },
      run(ctx, r, d) {
        const { reopen_days: n } = getSettings(ctx.vendorId, r.facility_id, 'complaints');
        if (r.resolved_at < addMinutes(nowIso(), -n * 1440)) throw conflict(`Complaints can be reopened within ${n} days. Please raise a new one.`);
        transition(ctx, 'complaints', r, { status: 'reopened', due_at: addMinutes(nowIso(), 1440), rating: null, level: 0 }, 'Reopened', { note: d.reason });
        if (r.assigned_to) tellAssignee(ctx, r, r.assigned_to);
      },
    },
    close: { label: 'Close', when: (r) => r.status === 'resolved', confirm: true, run(ctx, r) { transition(ctx, 'complaints', r, { status: 'closed' }, 'Closed by staff'); if (r.resident_id) triggerSurvey(ctx, 'complaint_closed', r.resident_id, `complaint:${r.id}`); } },
    merge: {
      label: 'Merge duplicate', perm: 'approve', when: (r) => openC.includes(r.status), fields: { into: f.ref('Keep this complaint', 'complaints', { required: true, params: { f_status: openC.join(',') } }) },
      run(ctx, r, d) {
        const t = load('complaints', d.into);
        if (t.id === r.id) throw fieldError('into', 'Choose a different complaint');
        if (!openC.includes(t.status) || t.facility_id !== r.facility_id) throw fieldError('into', 'Choose an open complaint in the same facility');
        transition(ctx, 'complaints', r, { status: 'merged', merged_into: t.id }, `Merged into #${t.id}`);
        activity(ctx, 'complaints', t.id, `#${r.id} was merged into this complaint`); tellC(ctx, r, `merged with #${t.id}`);
      },
    },
    charge: {
      label: 'Charge for damage', when: (r) => r.resident_id && r.status !== 'merged', fields: { amount: f.money('Amount', { required: true, min: 100 }), reason: f.text('Reason', { required: true }) },
      run(ctx, r, d) {
        const i = createInvoice(ctx, { residentId: r.resident_id, facilityId: r.facility_id, lines: [{ head: 'damage', description: `Complaint #${r.id}: ${d.reason}`, amount: d.amount }], source: 'complaint', sourceId: r.id });
        activity(ctx, 'complaints', r.id, `Charged ${rupees(d.amount)}`, d.reason);
        return { message: `Invoice ${i.number} created` };
      },
    },
  },
});
export function runEscalations(ctx, facilityId) {
  for (const c of db.all("SELECT * FROM complaints WHERE facility_id=? AND status IN ('open','assigned','in_progress','reopened') AND due_at<? AND COALESCE(level,0)<3", facilityId, nowIso())) {
    const level = (c.level ?? 0) + 1;
    transition(ctx, 'complaints', c, { level, breached: true, due_at: addMinutes(nowIso(), 1440) }, `Overdue: escalated to level ${level}`, { action: 'escalate' });
    const users = staffWith(ctx.vendorId, facilityId, 'complaints', 'approve', level);
    notify({ vendorId: ctx.vendorId, facilityId, event: 'complaint_escalated', users: users.length ? users : staffWith(ctx.vendorId, facilityId, 'complaints', 'approve', 1), data: { id: c.id, title: c.title, room: place(c), level }, link: '/r/complaints' });
  }
}

/* ---------- leave (FR-LV) ---------- */
/** Nights away, at least one day, as a list of dates so each month is counted on its own. */
const leaveDates = (a, b) => Array.from({ length: daysBetween(dateOf(a), dateOf(b)) || 1 }, (_, i) => addDays(dateOf(a), i));
const leaveData = (l) => ({ type: humanize(l.type).toLowerCase(), from: fmtDateTime(l.from_at), to: fmtDateTime(l.to_at) });
function approveLeave(ctx, l, text, patch = {}) {
  transition(ctx, 'leaves', l, { status: 'approved', code: randomCode(), ...patch }, text);
  if (l.meal_optout) skipMeals(ctx, l.resident_id, l.facility_id, l.from_at, l.to_at);
  tell(ctx, l.resident_id, 'leave_status', { ...leaveData(l), status: 'approved. Your gate pass is ready' }, { parents: true, link: '/leave' });
}
function toWarden(ctx, l, text, always = false) {
  if (!always && !getSettings(ctx.vendorId, l.facility_id, 'leave').warden_approval) return approveLeave(ctx, l, text ?? 'Approved automatically');
  transition(ctx, 'leaves', l, { status: 'pending_warden' }, text ?? 'Waiting for warden approval');
  const r = residentInfo(l.resident_id);
  tellStaff(ctx, l.facility_id, 'leave', 'approve', 1, 'leave_requested', { name: r.name, room: r.room, ...leaveData(l) }, '/r/leaves');
}
function lateAlert(ctx, l) {
  const r = residentInfo(l.resident_id); const data = { name: r.name, room: r.room, to: fmtDateTime(l.to_at) };
  tell(ctx, r.id, 'late_return', data, { only: 'parents' });
  tellStaff(ctx, l.facility_id, 'leave', 'approve', 1, 'late_return', data, '/r/leaves');
}
resource('leaves', {
  title: 'Leave request', plural: 'Leave requests', module: 'leave', label: "(SELECT name FROM residents WHERE id=t.resident_id)||' – '||t.type", search: ['resident_id', 'destination'], dateField: 'from_at', no: ['edit', 'delete'],
  portal: { resident: { view: true, create: true, fields: ['type', 'from_at', 'to_at', 'destination', 'reason', 'meal_optout'] }, parent: { view: true } }, present: codeFor('leaves', 'LV-'),
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }),
    type: f.select('Type', ['home', 'local_outing', 'night_out', 'medical'], { required: true, list: true, filter: true }),
    from_at: f.datetime('Leaving at', { required: true, list: true }),
    to_at: f.datetime('Returning at', { required: true, list: true }),
    destination: f.text('Destination', { required: true, list: true }),
    reason: f.textarea('Reason', { required: true, max: 500 }),
    meal_optout: f.bool('Skip my meals while away'),
    status: f.select('Status', [{ value: 'pending_parent', label: 'Waiting for parent' }, { value: 'pending_warden', label: 'Waiting for warden' }, 'approved', 'rejected', 'cancelled', 'out', 'returned', 'expired'], { form: false, list: true, filter: true }),
    out_at: f.datetime('Went out', { form: false, list: true }),
    in_at: f.datetime('Came back', { form: false, list: true }),
    late: f.bool('Late', { form: false, list: true, filter: true }),
    late_minutes: f.number('Late by (minutes)', { form: false }),
    code: f.text('', { form: false, secret: true }),
  },
  hooks: {
    before(ctx, d) {
      const s = getSettings(ctx.vendorId, d.facility_id, 'leave'); const gate = getSettings(ctx.vendorId, d.facility_id, 'general');
      if (!['active', 'notice'].includes(db.val('SELECT status FROM residents WHERE id=?', d.resident_id))) throw fieldError('resident_id', 'Only checked-in residents can apply for leave');
      if (d.to_at <= d.from_at) throw fieldError('to_at', 'Return must be after leaving');
      if (d.from_at < addMinutes(nowIso(), -60)) throw fieldError('from_at', 'Leaving time is in the past');
      const a = dateOf(d.from_at); const b = dateOf(d.to_at);
      if (d.type === 'local_outing' && (a !== b || timeOf(d.to_at) > gate.gate_close)) throw fieldError('to_at', `A local outing must end the same day by ${gate.gate_close}. Choose night out instead.`);
      const black = s.blackout.find((x) => a <= x.to && b >= x.from);
      if (black) throw fieldError('from_at', `Leave is not allowed from ${fmtDate(black.from)} to ${fmtDate(black.to)}${black.reason ? ` (${black.reason})` : ''}`);
      if (db.get("SELECT 1 x FROM leaves WHERE resident_id=? AND status IN ('pending_parent','pending_warden','approved','out') AND from_at<? AND to_at>?", d.resident_id, d.to_at, d.from_at)) throw conflict('This overlaps another leave request');
      if (['home', 'night_out'].includes(d.type)) {
        const taken = db.all("SELECT from_at, to_at FROM leaves WHERE resident_id=? AND status NOT IN ('rejected','cancelled','expired') AND type IN ('home','night_out')", d.resident_id).flatMap((l) => leaveDates(l.from_at, l.to_at));
        const want = leaveDates(d.from_at, d.to_at);
        for (const m of new Set(want.map((x) => x.slice(0, 7)))) {
          const used = taken.filter((x) => x.startsWith(m)).length;
          if (used + want.filter((x) => x.startsWith(m)).length > s.max_days_month) throw bad(`This goes over the limit of ${s.max_days_month} leave days a month (${used} used in ${m})`);
        }
      }
      return { status: 'pending_warden' };
    },
    created(ctx, l) {
      const r = residentInfo(l.resident_id); activity(ctx, 'leaves', l.id, 'Leave requested', l.reason);
      const parent = getSettings(ctx.vendorId, l.facility_id, 'leave').parent_approval;
      // A leave that needs a parent but has none on record is always checked by a warden.
      if (!parent || !r.guardian_phone) { toWarden(ctx, l, parent ? 'No parent on record, so this goes to the warden' : undefined, parent); return; }
      change(ctx, 'leaves', l.id, { status: 'pending_parent' });
      issueOtp(r.guardian_phone, `leave:${l.id}`, { vendorId: ctx.vendorId, minutes: 2880, text: `${r.name} asked for leave from ${fmtDateTime(l.from_at)} to ${fmtDateTime(l.to_at)}. To approve, share {code} with the warden or use the parent portal.` });
      tell(ctx, l.resident_id, 'leave_requested', leaveData(l), { only: 'parents', link: '/leave' });
    },
  },
  actions: {
    parent_approve: { label: 'Approve', tone: 'success', staff: false, portals: ['parent'], when: (r) => r.status === 'pending_parent', run: (ctx, r) => { toWarden(ctx, r, 'Approved by parent'); } },
    parent_otp: { label: 'Enter parent OTP', perm: 'approve', when: (r) => r.status === 'pending_parent', fields: { code: f.text('Code shared by the parent', { required: true, max: 6 }) }, run(ctx, r, d) { checkOtp(residentInfo(r.resident_id).guardian_phone, `leave:${r.id}`, d.code); toWarden(ctx, r, 'Approved by parent using OTP'); } },
    approve: { label: 'Approve', tone: 'success', perm: 'approve', when: (r) => r.status === 'pending_warden', run: (ctx, r) => { approveLeave(ctx, r, 'Approved by warden'); } },
    reject: {
      label: 'Reject', tone: 'danger', perm: 'approve', portals: ['parent'], when: (r, ctx) => r.status === 'pending_parent' || (r.status === 'pending_warden' && !isClient(ctx)), fields: { reason: f.text('Reason', { required: true }) },
      run(ctx, r, d) { transition(ctx, 'leaves', r, { status: 'rejected' }, isClient(ctx) ? 'Rejected by parent' : 'Rejected by warden', { note: d.reason }); tell(ctx, r.resident_id, 'leave_status', { ...leaveData(r), status: `rejected: ${d.reason}` }, { link: '/leave' }); },
    },
    cancel: {
      label: 'Cancel request', staff: false, portals: ['resident'], confirm: true, when: (r) => ['pending_parent', 'pending_warden', 'approved'].includes(r.status),
      run(ctx, r) { transition(ctx, 'leaves', r, { status: 'cancelled' }, 'Cancelled by resident'); db.run('DELETE FROM meal_skips WHERE resident_id=? AND date BETWEEN ? AND ? AND date>=? AND from_leave=1', r.resident_id, dateOf(r.from_at), dateOf(r.to_at), today()); },
    },
    mark_out: {
      label: 'Mark out at gate', when: (r) => r.status === 'approved',
      // Shown only within the pass's time: from 2 hours before it starts until it ends.
      blocked: (r) => (nowIso() < addMinutes(r.from_at, -120) ? `Can go out from ${fmtDateTime(addMinutes(r.from_at, -120))}` : nowIso() > r.to_at ? 'This pass has expired' : null),
      run(ctx, r) {
        leaveStarted(ctx, r, 'pass'); return { message: 'Marked out' };
      },
    },
    mark_in: {
      label: 'Mark returned', tone: 'success', when: (r) => r.status === 'out',
      run: (ctx, r) => ({ message: returnFromLeave(ctx, r, 'pass') }),
    },
  },
});
export function leaveStarted(ctx, l, method) {
  transition(ctx, 'leaves', l, { status: 'out', out_at: nowIso() }, 'Left through the gate'); gateLog(ctx, l.resident_id, 'out', method);
  tell(ctx, l.resident_id, 'leave_status', { ...leaveData(l), status: 'in progress. They have left the hostel' }, { only: 'parents' });
}
/** Closes a leave when the resident is back, however the guard recorded it. */
export function returnFromLeave(ctx, l, method) {
  const s = getSettings(ctx.vendorId, l.facility_id, 'leave'); const mins = Math.round((clock.now() - new Date(l.to_at)) / 6e4); const late = mins > s.grace_minutes;
  transition(ctx, 'leaves', l, { status: 'returned', in_at: nowIso(), late, late_minutes: late ? mins : 0 }, late ? `Returned ${mins} minutes late` : 'Returned'); gateLog(ctx, l.resident_id, 'in', method);
  if (late && !l.late) lateAlert(ctx, l);
  if (late && s.late_fine) raiseFine(ctx, { residentId: l.resident_id, category: 'late_return', reason: `Returned ${mins} minutes late from leave` });
  return late ? `Returned ${mins} minutes late` : 'Marked returned';
}
export function runLeaves(ctx, facilityId) {
  const g = getSettings(ctx.vendorId, facilityId, 'leave').grace_minutes;
  for (const l of db.all("SELECT * FROM leaves WHERE facility_id=? AND status='out' AND COALESCE(late,0)=0 AND to_at<?", facilityId, addMinutes(nowIso(), -g))) { transition(ctx, 'leaves', l, { late: true }, 'Not returned on time', { action: 'late' }); lateAlert(ctx, l); }
  for (const l of db.all("SELECT * FROM leaves WHERE facility_id=? AND status IN ('pending_parent','pending_warden','approved') AND to_at<?", facilityId, nowIso())) transition(ctx, 'leaves', l, { status: 'expired' }, 'Expired');
}

/* ---------- attendance (FR-ATT) ---------- */
resource('gate_logs', {
  title: 'Gate entry', plural: 'Gate in/out log', module: 'attendance', label: "'Gate log #'||t.id", search: ['resident_id'], dateField: 'at', no: ['edit', 'delete'], portal: own,
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), direction: f.select('Direction', ['in', 'out'], { required: true, list: true, filter: true }),
    at: f.datetime('Time', { form: false, list: true }), method: f.select('Method', ['manual', 'qr', 'pass', 'device', 'face'], { form: false, list: true, filter: true }),
  },
  hooks: { before: () => ({ at: nowIso(), method: 'manual' }) },
});
export const gateLog = (ctx, residentId, direction, method) => insert(ctx, 'gate_logs', { facility_id: residentInfo(residentId).facility_id, resident_id: residentId, direction, at: nowIso(), method });
resource('devices', {
  title: 'Attendance device', plural: 'Attendance devices', module: 'attendance', label: 't.name',
  fields: {
    name: f.text('Device name', { required: true, list: true }), kind: f.select('Type', ['fingerprint', 'face', 'card'], { required: true, list: true }), purpose: f.select('Used for', [{ value: 'gate', label: 'Gate entry' }, { value: 'attendance', label: 'Attendance' }, { value: 'both', label: 'Attendance and gate entry' }], { default: 'attendance', list: true }),
    status: f.select('Status', ['active', 'inactive'], { default: 'active', list: true }), api_key: f.text('', { form: false, secret: true }), last_seen: f.datetime('Last used', { form: false, list: true }),
  },
  actions: { new_key: { label: 'Create API key', confirm: true, perm: 'approve', run(ctx, r) { const key = `dev_${randomCode(32)}`; db.update('devices', r.id, { api_key: sha(key) }); activity(ctx, 'devices', r.id, 'API key created'); return { message: 'Copy this key now. It is not shown again.', secret: key }; } } },
});
resource('roll_calls', {
  title: 'Roll call', plural: 'Roll calls', module: 'attendance', label: "t.name||' – '||t.date", sort: 't.date DESC, t.time DESC', dateField: 'date', no: ['edit', 'delete'], unique: ['facility_id, date, name'], duplicate: 'This roll call already exists today',
  fields: { name: f.text('Name', { required: true, default: 'Roll call', list: true }), date: f.date('Date', { form: false, list: true }), time: f.time('Time', { required: true, list: true }), status: f.select('Status', ['open', 'closed'], { form: false, list: true, filter: true }) },
  computed: Object.fromEntries(['present', 'late', 'absent', 'on_leave'].map((s) => [s, { label: humanize(s), type: 'number', list: true, sql: `SELECT COUNT(*) FROM attendance WHERE roll_call_id=t.id AND status='${s}'` }])),
  hooks: { before: () => ({ date: today(), status: 'open' }), created: (ctx, r) => prefillLeave(ctx, r) },
  actions: { close: { label: 'Close and send alerts', tone: 'success', confirm: true, when: (r) => r.status === 'open', run: (ctx, r) => ({ message: `Closed. ${closeRollCall(ctx, r)} residents absent.` }) } },
});
const ATT = ['present', 'late', 'absent', 'on_leave'];
resource('attendance', {
  title: 'Attendance record', plural: 'Attendance records', module: 'attendance', label: "'Attendance #'||t.id", search: ['resident_id'], dateField: 'date', sort: 't.date DESC, t.id DESC', no: ['create', 'edit', 'delete'], unique: ['roll_call_id, resident_id'], portal: own,
  fields: {
    resident_id: f.ref('Resident', 'residents', { list: true, filter: true }), roll_call_id: f.ref('Roll call', 'roll_calls', { list: true, foreign: true }), date: f.date('Date', { list: true }), status: f.select('Status', ATT, { list: true, filter: true }),
    mode: f.select('Mode', ['manual', 'qr', 'app', 'face', 'device', 'auto'], { list: true, filter: true }), marked_at: f.datetime('Marked at', { list: true }), selfie: f.file('Selfie'), distance: f.number('Distance (m)'), correction: f.text('Correction reason', { list: true }),
  },
  actions: {
    correct: {
      label: 'Correct', fields: { status: f.select('Correct status', ATT, { required: true }), reason: f.text('Reason', { required: true, min: 5 }) },
      run(ctx, r, d) { if (d.status === r.status) throw fieldError('status', 'This is already the status'); transition(ctx, 'attendance', r, { status: d.status, correction: d.reason }, `Changed from ${humanize(r.status)} to ${humanize(d.status)}`, { note: d.reason, action: 'correction' }); },
    },
  },
});
const onLeave = (id) => Boolean(db.get("SELECT 1 x FROM leaves WHERE resident_id=? AND (status='out' OR (status='approved' AND from_at<=? AND to_at>=?))", id, nowIso(), nowIso()));
const living = (facilityId) => db.all("SELECT id FROM residents WHERE facility_id=? AND status IN ('active','notice')", facilityId);
export function mark(ctx, call, residentId, wanted, mode, extra = {}) {
  const grace = getSettings(ctx.vendorId, call.facility_id, 'attendance').late_after_minutes;
  // Only a person checking in is measured against the clock. Staff decide for themselves, and a second scan changes nothing.
  const self = ['qr', 'app', 'face', 'device'].includes(mode); const status = self && wanted === 'present' && clock.now() - at(call.date, call.time) > grace * 6e4 ? 'late' : wanted;
  const prev = db.get('SELECT id, status FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, residentId); if (self && ['present', 'late'].includes(prev?.status)) return prev.status;
  const data = { status, mode, marked_at: nowIso(), ...extra };
  if (!prev) insert(ctx, 'attendance', { facility_id: call.facility_id, resident_id: residentId, roll_call_id: call.id, date: call.date, ...data });
  else if (prev.status !== status) change(ctx, 'attendance', prev.id, data);
  return status;
}
function prefillLeave(ctx, call) { for (const r of living(call.facility_id)) if (onLeave(r.id)) mark(ctx, call, r.id, 'on_leave', 'auto'); }
export function closeRollCall(ctx, call) {
  if (ctx.floorIds) {
    const others = db.val(`SELECT COUNT(*) FROM residents r WHERE facility_id=? AND status IN ('active','notice') AND NOT EXISTS (SELECT 1 FROM attendance WHERE roll_call_id=? AND resident_id=r.id) AND bed_id NOT IN (SELECT b.id FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE ro.floor_id ${IN})`, call.facility_id, call.id, JSON.stringify(ctx.floorIds));
    if (others) throw conflict(`${others} residents on other floors are not marked yet. Their warden must finish first, or the roll call closes on its own later.`);
  }
  for (const r of living(call.facility_id)) if (!db.get('SELECT 1 x FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, r.id)) mark(ctx, call, r.id, onLeave(r.id) ? 'on_leave' : 'absent', 'auto');
  change(ctx, 'roll_calls', call.id, { status: 'closed' }, 'close');
  const absent = db.all("SELECT resident_id id FROM attendance WHERE roll_call_id=? AND status='absent'", call.id);
  for (const { id } of absent) {
    const r = residentInfo(id); const data = { name: r.name, room: r.room, roll_call: call.name, date: fmtDate(call.date) };
    tell(ctx, id, 'absent_alert', data, { only: 'parents' }); tellStaff(ctx, call.facility_id, 'attendance', 'approve', 1, 'absent_alert', data, '/attendance');
  }
  return absent.length;
}
export function runRollCalls(ctx, facilityId) {
  const s = getSettings(ctx.vendorId, facilityId, 'attendance');
  for (const rc of s.roll_calls) {
    const since = clock.now() - at(today(), rc.time);
    if (since >= 0 && since < s.close_after_minutes * 6e4 && living(facilityId).length && !db.get('SELECT 1 x FROM roll_calls WHERE facility_id=? AND date=? AND name=?', facilityId, today(), rc.name)) prefillLeave(ctx, insert(ctx, 'roll_calls', { facility_id: facilityId, name: rc.name, time: rc.time, date: today(), status: 'open' }));
  }
  for (const rc of db.all("SELECT * FROM roll_calls WHERE facility_id=? AND status='open'", facilityId)) if (clock.now() - Math.max(at(rc.date, rc.time), new Date(rc.created_at)) > s.close_after_minutes * 6e4) closeRollCall(ctx, rc);
}
/** Distance between two coordinates in metres (haversine). */
export function distance(a, b) {
  const r = (x) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return Math.round(12742000 * Math.asin(Math.sqrt(h)));
}

/* ---------- emergency (FR-EMG) ---------- */
const EMG = ['medical', 'fire', 'security', 'harassment', 'other'];
const STEPS = {
  medical: ['Reach the resident', 'Give first aid', 'Call the doctor or ambulance', 'Inform the parent or guardian'],
  fire: ['Raise the fire alarm', 'Evacuate the block', 'Call the fire service', 'Take a head count at the assembly point'],
  security: ['Send a guard to the location', 'Lock the gates if needed', 'Call the police if needed', 'Save the CCTV footage'],
  harassment: ['Make sure the resident is safe', 'Assign a trusted contact', 'Record a private statement', 'Inform the manager'],
  other: ['Reach the resident', 'Assess the situation', 'Inform the manager'],
};
resource('emergency_contacts', {
  title: 'Emergency contact', plural: 'Emergency directory', module: 'emergency', label: 't.name', sort: 't.kind', portal: own,
  fields: {
    kind: f.select('Type', ['ambulance', 'hospital', 'doctor', 'police', 'fire', 'other'], { required: true, list: true, filter: true }), name: f.text('Name', { required: true, list: true }),
    phone: f.text('Phone', { required: true, pattern: '^[0-9+ -]{3,15}$', patternHint: 'must be a phone number', list: true }), address: f.text('Address', { list: true }),
  },
});
resource('response_checklists', {
  title: 'Response checklist', plural: 'Response checklists', module: 'emergency', label: 't.type', unique: ['facility_id, type'], duplicate: 'This type already has a checklist',
  fields: { type: f.select('Emergency type', EMG, { required: true, list: true }), steps: f.tags('Steps', { required: true, list: true }) },
});
function sendSos(ctx, e, level) {
  const r = e.resident_id ? residentInfo(e.resident_id) : { name: 'Staff alert', room: e.location || 'No location given', phone: '' };
  notify({ vendorId: ctx.vendorId, facilityId: e.facility_id, event: 'sos', users: staffWith(ctx.vendorId, e.facility_id, 'emergency', 'view', level), link: '/r/emergencies', data: { type: humanize(e.type), name: r.name, room: r.room, phone: r.phone, location: e.latitude != null ? `Map: https://maps.google.com/?q=${e.latitude},${e.longitude}` : '' } });
}
const hideSos = ['closure', 'people', 'steps'];
resource('emergencies', {
  title: 'Emergency', plural: 'Emergencies', module: 'emergency', label: "t.type||' #'||t.id", search: ['resident_id', 'details'], no: ['delete', 'edit'],
  portal: { resident: { view: true, create: true, fields: ['type', 'details', 'latitude', 'longitude'], hide: hideSos }, parent: { view: true, hide: hideSos } },
  fields: {
    type: f.select('Type', EMG, { required: true, list: true, filter: true }), resident_id: f.ref('Resident', 'residents', { list: true, filter: true }), location: f.text('Location', { list: true }), details: f.textarea('What happened?', { max: 1000 }),
    latitude: f.number('Latitude', { min: -90, max: 90 }), longitude: f.number('Longitude', { min: -180, max: 180 }), status: f.select('Status', ['active', 'acknowledged', 'closed'], { form: false, list: true, filter: true }),
    level: f.number('Escalation level', { form: false }), escalate_at: f.datetime('Escalates at', { form: false }), ack_at: f.datetime('Acknowledged at', { form: false, list: true }), ack_by: f.ref('Acknowledged by', 'users', { form: false, list: true, foreign: true }),
    steps: f.json('Checklist', { form: false }), people: f.text('People involved', { form: false }), closure: f.text('Closure notes', { form: false }), closed_at: f.datetime('Closed at', { form: false }),
  },
  // Responders see medical notes and contacts only while the incident is open (FR-EMG-07).
  present(row, ctx) { if (!isClient(ctx) && row.resident_id && row.status !== 'closed') row.responder = db.get('SELECT phone, medical_notes, emergency_name, emergency_phone, emergency_relation, guardian_name, guardian_phone FROM residents WHERE id=?', row.resident_id); },
  hooks: {
    before(ctx, d) {
      const custom = db.val('SELECT steps FROM response_checklists WHERE facility_id=? AND type=?', d.facility_id, d.type);
      return { status: 'active', level: 0, escalate_at: addMinutes(nowIso(), getSettings(ctx.vendorId, d.facility_id, 'emergency').ack_minutes), steps: (custom ? JSON.parse(custom) : STEPS[d.type]).map((text) => ({ text, done: false })) };
    },
    created(ctx, e) { activity(ctx, 'emergencies', e.id, 'Alert raised', e.details); sendSos(ctx, e, 0); },
  },
  actions: {
    acknowledge: {
      label: 'Acknowledge', tone: 'success', when: (r) => r.status === 'active',
      run(ctx, r) { transition(ctx, 'emergencies', r, { status: 'acknowledged', ack_at: nowIso(), ack_by: ctx.user.id }, 'Acknowledged'); if (r.resident_id) tell(ctx, r.resident_id, 'emergency_broadcast', { title: 'Help is on the way', message: `${ctx.user.name} is responding to your alert.` }); },
    },
    steps: {
      label: 'Update checklist', when: (r) => r.status !== 'closed', fields: { done: f.tags('Completed steps') },
      run(ctx, r, d) {
        const done = d.done ?? []; const fresh = r.steps.filter((s) => done.includes(s.text) && !s.done).map((s) => s.text);
        transition(ctx, 'emergencies', r, { steps: r.steps.map((s) => ({ ...s, done: done.includes(s.text) })) }, fresh.length ? `Done: ${fresh.join(', ')}` : 'Checklist updated', { action: 'checklist' });
      },
    },
    note: { label: 'Add to timeline', when: (r) => r.status !== 'closed', fields: { text: f.textarea('Action taken', { required: true }), files: f.files('Photos') }, run: (ctx, r, d) => { activity(ctx, 'emergencies', r.id, 'Update', d.text, d.files); } },
    close: { label: 'Close incident', when: (r) => r.status === 'acknowledged', fields: { people: f.text('People involved'), closure: f.textarea('Closure notes', { required: true }) }, run: (ctx, r, d) => { transition(ctx, 'emergencies', r, { status: 'closed', closed_at: nowIso(), ...d }, 'Closed', { note: d.closure }); } },
  },
  bulk: {
    broadcast: {
      label: 'Broadcast alert', perm: 'create', confirm: true, help: 'Sends an urgent push and SMS to every resident of the facility.', fields: { title: f.text('Title', { required: true, max: 80 }), message: f.textarea('Message', { required: true, max: 300 }) },
      run(ctx, d) {
        const users = db.all("SELECT u.id FROM users u JOIN residents r ON r.id=u.resident_id WHERE u.portal='resident' AND r.facility_id=? AND r.status IN ('active','notice')", d.facility_id).map((u) => u.id);
        notify({ vendorId: ctx.vendorId, facilityId: d.facility_id, event: 'emergency_broadcast', users, data: { title: d.title, message: d.message } });
        audit(ctx, 'emergency broadcast', 'emergencies', null, null, { ...d, residents: users.length }, d.facility_id);
        return { message: `Alert sent to ${users.length} residents` };
      },
    },
  },
});
export function runSos(ctx, facilityId) {
  const mins = getSettings(ctx.vendorId, facilityId, 'emergency').ack_minutes;
  for (const e of db.all("SELECT * FROM emergencies WHERE facility_id=? AND status='active' AND escalate_at<?", facilityId, nowIso())) {
    const level = Math.min((e.level ?? 0) + 1, 3);
    transition(ctx, 'emergencies', e, { level, escalate_at: addMinutes(nowIso(), mins) }, `Not acknowledged: escalated to level ${level}`, { action: 'escalate' }); sendSos(ctx, e, level);
  }
}

/* ---------- inventory (FR-INV) ---------- */
const roomFacility = (id) => db.val('SELECT facility_id FROM rooms WHERE id=?', id);
resource('assets', {
  title: 'Asset', plural: 'Assets', module: 'inventory', label: "t.tag||' '||t.category", search: ['serial'], sort: 't.tag', importable: true, unique: ['vendor_id, tag'], duplicate: 'This asset tag is already used',
  fields: {
    category: f.select('Category', ['bed', 'mattress', 'table', 'chair', 'almirah', 'fan', { value: 'ac', label: 'AC' }, 'geyser', 'other'], { required: true, list: true, filter: true }), tag: f.text('Asset tag', { required: true, max: 40, list: true }), serial: f.text('Serial number'),
    room_id: f.ref('Room', 'rooms', { list: true, filter: true, help: 'Leave blank for common areas' }), purchase_date: f.date('Purchase date'), cost: f.money('Cost'), condition: f.select('Condition', ['good', 'fair', 'damaged', 'lost', 'scrapped'], { default: 'good', list: true, filter: true }),
    warranty_until: f.date('Warranty until', { list: true }), amc_until: f.date('AMC until', { list: true }),
  },
  hooks: { before(ctx, d, prev) { if (prev && d.room_id && roomFacility(d.room_id) !== prev.facility_id) throw fieldError('room_id', 'Use Transfer to move an asset to another facility'); } },
  computed: { repairs: { label: 'Repairs', type: 'number', list: true, sql: 'SELECT COUNT(*) FROM complaints WHERE asset_id=t.id' } },
  actions: {
    move: {
      label: 'Transfer', fields: { facility: f.ref('To facility', 'facilities', { required: true }), room_id: f.ref('To room (optional)', 'rooms'), reason: f.text('Reason') },
      run(ctx, r, d) {
        if (d.room_id && roomFacility(d.room_id) !== d.facility) throw fieldError('room_id', 'This room is in another facility');
        const to = `${db.val('SELECT name FROM facilities WHERE id=?', d.facility)}${d.room_id ? `, room ${db.val('SELECT number FROM rooms WHERE id=?', d.room_id)}` : ''}`;
        transition(ctx, 'assets', r, { facility_id: d.facility, room_id: d.room_id }, `Moved to ${to}`, { note: d.reason, action: 'transfer' });
      },
    },
    damage: {
      label: 'Report damage or loss', fields: { condition: f.select('Condition', ['damaged', 'lost'], { required: true }), note: f.text('What happened', { required: true }), resident_id: f.ref('Charge to resident (optional)', 'residents'), amount: f.money('Charge', { min: 100 }) },
      run(ctx, r, d) {
        if (d.resident_id && !d.amount) throw fieldError('amount', 'Enter the amount to charge');
        transition(ctx, 'assets', r, { condition: d.condition }, humanize(d.condition), { note: d.note });
        if (d.resident_id) createInvoice(ctx, { residentId: d.resident_id, facilityId: residentInfo(d.resident_id).facility_id, lines: [{ head: 'damage', description: `${r.tag}: ${d.note}`, amount: d.amount }], source: 'asset', sourceId: r.id });
      },
    },
  },
});
function moveStock(ctx, item, qty, kind, note) {
  const balance = Math.round((item.balance + qty) * 100) / 100;
  insert(ctx, 'stock_moves', { facility_id: item.facility_id, item_id: item.id, kind, qty: Math.abs(qty), balance, note, at: nowIso() }); change(ctx, 'stock_items', item.id, { balance }, `stock ${kind}`);
  if (balance <= item.reorder_level && item.balance > item.reorder_level) tellStaff(ctx, item.facility_id, 'inventory', 'edit', 1, 'low_stock', { item: item.name, balance, unit: item.unit }, '/r/stock_items');
}
resource('stock_items', {
  title: 'Stock item', plural: 'Stock', module: 'inventory', label: 't.name', sort: 't.name', importable: true, unique: ['facility_id, name'], duplicate: 'This item already exists',
  fields: {
    name: f.text('Item', { required: true, list: true }), category: f.select('Category', ['cleaning', 'linen', 'toiletries', 'kitchen', 'other'], { required: true, list: true, filter: true }), unit: f.text('Unit', { required: true, default: 'pcs', max: 20, list: true }),
    reorder_level: f.number('Reorder level', { default: 0, min: 0, list: true }), balance: f.number('In stock', { form: false, list: true }),
  },
  hooks: { before: (ctx, d, prev) => (prev ? {} : { balance: 0 }) },
  actions: {
    stock_in: { label: 'Stock in', tone: 'success', fields: { qty: f.number('Quantity', { required: true, min: 0.01 }), note: f.text('Supplier or note') }, run: (ctx, r, d) => { moveStock(ctx, r, d.qty, 'in', d.note); } },
    issue: { label: 'Issue stock', fields: { qty: f.number('Quantity', { required: true, min: 0.01 }), note: f.text('Issued to', { required: true }) }, run(ctx, r, d) { if (d.qty > r.balance) throw fieldError('qty', `Only ${r.balance} ${r.unit} in stock`); moveStock(ctx, r, -d.qty, 'issue', d.note); } },
  },
});
resource('stock_moves', {
  title: 'Stock movement', plural: 'Stock movements', module: 'inventory', label: "'Movement #'||t.id", search: ['item_id', 'note'], dateField: 'at', no: ['create', 'edit', 'delete'],
  fields: { item_id: f.ref('Item', 'stock_items', { list: true, filter: true }), kind: f.select('Type', ['in', 'issue'], { list: true, filter: true }), qty: f.number('Quantity', { list: true }), balance: f.number('Balance after', { list: true }), note: f.text('Note', { list: true }), at: f.datetime('Time', { list: true }) },
});
resource('issued_items', {
  title: 'Issued item', plural: 'Items with residents', module: 'inventory', label: 't.item', search: ['resident_id', 'identifier'], no: ['delete'], locked: (r) => r.status !== 'issued', portal: own,
  fields: {
    resident_id: f.ref('Resident', 'residents', { required: true, list: true, filter: true }), item: f.text('Item', { required: true, list: true, help: 'For example room key, access card or bed sheet' }), identifier: f.text('Number or tag', { list: true }), qty: f.number('Quantity', { default: 1, min: 1, integer: true, list: true }),
    issued_on: f.date('Issued on', { form: false, list: true }), returned_on: f.date('Returned on', { form: false, list: true }), status: f.select('Status', ['issued', 'returned', 'lost'], { form: false, list: true, filter: true }),
  },
  hooks: { before: (ctx, d, prev) => (prev ? {} : { issued_on: today(), status: 'issued' }) },
  actions: {
    return: { label: 'Mark returned', tone: 'success', when: (r) => r.status === 'issued', run: (ctx, r) => { transition(ctx, 'issued_items', r, { status: 'returned', returned_on: today() }, 'Returned'); } },
    lost: {
      label: 'Mark lost', tone: 'danger', when: (r) => r.status === 'issued', fields: { amount: f.money('Charge resident (optional)') },
      run(ctx, r, d) { transition(ctx, 'issued_items', r, { status: 'lost' }, 'Lost'); if (d.amount) createInvoice(ctx, { residentId: r.resident_id, facilityId: r.facility_id, lines: [{ head: 'damage', description: `Lost ${r.item} ${r.identifier ?? ''}`.trim(), amount: d.amount }], source: 'issued_item', sourceId: r.id }); },
    },
  },
});
