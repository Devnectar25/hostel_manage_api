// Field definitions and validation shared by the API and the web forms.
const field = (type) => (label, opts = {}) => ({ type, label, ...opts });
export const f = Object.fromEntries(
  ['text', 'textarea', 'number', 'money', 'date', 'datetime', 'time', 'bool', 'phone', 'email', 'password',
    'file', 'files', 'items', 'rating', 'color', 'audience', 'json', 'tags'].map((t) => [t, field(t)]),
);
f.select = (label, options, opts = {}) => ({ type: 'select', label, options, ...opts });
f.multi = (label, options, opts = {}) => ({ type: 'multi', label, options, ...opts });
f.ref = (label, ref, opts = {}) => ({ type: 'ref', label, ref, ...opts });
f.refs = (label, ref, opts = {}) => ({ type: 'refs', label, ref, ...opts });

export const JSON_TYPES = new Set(['files', 'items', 'audience', 'json', 'tags', 'multi', 'refs']);
export const PHONE_RE = /^[6-9]\d{9}$/;
/** What a mobile box keeps while someone types or pastes: digits only, at most 10, without a leading +91 or 0. One more digit typed into a full box (`before`) changes nothing. */
export const phoneInput = (raw, before) => { let d = String(raw ?? '').replace(/\D/g, ''); const full = String(before ?? ''); if (full.length === 10 && d.length === 11 && [...d].some((_, i) => d.slice(0, i) + d.slice(i + 1) === full)) return full; if (d.length > 10 && d.startsWith('91') && /^\+?\s*91/.test(String(raw).trim())) d = d.slice(2); else if (d.length === 11 && d.startsWith('0')) d = d.slice(1); return d.slice(0, 10); };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const SHORT_FORMS = /^(upi|sms|kyc|amc|ac|gst)\b/i;
export const humanize = (v) => (v == null ? '' : String(v).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()).replace(SHORT_FORMS, (s) => s.toUpperCase()));
export const optionValue = (o) => (typeof o === 'object' ? o.value : o);
export const optionLabel = (o) => (typeof o === 'object' ? o.label : humanize(o));

/** `when: { field: value | [values] }` makes a field apply only if other fields match. */
const matches = (rule, data) => Object.entries(rule)
  .every(([k, want]) => (Array.isArray(want) ? want.includes(data[k]) : (data[k] ?? false) === want));
export const isVisible = (def, data) => !def.when || matches(def.when, data);
/** `requiredWhen` makes a visible field required only if other fields match. */
export const isRequired = (def, data) => Boolean(def.required || (def.requiredWhen && matches(def.requiredWhen, data)));

const empty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
const validDate = (v) => DATE_RE.test(v) && !Number.isNaN(Date.parse(v)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

function checkNumber(def, raw) {
  const n = typeof raw === 'boolean' ? NaN : Number(raw);
  if (!Number.isFinite(n)) return { error: 'must be a number' };
  if ((def.type === 'money' || def.integer) && !Number.isInteger(n)) return { error: def.type === 'money' ? 'can have at most 2 decimals' : 'must be a whole number' };
  const min = def.min ?? (def.type === 'money' ? 0 : undefined);
  const show = (x) => (def.type === 'money' ? `₹${x / 100}` : x);
  if (min !== undefined && n < min) return { error: `must be at least ${show(min)}` };
  if (def.max !== undefined && n > def.max) return { error: `must be at most ${show(def.max)}` };
  return { value: n };
}

function checkText(def, raw) {
  if (typeof raw === 'object') return { error: 'must be text' };
  const s = String(raw).trim();
  const max = def.max ?? (def.type === 'textarea' ? 5000 : 255);
  if (s.length > max) return { error: `must be at most ${max} characters` };
  if (def.min && s.length < def.min) return { error: `must be at least ${def.min} characters` };
  if (def.pattern && !new RegExp(def.pattern).test(s)) return { error: def.patternHint ?? 'is not in the right format' };
  return { value: s };
}

function checkItems(def, raw) {
  if (!Array.isArray(raw)) return { error: 'must be a list' };
  if (raw.length > (def.max ?? 200)) return { error: 'has too many rows' };
  const value = [];
  for (const [i, row] of raw.entries()) {
    const r = validate(def.fields, row ?? {});
    const first = Object.entries(r.errors)[0];
    if (first) return { error: `row ${i + 1}: ${first[1]}` };
    value.push(r.data);
  }
  return { value };
}

function check(def, raw) {
  const opts = (def.options ?? []).map(optionValue);
  switch (def.type) {
    case 'number': case 'money': return checkNumber(def, raw);
    case 'rating': return checkNumber({ ...def, min: 1, max: 5, integer: true }, raw);
    case 'bool': return { value: raw === true || raw === 1 || ['true', 'yes', '1'].includes(String(raw).toLowerCase()) };
    case 'select': return opts.includes(raw) ? { value: raw } : { error: 'is not a valid choice' };
    case 'multi': return Array.isArray(raw) && raw.every((v) => opts.includes(v)) ? { value: [...new Set(raw)] } : { error: 'has an invalid choice' };
    case 'date': return validDate(raw) ? { value: raw } : { error: 'must be a valid date' };
    case 'datetime': {
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? { error: 'must be a valid date and time' } : { value: d.toISOString() };
    }
    case 'time': return TIME_RE.test(raw) ? { value: raw } : { error: 'must be a time like 21:30' };
    case 'phone': {
      const s = String(raw).replace(/[\s-]/g, '').replace(/^(\+91|0)(?=\d{10}$)/, '');
      return PHONE_RE.test(s) ? { value: s } : { error: 'must be a 10-digit Indian mobile number' };
    }
    case 'email': {
      const s = String(raw).trim().toLowerCase();
      return EMAIL_RE.test(s) && s.length < 255 ? { value: s } : { error: 'must be a valid email address' };
    }
    case 'color': return /^#[0-9a-f]{6}$/i.test(raw) ? { value: raw } : { error: 'must be a colour like #1557c7' };
    case 'ref': {
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 ? { value: n } : { error: 'is not a valid choice' };
    }
    case 'refs': return Array.isArray(raw) && raw.every((v) => Number.isInteger(Number(v)) && Number(v) > 0)
      ? { value: [...new Set(raw.map(Number))] } : { error: 'has an invalid choice' };
    case 'file': return typeof raw === 'string' && raw.length < 100 ? { value: raw } : { error: 'is not a valid file' };
    case 'files': case 'tags': return Array.isArray(raw) && raw.length <= 20 && raw.every((v) => typeof v === 'string' && v.length < 255)
      ? { value: raw } : { error: 'is not a valid list (20 at most)' };
    case 'items': return checkItems(def, raw);
    case 'audience': {
      const types = ['vendor', 'facility', 'block', 'floor', 'room', 'role', 'residents'];
      if (!raw || !types.includes(raw.type)) return { error: 'must be selected' };
      const ids = Array.isArray(raw.ids) ? raw.ids.map(Number).filter(Number.isInteger) : [];
      if (!['vendor', 'facility'].includes(raw.type) && !ids.length) return { error: 'needs at least one selection' };
      return { value: { type: raw.type, ids } };
    }
    case 'json': return { value: raw };
    default: return checkText(def, raw);
  }
}

/** Returns cleaned data plus a { field: message } error map. Unknown keys are dropped. */
export function validate(fields, input, { partial = false } = {}) {
  const data = {};
  const errors = {};
  // Defaults count when deciding which conditional fields apply.
  if (!partial) input = { ...input, ...Object.fromEntries(Object.entries(fields).filter(([k, d]) => d.default !== undefined && empty(input[k])).map(([k, d]) => [k, d.default])) };
  for (const [name, def] of Object.entries(fields)) {
    if (partial && !(name in input)) continue;
    const visible = isVisible(def, input);
    const raw = input[name];
    if (empty(raw) || !visible) {
      if (visible && isRequired(def, input)) errors[name] = `${def.label} is required`;
      else if (name in input || !partial) data[name] = def.type === 'bool' ? false : null;
      continue;
    }
    const r = check(def, raw);
    if (r.error) errors[name] = `${def.label} ${r.error}`;
    else data[name] = r.value;
  }
  return { data, errors };
}
