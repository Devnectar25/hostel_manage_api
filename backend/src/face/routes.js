// Face check-in API, mounted at /api/face behind sign-in. Staff with attendance approval register and manage faces;
// residents prove it is them before checking in. Templates never leave the server; responses carry status and scores only.
import crypto from 'node:crypto';
import express from 'express';
import { SAMPLES } from '../../../shared/face.js';
import { db, tx } from '../core/db.js';
import { audit, need } from '../core/context.js';
import * as engine from '../core/engine.js';
import { resources } from '../core/registry.js';
import { getSettings } from '../core/settings.js';
import { rateLimit } from '../core/auth.js';
import { AppError, bad, clock, fieldError, forbidden, notFound, nowIso } from '../core/util.js';
import { residentInfo, tellStaff } from '../modules/billing.js';
import { waitUntil } from '@vercel/functions';
import { faceDevice, forgetFace, linkedFaces } from '../bridge.js';
import { analyse, warmUp } from './engine.js';
import { checkRegistration, checkVerification, newSteps } from './decide.js';
import * as store from './store.js';

export const router = express.Router();
router.use(express.json({ limit: '8mb' }));

const CHALLENGE_SECONDS = 120;
const FAIL_WINDOW = 15 * 6e4;
const MAX_FRAME_CHARS = 2_100_000; // about 1.5 MB of JPEG in base64

/** A JPEG from a base64 string or data URL. The engine checks the content itself. */
function image(value, label) {
  if (typeof value !== 'string' || !value) throw bad(`${label} is missing`);
  const b64 = value.startsWith('data:') ? value.slice(value.indexOf(',') + 1) : value;
  if (b64.length > MAX_FRAME_CHARS) throw bad(`${label} is too large`);
  return Buffer.from(b64, 'base64');
}
const staff = (req) => { if (req.ctx.portal !== 'staff') throw forbidden(); };
/** A resident this staff member may see, after checking their attendance permission. */
function staffResident(req, id, action) {
  staff(req); need(req.ctx, 'attendance', action);
  const r = engine.find(req.ctx, resources.residents, Number(id));
  return r;
}
const settingsFor = (r) => getSettings(r.vendor_id, r.facility_id, 'attendance');
/** What to add to a message after a resident's face was removed. */
const onDevice = { removed: ' and removed from the face device', later: '. It is removed from the face device when that connects next', manager: '. It is still on the face device because they are one of its managers: delete it in the device’s own menu' };
const failures = (residentId) => db.val('SELECT COUNT(*) FROM rate_limits WHERE key=? AND at>?', `face-fail:${residentId}`, clock.now().getTime() - FAIL_WINDOW);

/* ---------- staff: registration and management ---------- */

async function register(req, res, mode) {
  const b = req.body; const r = staffResident(req, b.resident_id, 'approve');
  if (!['active', 'notice', 'booked'].includes(r.status)) throw bad('Only current or booked residents can be registered');
  if (faceDevice(r.facility_id)) throw bad('Register this resident at the hostel’s face device, not with a camera');
  if (b.consent !== true) throw fieldError('consent', 'Confirm that the resident agreed to face check-in');
  const atDevice = (p) => p?.status === 'device'; // registered at a device the hostel no longer has: there are no samples yet
  const existing = atDevice(store.profileOf(r.id)) ? null : store.profileOf(r.id);
  if (mode === 'new' && existing) throw new AppError(409, 'A face is already registered for this resident. Use re-register to change it.');
  if (mode !== 'new') {
    if (!existing) throw notFound('No face is registered for this resident yet');
    if (!['add', 'replace'].includes(b.mode)) throw fieldError('mode', 'Choose whether to add samples or replace them');
    if (typeof b.reason !== 'string' || b.reason.trim().length < 5) throw fieldError('reason', 'Give a reason of at least 5 characters');
  }
  rateLimit(`face-reg:${req.ctx.user.id}`, 30, 10);
  const samples = Array.isArray(b.samples) ? b.samples.slice(0, SAMPLES.length + 1) : [];
  if (samples.length !== SAMPLES.length) throw bad(`Send all ${SAMPLES.length} samples`);
  const items = [];
  for (const [i, s] of samples.entries()) items.push({ kind: String(s.kind ?? ''), result: await analyse(image(s.image, `Sample ${i + 1}`)) });
  const s = settingsFor(r);
  const verdict = await checkRegistration(items, store.otherTemplates(r.vendor_id, r.id), s.face_threshold);
  const action = mode === 'new' ? 'register' : `reregister-${b.mode}`;
  if (!verdict.ok) {
    store.log(req.ctx, { facility_id: r.facility_id, resident_id: r.id, action, status: 'rejected', reason: verdict.reason + (verdict.otherResidentId ? ` (matches resident #${verdict.otherResidentId})` : '') });
    throw bad(verdict.reason);
  }
  tx(() => {
    let p = store.profileOf(r.id);
    if (mode === 'new') {
      if (atDevice(p)) store.deleteProfile(r.id);
      else if (p) throw new AppError(409, 'A face is already registered for this resident.'); // a parallel request won
      const id = db.insert('face_profiles', { vendor_id: r.vendor_id, facility_id: r.facility_id, resident_id: r.id, status: 'registered', consent_at: nowIso(), consent_by: req.ctx.user.id, registered_at: nowIso(), registered_by: req.ctx.user.id, updated_at: nowIso() });
      p = { id };
    } else {
      if (b.mode === 'replace') store.retireSamples(p.id);
      else if (db.val("SELECT COUNT(*) FROM face_samples WHERE profile_id=? AND status='active'", p.id) + verdict.samples.length > 12) throw bad('This resident already has the most samples allowed. Replace them instead.');
      db.run('UPDATE face_profiles SET updated_at=?, consent_at=?, consent_by=? WHERE id=?', nowIso(), nowIso(), req.ctx.user.id, p.id);
    }
    store.addSamples(req.ctx, p.id, r.id, verdict.samples);
    store.log(req.ctx, { facility_id: r.facility_id, resident_id: r.id, action, status: 'registered', reason: mode === 'new' ? null : b.reason.trim() });
    audit(req.ctx, action === 'register' ? 'face register' : `face ${action}`, 'residents', r.id, null, { samples: verdict.samples.length, reason: b.reason ?? null }, r.facility_id);
  });
  res.json({ ok: true, message: mode === 'new' ? `Face registered for ${r.name}` : `Face updated for ${r.name}`, samples: verdict.samples.length });
}
router.post('/register', (req, res, next) => register(req, res, 'new').catch(next));
router.post('/reregister', (req, res, next) => register(req, res, 'update').catch(next));

/** Registration status and history for one resident. Templates are never sent. */
router.get('/profile/:residentId', (req, res) => {
  const r = staffResident(req, req.params.residentId, 'view'); const p = store.profileOf(r.id); const device = linkedFaces().get(r.id) ?? null;
  res.json({
    resident: { id: r.id, name: r.name, status: r.status },
    registered: Boolean(p), device,
    profile: p ? { status: p.status, consent_at: p.consent_at, registered_at: p.registered_at, updated_at: p.updated_at, registered_by: db.val('SELECT name FROM users WHERE id=?', p.registered_by) } : null,
    samples: p ? db.all('SELECT id, kind, status, created_at, retired_at FROM face_samples WHERE profile_id=? ORDER BY id DESC', p.id) : [],
    history: db.all('SELECT id, action, status, reason, similarity, liveness, antispoof, user_name, at FROM face_logs WHERE resident_id=? ORDER BY id DESC LIMIT 50', r.id),
    locked: failures(r.id) >= settingsFor(r).face_lock_after,
  });
});

/** Deletes a resident's face data: their templates and profile. The history of checks (scores only) is kept. */
router.delete('/profile/:residentId', (req, res) => {
  const r = staffResident(req, req.params.residentId, 'approve');
  const reason = String(req.body?.reason ?? req.query.reason ?? '').trim(); if (reason.length < 5) throw fieldError('reason', 'Give a reason of at least 5 characters');
  const device = linkedFaces().has(r.id);
  tx(() => {
    if (!store.deleteProfile(r.id) && !device) throw notFound('No face is registered for this resident');
    store.log(req.ctx, { facility_id: r.facility_id, resident_id: r.id, action: 'delete', status: 'deleted', reason });
    audit(req.ctx, 'face delete', 'residents', r.id, null, { reason }, r.facility_id);
  });
  res.json({ ok: true, message: `Face data deleted for ${r.name}${onDevice[forgetFace(r.id)] ?? ''}` });
});

/** Residents with their face status, for the management screen. */
router.get('/residents', (req, res) => {
  staff(req); need(req.ctx, 'attendance');
  const s = engine.scopeWhere(resources.residents, req.ctx, { active: true }); const q = String(req.query.q ?? '').trim(); const since = new Date(clock.now() - 7 * 864e5).toISOString();
  const rows = db.all(`SELECT t.id, t.name, t.photo, t.facility_id, (SELECT ro.number||'-'||b.code FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=t.bed_id) room,
      p.registered_at, p.updated_at, (SELECT COUNT(*) FROM face_samples x WHERE x.profile_id=p.id AND x.status='active') samples,
      (SELECT MAX(at) FROM face_logs l WHERE l.resident_id=t.id AND l.action='verify' AND l.status='verified') last_verified,
      (SELECT COUNT(*) FROM face_logs l WHERE l.resident_id=t.id AND l.action='verify' AND l.status='rejected' AND l.at>?) failed_7d
    FROM residents t LEFT JOIN face_profiles p ON p.resident_id=t.id
    WHERE ${s.sql} AND t.status IN ('active','notice','booked') AND (?='' OR t.name LIKE ? OR t.phone LIKE ?)
    ORDER BY room NULLS LAST, t.name LIMIT 1000`, since, ...s.params, q, `%${q}%`, `%${q}%`);
  // At a hostel with a face device only a face on that device counts. Elsewhere it is the one taken with a camera.
  const device = linkedFaces(); const at = new Map([...new Set(rows.map((r) => r.facility_id))].map((id) => [id, Boolean(faceDevice(id))]));
  for (const r of rows) { r.at_device = at.get(r.facility_id); r.device_user = device.get(r.id)?.user ?? null; r.registered = r.at_device ? Boolean(device.get(r.id)?.face) : Boolean(r.registered_at); }
  rows.sort((a, b) => a.registered - b.registered); // people still to register first
  res.json({ rows, total: rows.length, registered: rows.filter((r) => r.registered).length });
});

/** Recent checks, newest first, for following up failures. */
router.get('/logs', (req, res) => {
  staff(req); need(req.ctx, 'attendance');
  const s = engine.scopeWhere(resources.residents, req.ctx); const status = ['verified', 'rejected', 'registered', 'deleted'].includes(req.query.status) ? req.query.status : '';
  const rows = db.all(`SELECT l.id, l.resident_id, t.name, l.action, l.status, l.reason, l.similarity, l.liveness, l.antispoof, l.user_name, l.at
    FROM face_logs l JOIN residents t ON t.id=l.resident_id WHERE ${s.sql} AND (?='' OR l.status=?) ORDER BY l.id DESC LIMIT 200`, ...s.params, status, status);
  res.json({ rows });
});

/* ---------- residents: their own face ---------- */

const me = (req) => { if (req.ctx.portal !== 'resident') throw forbidden(); return residentInfo(req.ctx.user.resident_id); };

router.get('/me', (req, res) => {
  const r = me(req); const p = store.profileOf(r.id); const s = settingsFor(r); const at_device = Boolean(faceDevice(r.facility_id));
  res.json({ at_device, on_device: linkedFaces().has(r.id), enabled: Boolean(s.face_check), registered: Boolean(p), registered_at: p?.registered_at ?? null, consent_at: p?.consent_at ?? null, locked: failures(r.id) >= s.face_lock_after });
});
/** The resident withdraws consent: their face data is deleted at once and the warden is told. */
router.delete('/me', (req, res) => {
  const r = me(req); const device = linkedFaces().has(r.id);
  tx(() => {
    if (!store.deleteProfile(r.id) && !device) throw notFound('No face is registered for you');
    store.log(req.ctx, { facility_id: r.facility_id, resident_id: r.id, action: 'delete', status: 'deleted', reason: 'Deleted by the resident' });
    audit(req.ctx, 'face delete', 'residents', r.id, null, { reason: 'Deleted by the resident' }, r.facility_id);
  });
  res.json({ ok: true, message: `Your face data was deleted${onDevice[forgetFace(r.id)] ?? ''}. Ask the warden to mark your attendance.` });
});

/** Starts one check: a straight-on picture the resident must send within two minutes. Single use. */
router.post('/challenge', (req, res) => {
  const r = me(req); const s = settingsFor(r);
  if (!s.face_check) throw bad('Face check-in is not turned on for your hostel');
  if (faceDevice(r.facility_id)) throw bad('Scan your face at the hostel’s face device');
  if (!store.profileOf(r.id)) throw bad('No face is registered for you yet. Ask the warden to register it.');
  if (failures(r.id) >= s.face_lock_after) throw new AppError(429, 'Too many failed face checks. Try again in 15 minutes, or ask the warden to mark you.');
  rateLimit(`face-challenge:${req.ctx.user.id}`, 12, 10);
  waitUntil(warmUp().catch(() => {})); // a fresh server loads the models while the person lines up their face
  const id = crypto.randomBytes(18).toString('base64url'); const steps = newSteps();
  const expires = new Date(clock.now().getTime() + CHALLENGE_SECONDS * 1000).toISOString();
  db.insert('face_challenges', { id, user_id: req.ctx.user.id, resident_id: r.id, steps: JSON.stringify(steps), expires_at: expires, created_at: nowIso() });
  res.json({ id, steps, expires_at: expires });
});

/** Checks the frames for a challenge on the server. A success gives a one-time verification id for check-in. */
router.post('/verify', (req, res, next) => (async () => {
  const r = me(req); const s = settingsFor(r);
  if (failures(r.id) >= s.face_lock_after) throw new AppError(429, 'Too many failed face checks. Try again in 15 minutes, or ask the warden to mark you.');
  // Claim the challenge first, so it can be used only once even by parallel requests.
  const ch = db.get('UPDATE face_challenges SET used_at=? WHERE id=? AND user_id=? AND used_at IS NULL RETURNING *', nowIso(), String(req.body.challenge_id ?? ''), req.ctx.user.id);
  if (!ch) throw bad('This check has expired or was already used. Start again.');
  if (ch.expires_at < nowIso()) throw bad('This check took too long. Start again.');
  const steps = JSON.parse(ch.steps); const frames = Array.isArray(req.body.frames) ? req.body.frames.slice(0, steps.length + 1) : [];
  const measured = [];
  for (const [i, f] of frames.entries()) measured.push({ step: String(f.step ?? ''), result: await analyse(image(f.image, `Picture ${i + 1}`)) });
  const v = await checkVerification(steps, measured, store.templatesOf(r.id), s);
  const id = store.log(req.ctx, { facility_id: r.facility_id, resident_id: r.id, action: 'verify', status: v.ok ? 'verified' : 'rejected', reason: v.ok ? null : v.reason, similarity: v.similarity, liveness: v.liveness, antispoof: v.antispoof, challenge_id: ch.id });
  if (!v.ok) {
    db.insert('rate_limits', { key: `face-fail:${r.id}`, at: clock.now().getTime() });
    const count = failures(r.id);
    if (count === s.face_lock_after) tellStaff(req.ctx, r.facility_id, 'attendance', 'approve', 1, 'face_failures', { name: r.name, room: r.room ?? '', count }, '/attendance/faces');
    return res.status(422).json({ verified: false, error: v.reason, problem: v.problem ?? null, similarity: v.similarity == null ? null : Math.round(v.similarity * 100) / 100, attempts_left: Math.max(0, s.face_lock_after - count) });
  }
  return res.json({ verified: true, verification_id: id, similarity: Math.round(v.similarity * 100) / 100, message: 'Face verified' });
})().catch(next));

/**
 * Takes a verification for check-in: it must be this resident's, successful, unused and less than three minutes old.
 * Returns the face log id, or throws. Call inside the check-in transaction.
 */
export function useVerification(ctx, residentId, verificationId, rollCallId) {
  const since = new Date(clock.now().getTime() - 3 * 6e4).toISOString();
  const row = db.get("UPDATE face_logs SET used_at=?, roll_call_id=? WHERE id=? AND resident_id=? AND user_id=? AND action='verify' AND status='verified' AND used_at IS NULL AND at>? RETURNING id",
    nowIso(), rollCallId, Number(verificationId) || 0, residentId, ctx.user.id, since);
  if (!row) throw bad('Check your face first, then check in within three minutes.');
  return row.id;
}
