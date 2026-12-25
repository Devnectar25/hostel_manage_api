// Connecting and disconnecting the biometric device from the app. The device is read by a separate Windows program
// (device-bridge/), which this starts and stops. It needs a server running on a Windows PC on the hostel's network, so an
// online server only says that it cannot do it. Keys and the device password stay in bridge.env and are never returned.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import express from 'express';
import { config } from './config.js';
import { IN, audit, need } from './core/context.js';
import { db, tx } from './core/db.js';
import { find, scopeWhere } from './core/engine.js';
import { resources } from './core/registry.js';
import { bad, conflict, fieldError, forbidden, nowIso, sha } from './core/util.js';
import * as faces from './face/store.js';

const DIR = process.env.BRIDGE_DIR ? path.resolve(process.env.BRIDGE_DIR) : path.join(config.root, 'device-bridge', 'dist');
const EXE = path.join(DIR, 'bridge.exe'); const ENV = path.join(DIR, 'bridge.env'); const LOG = path.join(DIR, 'bridge.log');
// Present from Connect until Disconnect, so a server that starts again knows to connect again.
const KEEP = path.join(DIR, 'keep-connected');
// Device users whose face must still be deleted from the device, for when it was not connected.
const LATER = path.join(DIR, 'faces-to-remove');
const possible = () => process.platform === 'win32' && !process.env.VERCEL && fs.existsSync(EXE) && fs.existsSync(ENV);
const setting = (text, name) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1].trim() ?? '';

/** Device user ID and resident ID pairs, for example USERS=2:1,4:50:GIRLS. */
const linked = (text) => setting(text, 'USERS').split(',').map((p) => p.trim().split(':')).map(([user, resident, key]) => ({ user: Number(user), resident: Number(resident), key: key ? `API_KEY_${key.trim()}` : 'API_KEY' })).filter((p) => p.user > 0 && p.resident > 0);

/** Changes one setting in bridge.env, all at once so the program never reads half a file. */
function saveSetting(name, value) {
  const text = fs.readFileSync(ENV, 'utf8'); const line = `${name}=${value}`; const old = new RegExp(`^${name}=.*$`, 'm');
  fs.writeFileSync(`${ENV}.new`, old.test(text) ? text.replace(old, () => line) : `${line}\n${text}`); fs.renameSync(`${ENV}.new`, ENV);
}

/** An address on a local network. The device shows its address with zeros in front (192.168.001.020), so those are accepted. */
export function localAddress(value) {
  const p = /^\d{1,3}(\.\d{1,3}){3}$/.test(String(value ?? '').trim()) ? String(value).trim().split('.').map(Number) : [];
  const local = p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168);
  if (!local || p.some((n) => n > 255)) throw fieldError('address', 'Enter the address shown on the device, for example 192.168.1.20');
  return p.join('.');
}

/* ---------- the program ---------- */
let child = null; let stopping = null; let state = 'off'; let problem = null; let events = [];
let taken = false; let retry = null; let tries = 0; // for connecting again after a restart

/** Turns one line printed by bridge.exe into the state or a scan. */
function heard(line) {
  const text = line.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /, '').trim(); if (!text) return;
  fs.appendFile(LOG, `${line.trim()}\n`, () => {});
  if (text.startsWith('Connected to the device')) { state = 'connected'; problem = null; named.clear(); removeNow(); return; }
  if (/^(Cannot reach|Lost) the device/.test(text)) { state = 'unreachable'; enrolled = null; return; }
  if (text.startsWith('Device users: ')) { enrolled = new Map(text.slice(14).split(',').filter(Boolean).map((p) => { const [user, marks] = p.split(':'); return [Number(user), { face: marks.includes('f'), manager: marks.includes('m') }]; })); listed = Date.now(); return; }
  const name = /^Name (\d+): (.+?)\.$/.exec(text); if (name) { named.set(Number(name[1]), name[2]); return; }
  const face = /^Face (\d+): (.+?)\.?$/.exec(text); if (face) { faceSaid(Number(face[1]), face[2]); return; }
  if (text.startsWith('The bridge is already running')) { taken = true; problem = 'The device program is already open in another window on this computer. Close that window, then connect again.'; return; }
  if (text.startsWith('Check bridge.env')) { problem = 'The device settings on this computer are not complete. Ask the person who set up the device.'; return; }
  const m = /^Scan by device user (\d+) at (\d\d:\d\d:\d\d): (.+)$/.exec(text); if (!m) return;
  const [, user, scan, said] = m; let tone = 'good'; let result;
  if (said.startsWith('ignored')) { tone = 'plain'; result = 'Not linked to a resident'; }
  else if (said.startsWith('NOT SENT')) { tone = 'warn'; result = 'Not recorded: scanned while the device was not connected'; }
  else if (said.startsWith('NOT RECORDED')) { tone = 'bad'; result = `Not recorded: ${said.slice(said.indexOf(':') + 1).trim()}`; }
  else if (said.startsWith('the app did not answer')) { tone = 'warn'; result = 'Waiting to be saved'; }
  else { result = said.replace(/^resident \d+ /, '').replace(/\.$/, ''); result = result[0].toUpperCase() + result.slice(1); }
  // A scan that is tried again replaces its earlier line.
  events = [{ id: `${user}-${scan}`, user: Number(user), scan, at: nowIso(), result, tone }, ...events.filter((e) => e.id !== `${user}-${scan}`)].slice(0, 50);
}

/** The program gets no secrets of this server, only what Windows needs. */
const options = () => { const { SystemRoot, windir, PATH, TEMP, TMP } = process.env; return { cwd: DIR, env: { SystemRoot, windir, PATH, TEMP, TMP }, windowsHide: true }; };
function start() {
  // It stops by itself when its input closes, so it never stays behind when this server ends.
  clearTimeout(retry); state = 'connecting'; problem = null; taken = false;
  const p = spawn(EXE, ['app'], { ...options(), stdio: ['pipe', 'pipe', 'ignore'] }); child = p; let rest = '';
  p.stdout.setEncoding('utf8'); p.stdout.on('data', (d) => { const lines = (rest + d).split(/\r?\n/); rest = lines.pop(); if (child === p) lines.forEach(heard); });
  p.stdin.on('error', () => {});
  const ended = (why) => {
    if (child !== p) return; child = null; state = 'off'; enrolled = null; if (busy()) registering = { ...registering, stage: 'failed', message: 'The device was disconnected. Connect it and try again.' }; if (stopping) return;
    // The program of the server that just stopped may need a few seconds to end.
    if (taken && tries > 0) { tries--; problem = null; state = 'connecting'; retry = setTimeout(start, 3000); return; }
    problem ??= why;
  };
  p.on('error', (e) => { console.error('Device program', e.message); ended('Windows did not allow the device program to start.'); });
  p.on('close', () => ended('The device program stopped. Connect again.'));
}
function stop() {
  clearTimeout(retry); tries = 0; const p = child; if (!p) { state = 'off'; return Promise.resolve(); }
  stopping ??= new Promise((done) => {
    const force = setTimeout(() => p.kill(), state === 'connected' ? 6000 : 1500);
    const end = () => { clearTimeout(force); stopping = null; problem = null; done(); }; p.once('close', end); p.once('error', end); p.stdin.end();
  });
  return stopping;
}

/** Called when the server starts: connects again if the device was connected and nobody pressed Disconnect. */
export function resumeDevice() {
  if (!possible() || !fs.existsSync(KEEP)) return;
  console.log('Connecting the attendance device again.'); tries = 10; start();
}

/** What a resident can expect of a device record: ready, offline, not_linked (their scans are ignored), or unknown when this
 * server does not run that device. Without a resident it is about the device only. The key in bridge.env tells which record is this computer's device. */
export function deviceState(device, residentId) {
  if (!possible()) return 'unknown';
  const text = fs.readFileSync(ENV, 'utf8'); const people = linked(text).filter((p) => { const key = setting(text, p.key); return key && sha(key) === device.api_key; });
  if (!people.length) return 'unknown';
  return residentId && !people.some((p) => p.resident === residentId) ? 'not_linked' : state === 'connected' ? 'ready' : 'offline';
}

/** Scans of device users who are not linked to a resident. */
export const unlinkedScans = () => events.filter((e) => e.tone === 'plain').map((e) => ({ user: e.user, at: e.at }));

/* ---------- faces kept on the device ---------- */
// A face is registered at the device and never leaves it. This server keeps who it belongs to (USERS in bridge.env) and the consent.
let enrolled = null; let listed = 0; // what the device last said and when: user → { face, manager }; null while it is not connected
let registering = null; // the newest registration: { resident, user, stage: starting | waiting | done | failed, message, at }
const busy = () => ['starting', 'waiting'].includes(registering?.stage) && Date.now() - registering.at < 120_000;
const say = (line) => { if (child && state === 'connected') child.stdin.write(`${line}\n`); };
const waiting = () => (fs.existsSync(LATER) ? fs.readFileSync(LATER, 'utf8').split(',').map(Number).filter(Boolean) : []);
const setWaiting = (users) => { if (users.length) fs.writeFileSync(LATER, [...new Set(users)].join()); else fs.rmSync(LATER, { force: true }); };
const removeNow = () => { for (const user of waiting()) say(`remove ${user}`); };
const named = new Map(); // user → sent, saved, kept (the device had one) or not saved, since the device connected
/** Gives the device a resident's name, so it greets them by name. Only when staff register them or ask for it. A name the device already has is kept. */
const sendName = (user, r) => { named.set(user, 'sent'); say(`name ${user} ${Buffer.from(r.name.trim()).toString('base64')}`); };
/** The hostel's own face device for scans at the gate and in roll calls. Where there is one, faces are registered and checked there, not with a phone's camera. */
export const faceDevice = (facilityId) => db.get("SELECT id, name FROM devices WHERE facility_id=? AND kind='face' AND purpose='both' AND status='active' AND api_key IS NOT NULL ORDER BY id LIMIT 1", facilityId);
/** The setting in bridge.env that holds this hostel's key: '' for API_KEY, 'GIRLS' for API_KEY_GIRLS. Null when there is none. */
function keyOf(text, facilityId) {
  for (const [, name, key] of text.matchAll(/^API_KEY(?:_(\w+))?=(\S+)\s*$/gm)) if (db.get("SELECT 1 x FROM devices WHERE api_key=? AND facility_id=? AND status='active'", sha(key), facilityId)) return name ?? '';
  return null;
}
const saveLinks = (pairs) => { saveSetting('USERS', pairs.map((p) => [p.user, p.resident, ...(p.key === 'API_KEY' ? [] : [p.key.slice(8)])].join(':')).join()); say('reload'); };

/** Residents linked to a user of this computer's device: resident → { user, face }. `face` is false when the device said it has none. */
export function linkedFaces() {
  if (!possible()) return new Map();
  return new Map(linked(fs.readFileSync(ENV, 'utf8')).map((p) => [p.resident, { user: p.user, face: enrolled ? Boolean(enrolled.get(p.user)?.face) : true }]));
}
/** Stops counting this resident's scans and deletes their face from the device, now or when it connects next.
 * Gives null if they were not linked, or what happens to the face: removed, later, or manager (the device keeps its managers' faces). */
export function forgetFace(residentId) {
  if (!possible()) return null;
  const pairs = linked(fs.readFileSync(ENV, 'utf8')); const mine = pairs.find((p) => p.resident === residentId); if (!mine) return null;
  saveLinks(pairs.filter((p) => p !== mine)); if (enrolled?.get(mine.user)?.manager) return 'manager';
  setWaiting([...waiting(), mine.user]); removeNow(); return state === 'connected' ? 'removed' : 'later';
}
/** Links the resident to the device user and records who agreed to it and when. */
function registered({ resident: r, user, ctx }) {
  const text = fs.readFileSync(ENV, 'utf8'); const name = keyOf(text, r.facility_id); if (name === null) throw bad('This device is not set up for this hostel');
  tx(() => {
    const had = faces.profileOf(r.id); const now = nowIso();
    if (had) db.run('UPDATE face_profiles SET consent_at=?, consent_by=?, updated_at=? WHERE id=?', now, ctx.user.id, now, had.id);
    else db.insert('face_profiles', { vendor_id: r.vendor_id, facility_id: r.facility_id, resident_id: r.id, status: 'device', consent_at: now, consent_by: ctx.user.id, registered_at: now, registered_by: ctx.user.id, updated_at: now });
    faces.log(ctx, { facility_id: r.facility_id, resident_id: r.id, action: 'register', status: 'registered', reason: `At the face device, user ${user}` });
    audit(ctx, 'face register', 'residents', r.id, null, { device_user: user }, r.facility_id);
  });
  saveLinks([...linked(text).filter((p) => p.resident !== r.id && p.user !== user), { user, resident: r.id, key: name ? `API_KEY_${name}` : 'API_KEY' }]);
}
/** What bridge.exe says about a face it was asked to register or remove. */
function faceSaid(user, said) {
  if (said === 'removed' || said.startsWith('not removed, ')) {
    if (said.startsWith('not removed yet')) return; // asked again when the device connects next
    setWaiting(waiting().filter((u) => u !== user));
    if (said !== 'removed') problem = `The face of device user ${user} is still on the device, because they are one of its managers. Delete it in the device's own menu.`;
    return;
  }
  if (!busy()) return;
  if (said.startsWith('waiting')) { registering = { ...registering, user, stage: 'waiting' }; return; }
  if (said !== 'registered') { registering = { ...registering, stage: 'failed', message: `The face was not registered: ${said.replace(/^not registered, /, '')}. Try again.` }; return; }
  try { registered({ ...registering, user }); sendName(user, registering.resident); registering = { ...registering, user, stage: 'done' }; } catch (e) { console.error('Face registration', e.message); registering = { ...registering, stage: 'failed', message: `The face is on the device as user ${user}, but the app could not save it. Try again.` }; }
}

/* ---------- finding the device ---------- */
/** Every address on the networks this computer is on (the 254 around its own), or BRIDGE_SEARCH in the tests. */
function neighbours() {
  if (process.env.BRIDGE_SEARCH) return process.env.BRIDGE_SEARCH.split(',');
  const own = Object.values(os.networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address).filter((a) => { try { return localAddress(a); } catch { return false; } });
  return [...new Set(own.map((a) => a.replace(/\d+$/, '')))].slice(0, 3).flatMap((n) => Array.from({ length: 254 }, (_, i) => `${n}${i + 1}`)).filter((a) => !own.includes(a));
}
const answers = (host, port) => new Promise((done) => {
  const s = net.connect({ host, port }); const end = (ok) => { s.destroy(); done(ok); };
  s.setTimeout(2000, () => end(false)); s.once('connect', () => end(true)); s.once('error', () => end(false));
});
/** Other computers may use the same port, so each one that answers is asked through the device's own SDK. Gives its model, or null. */
const modelAt = (host) => new Promise((done) => { execFile(EXE, ['check', host], { ...options(), timeout: 30_000 }, (e, out) => done(e ? null : /^Device: (.{1,40})$/m.exec(String(out).replace(/\r/g, ''))?.[1] ?? 'Device')); });
let searching = null;
async function search(port) {
  const hosts = neighbours(); let open = [];
  for (let i = 0; i < 2 && !open.length; i++) { const up = await Promise.all(hosts.map((h) => answers(h, port))); open = hosts.filter((_, n) => up[n]); }
  open = open.slice(0, 10); const models = await Promise.all(open.map(modelAt)); return open.map((address, n) => ({ address, model: models[n] })).filter((d) => d.model);
}

/* ---------- requests ---------- */
export const router = express.Router();
/** Only staff of a hostel whose residents are linked may use the device of this computer. */
function open(ctx) {
  need(ctx, 'attendance', 'approve'); if (!possible()) return null;
  const text = fs.readFileSync(ENV, 'utf8'); const people = linked(text);
  if (!db.val(`SELECT COUNT(*) FROM residents WHERE id ${IN} AND facility_id ${IN}`, JSON.stringify(people.map((p) => p.resident)), JSON.stringify(ctx.facilityIds)) && !ctx.facilityIds.some((id) => keyOf(text, id) !== null)) throw forbidden('The device on this computer belongs to another hostel');
  return { text, people };
}
function view(ctx) {
  const d = open(ctx); if (!d) return { available: false };
  const s = scopeWhere(resources.residents, ctx); const rows = db.all(`SELECT t.id, t.name, t.photo, f.name facility FROM residents t JOIN facilities f ON f.id=t.facility_id WHERE ${s.sql} AND t.id ${IN}`, ...s.params, JSON.stringify(d.people.map((p) => p.resident)));
  const person = new Map(d.people.map((p) => [p.user, rows.find((r) => r.id === p.resident)]));
  return {
    available: true, state, problem, address: setting(d.text, 'DEVICE_IP'),
    people: d.people.filter((p) => person.get(p.user)).map((p) => ({ user: p.user, ...person.get(p.user) })),
    // Scans of residents this person may not see are left out.
    events: events.filter((e) => !person.has(e.user) || person.get(e.user)).map((e) => ({ ...e, name: person.get(e.user)?.name ?? null })),
  };
}
const ready = (ctx) => { const d = open(ctx); if (!d) throw bad('Do this on the hostel computer that is on the same network as the device'); return d; };

router.get('/', (req, res) => res.json(view(req.ctx)));
router.post('/connect', async (req, res) => {
  const { text } = ready(req.ctx); const address = localAddress(req.body.address ?? setting(text, 'DEVICE_IP')); const moved = address !== setting(text, 'DEVICE_IP');
  if (child && (moved || stopping)) await stop();
  if (moved) saveSetting('DEVICE_IP', address);
  fs.writeFileSync(KEEP, '');
  if (!child) { start(); tx(() => audit(req.ctx, moved ? 'device connected at a new address' : 'device connected', 'devices')); }
  res.json(view(req.ctx));
});
router.post('/find', async (req, res) => {
  const { text } = ready(req.ctx); if (state === 'connected') throw bad('The device is already connected');
  searching ??= search(Number(setting(text, 'DEVICE_PORT')) || 5005).finally(() => { searching = null; });
  res.json({ found: await searching });
});
/** A resident this person may register at the device of this computer. */
function toRegister(ctx, id) {
  need(ctx, 'attendance', 'approve'); if (!possible()) throw bad('Register faces on the hostel computer that is connected to the device'); const r = find(ctx, resources.residents, Number(id));
  if (!['active', 'notice', 'booked'].includes(r.status)) throw bad('Only current or booked residents can be registered');
  const text = fs.readFileSync(ENV, 'utf8'); if (keyOf(text, r.facility_id) === null) throw bad(`The device is not set up for ${r.facility_id__label ?? 'this hostel'} yet`); return { r, text };
}
/** The registration window: how far it is, and faces on the device that belong to nobody yet. */
router.get('/register/:id', (req, res) => {
  const { r, text } = toRegister(req.ctx, req.params.id); if (!busy() && Date.now() - listed > 10_000) { listed = Date.now(); say('users'); } // someone may have been added in the device's own menu
  const g = registering?.resident.id === r.id ? registering : null; const taken = [...linked(text).map((p) => p.user), ...waiting()];
  res.json({ state, stage: g ? (g.stage === 'done' || g.stage === 'failed' || busy() ? g.stage : 'failed') : null, user: g?.user ?? null, name: g?.stage === 'done' ? named.get(g.user) ?? null : null, message: g?.message ?? null, unlinked: [...(enrolled ?? [])].filter(([user, x]) => x.face && !taken.includes(user)).map(([user]) => user) });
});
router.post('/register', (req, res) => {
  const { r, text } = toRegister(req.ctx, req.body.resident_id); if (req.body.consent !== true) throw fieldError('consent', 'Confirm that the resident agreed to face check-in');
  if (state !== 'connected' || !enrolled) throw bad('The device is not connected. Connect it under Attendance › Connect device, then try again.');
  if (busy()) throw conflict('The device is registering someone now. Try again when it is finished.');
  const pairs = linked(text); const mine = pairs.find((p) => p.resident === r.id); if (mine && enrolled.get(mine.user)?.face) throw conflict('This resident is already registered at the device');
  const user = Number(req.body.user) || 0; const job = { resident: r, ctx: req.ctx, at: Date.now(), message: null };
  if (user) {
    if (!enrolled.get(user)?.face || pairs.some((p) => p.user === user) || waiting().includes(user)) throw fieldError('user', 'Choose a face that is on the device and not linked yet');
    registered({ resident: r, user, ctx: req.ctx }); sendName(user, r); registering = { ...job, user, stage: 'done' };
  } else { registering = { ...job, user: null, stage: 'starting' }; say(`register ${mine?.user ?? 0} ${Math.max(0, ...pairs.map((p) => p.user), ...waiting())}`); }
  res.json({ ok: true });
});
router.post('/register/:id/cancel', (req, res) => { const { r } = toRegister(req.ctx, req.params.id); if (busy() && registering.resident.id === r.id) say('cancel'); res.json({ ok: true }); });
/** Saves the name of someone who is already registered on the device, for faces registered or linked without one. */
router.post('/register/:id/name', async (req, res) => {
  const { r, text } = toRegister(req.ctx, req.params.id); const mine = linked(text).find((p) => p.resident === r.id); if (!mine) throw bad('This resident is not registered at the device');
  if (state !== 'connected') throw bad('The device is not connected. Connect it under Attendance › Connect device, then try again.');
  sendName(mine.user, r); for (let i = 0; i < 60 && named.get(mine.user) === 'sent'; i++) await new Promise((done) => { setTimeout(done, 200); });
  const said = named.get(mine.user); if (!['saved', 'kept'].includes(said)) throw bad('The device did not save the name. Try again, or add it in the device’s own menu.');
  res.json({ message: said === 'saved' ? `${r.name} is now on the device as user ${mine.user}` : `The device already has a name for user ${mine.user}. Change it in the device’s own menu.` });
});
router.post('/disconnect', async (req, res) => {
  ready(req.ctx); const was = state !== 'off'; fs.rmSync(KEEP, { force: true }); await stop(); problem = null; if (was) tx(() => audit(req.ctx, 'device disconnected', 'devices'));
  res.json({ ...view(req.ctx), message: 'Device disconnected' });
});
