// Postgres access with the same synchronous interface the app was written against.
// Queries run on a worker thread (db-worker.js); this thread waits for each answer, so request handlers and
// transactions stay synchronous and nothing interleaves inside a transaction.
import path from 'node:path';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { config } from '../config.js';
import './db-worker.js'; // does nothing here; keeps the worker file (and its drivers) in deployment bundles

const TIMEOUT = 120_000;
const flag = new SharedArrayBuffer(4); const signal = new Int32Array(flag);
const { port1, port2 } = new MessageChannel();
const worker = new Worker(new URL('./db-worker.js', import.meta.url), {
  // Tests always use a fresh in-memory database, never a real one.
  workerData: { hostelDb: true, flag, port: port2, url: config.inMemory ? null : config.databaseUrl, dir: config.databaseUrl || config.inMemory ? null : path.join(config.dataDir, 'pg') },
  transferList: [port2],
});
worker.unref(); port1.unref();

let closed = false;
/**
 * Closes the database on the way out. The embedded database (PGlite) must be closed cleanly, or a stop in the
 * middle of a write can leave its folder unreadable. Runs on every exit: Ctrl+C, a --watch restart, a script ending.
 */
export function closeDb() {
  if (closed) return; closed = true;
  Atomics.store(signal, 0, 0); port1.postMessage({ close: true });
  Atomics.wait(signal, 0, 0, 15_000);
}
process.on('exit', closeDb);

function call(sql, params, tx) {
  Atomics.store(signal, 0, 0);
  port1.postMessage({ sql, params, tx });
  if (Atomics.wait(signal, 0, 0, TIMEOUT) === 'timed-out') throw new Error('The database did not answer in time');
  const reply = receiveMessageOnPort(port1)?.message;
  if (!reply) throw new Error('The database connection was lost');
  if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error, { sql });
  return reply;
}

/**
 * Turns the app's SQL into Postgres SQL: ? and :name placeholders become $1, $2…, and LIKE becomes ILIKE (SQLite's
 * LIKE ignored case). Postgres cannot tell a parameter's type from "x IS NULL", so each such test gets its own text
 * copy of the value; the result is the same and the other uses keep their own type.
 */
const translated = new Map();
const NULL_TEST = /^\s+IS\s+(NOT\s+)?NULL\b/i;
function toPg(sql, named) {
  const key = (named ? 'n:' : 'p:') + sql; const hit = translated.get(key); if (hit) return hit;
  const slots = []; const shared = {};
  let out = ''; let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') { const end = sql.indexOf(ch, i + 1); const stop = end < 0 ? sql.length : end + 1; out += sql.slice(i, stop); i = stop; continue; }
    let name = null;
    if (!named && ch === '?') { name = slots.length; i += 1; }
    else if (named && ch === ':' && sql[i - 1] !== ':' && /[A-Za-z_]/.test(sql[i + 1] ?? '')) { name = /^[A-Za-z_]\w*/.exec(sql.slice(i + 1))[0]; i += name.length + 1; }
    if (name !== null) {
      const nullTest = NULL_TEST.test(sql.slice(i));
      let at = nullTest || !named ? -1 : shared[name] ?? -1;
      if (at < 0) { slots.push(name); at = slots.length - 1; if (named && !nullTest) shared[name] = at; }
      out += `$${at + 1}${nullTest ? '::text' : ''}`; continue;
    }
    if (/[A-Za-z_]/.test(ch) && !/\w/.test(sql[i - 1] ?? '')) { const word = /^\w+/.exec(sql.slice(i))[0]; out += word === 'LIKE' ? 'ILIKE' : word; i += word.length; continue; }
    out += ch; i += 1;
  }
  const r = { text: out, slots };
  if (translated.size > 2000) translated.clear();
  translated.set(key, r);
  return r;
}
const bind = (v) => (v === undefined || (typeof v === 'number' && Number.isNaN(v)) ? null : typeof v === 'boolean' ? Number(v) : v instanceof Uint8Array ? v : v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
const run = (sql, p) => { const { text } = toPg(sql, false); return call(text, p.map(bind)); };

/** Tables whose id is generated, so an insert can return it. Filled in by the schema setup. */
export const generatedIds = new Set();

export const db = {
  all: (sql, ...p) => run(sql, p).rows,
  get: (sql, ...p) => run(sql, p).rows[0],
  val: (sql, ...p) => { const r = run(sql, p).rows[0]; return r ? Object.values(r)[0] : undefined; },
  run: (sql, ...p) => ({ changes: run(sql, p).rowCount }),
  /** Named parameters (:name) from an object. Names missing from the object are NULL. */
  named(sql, params = {}) { const { text, slots } = toPg(sql, true); return call(text, slots.map((k) => bind(params[k]))).rows; },
  insert(table, obj) {
    const k = Object.keys(obj);
    const r = run(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})${generatedIds.has(table) ? ' RETURNING id' : ''}`, Object.values(obj));
    return r.rows[0]?.id;
  },
  update(table, id, obj) {
    const k = Object.keys(obj);
    if (k.length) db.run(`UPDATE ${table} SET ${k.map((c) => `${c}=?`).join(',')} WHERE id=?`, ...Object.values(obj), id);
  },
  /** Runs SQL without parameters, several statements allowed. Not translated. */
  exec: (sql) => { call(sql); },
};

let depth = 0; let saves = 0;
/**
 * Runs fn atomically. Nested calls join the outer transaction. fn must be synchronous. Errors marked `keep` (wrong code
 * attempts) still commit. Writers take one lock, as SQLite's single writer did, so read-then-write logic stays safe
 * when several servers share the database.
 */
export function tx(fn) {
  if (depth) return fn();
  call('BEGIN; SELECT pg_advisory_xact_lock(7201)', undefined, 'begin');
  depth = 1;
  try { const r = fn(); call('COMMIT', undefined, 'end'); return r; } catch (e) { call(e.keep ? 'COMMIT' : 'ROLLBACK', undefined, 'end'); throw e; } finally { depth = 0; }
}
/** Inside a transaction: undoes only fn's changes if it throws, so the transaction can go on (Postgres aborts it otherwise). */
export function savepoint(fn) {
  if (!depth) return fn();
  const name = `sp${++saves}`; call(`SAVEPOINT ${name}`);
  try { const r = fn(); call(`RELEASE SAVEPOINT ${name}`); return r; } catch (e) { call(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`); throw e; }
}
export const marks = (arr) => (arr.length ? arr.map(() => '?').join(',') : 'NULL');
