import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';

export const sqlite = new DatabaseSync(config.inMemory ? ':memory:' : path.join(config.dataDir, 'hostel.db'));
sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');

const cache = new Map();
const prep = (sql) => {
  let s = cache.get(sql);
  if (!s) { if (cache.size > 1000) cache.clear(); s = sqlite.prepare(sql); cache.set(sql, s); }
  return s;
};
const bind = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v !== null && typeof v === 'object' ? JSON.stringify(v) : v);

export const db = {
  all: (sql, ...p) => prep(sql).all(...p.map(bind)).map((r) => ({ ...r })),
  get: (sql, ...p) => { const r = prep(sql).get(...p.map(bind)); return r ? { ...r } : undefined; },
  val: (sql, ...p) => { const r = prep(sql).get(...p.map(bind)); return r ? Object.values(r)[0] : undefined; },
  run: (sql, ...p) => prep(sql).run(...p.map(bind)),
  insert(table, obj) {
    const k = Object.keys(obj);
    return Number(db.run(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, ...Object.values(obj)).lastInsertRowid);
  },
  update(table, id, obj) {
    const k = Object.keys(obj);
    if (k.length) db.run(`UPDATE ${table} SET ${k.map((c) => `${c}=?`).join(',')} WHERE id=?`, ...Object.values(obj), id);
  },
};

let depth = 0;
/** Runs fn atomically. Nested calls join the outer transaction. fn must be synchronous. Errors marked `keep` (wrong code attempts) still commit. */
export function tx(fn) {
  if (depth) return fn();
  sqlite.exec('BEGIN IMMEDIATE');
  depth = 1;
  try { const r = fn(); sqlite.exec('COMMIT'); return r; } catch (e) { sqlite.exec(e.keep ? 'COMMIT' : 'ROLLBACK'); throw e; } finally { depth = 0; }
}
export const marks = (arr) => (arr.length ? arr.map(() => '?').join(',') : 'NULL');
