import crypto from 'node:crypto';
import { config } from '../config.js';
import { db } from './db.js';
import { AppError, bad, checkPasswordAsync, clock, hashPassword, nowIso, otpCode, safeEqual, sha } from './util.js';
import { queue } from './notify.js';

const later = (ms) => new Date(clock.now().getTime() + ms).toISOString();
const IDLE = { staff: 60 * 6e4, platform: 30 * 6e4, resident: 30 * 864e5, parent: 30 * 864e5 };

export function rateLimit(key, max, minutes) {
  const now = clock.now().getTime();
  db.run('DELETE FROM rate_limits WHERE key=? AND at<?', key, now - minutes * 6e4);
  if (db.val('SELECT COUNT(*) FROM rate_limits WHERE key=?', key) >= max) throw new AppError(429, `Too many attempts. Try again in ${minutes} minutes.`);
  db.insert('rate_limits', { key, at: now });
}

/** Creates a one-time code and sends it. `text` may contain {code}. */
export function issueOtp(target, purpose, { vendorId = null, minutes = 10, channel = 'sms', text = 'Your verification code is {code}. Do not share it.' } = {}) {
  const code = otpCode();
  db.run('UPDATE otps SET used=1 WHERE target=? AND purpose=?', target, purpose);
  db.insert('otps', { target, purpose, code_hash: sha(`${target}:${code}`), expires_at: later(minutes * 6e4), created_at: nowIso() });
  queue({ vendorId, channel, recipient: target, event: 'otp', title: 'Verification code', body: text.replace('{code}', code), urgent: true });
  return code;
}
export function checkOtp(target, purpose, code) {
  const o = db.get('SELECT * FROM otps WHERE target=? AND purpose=? AND used=0 ORDER BY id DESC LIMIT 1', target, purpose);
  if (!o || o.expires_at < nowIso()) throw bad('This code has expired. Request a new one.', { code: 'Code expired' });
  if (o.attempts >= 5) throw new AppError(429, 'Too many wrong codes. Request a new one.');
  if (!safeEqual(o.code_hash, sha(`${target}:${String(code ?? '').trim()}`))) {
    db.run('UPDATE otps SET attempts=attempts+1 WHERE id=?', o.id);
    const e = bad('That code is not correct', { code: 'That code is not correct' }); e.keep = true; throw e;
  }
  db.run('UPDATE otps SET used=1 WHERE id=?', o.id);
}

export function createSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  db.insert('sessions', { token: sha(token), user_id: user.id, expires_at: later(IDLE[user.portal]), created_at: nowIso() });
  db.run('UPDATE users SET last_login=? WHERE id=?', nowIso(), user.id);
  return { token, maxAge: IDLE[user.portal] };
}
export function readSession(token) {
  if (!token) return null;
  const s = db.get('SELECT * FROM sessions WHERE token=?', sha(token));
  if (!s || s.expires_at < nowIso()) return null;
  // One query for the user, their customer's status and plan: every request runs this, so round trips count.
  const row = db.get(`SELECT u.*, v.status AS vendor_status_, p.modules AS plan_modules_ FROM users u LEFT JOIN vendors v ON v.id=u.vendor_id
    LEFT JOIN plans p ON p.id=v.plan_id WHERE u.id=? AND u.status='active'`, s.user_id);
  if (!row) return null;
  const { vendor_status_: vendorStatus, plan_modules_: plan, ...user } = row;
  if (user.vendor_id && vendorStatus !== 'active') return null;
  // Sliding expiry: the session ends after a period without activity.
  const next = later(IDLE[user.portal]);
  if (Date.parse(next) - Date.parse(s.expires_at) > 6e4) db.run('UPDATE sessions SET expires_at=? WHERE token=?', next, s.token);
  return { user, session: s, plan: plan ?? null };
}
export const endSession = (token) => token && db.run('DELETE FROM sessions WHERE token=?', sha(token));
export const endUserSessions = (userId) => db.run('DELETE FROM sessions WHERE user_id=?', userId);

export async function passwordLogin(email, password) {
  const key = String(email ?? '').trim().toLowerCase();
  if (!key || !password) throw bad('Enter your email and password');
  rateLimit(`login:${key}`, 10, 15);
  const user = db.get("SELECT * FROM users WHERE email=? AND portal IN ('staff','platform') AND status='active' AND password_hash IS NOT NULL", key);
  if (!(await checkPasswordAsync(String(password), user?.password_hash)) || !user) throw new AppError(401, 'Email or password is not correct');
  if (user.vendor_id && db.val('SELECT status FROM vendors WHERE id=?', user.vendor_id) !== 'active') throw new AppError(403, 'This account is suspended. Contact support.');
  db.run('DELETE FROM rate_limits WHERE key=?', `login:${key}`);
  return user;
}
/** Accounts that sign in with a mobile OTP: residents, parents and gate staff (FR-ROLE-04). */
export const otpAccounts = (phone) => db.all(`SELECT u.id, u.name, u.portal, v.name vendor FROM users u JOIN vendors v ON v.id=u.vendor_id AND v.status='active'
  LEFT JOIN roles r ON r.id=u.role_id WHERE u.phone=? AND u.status='active' AND (u.portal IN ('resident','parent') OR r.home='gate') ORDER BY u.id`, phone);

// Short-lived signed tickets for multi-step login.
export const makeTicket = (kind, value) => { const p = Buffer.from(JSON.stringify([kind, value, clock.now().getTime() + 6e5])).toString('base64url'); return `${p}.${sha(p)}`; };
export function readTicket(kind, ticket) {
  const [p, sig] = String(ticket ?? '').split('.');
  if (!sig || !safeEqual(sig, sha(p))) throw bad('Please sign in again');
  const [k, v, exp] = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (k !== kind || exp < clock.now().getTime()) throw bad('Please sign in again');
  return v;
}

// TOTP (RFC 6238) for optional two-factor login.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const step = () => Math.floor(clock.now().getTime() / 30000);
export const newTotpSecret = () => Array.from(crypto.randomBytes(32), (b) => B32[b % 32]).join('');
export function totp(secret, counter = step()) {
  const bits = [...secret].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))).update(buf).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}
export const checkTotp = (secret, code) => [0, -1, 1].some((d) => safeEqual(totp(secret, step() + d), String(code ?? '').trim()));
export function checkNewPassword(pw) {
  const msg = 'Use at least 8 characters with a letter and a number';
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 128 || !/[a-z]/i.test(pw) || !/\d/.test(pw)) throw bad(msg, { password: msg });
  return hashPassword(pw);
}
