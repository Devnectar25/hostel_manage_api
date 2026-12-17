// Database guards: one PL/pgSQL validation trigger per resource table, generated from the same field definitions the
// API validates with (shared/fields.js). The API stays the first line of defence and keeps its own messages; the
// guards make the database refuse the same bad data when it arrives any other way (a job, a script, a bug, direct SQL).
//
// Rules the guards apply, each with the API's own wording:
//   required, empty text, allowed choices, number type/range/whole numbers, text length and format, dates, times,
//   phones, emails, colours, files, lists, and that every referenced record (and the facility) belongs to the same
//   customer. Unique values are already enforced by unique indexes and foreign keys by REFERENCES.
//
// The guards are never stricter than the API: they check only fields a user can fill in (form fields), conditional
// fields only for their format, and on an update only the columns that actually changed, so older rows and
// server-made values keep working. A failed check raises SQLSTATE HM400 with the column and message; the API turns
// it into its normal 400 "Please check the highlighted fields" answer.
import { optionValue } from '../../../shared/fields.js';

export const GUARD_ERROR = 'HM400';

/**
 * Runs fn (inside a transaction) while the guards allow required personal fields to be blanked: only the privacy
 * clean-up uses this. Formats and same-customer checks still apply. The setting ends with the transaction anyway.
 */
export function withErasure(db, fn) {
  db.run("SELECT set_config('hm.erasing', 'on', true)");
  try { return fn(); } finally { db.run("SELECT set_config('hm.erasing', 'off', true)"); }
}

/** Shared helpers. No user input is ever placed in SQL text: values reach the functions only as NEW.column. */
export const GUARD_HELPERS = String.raw`
CREATE OR REPLACE FUNCTION hm_fail(tbl text, col text, msg text) RETURNS void LANGUAGE plpgsql AS $hm$
BEGIN RAISE EXCEPTION USING ERRCODE = '${GUARD_ERROR}', MESSAGE = msg, COLUMN = col, TABLE = tbl; END $hm$;
-- True only inside withErasure(): the privacy clean-up may blank required personal fields.
CREATE OR REPLACE FUNCTION hm_erasing() RETURNS boolean LANGUAGE sql STABLE AS $hm$ SELECT COALESCE(current_setting('hm.erasing', true), '') = 'on' $hm$;
CREATE OR REPLACE FUNCTION hm_is_date(t text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $hm$
BEGIN RETURN t ~ '^\d{4}-\d{2}-\d{2}$' AND to_char(t::date, 'YYYY-MM-DD') = t; EXCEPTION WHEN others THEN RETURN false; END $hm$;
CREATE OR REPLACE FUNCTION hm_is_timestamp(t text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $hm$
BEGIN RETURN t::timestamptz IS NOT NULL; EXCEPTION WHEN others THEN RETURN false; END $hm$;
-- The value as a JSON array, or NULL when it is not one.
CREATE OR REPLACE FUNCTION hm_array(t text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $hm$
DECLARE j jsonb; BEGIN j := t::jsonb; RETURN CASE WHEN jsonb_typeof(j) = 'array' THEN j END; EXCEPTION WHEN others THEN RETURN NULL; END $hm$;
CREATE OR REPLACE FUNCTION hm_object(t text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $hm$
DECLARE j jsonb; BEGIN j := t::jsonb; RETURN CASE WHEN jsonb_typeof(j) = 'object' THEN j END; EXCEPTION WHEN others THEN RETURN NULL; END $hm$;
`;

const NAME = /^[a-z_][a-z0-9_]*$/;
const ident = (s) => { if (!NAME.test(s)) throw new Error(`Unsafe name in a resource definition: ${s}`); return s; };
/** A SQL string literal. Only text from the code's own definitions (labels, choices, patterns) goes through here. */
const lit = (s) => { const v = String(s); if (v.includes('$hm$')) throw new Error('Unsupported text in a field definition'); return `'${v.replace(/'/g, "''")}'`; };
const JSON_LIST = new Set(['multi', 'refs', 'files', 'tags', 'items']);
const TEXT = new Set(['text', 'textarea', 'password']);

/** The checks for one column. `v` is the SQL for the value. Messages match shared/fields.js word for word. */
function columnChecks(resources, d, col, x, ok) {
  const v = `NEW.${col}`; const fail = (msg) => `PERFORM hm_fail(${lit(d.table)}, ${lit(col)}, ${lit(`${x.label} ${msg}`)});`;
  const out = [];
  const opts = Array.isArray(x.options) ? x.options.map(optionValue) : null;
  switch (x.type) {
    case 'number': case 'money': case 'rating': {
      // `serverMin`/`serverMax`: a wider range for values the server itself saves (the built-in Owner role, for example).
      const min = x.type === 'rating' ? 1 : x.serverMin ?? x.min ?? (x.type === 'money' ? 0 : undefined); const max = x.type === 'rating' ? 5 : x.serverMax ?? x.max;
      const show = (n) => (x.type === 'money' ? `₹${n / 100}` : n);
      if (x.type === 'money' || x.integer || x.type === 'rating') out.push(`IF ${v} <> trunc(${v}) THEN ${fail(x.type === 'money' ? 'can have at most 2 decimals' : 'must be a whole number')} END IF;`);
      if (min !== undefined) out.push(`IF ${v} < ${Number(min)} THEN ${fail(`must be at least ${show(min)}`)} END IF;`);
      if (max !== undefined) out.push(`IF ${v} > ${Number(max)} THEN ${fail(`must be at most ${show(max)}`)} END IF;`);
      break;
    }
    case 'select': if (opts) out.push(`IF NOT (${v} = ANY (ARRAY[${opts.map(lit).join(', ')}]::text[])) THEN ${fail('is not a valid choice')} END IF;`); break;
    case 'multi': if (opts) out.push(`IF hm_array(${v}) IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(hm_array(${v})) e WHERE NOT (e = ANY (ARRAY[${opts.map(lit).join(', ')}]::text[]))) THEN ${fail('has an invalid choice')} END IF;`); break;
    case 'date': out.push(`IF NOT hm_is_date(${v}) THEN ${fail('must be a valid date')} END IF;`); break;
    case 'datetime': out.push(`IF NOT hm_is_timestamp(${v}) THEN ${fail('must be a valid date and time')} END IF;`); break;
    case 'time': out.push(`IF ${v} !~ '^([01]\\d|2[0-3]):[0-5]\\d$' THEN ${fail('must be a time like 21:30')} END IF;`); break;
    case 'phone': out.push(`IF ${v} !~ '^[6-9]\\d{9}$' THEN ${fail('must be a 10-digit Indian mobile number')} END IF;`); break;
    case 'email': out.push(`IF ${v} !~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$' OR char_length(${v}) >= 255 THEN ${fail('must be a valid email address')} END IF;`); break;
    case 'color': out.push(`IF ${v} !~ '^#[0-9a-fA-F]{6}$' THEN ${fail('must be a colour like #1557c7')} END IF;`); break;
    case 'file': out.push(`IF char_length(${v}) >= 100 THEN ${fail('is not a valid file')} END IF;`); break;
    case 'files': case 'tags': out.push(`IF hm_array(${v}) IS NULL OR jsonb_array_length(hm_array(${v})) > 20 OR EXISTS (SELECT 1 FROM jsonb_array_elements(hm_array(${v})) e WHERE jsonb_typeof(e) <> 'string' OR char_length(e #>> '{}') >= 255) THEN ${fail('is not a valid list (20 at most)')} END IF;`); break;
    case 'items': out.push(`IF hm_array(${v}) IS NULL THEN ${fail('must be a list')} ELSIF jsonb_array_length(hm_array(${v})) > ${Number(x.max ?? 200)} THEN ${fail('has too many rows')} END IF;`); break;
    case 'audience': out.push(`IF hm_object(${v}) IS NULL OR NOT (hm_object(${v}) ->> 'type' = ANY (ARRAY['vendor','facility','block','floor','room','role','residents'])) THEN ${fail('must be selected')} END IF;`); break;
    case 'ref': out.push(`IF ${v} <= 0 THEN ${fail('is not a valid choice')} END IF;`); break;
    case 'refs': out.push(`IF hm_array(${v}) IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(hm_array(${v})) e WHERE jsonb_typeof(e) <> 'number' OR (e #>> '{}')::numeric <= 0 OR (e #>> '{}')::numeric <> trunc((e #>> '{}')::numeric)) THEN ${fail('has an invalid choice')} END IF;`); break;
    default:
      if (!TEXT.has(x.type ?? 'text')) break;
      out.push(`IF char_length(${v}) > ${Number(x.max ?? (x.type === 'textarea' ? 5000 : 255))} THEN ${fail(`must be at most ${x.max ?? (x.type === 'textarea' ? 5000 : 255)} characters`)} END IF;`);
      if (x.min) out.push(`IF char_length(btrim(${v})) < ${Number(x.min)} THEN ${fail(`must be at least ${x.min} characters`)} END IF;`);
      if (x.pattern && ok.patterns(x.pattern)) out.push(`IF ${v} !~ ${lit(x.pattern)} THEN ${fail(x.patternHint ?? 'is not in the right format')} END IF;`);
  }
  // References must belong to the same customer (the API limits choices to the user's own records the same way).
  const target = (x.type === 'ref' || x.type === 'refs') && resources[x.ref];
  if (target && d.scope !== 'platform' && target.scope !== 'platform') {
    const mine = `(r.vendor_id = NEW.vendor_id${target.vendorOptional ? ' OR r.vendor_id IS NULL' : ''})`;
    const t = ident(target.table);
    if (x.type === 'ref') out.push(`IF NEW.vendor_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${t} r WHERE r.id = ${v} AND ${mine}) THEN ${fail('is not a valid choice')} END IF;`);
    else out.push(`IF NEW.vendor_id IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(json_ids(${v})) i WHERE NOT EXISTS (SELECT 1 FROM ${t} r WHERE r.id = i AND ${mine})) THEN ${fail('has an invalid choice')} END IF;`);
  }
  return out;
}

const isEmpty = (x, v) => (JSON_LIST.has(x.type) ? `(${v} IS NULL OR btrim(${v}) IN ('', '[]', 'null'))`
  : ['audience', 'json'].includes(x.type) ? `(${v} IS NULL OR btrim(${v}) IN ('', 'null'))`
    : ['number', 'money', 'rating', 'ref', 'bool'].includes(x.type) ? `${v} IS NULL` : `(${v} IS NULL OR btrim(${v}) = '')`);

/** The trigger function and trigger for one resource table. */
function guardFor(resources, d, ok) {
  const table = ident(d.table); const parts = [];
  if (d.scope === 'facility') {
    parts.push(`IF NEW.facility_id IS NOT NULL AND (NOT upd OR NEW.facility_id IS DISTINCT FROM OLD.facility_id OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id)
    AND NOT EXISTS (SELECT 1 FROM facilities f WHERE f.id = NEW.facility_id AND f.vendor_id = NEW.vendor_id) THEN
    PERFORM hm_fail(${lit(table)}, 'facility_id', 'Select a facility you can access'); END IF;`);
  }
  for (const [col, x] of d.columns) {
    ident(col);
    const userField = x.form !== false; const tenant = x.type === 'ref' || x.type === 'refs';
    if (!userField && !tenant) continue; // server-managed values are not checked by the API either
    const v = `NEW.${col}`; const changed = `(NOT upd OR ${v} IS DISTINCT FROM OLD.${col})`;
    const checks = userField ? columnChecks(resources, d, col, x, ok) : columnChecks(resources, d, col, { ...x, type: x.type, min: undefined, max: undefined }, ok).filter((c) => c.includes('NEW.vendor_id'));
    // Required only when the API always requires it: not conditional, not hidden from staff forms, and for
    // create-only fields only when the row is created.
    // `serverOptional` marks a field the server itself may save empty (a platform login has no mobile, for example).
    const required = userField && x.required && !x.when && !x.requiredWhen && !x.staffHidden && !x.serverOptional;
    const body = [];
    if (required) body.push(`IF ${isEmpty(x, v)} AND NOT hm_erasing() THEN PERFORM hm_fail(${lit(table)}, ${lit(col)}, ${lit(`${x.label} is required`)});`);
    if (checks.length) body.push(`${required ? 'ELSIF' : 'IF'} NOT ${isEmpty(x, v)} THEN\n      ${checks.join('\n      ')}`);
    if (!body.length) continue;
    parts.push(`IF ${x.create ? 'NOT upd' : changed} THEN\n    ${body.join('\n    ')}\n    END IF;\n  END IF;`);
  }
  if (!parts.length) return `DROP TRIGGER IF EXISTS hm_guard ON ${table};`;
  return `CREATE OR REPLACE FUNCTION hm_guard_${table}() RETURNS trigger LANGUAGE plpgsql AS $hm$
DECLARE upd boolean := TG_OP = 'UPDATE';
BEGIN
  ${parts.join('\n  ')}
  RETURN NEW;
END $hm$;
DROP TRIGGER IF EXISTS hm_guard ON ${table};
CREATE TRIGGER hm_guard BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION hm_guard_${table}();`;
}

/**
 * SQL for every guard. `patternOk(pattern)` says whether Postgres accepts a field's pattern; one it rejects is left
 * to the API rather than breaking the schema.
 */
export function guardsSql(resources, patternOk = () => true) {
  const ok = { patterns: patternOk };
  return [GUARD_HELPERS, ...Object.values(resources).map((d) => guardFor(resources, d, ok))].join('\n');
}
