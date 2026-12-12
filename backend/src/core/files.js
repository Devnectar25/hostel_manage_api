import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { db } from './db.js';
import { can } from './context.js';
import { bad, forbidden, notFound, nowIso } from './util.js';

const key = crypto.scryptSync(config.secret, 'hostel-files', 32);
const dir = path.join(config.dataDir, 'files');
const SIGNATURES = { 'image/jpeg': 'ffd8ff', 'image/png': '89504e47', 'image/webp': '52494646', 'application/pdf': '25504446' };
const isVideo = (b, mime) => (mime === 'video/mp4' && b.subarray(4, 8).toString() === 'ftyp') || (mime === 'video/webm' && b.subarray(0, 4).toString('hex') === '1a45dfa3');

/** Stores a file encrypted at rest (AES-256-GCM). The type is checked from its content, not its name. */
export function saveFile(ctx, buffer, name, mime, sensitive) {
  if (!buffer?.length) throw bad('The file is empty');
  const sig = SIGNATURES[mime];
  if (!(sig ? buffer.subarray(0, 8).toString('hex').startsWith(sig) : isVideo(buffer, mime))) throw bad('Only JPG, PNG, WebP, PDF, MP4 and WebM files are allowed');
  const id = crypto.randomUUID(); const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(buffer), c.final()]);
  fs.writeFileSync(path.join(dir, id), Buffer.concat([iv, c.getAuthTag(), enc]));
  db.insert('files', { id, vendor_id: ctx.vendorId ?? null, name: path.basename(name).slice(0, 150), mime, size: buffer.length, sensitive: sensitive ? 1 : 0, uploaded_by: ctx.user.id, at: nowIso() });
  return { id, name, mime };
}
export function readFile(ctx, id) {
  const meta = db.get('SELECT * FROM files WHERE id=?', id);
  if (!meta || (ctx.portal !== 'platform' && meta.vendor_id !== null && meta.vendor_id !== ctx.vendorId)) throw notFound('File not found');
  if (meta.sensitive && meta.uploaded_by !== ctx.user.id) {
    const owner = db.get('SELECT id, facility_id FROM residents WHERE id_docs LIKE ?', `%${meta.id}%`);
    const guest = !owner && db.get('SELECT facility_id FROM guest_bookings WHERE id_proofs LIKE ?', `%${meta.id}%`);
    const allowed = owner ? ctx.residentIds.includes(owner.id) || (can(ctx, 'residents') && ctx.facilityIds.includes(owner.facility_id)) : guest && can(ctx, 'guesthouse') && ctx.facilityIds.includes(guest.facility_id);
    if (!allowed) throw forbidden('You cannot open this document');
  }
  const file = path.join(dir, meta.id);
  if (!fs.existsSync(file)) throw notFound('File not found');
  const raw = fs.readFileSync(file);
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return { meta, data: Buffer.concat([d.update(raw.subarray(28)), d.final()]) };
}
export function deleteFile(id) {
  if (!db.get('SELECT 1 x FROM files WHERE id=?', id)) return;
  fs.rmSync(path.join(dir, path.basename(id)), { force: true });
  db.run('DELETE FROM files WHERE id=?', id);
}
