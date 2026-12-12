import { db } from './db.js';
import { addDays, addMinutes, at, clock, dateOf, nowIso, timeOf } from './util.js';
import { getSettings } from './settings.js';

export const CHANNELS = ['in_app', 'push', 'sms', 'email', 'whatsapp'];
const ev = (label, channels, title, body, extra = {}) => ({ label, channels, title, body, ...extra });
const std = ['in_app', 'push'];
/** Default templates. Facilities can switch channels and edit the text per event. */
export const EVENTS = {
  invoice_raised: ev('Invoice raised', [...std, 'email'], 'New invoice {number}', 'Hi {name}, invoice {number} for {amount} is due on {due_date}.'),
  payment_due: ev('Payment due reminder', [...std, 'sms'], 'Payment reminder', 'Hi {name}, {amount} on invoice {number} is due on {due_date}. Please pay to avoid late fees.'),
  payment_received: ev('Payment received', [...std, 'email', 'whatsapp'], 'Payment received', 'Hi {name}, we received {amount}. Receipt {number}.'),
  fine_raised: ev('Fine raised', std, 'Fine of {amount}', 'Hi {name}, a fine of {amount} was raised. Reason: {reason}'),
  refund_update: ev('Refund update', [...std, 'email'], 'Refund {status}', 'Hi {name}, your refund of {amount} is {status}.'),
  deposit_settled: ev('Deposit settlement', [...std, 'email'], 'Deposit settlement ready', 'Hi {name}, your stay is settled. {summary}'),
  leave_requested: ev('Leave needs approval', [...std, 'sms'], 'Leave request from {name}', '{name} ({room}) requested {type} leave from {from} to {to}. {otp}'),
  leave_status: ev('Leave status', std, 'Leave {status}', 'Hi {name}, your leave from {from} to {to} is {status}.'),
  late_return: ev('Late return', [...std, 'sms'], '{name} has not returned', '{name} ({room}) was due back at {to} and has not returned on time.', { urgent: true }),
  face_failures: ev('Repeated failed face checks', std, 'Face check failing for {name}', '{name} ({room}) failed the face check {count} times in 15 minutes. Check in person, and re-register the face if their appearance has changed.'),
  absent_alert: ev('Absent alert', [...std, 'sms'], '{name} was absent', '{name} ({room}) was marked absent at {roll_call} on {date} without approved leave.', { urgent: true }),
  parcel_arrived: ev('Parcel arrived', [...std, 'sms'], 'Parcel from {courier}', 'Hi {name}, your parcel is at the gate. Pickup code: {code}'),
  parcel_reminder: ev('Parcel reminder', std, 'Parcel waiting', 'Hi {name}, your parcel from {courier} is still at the gate. Pickup code: {code}'),
  visitor_waiting: ev('Visitor waiting', [...std, 'sms'], '{visitor} is at the gate', 'Hi {name}, {visitor} ({relation}) is waiting. Approve or reject in the app.', { urgent: true }),
  visitor_pass: ev('Visitor pass (to the visitor)', ['sms', 'whatsapp'], 'Your visitor pass', 'Hi {visitor}, your pass to visit {name} on {date} is {code}. Show it at the gate.'),
  visitor_update: ev('Visitor update', std, 'Visitor {status}', '{visitor} {status} at {time}.'),
  complaint_update: ev('Complaint update', std, 'Complaint #{id} {status}', 'Hi {name}, your complaint “{title}” is {status}.'),
  complaint_assigned: ev('Complaint assigned to staff', std, 'New task: complaint #{id}', '{title} – {room}. Resolve by {due}.'),
  complaint_escalated: ev('Complaint overdue', [...std, 'email'], 'Complaint #{id} is overdue', '“{title}” ({room}) has passed its time limit and was escalated to level {level}.'),
  sos: ev('SOS alert', [...std, 'sms'], 'SOS: {type}', '{name}, {room}, {phone} needs help. {location}', { urgent: true }),
  emergency_broadcast: ev('Emergency broadcast', [...std, 'sms'], '{title}', '{message}', { urgent: true }),
  notice_published: ev('Notice published', std, '{title}', '{body}'),
  disciplinary_action: ev('Disciplinary action', [...std, 'email'], 'Disciplinary update', 'Hi {name}, {message}'),
  laundry_update: ev('Laundry update', std, 'Laundry {status}', 'Hi {name}, your laundry order #{id} is {status}.'),
  amenity_update: ev('Amenity booking', std, 'Booking {status}', 'Hi {name}, your {amenity} booking on {date} at {time} is {status}.'),
  guest_booking: ev('Guest house booking', [...std, 'email'], 'Guest booking {status}', 'Hi {name}, your guest room booking from {from} to {to} is {status}. {code}'),
  stay_update: ev('Stay update', [...std, 'email'], '{title}', 'Hi {name}, {message}'),
  suggestion_update: ev('Suggestion update', std, 'Your suggestion was updated', 'Your suggestion “{title}” is now {status}.'),
  survey_invite: ev('Feedback request', std, '{title}', 'Hi {name}, please take a minute to answer this survey.'),
  low_stock: ev('Low stock', std, 'Low stock: {item}', '{item} is down to {balance} {unit}.'),
  approval_needed: ev('Approval needed', std, 'Approval needed', '{message}'),
  report_ready: ev('Scheduled report', ['email'], '{report}', 'Your scheduled report “{report}” is attached.'),
};

export function ruleFor(vendorId, facilityId, event) {
  const e = EVENTS[event];
  const r = db.get('SELECT * FROM notification_rules WHERE vendor_id=? AND event=? AND (facility_id IS NULL OR facility_id=?) ORDER BY facility_id IS NULL LIMIT 1', vendorId, event, facilityId ?? -1);
  return r ? { channels: JSON.parse(r.channels), title: r.title, body: r.body, facility_id: r.facility_id, custom: true } : { channels: e.channels, title: e.title, body: e.body, facility_id: null, custom: false };
}
const fill = (tpl, data) => tpl.replace(/\{(\w+)\}/g, (_, k) => data[k] ?? '').trim();

/** Non-urgent messages wait until quiet hours end (FR-NTF-05). */
function sendAfter(vendorId, facilityId, urgent) {
  if (urgent) return nowIso();
  const { quiet_from: from, quiet_to: to } = getSettings(vendorId, facilityId, 'notifications');
  const now = clock.now(); const t = timeOf(now); const day = dateOf(now);
  if (!from || !to || from === to) return nowIso();
  const overnight = from > to;
  if (!(overnight ? t >= from || t < to : t >= from && t < to)) return nowIso();
  return at(overnight && t >= from ? addDays(day, 1) : day, to).toISOString();
}

export function queue({ vendorId, facilityId = null, channel, recipient, event = null, title = '', body, attachment = null, urgent = false, sendAt }) {
  if (recipient) db.insert('outbox', { vendor_id: vendorId ?? null, facility_id: facilityId, channel, recipient, event, title, body, attachment, priority: urgent ? 1 : 0, send_after: sendAt ?? nowIso(), at: nowIso() });
}

/** Sends an event to users (by id) on the channels enabled for the facility. `contact` reaches someone without an account. `url` is added to SMS, email and WhatsApp. */
export function notify({ vendorId, facilityId = null, event, users = [], data = {}, link = null, url, channels, attachment, contact }) {
  const rule = ruleFor(vendorId, facilityId, event);
  const urgent = Boolean(EVENTS[event].urgent);
  const use = channels ?? rule.channels;
  const sendAt = sendAfter(vendorId, facilityId, urgent);
  const body = (name) => ({ title: fill(rule.title, data), body: fill(rule.body, { name, ...data }) });
  const direct = (email, phone, msg) => {
    for (const [channel, to] of [['sms', phone], ['email', email], ['whatsapp', phone]]) {
      if (use.includes(channel)) queue({ vendorId, facilityId, channel, recipient: to, event, title: msg.title, body: url ? `${msg.body} ${url}` : msg.body, attachment, urgent, sendAt });
    }
  };
  for (const id of new Set(users.filter(Boolean))) {
    const u = db.get("SELECT id, name, email, phone FROM users WHERE id=? AND status='active'", id);
    if (!u) continue;
    const msg = body(u.name);
    if (use.includes('in_app')) db.insert('notifications', { vendor_id: vendorId, user_id: id, facility_id: facilityId, event, ...msg, link, urgent: urgent ? 1 : 0, at: nowIso() });
    if (use.includes('push')) queue({ vendorId, facilityId, channel: 'push', recipient: `user:${id}`, event, ...msg, urgent, sendAt });
    direct(u.email, u.phone, msg);
  }
  if (contact) direct(contact.email, contact.phone, body(contact.name));
}

/** Active staff of a facility who hold a permission, at or above a role level. */
export function staffWith(vendorId, facilityId, module, action = 'view', minLevel = 0) {
  return db.all("SELECT u.id, u.facility_ids, r.permissions, r.system, r.level FROM users u JOIN roles r ON r.id=u.role_id WHERE u.vendor_id=? AND u.portal='staff' AND u.status='active'", vendorId)
    .filter((u) => (u.level ?? 0) >= minLevel && JSON.parse(u.permissions || '{}')[module]?.includes(action) && (u.system || !facilityId || JSON.parse(u.facility_ids || '[]').includes(facilityId)))
    .map((u) => u.id);
}
export const residentUsers = (residentId) => db.all("SELECT id FROM users WHERE portal='resident' AND resident_id=?", residentId).map((u) => u.id);
export const parentUsers = (residentId) => db.all('SELECT user_id id FROM guardians WHERE resident_id=?', residentId).map((u) => u.id);

// Delivery providers. 'local' only records the message. To go live, replace an entry with a function that calls the gateway and throws on failure.
const local = () => {};
export const providers = { push: local, sms: local, email: local, whatsapp: local };
export function flushOutbox(limit = 500) {
  for (const m of db.all("SELECT * FROM outbox WHERE status='queued' AND send_after<=? ORDER BY priority DESC, id LIMIT ?", nowIso(), limit)) {
    try { providers[m.channel](m); db.update('outbox', m.id, { status: 'sent', sent_at: nowIso() }); } catch (e) {
      // Urgent messages are retried every minute; others are left as failed for review.
      db.update('outbox', m.id, m.priority ? { error: String(e.message).slice(0, 300), send_after: addMinutes(nowIso(), 1) } : { status: 'failed', error: String(e.message).slice(0, 300) });
    }
  }
}
