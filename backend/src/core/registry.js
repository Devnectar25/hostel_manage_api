// Resource registry. One definition drives the table, validation, API, forms, import and export.
import { JSON_TYPES } from '../../../shared/fields.js';
import { sqlite, db } from './db.js';

export const resources = {};
/**
 * scope: 'facility' (default) | 'vendor' | 'platform'
 * fields flags: form:false = server-managed, create:true = only on create, virtual:true = input only (no column),
 *               list = table column, filter = filterable, secret = never returned
 */
export function resource(name, def) {
  const d = { name, table: name, scope: 'facility', module: name, label: 't.id', search: [], actions: {}, bulk: {}, hooks: {}, portal: {}, sort: 't.id DESC', ...def };
  d.columns = Object.entries(d.fields).filter(([, x]) => !x.virtual);
  resources[name] = d;
  return d;
}

const sqlType = (x) => (['number'].includes(x.type) ? 'REAL' : ['money', 'bool', 'ref', 'rating'].includes(x.type) ? 'INTEGER' : 'TEXT');

/** Creates missing tables, columns and indexes. Additive only: never drops or rewrites data. */
export function syncSchema(extraSql = '') {
  sqlite.exec('PRAGMA foreign_keys=OFF');
  for (const d of Object.values(resources)) {
    const base = ['id INTEGER PRIMARY KEY AUTOINCREMENT'];
    if (d.scope !== 'platform') base.push(`vendor_id INTEGER ${d.vendorOptional ? '' : 'NOT NULL'} REFERENCES vendors(id)`);
    if (d.scope === 'facility') base.push(`facility_id INTEGER ${d.facilityOptional ? '' : 'NOT NULL'} REFERENCES facilities(id)`);
    base.push('created_at TEXT NOT NULL', 'updated_at TEXT NOT NULL', 'created_by INTEGER');
    sqlite.exec(`CREATE TABLE IF NOT EXISTS ${d.table} (${base.join(', ')})`);
    const have = new Set(db.all(`SELECT name FROM pragma_table_info('${d.table}')`).map((c) => c.name));
    for (const [col, x] of d.columns) {
      if (!have.has(col)) sqlite.exec(`ALTER TABLE ${d.table} ADD COLUMN ${col} ${sqlType(x)} ${x.type === 'ref' ? `REFERENCES ${resources[x.ref].table}(id)` : ''}`);
      if (x.type === 'ref') sqlite.exec(`CREATE INDEX IF NOT EXISTS ix_${d.table}_${col} ON ${d.table}(${col})`);
    }
    if (d.scope === 'facility') sqlite.exec(`CREATE INDEX IF NOT EXISTS ix_${d.table}_scope ON ${d.table}(vendor_id, facility_id)`);
    for (const [i, u] of (d.unique ?? []).entries()) sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_${d.table}_${i} ON ${d.table}(${u})`);
  }
  sqlite.exec(extraSql);
  sqlite.exec('PRAGMA foreign_keys=ON');
}

/** Converts stored JSON/boolean columns to JS values and strips secrets. */
export function hydrate(d, row, { keepSecrets = false } = {}) {
  if (!row) return row;
  for (const [col, x] of d.columns) {
    if (x.secret && !keepSecrets) { delete row[col]; continue; }
    if (!(col in row)) continue;
    if (JSON_TYPES.has(x.type)) row[col] = row[col] ? JSON.parse(row[col]) : x.type === 'audience' || x.type === 'json' ? null : [];
    else if (x.type === 'bool') row[col] = Boolean(row[col]);
  }
  return row;
}
