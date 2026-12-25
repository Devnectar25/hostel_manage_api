// Runs on a worker thread and talks to Postgres for the main thread, which waits for each answer (see db.js).
// DATABASE_URL set: a real Postgres server (Supabase in production). Not set: PGlite, an embedded Postgres,
// kept in a folder for local use or in memory for tests.
import { isMainThread, workerData } from 'node:worker_threads';

// Counts, sums and bigint ids come back as numbers, as they did with SQLite.
const toNumber = (v) => (v === null ? null : Number(v));
const INT8 = 20; const NUMERIC = 1700;

async function open({ url, dir }) {
  if (url) {
    const { default: pg } = await import('pg');
    pg.types.setTypeParser(INT8, toNumber); pg.types.setTypeParser(NUMERIC, toNumber);
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    let client = null;
    const connect = async () => {
      const c = new pg.Client({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, application_name: 'hostel-api' });
      c.on('error', () => { if (client === c) client = null; }); // dropped by the server: reconnect on the next query
      await c.connect(); client = c; return c;
    };
    await connect();
    return {
      close: () => client?.end(),
      async run(sql, params, { retry }) {
        try { const r = await (client ?? (await connect())).query(params ? { text: sql, values: params } : sql); return pick(Array.isArray(r) ? r.at(-1) : r); } catch (e) {
          // A lost connection outside a transaction is safe to retry once on a fresh one.
          if (retry && (!client || /Connection terminated|ECONNRESET|EPIPE|57P01/.test(`${e.message} ${e.code}`))) { client = null; const r = await (await connect()).query(params ? { text: sql, values: params } : sql); return pick(Array.isArray(r) ? r.at(-1) : r); }
          throw e;
        }
      },
    };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite({ ...(dir ? { dataDir: dir } : {}), parsers: { [INT8]: toNumber, [NUMERIC]: toNumber } });
  await db.waitReady;
  return {
    close: () => db.close(), // writes everything out, so the folder is never left half-written
    async run(sql, params) {
      if (params) { const r = await db.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows ?? 0 }; }
      const all = await db.exec(sql); const r = all.at(-1); return { rows: r?.rows ?? [], rowCount: r?.affectedRows ?? 0 };
    },
  };
}
const pick = (r) => ({ rows: r?.rows ?? [], rowCount: r?.rowCount ?? 0 });

function start() {
  const { flag, port, url, dir } = workerData; const signal = new Int32Array(flag);
  const ready = open({ url, dir });
  ready.catch(() => {}); // a failed connection is reported to each query instead of crashing the thread
  let inTx = false;
  port.on('message', async ({ sql, params, tx, close }) => {
    let reply;
    if (close) {
      try { await (await ready).close?.(); } catch { /* already gone */ }
      port.postMessage({}); Atomics.store(signal, 0, 1); Atomics.notify(signal, 0);
      return;
    }
    try {
      const conn = await ready;
      const binary = params?.map((v) => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v));
      reply = await conn.run(sql, binary, { retry: !inTx && !tx });
      if (tx === 'begin') inTx = true; else if (tx === 'end') inTx = false;
    } catch (e) {
      if (tx === 'end') inTx = false;
      reply = { error: { message: e.message, code: e.code, detail: e.detail, constraint: e.constraint, column: e.column, table: e.table } };
    }
    port.postMessage(reply);
    Atomics.store(signal, 0, 1); Atomics.notify(signal, 0);
  });
}
if (!isMainThread && workerData?.hostelDb) start();
