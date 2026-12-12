// Scheduled work. Each job is safe to run repeatedly; a failure in one facility does not stop the others.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, sqlite, tx } from './core/db.js';
import { systemContext, buildContext } from './core/context.js';
import { deleteFile } from './core/files.js';
import { cell, render } from './core/documents.js';
import { flushOutbox, notify } from './core/notify.js';
import { addDays, addMonths, clock, dateOf, nowIso, today } from './core/util.js';
import { runAutoPay, runLateFees, runReminders } from './modules/billing.js';
import { applyRevisions, runRecurring, runRetention } from './modules/residents.js';
import { runEscalations, runLeaves, runRollCalls, runSos } from './modules/operations.js';
import { runParcels, runVisitors } from './modules/gate.js';
import { runNotices, runSurveys } from './modules/community.js';
import { REPORTS, runReport } from './modules/reports.js';

const perFacility = (fn) => () => {
  const errors = [];
  for (const v of db.all("SELECT id FROM vendors WHERE status='active'")) for (const fa of db.all("SELECT id FROM facilities WHERE vendor_id=? AND status='active'", v.id)) {
    try { tx(() => fn(systemContext(v.id, [fa.id]), fa.id)); } catch (e) { errors.push(`facility ${fa.id}: ${e.message}`); console.error(`Job failed for facility ${fa.id}`, e); }
  }
  if (errors.length) throw new Error(errors.join('; '));
};

function purge() {
  const year = addDays(today(), -400); // audit entries are kept for more than a year (NFR-11)
  db.run('DELETE FROM sessions WHERE expires_at<?', nowIso()); db.run('DELETE FROM otps WHERE expires_at<?', new Date(clock.now() - 3 * 864e5).toISOString()); db.run('DELETE FROM rate_limits WHERE at<?', clock.now().getTime() - 864e5);
  db.run('DELETE FROM audit_log WHERE at<?', year); db.run("DELETE FROM outbox WHERE status='sent' AND at<?", addDays(today(), -90)); db.run('DELETE FROM notifications WHERE read_at IS NOT NULL AND at<?', addDays(today(), -90)); db.run('DELETE FROM synced WHERE at<?', addDays(today(), -30));
}
export function backup() {
  if (config.inMemory) return null;
  const dir = path.join(config.dataDir, 'backups'); const file = path.join(dir, `hostel-${today()}.db`);
  if (!fs.existsSync(file)) sqlite.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  const keep = addDays(today(), -30); const from = path.join(config.dataDir, 'files'); const to = path.join(dir, 'files'); fs.mkdirSync(to, { recursive: true });
  // Uploads never change, so only new ones are copied. Deleted ones are kept for 30 days, like the database.
  const have = new Set(fs.readdirSync(to)); const live = new Set(fs.readdirSync(from));
  for (const n of live) if (!have.has(n)) fs.copyFileSync(path.join(from, n), path.join(to, n));
  for (const n of have) { const gone = /\.gone-(.+)$/.exec(n)?.[1]; if (gone ? gone < keep : !live.has(n)) { if (gone) fs.rmSync(path.join(to, n)); else fs.renameSync(path.join(to, n), path.join(to, `${n}.gone-${today()}`)); } }
  for (const n of fs.readdirSync(dir)) { const d = /^hostel-(\d{4}-\d{2}-\d{2})\.db$/.exec(n)?.[1]; if (d && d < keep) fs.rmSync(path.join(dir, n)); }
  return file;
}
async function scheduledReports() {
  const errors = [];
  for (const s of db.all("SELECT s.* FROM report_schedules s JOIN vendors v ON v.id=s.vendor_id AND v.status='active' WHERE s.status='active'")) {
    const day = today(); const due = !s.last_run || (s.frequency === 'daily' ? s.last_run < day : s.frequency === 'weekly' ? addDays(s.last_run, 7) <= day : addMonths(s.last_run, 1) <= day);
    if (!due) continue;
    try {
      const to = addDays(day, -1); const from = s.frequency === 'daily' ? to : s.frequency === 'weekly' ? addDays(day, -7) : addMonths(day, -1);
      // Runs with the rights of the person who created the schedule.
      const owner = db.get("SELECT * FROM users WHERE id=? AND status='active'", s.created_by); if (!owner) throw new Error('the person who set it up is no longer active');
      const ctx = buildContext(owner.portal === 'platform' ? { ...owner } : owner, { vendorOverride: owner.portal === 'platform' ? s.vendor_id : undefined }); if (s.facility_id) ctx.active = ctx.facilityIds.filter((x) => x === s.facility_id);
      const r = runReport(ctx, s.report, { from, to }); const out = await render(s.format, r.title, `${from} to ${to}`, r.columns, r.rows.map((row) => Object.fromEntries(r.columns.map((c) => [c.key, cell(c.type, row[c.key])]))));
      const name = `${s.report}-${to}-${s.id}.${out.ext}`; const dir = path.join(config.dataDir, 'reports'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), out.data);
      tx(() => { for (const email of JSON.parse(s.emails)) notify({ vendorId: s.vendor_id, facilityId: s.facility_id, event: 'report_ready', contact: { email, name: '' }, channels: ['email'], data: { report: REPORTS[s.report].title }, attachment: name }); db.update('report_schedules', s.id, { last_run: day }); });
    } catch (e) { errors.push(`report schedule ${s.id}: ${e.message}`); } // one bad schedule must not stop the others
  }
  if (errors.length) throw new Error(errors.join('; '));
}

/** every: minutes between runs; daily jobs run once after the given hour. */
export const JOBS = {
  messages: { every: 0, run: () => flushOutbox() },
  sos: { every: 0, run: perFacility(runSos) },
  notices: { every: 1, run: () => { for (const v of db.all("SELECT id FROM vendors WHERE status='active'")) tx(() => runNotices(systemContext(v.id))); } },
  rollcalls: { every: 1, run: perFacility(runRollCalls) },
  leaves: { every: 5, run: perFacility(runLeaves) },
  visitors: { every: 5, run: perFacility(runVisitors) },
  escalations: { every: 5, run: perFacility(runEscalations) },
  billing: { daily: 1, run: perFacility((ctx, id) => { applyRevisions(ctx, id); runRecurring(ctx, id); runLateFees(ctx, id); }) },
  autopay: { daily: 8, run: perFacility(runAutoPay) },
  reminders: { daily: 9, run: perFacility(runReminders) },
  parcels: { daily: 10, run: perFacility(runParcels) },
  surveys: { daily: 10, run: perFacility(runSurveys) },
  reports: { daily: 6, run: scheduledReports },
  retention: { daily: 2, run: perFacility((ctx, id) => runRetention(ctx, id, deleteFile)) },
  housekeeping: { daily: 3, run: purge },
  backup: { daily: 3, run: backup },
};
export async function runJob(name) {
  let error = null;
  try { await JOBS[name].run(); } catch (e) { error = String(e.message).slice(0, 500); console.error(`Job ${name} failed`, e); }
  db.run('INSERT INTO job_runs VALUES (?,?,?) ON CONFLICT(job) DO UPDATE SET last_run=excluded.last_run, last_error=excluded.last_error', name, nowIso(), error);
  return error;
}
let busy = false;
export async function tick() {
  if (busy) return; busy = true;
  try {
    for (const [name, j] of Object.entries(JOBS)) {
      const last = db.val('SELECT last_run FROM job_runs WHERE job=?', name); const now = clock.now();
      const due = j.daily !== undefined ? now.getHours() >= j.daily && (!last || dateOf(last) < today()) : !last || now - new Date(last) >= j.every * 6e4 - 5000;
      if (due) await runJob(name);
    }
  } finally { busy = false; }
}
export const startJobs = () => { tick(); return setInterval(tick, 15000); };
