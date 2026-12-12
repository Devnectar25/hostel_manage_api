// Face templates at rest. A template is the 1024-number embedding of a face, never the photo. Each one is encrypted
// with AES-256-GCM, and the resident's id is bound in as additional data, so a template copied to another resident's
// row in the database fails to decrypt instead of letting that resident check in as someone else.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { db } from '../core/db.js';
import { nowIso } from '../core/util.js';
import { MODEL_ID } from './engine.js';

// FACE_KEY (64 hex characters) keeps templates under their own key; otherwise one is derived from APP_SECRET.
const KEY = process.env.FACE_KEY && /^[0-9a-f]{64}$/i.test(process.env.FACE_KEY)
  ? Buffer.from(process.env.FACE_KEY, 'hex')
  : crypto.scryptSync(config.secret, 'hostel-face-templates', 32);
const aad = (residentId) => Buffer.from(`face-template:${residentId}`);

export function seal(residentId, embedding) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', KEY, iv); c.setAAD(aad(residentId));
  const plain = Buffer.from(Float32Array.from(embedding).buffer);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]); // iv | ciphertext | tag
}
export function unseal(residentId, blob) {
  const b = Buffer.from(blob.buffer ?? blob, blob.byteOffset ?? 0, blob.byteLength ?? blob.length);
  const iv = b.subarray(0, 12); const tag = b.subarray(b.length - 16); const body = b.subarray(12, b.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv); d.setAAD(aad(residentId)); d.setAuthTag(tag);
  const plain = Buffer.concat([d.update(body), d.final()]);
  return new Float32Array(plain.buffer, plain.byteOffset, plain.byteLength / 4);
}

export const profileOf = (residentId) => db.get('SELECT * FROM face_profiles WHERE resident_id=?', residentId);

/** Active templates of one resident, decrypted for matching. Only the current model's templates are usable. */
export function templatesOf(residentId) {
  const p = profileOf(residentId); if (!p || p.status !== 'registered') return [];
  return db.all("SELECT id, kind, template FROM face_samples WHERE profile_id=? AND status='active' AND model=?", p.id, MODEL_ID).map((s) => ({ id: s.id, kind: s.kind, embedding: unseal(residentId, s.template) }));
}

/** Every other registered resident of the organisation, to stop one person being registered as two residents. */
export function otherTemplates(vendorId, residentId) {
  return db.all("SELECT p.resident_id, s.template FROM face_samples s JOIN face_profiles p ON p.id=s.profile_id WHERE p.vendor_id=? AND p.resident_id<>? AND p.status='registered' AND s.status='active' AND s.model=?", vendorId, residentId, MODEL_ID)
    .map((s) => ({ residentId: s.resident_id, embedding: unseal(s.resident_id, s.template) }));
}

export function addSamples(ctx, profileId, residentId, samples) {
  for (const s of samples) db.insert('face_samples', { profile_id: profileId, kind: s.kind, template: seal(residentId, s.embedding), model: MODEL_ID, status: 'active', created_at: nowIso(), created_by: ctx.user.id });
}
export const retireSamples = (profileId) => db.run("UPDATE face_samples SET status='retired', retired_at=? WHERE profile_id=? AND status='active'", nowIso(), profileId);

/** Removes a resident's face data completely. */
export function deleteProfile(residentId) {
  const p = profileOf(residentId); if (!p) return false;
  db.run('DELETE FROM face_samples WHERE profile_id=?', p.id); db.run('DELETE FROM face_profiles WHERE id=?', p.id);
  return true;
}

/** Every registration, check, failure and deletion, without any biometric data. */
export function log(ctx, row) {
  return db.insert('face_logs', {
    vendor_id: ctx.vendorId ?? null, user_id: ctx.user?.id ?? null, user_name: ctx.user?.name ?? 'System', at: nowIso(),
    similarity: row.similarity == null ? null : Math.round(row.similarity * 1000) / 1000,
    liveness: row.liveness == null ? null : Math.round(row.liveness * 1000) / 1000,
    antispoof: row.antispoof == null ? null : Math.round(row.antispoof * 1000) / 1000,
    ...Object.fromEntries(Object.entries(row).filter(([k]) => !['similarity', 'liveness', 'antispoof'].includes(k))),
  });
}
