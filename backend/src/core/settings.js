import { f, validate } from '../../../shared/fields.js';
import { db } from './db.js';
import { bad } from './util.js';

const APPROVER = [{ value: 'none', label: 'No approval' }, { value: 'manager', label: 'Facility Manager' }, { value: 'owner', label: 'Owner' }];
export const DISCIPLINE_ACTIONS = ['verbal_warning', 'written_warning', 'fine', 'community_service', 'suspension', 'eviction'];
export const MEALS = ['breakfast', 'lunch', 'snacks', 'dinner'];
const cap = (s) => s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** Every facility-level rule. Values inherit: facility → vendor → default below. */
export const SETTINGS = {
  general: { label: 'Gate and stay', fields: {
    gate_open: f.time('Gate opens', { default: '06:00' }),
    gate_close: f.time('Gate closes (curfew)', { default: '22:00' }),
    notice_days: f.number('Notice period (days)', { default: 30, min: 0, max: 180, integer: true }),
    rules_text: f.textarea('Hostel rules shown for acceptance', { default: 'Residents must follow gate timings, keep rooms clean, respect other residents and report damage promptly. Ragging, substance use and unauthorised guests are not allowed.' }),
    retention_days: f.number('Delete exited residents’ personal data after (days)', { default: 365, min: 30, integer: true }),
  } },
  leave: { label: 'Leave', fields: {
    parent_approval: f.bool('Parent approval required', { default: true }),
    warden_approval: f.bool('Warden approval required', { default: true }),
    max_days_month: f.number('Maximum leave days per month', { default: 10, min: 0, max: 31, integer: true }),
    blackout: f.items('Blackout dates', { fields: { from: f.date('From', { required: true }), to: f.date('To', { required: true }), reason: f.text('Reason') }, default: [] }),
    grace_minutes: f.number('Late return grace (minutes)', { default: 30, min: 0, integer: true }),
    late_fine: f.bool('Raise a fine for late return', { default: false }),
  } },
  breaks: { label: 'Breaks', fields: {
    from: f.time('Breaks allowed from', { default: '06:00' }),
    until: f.time('Everyone back from breaks by', { default: '22:00', help: 'No break starts outside these hours, and no break may run past the second time.' }),
    max_minutes: f.number('Longest break (minutes)', { default: 60, min: 5, max: 240, integer: true }),
    max_per_day: f.number('Breaks per resident per day', { default: 3, min: 0, max: 20, integer: true, help: '0 means no limit.' }),
    max_minutes_day: f.number('Total break time per resident per day (minutes)', { default: 120, min: 0, max: 960, integer: true, help: '0 means no limit.' }),
    gap_minutes: f.number('Wait between two breaks (minutes)', { default: 0, min: 0, max: 240, integer: true }),
    grace_minutes: f.number('Late return grace (minutes)', { default: 5, min: 0, max: 60, integer: true }),
    block_after_late: f.number('Stop breaks after this many late returns in 30 days', { default: 0, min: 0, max: 30, integer: true, help: '0 means never stop breaks.' }),
  } },
  attendance: { label: 'Attendance', fields: {
    modes: f.multi('Modes in use', [{ value: 'manual', label: 'Manual roll call' }, { value: 'qr', label: 'QR scan' }, { value: 'app', label: 'App check-in' }, { value: 'device', label: 'Biometric device' }], { default: ['manual', 'qr', 'app'] }),
    roll_calls: f.items('Scheduled roll calls', { fields: { name: f.text('Name', { required: true }), time: f.time('Time', { required: true }) }, default: [{ name: 'Night roll call', time: '21:30' }] }),
    late_after_minutes: f.number('Mark late after (minutes)', { default: 15, min: 0, integer: true }),
    close_after_minutes: f.number('Close roll call and send alerts after (minutes)', { default: 60, min: 5, integer: true }),
    geofence_m: f.number('Geofence radius (metres)', { default: 200, min: 20, integer: true }),
    selfie: f.bool('Selfie required for app check-in', { default: true }),
    face_check: f.bool('Face check for app check-in', { default: false, help: 'Residents prove it is them with their face. Register each face first under Attendance › Face ID.' }),
    face_threshold: f.number('Face match threshold', { default: 0.6, min: 0.5, max: 0.9, when: { face_check: true }, help: 'Higher is stricter. 0.6 suits most hostels.' }),
    face_min_liveness: f.number('Minimum liveness score', { default: 0.5, min: 0, max: 1, when: { face_check: true } }),
    face_min_antispoof: f.number('Minimum anti-spoof score', { default: 0.25, min: 0, max: 1, when: { face_check: true } }),
    face_lock_after: f.number('Lock face check after failed tries (15 minutes)', { default: 5, min: 3, max: 20, integer: true, when: { face_check: true } }),
  } },
  billing: { label: 'Billing', fields: {
    due_days: f.number('Invoice due after (days)', { default: 7, min: 0, integer: true }),
    late_fee_type: f.select('Late fee', [{ value: 'none', label: 'None' }, { value: 'fixed', label: 'Fixed amount' }, { value: 'percent', label: 'Percentage' }], { default: 'fixed' }),
    late_fee_amount: f.money('Fixed late fee', { default: 10000, when: { late_fee_type: 'fixed' } }),
    late_fee_percent: f.number('Late fee %', { default: 2, min: 0, max: 100, when: { late_fee_type: 'percent' } }),
    late_fee_grace: f.number('Grace days', { default: 3, min: 0, integer: true }),
    late_fee_cap: f.money('Late fee cap', { default: 50000 }),
    reminder_days: f.tags('Reminder days relative to the due date (-3 = 3 days before)', { default: ['-3', '0', '3', '7'] }),
    bounce_fee: f.money('Cheque bounce fee', { default: 50000 }),
  } },
  complaints: { label: 'Complaints', fields: {
    reopen_days: f.number('Resident can reopen within (days)', { default: 7, min: 0, integer: true }),
    default_hours: f.number('Default time to resolve (hours)', { default: 48, min: 1 }),
  } },
  visitors: { label: 'Visitors', fields: {
    from: f.time('Visiting hours from', { default: '09:00' }),
    to: f.time('Visiting hours to', { default: '20:00' }),
    max_minutes: f.number('Maximum duration (minutes)', { default: 180, min: 15, integer: true }),
    areas: f.tags('Allowed areas', { default: ['Lobby', 'Cafeteria'] }),
    relations: f.tags('Allowed relations', { default: ['Parent', 'Sibling', 'Relative', 'Friend', 'Other'] }),
    gender_rule: f.select('Gender rule', [{ value: 'any', label: 'Anyone' }, { value: 'same', label: 'Same gender as resident' }, { value: 'same_or_family', label: 'Same gender, or parent/sibling' }], { default: 'any' }),
  } },
  parcels: { label: 'Parcels', fields: {
    remind_days: f.number('Remind every (days)', { default: 2, min: 1, integer: true }),
    return_days: f.number('Mark returned after (days)', { default: 10, min: 1, integer: true }),
  } },
  amenities: { label: 'Amenities', fields: {
    noshow_limit: f.number('No-shows before a block', { default: 3, min: 1, integer: true }),
    block_days: f.number('Block for (days)', { default: 7, min: 1, integer: true }),
    noshow_fine: f.bool('Raise a fine for a no-show', { default: false }),
  } },
  guesthouse: { label: 'Guest house', fields: {
    free_cancel_hours: f.number('Free cancellation until (hours before)', { default: 24, min: 0 }),
    cancel_percent: f.number('Late cancellation charge %', { default: 50, min: 0, max: 100 }),
  } },
  discipline: { label: 'Disciplinary', fields: {
    explain_hours: f.number('Time to submit an explanation (hours)', { default: 48, min: 1 }),
    ...Object.fromEntries(DISCIPLINE_ACTIONS.map((a) => [`approve_${a}`, f.select(`Approval for ${a.replace('_', ' ')}`, APPROVER, { default: a === 'eviction' ? 'owner' : ['suspension', 'fine'].includes(a) ? 'manager' : 'none' })])),
    notify_parent: f.multi('Notify parent for', DISCIPLINE_ACTIONS, { default: ['written_warning', 'fine', 'suspension', 'eviction'] }),
  } },
  laundry: { label: 'Laundry', fields: { model: f.select('Billing model', [{ value: 'per_use', label: 'Pay per use' }, { value: 'plan', label: 'Monthly plan' }], { default: 'per_use' }) } },
  electricity: { label: 'Electricity', fields: {
    method: f.select('Billing method', [{ value: 'included', label: 'Included in rent' }, { value: 'fixed', label: 'Fixed monthly amount' }, { value: 'meter', label: 'Room sub-meter' }], { default: 'meter' }),
    fixed_amount: f.money('Fixed amount per resident', { default: 50000, when: { method: 'fixed' } }),
    rate: f.money('Rate per unit', { default: 800, when: { method: 'meter' } }),
    slabs: f.items('Slab rates (optional, replaces the single rate)', { fields: { upto: f.number('Up to units (blank = no limit)', { min: 1 }), rate: f.money('Rate per unit', { required: true }) }, default: [], when: { method: 'meter' } }),
    split: f.select('Split room bill', [{ value: 'equal', label: 'Equally' }, { value: 'days', label: 'By days present' }], { default: 'days', when: { method: 'meter' } }),
    abnormal_percent: f.number('Flag usage above room average by %', { default: 50, min: 1, when: { method: 'meter' } }),
  } },
  emergency: { label: 'Emergency', fields: { ack_minutes: f.number('Escalate if not acknowledged in (minutes)', { default: 3, min: 1 }) } },
  food: { label: 'Food', fields: {
    ...Object.fromEntries(MEALS.map((m, i) => [`${m}_time`, f.text(`${cap(m)} timing`, { default: ['07:30 – 09:30', '12:30 – 14:30', '17:00 – 18:00', '20:00 – 22:00'][i] })])),
    cutoff_hours: f.number('Skip cut-off (hours before the day starts)', { default: 4, min: 0, max: 48 }),
    cycle_weeks: f.number('Menu repeats every (weeks)', { default: 1, min: 1, max: 4, integer: true }),
    rebate: f.bool('Give a rebate for skipped meals', { default: false }),
    rebate_amount: f.money('Rebate per skipped meal', { default: 3000, when: { rebate: true } }),
  } },
  community: { label: 'Suggestions and feedback', fields: {
    upvotes: f.bool('Residents can upvote suggestions', { default: true }),
    monthly_survey: f.bool('Send the standard monthly survey', { default: true }),
  } },
  notifications: { label: 'Quiet hours', fields: { quiet_from: f.time('Quiet from', { default: '22:30' }), quiet_to: f.time('Quiet until', { default: '07:00' }) } },
};

export function getSettings(vendorId, facilityId, group) {
  const out = Object.fromEntries(Object.entries(SETTINGS[group].fields).map(([k, d]) => [k, d.default ?? null]));
  const rows = db.all('SELECT value FROM settings WHERE vendor_id=? AND key=? AND (facility_id IS NULL OR facility_id=?) ORDER BY facility_id IS NOT NULL', vendorId, group, facilityId ?? -1);
  for (const r of rows) for (const [k, v] of Object.entries(JSON.parse(r.value))) if (v !== null || !(k in out)) out[k] = v;
  return out;
}
export function settingsView(vendorId, facilityId) {
  return Object.fromEntries(Object.keys(SETTINGS).map((g) => [g, {
    values: getSettings(vendorId, facilityId, g),
    overridden: Boolean(facilityId && db.get('SELECT 1 x FROM settings WHERE vendor_id=? AND facility_id=? AND key=?', vendorId, facilityId, g)),
  }]));
}
export const clearSettings = (vendorId, facilityId, group) => db.run('DELETE FROM settings WHERE vendor_id=? AND facility_id IS NOT DISTINCT FROM ? AND key=?', vendorId, facilityId ?? null, group);
export function saveSettings(vendorId, facilityId, group, input) {
  if (!Object.hasOwn(SETTINGS, group)) throw bad('Unknown settings group');
  const { data, errors } = validate(SETTINGS[group].fields, input, { partial: true });
  if (group === 'billing' && data.reminder_days?.some((d) => !/^-?\d{1,3}$/.test(d))) errors.reminder_days = 'Reminder days must be whole numbers such as -3, 0 or 7';
  if (Object.keys(errors).length) throw bad('Please check the highlighted fields', errors);
  clearSettings(vendorId, facilityId, group);
  db.insert('settings', { vendor_id: vendorId, facility_id: facilityId ?? null, key: group, value: JSON.stringify(data) });
}
export function copySettings(vendorId, from, to) {
  for (const g of Object.keys(SETTINGS)) saveSettings(vendorId, to, g, getSettings(vendorId, from, g));
  db.run('DELETE FROM notification_rules WHERE vendor_id=? AND facility_id=?', vendorId, to);
  db.run('INSERT INTO notification_rules (vendor_id, facility_id, event, channels, title, body) SELECT vendor_id, CAST(? AS BIGINT), event, channels, title, body FROM notification_rules WHERE vendor_id=? AND facility_id=?', to, vendorId, from);
}
