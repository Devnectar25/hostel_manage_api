import crypto from 'node:crypto';
import { config } from '../config.js';

export class AppError extends Error {
  constructor(status, message, fields) { super(message); this.status = status; this.fields = fields; }
}
export const bad = (message, fields) => new AppError(400, message, fields);
export const conflict = (message) => new AppError(409, message);
export const forbidden = (message = 'You do not have permission to do this') => new AppError(403, message);
export const notFound = (message = 'Record not found') => new AppError(404, message);
/** Validation failure tied to one form field. */
export const fieldError = (name, message) => bad(message, { [name]: message });

// Clock: tests move time with clock.set().
let offset = 0;
export const clock = {
  now: () => new Date(Date.now() + offset),
  /** Runs a synchronous function as if it were `when`. */
  during: (when, fn) => { const old = offset; offset = new Date(when).getTime() - Date.now(); try { return fn(); } finally { offset = old; } },
  set: (iso) => { offset = iso ? new Date(iso).getTime() - Date.now() : 0; },
};
export const nowIso = () => clock.now().toISOString();
const p2 = (n) => String(n).padStart(2, '0');
export const dateOf = (d) => { const x = new Date(d); return `${x.getFullYear()}-${p2(x.getMonth() + 1)}-${p2(x.getDate())}`; };
export const timeOf = (d) => { const x = new Date(d); return `${p2(x.getHours())}:${p2(x.getMinutes())}`; };
export const today = () => dateOf(clock.now());
export const addDays = (date, n) => { const [y, m, d] = date.split('-').map(Number); return dateOf(new Date(y, m - 1, d + n, 12)); };
export const addMonths = (date, n) => {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(y, m - 1 + n + 1, 0).getDate();
  return dateOf(new Date(y, m - 1 + n, Math.min(d, last), 12));
};
export const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
export const at = (date, time) => new Date(`${date}T${time}:00`);
export const addMinutes = (iso, n) => new Date(new Date(iso).getTime() + n * 6e4).toISOString();
export const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
export const fmtDate = (d) => (d ? new Date(d.length === 10 ? `${d}T00:00:00` : d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');
export const fmtDateTime = (d) => (d ? `${fmtDate(dateOf(d))}, ${timeOf(d)}` : '');

export const otpCode = () => String(crypto.randomInt(100000, 1000000));
export const randomCode = (n = 10) => Array.from(crypto.randomBytes(n), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
export const sha = (s) => crypto.createHmac('sha256', config.secret).update(String(s)).digest('hex');
export const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
export const hashPassword = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`; };
const scryptAsync = (pw, salt) => new Promise((ok, fail) => crypto.scrypt(pw, salt, 32, (e, key) => (e ? fail(e) : ok(key))));
const DUMMY = `${'0'.repeat(32)}:${'0'.repeat(64)}`;
/**
 * The same check without holding up the server: the hash runs on a background thread, so other requests go on while
 * a password is checked. A missing account is checked against a dummy hash, so the answer takes as long either way
 * and does not reveal which emails have an account.
 */
export async function checkPasswordAsync(pw, stored) {
  const [salt, hash] = (stored || DUMMY).split(':');
  const key = (await scryptAsync(pw, salt)).toString('hex');
  return Boolean(stored) && Boolean(hash) && safeEqual(key, hash);
}
