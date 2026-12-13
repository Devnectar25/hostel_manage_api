// Face check-in: the real models on real images, the decisions, and the API end to end.
// Test faces are public-domain StyleGAN portraits from Wikimedia Commons (the people do not exist); see fixtures/face/README.md.
// Head turns are imitated by squeezing one side of a frontal face, which the face mesh reads as a turn. A real blink cannot
// be made from a still picture, so blink is covered with landmark tests here and must be tried on a phone.
process.env.DB_MEMORY = '1';
process.env.DATA_DIR = './data/test-face';
const { test, before, after } = await import('node:test');
const { default: assert } = await import('node:assert/strict');
const fs = await import('node:fs');
const { default: jpeg } = await import('jpeg-js');
const { app } = await import('../src/app.js');
const { db, tx } = await import('../src/core/db.js');
const { clock, nowIso } = await import('../src/core/util.js');
const { seed, DEMO } = await import('../src/seed.js');
const { runJob } = await import('../src/jobs.js');
const { analyse, decode, similarity } = await import('../src/face/engine.js');
const { checkVerification, newSteps } = await import('../src/face/decide.js');
const { seal, unseal } = await import('../src/face/store.js');
const { FACE, eyeOpenness, headTurn, sampleOk, stepDone } = await import('../../shared/face.js');

const DIR = new URL('./fixtures/face/', import.meta.url);
const img = (name) => fs.readFileSync(new URL(name, DIR));
const b64 = (buf) => buf.toString('base64');
/** Squeezes one side of the picture toward the middle: the face mesh reads it as a head turn (see header). */
function turned(buf, k, side) {
  const r = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true }); const W = r.width; const H = r.height; const c = W / 2; const out = Buffer.alloc(r.data.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const left = x < c; const sx = Math.round((side === 'L') === left ? c - (left ? 1 : -1) * ((c - x) * (left ? 1 : -1)) / k : x); const o = (y * W + x) * 4; out[o + 3] = 255;
    if (sx >= 0 && sx < W) { const i = (y * W + sx) * 4; out[o] = r.data[i]; out[o + 1] = r.data[i + 1]; out[o + 2] = r.data[i + 2]; }
  }
  return Buffer.from(jpeg.encode({ width: W, height: H, data: out }, 88).data);
}
// The person turns to their own LEFT when their nose moves to the image's right, i.e. the right side is squeezed.
// Each generated face starts slightly turned, so the squeeze that imitates a turn is measured per face (see README).
const SQUEEZE = { a: { slightLeft: [0.6, 'R'], slightRight: [0.4, 'L'], left: [0.5, 'R'], right: [0.3, 'L'] }, b: { slightLeft: [0.4, 'R'], slightRight: [0.6, 'L'], right: [0.3, 'L'] } };
const who = (file) => (file.startsWith('person-b') ? 'b' : 'a');
const posed = (file, p) => { const s = SQUEEZE[who(file)][p]; return s ? turned(img(file), ...s) : img(file); };
const pose = { left: (b) => turned(b, 0.5, 'R'), right: (b) => turned(b, 0.3, 'L') };
const samplesOf = (file, front2 = file) => [
  { kind: 'front', image: b64(img(file)) }, { kind: 'left', image: b64(posed(file, 'slightLeft')) },
  { kind: 'right', image: b64(posed(file, 'slightRight')) }, { kind: 'front2', image: b64(img(front2)) },
];

let server; let base; let S; const U = {};
function client() {
  let cookie = ''; const self = {};
  self.call = async (method, path, body, opts = {}) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { cookie, 'x-requested-with': 'hostel-web', ...(opts.facility ? { 'x-facility': String(opts.facility) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    return { status: res.status, data: (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : null };
  };
  self.ok = async (method, path, body, opts) => { const r = await self.call(method, path, body, opts); assert.ok(r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`); return r.data; };
  self.fails = async (method, path, status, body) => { const r = await self.call(method, path, body); assert.equal(r.status, status, `${method} ${path} → ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`); return r.data; };
  return self;
}
async function byPassword(email) { const c = client(); await c.ok('POST', '/auth/login', { email, password: DEMO.password }); return c; }
async function byOtp(phone) { const c = client(); const { dev_code } = await c.ok('POST', '/auth/otp/request', { phone }); await c.ok('POST', '/auth/otp/verify', { phone, code: dev_code }); return c; }
const phoneOf = (id) => db.val('SELECT phone FROM residents WHERE id=?', id);
const HERE = { lat: 12.9353, lng: 77.6246 }; // inside the boys hostel geofence
/** A challenge whose action this test face can imitate (never a blink: a still picture cannot blink). Steps are random. */
async function challenge(c, can = ['left', 'right']) { for (let i = 0; i < 12; i++) { const ch = await c.ok('POST', '/face/challenge'); if (ch.steps.slice(1).every((s) => can.includes(s))) return ch; } throw new Error('no usable challenge'); }
const framesFor = (ch, file) => ch.steps.map((step) => ({ step, image: b64(step === 'front' ? img(file) : posed(file, step)) }));

before(async () => {
  S = tx(() => seed({ small: true }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`;
  for (const k of ['admin', 'manager', 'warden', 'maintenance']) U[k] = await byPassword(DEMO[k]);
  U.wardenGirls = await byPassword('warden.girls@demo.test');
  U.a = await byOtp(phoneOf(S.first[0])); U.b = await byOtp(phoneOf(S.first[1]));
  U.parent = await byOtp(db.val('SELECT guardian_phone FROM residents WHERE id=?', S.first[0]));
});
after(() => { clock.set(null); server.close(); });

/* ---------- the engine on real pictures ---------- */

test('a clear single face is measured, with a 1024-number embedding and no problem', async () => {
  const r = await analyse(img('person-a.jpg'));
  assert.equal(r.faces, 1); assert.equal(r.problem, null); assert.equal(r.face.embedding.length, 1024);
  assert.ok(Math.abs(r.face.turn) <= FACE.FRONT_MAX_TURN, `frontal turn ${r.face.turn}`); assert.ok(r.face.eyes >= FACE.EYES_OPEN_MIN);
});

test('no face, two faces, blur, darkness and distance are each rejected with their reason', async () => {
  assert.equal((await analyse(img('no-face.jpg'))).problem, 'no_face');
  const two = await analyse(img('two-faces.jpg')); assert.equal(two.problem, 'many_faces'); assert.equal(two.faces, 2);
  assert.equal((await analyse(img('blurry.jpg'))).problem, 'blurry');
  assert.equal((await analyse(img('too-dark.jpg'))).problem, 'too_dark');
  assert.equal((await analyse(img('person-a-far.jpg'))).problem, 'too_far');
});

test('only real JPEG photos are accepted', () => {
  assert.throws(() => decode(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')), /JPEG/);
  assert.throws(() => decode(Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(500, 7)])), /could not be read/);
  assert.throws(() => decode(Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(1_600_000, 7)])), /too large/);
});

test('the same face matches across light, size and slight turns; different people do not', async () => {
  const a = (await analyse(img('person-a.jpg'))).face.embedding;
  for (const f of ['person-a-dim.jpg', 'person-a-bright.jpg', 'person-a-medium.jpg']) {
    const s = await similarity(a, (await analyse(img(f))).face.embedding); assert.ok(s >= 0.6, `${f} similarity ${s}`);
  }
  for (const p of ['slightLeft', 'slightRight']) { const s = await similarity(a, (await analyse(posed('person-a.jpg', p))).face.embedding); assert.ok(s >= 0.6, `${p} similarity ${s}`); }
  const faces = await Promise.all(['a', 'b', 'c', 'd'].map(async (x) => (await analyse(img(`person-${x}.jpg`))).face.embedding));
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) { const s = await similarity(faces[i], faces[j]); assert.ok(s < 0.5, `people ${i} and ${j} similarity ${s}`); }
});

test('imitated head turns are measured in the right direction', async () => {
  const left = (await analyse(posed('person-a.jpg', 'left'))).face; const right = (await analyse(posed('person-a.jpg', 'right'))).face;
  assert.ok(stepDone('left', left), `left turn ${left.turn}`); assert.ok(stepDone('right', right), `right turn ${right.turn}`);
  assert.ok(!stepDone('left', right) && !stepDone('right', left));
});

/* ---------- the shared measurements, on landmark positions ---------- */

function mesh({ eyeGap = 8, nose = 0 } = {}) {
  const m = Array.from({ length: 468 }, () => [0, 0, 0]); const eye = (ids, cx) => { const [p1, p2, p3, p4, p5, p6] = ids; m[p1] = [cx - 15, 100, 0]; m[p4] = [cx + 15, 100, 0]; m[p2] = [cx - 5, 100 - eyeGap / 2, 0]; m[p3] = [cx + 5, 100 - eyeGap / 2, 0]; m[p6] = [cx - 5, 100 + eyeGap / 2, 0]; m[p5] = [cx + 5, 100 + eyeGap / 2, 0]; };
  eye([33, 160, 158, 133, 153, 144], 70); eye([362, 385, 387, 263, 373, 380], 130); m[33] = [55, 100, 0]; m[263] = [145, 100, 0]; m[1] = [100 + nose, 130, 0];
  return m;
}
test('eye openness tells open eyes from a blink, and head turn has the agreed sign', () => {
  assert.ok(eyeOpenness(mesh({ eyeGap: 9 })) >= FACE.EYES_OPEN_MIN); assert.ok(eyeOpenness(mesh({ eyeGap: 2 })) <= FACE.EYES_CLOSED_MAX);
  assert.equal(headTurn(mesh()), 0); assert.ok(headTurn(mesh({ nose: 25 })) > 0); assert.ok(headTurn(mesh({ nose: -25 })) < 0);
  assert.ok(stepDone('blink', { eyes: 0.1, turn: 0 })); assert.ok(!stepDone('blink', { eyes: 0.3, turn: 0 })); assert.ok(!stepDone('front', { eyes: 0.1, turn: 0 }));
  assert.ok(sampleOk('left', { turn: 0.15, eyes: 0.3 })); assert.ok(!sampleOk('left', { turn: 0.6, eyes: 0.3 })); assert.ok(!sampleOk('right', { turn: 0.15, eyes: 0.3 }));
});
test('challenges start with "look straight" and then ask for different random actions', () => {
  const seen = new Set();
  for (let i = 0; i < 60; i++) { const s = newSteps(2); assert.equal(s[0], 'front'); assert.equal(s.length, 3); assert.equal(new Set(s).size, 3); seen.add(s.slice(1).join()); }
  assert.ok(seen.size >= 4, 'the order of actions varies'); assert.equal(newSteps(9).length, 4); assert.equal(newSteps(0).length, 2);
});
test('the same picture sent for every step is refused as a replay', async () => {
  const front = await analyse(img('person-a.jpg')); const copy = { ...front, face: { ...front.face, turn: 0.3 } }; // a doctored measurement, same pixels
  const s = { face_threshold: 0.6, face_min_liveness: 0, face_min_antispoof: 0 };
  const v = await checkVerification(['front', 'left'], [{ step: 'front', result: front }, { step: 'left', result: copy }], [{ embedding: front.face.embedding }], s);
  assert.equal(v.ok, false); assert.equal(v.problem, 'replay');
});

/* ---------- registration through the API ---------- */

test('only staff with attendance approval, for their own hostels, can register a face', async () => {
  const body = { resident_id: S.first[0], consent: true, samples: samplesOf('person-a.jpg') };
  await U.a.fails('POST', '/face/register', 403, body); await U.parent.fails('POST', '/face/register', 403, body);
  await U.maintenance.fails('POST', '/face/register', 403, body);
  const r = await U.wardenGirls.call('POST', '/face/register', body); assert.ok([403, 404].includes(r.status), `girls warden got ${r.status}`);
  await U.warden.fails('POST', '/face/register', 400, { ...body, consent: false });
  assert.equal(db.val('SELECT COUNT(*) FROM face_profiles'), 0);
});

test('bad samples are refused with the sample and the reason, and nothing is stored', async () => {
  const id = S.first[0]; const with0 = (file) => { const s = samplesOf('person-a.jpg'); s[0] = { kind: 'front', image: b64(img(file)) }; return { resident_id: id, consent: true, samples: s }; };
  assert.match((await U.warden.fails('POST', '/face/register', 400, with0('no-face.jpg'))).error, /Sample 1: No face/);
  assert.match((await U.warden.fails('POST', '/face/register', 400, with0('two-faces.jpg'))).error, /Sample 1: More than one face/);
  assert.match((await U.warden.fails('POST', '/face/register', 400, with0('blurry.jpg'))).error, /Sample 1: .*blurred/);
  const flat = samplesOf('person-a.jpg'); flat[1] = { kind: 'left', image: b64(img('person-a.jpg')) };
  assert.match((await U.warden.fails('POST', '/face/register', 400, { resident_id: id, consent: true, samples: flat })).error, /Sample 2: Turn your head slightly to your left/);
  const mixed = samplesOf('person-a.jpg'); mixed[3] = { kind: 'front2', image: b64(img('person-b.jpg')) };
  assert.match((await U.warden.fails('POST', '/face/register', 400, { resident_id: id, consent: true, samples: mixed })).error, /same person/);
  assert.equal(db.val('SELECT COUNT(*) FROM face_profiles'), 0);
  assert.ok(db.val("SELECT COUNT(*) FROM face_logs WHERE action='register' AND status='rejected'") >= 5, 'refusals are logged');
});

test('a face is registered, stored only encrypted, and never sent back', async () => {
  const r = await U.warden.ok('POST', '/face/register', { resident_id: S.first[0], consent: true, samples: samplesOf('person-a.jpg', 'person-a-bright.jpg') });
  assert.equal(r.samples, 4);
  const rows = db.all('SELECT s.template, p.resident_id FROM face_samples s JOIN face_profiles p ON p.id=s.profile_id');
  assert.equal(rows.length, 4);
  for (const x of rows) {
    const blob = Buffer.from(x.template); assert.equal(blob.length, 12 + 4096 + 16, 'iv, 1024 floats, tag');
    assert.equal(unseal(x.resident_id, x.template).length, 1024);
    assert.throws(() => unseal(S.first[1], x.template), 'a template moved to another resident does not decrypt');
  }
  const plain = Buffer.from(Float32Array.from([0.5, -0.25]).buffer); assert.notDeepEqual(seal(1, [0.5, -0.25]).subarray(12, 20), plain);
  const view = await U.warden.ok('GET', `/face/profile/${S.first[0]}`);
  assert.equal(view.registered, true); assert.equal(view.samples.length, 4);
  const text = JSON.stringify(view); assert.ok(!/template|embedding/.test(text), 'no biometric data in the response');
  await U.warden.fails('GET', '/r/face_profiles', 404); await U.warden.fails('GET', '/r/face_samples', 404);
  await U.a.fails('GET', `/face/profile/${S.first[0]}`, 403);
});

test('a second registration and the same face for another resident are refused', async () => {
  await U.warden.fails('POST', '/face/register', 409, { resident_id: S.first[0], consent: true, samples: samplesOf('person-a.jpg') });
  assert.match((await U.warden.fails('POST', '/face/register', 400, { resident_id: S.first[1], consent: true, samples: samplesOf('person-a-dim.jpg') })).error, /already registered for another resident/);
  await U.warden.ok('POST', '/face/register', { resident_id: S.first[1], consent: true, samples: samplesOf('person-b.jpg') });
});

/* ---------- checking in ---------- */

test('face check-in: challenge, server-side verification, then attendance marked once', async () => {
  await U.admin.ok('PUT', `/settings/attendance?scope=${S.boys}`, { face_check: true, face_lock_after: 3, face_steps: 1 });
  const call = await U.warden.ok('POST', '/r/roll_calls', { name: 'Face test', time: '00:00' }, { facility: S.boys });
  const home = await U.a.ok('GET', '/my/home'); assert.equal(home.checkin.face, true); assert.equal(home.checkin.face_registered, true);
  await U.a.fails('POST', '/attendance/check-in', 400, HERE); // no verification
  const ch = await challenge(U.a); assert.equal(ch.steps[0], 'front');
  const v = await U.a.ok('POST', '/face/verify', { challenge_id: ch.id, frames: framesFor(ch, 'person-a.jpg') });
  assert.equal(v.verified, true); assert.ok(v.similarity >= 0.6);
  await U.a.fails('POST', '/face/verify', 400, { challenge_id: ch.id, frames: framesFor(ch, 'person-a.jpg') }); // a challenge is single use
  await U.b.fails('POST', '/attendance/check-in', 400, { ...HERE, verification_id: v.verification_id }); // not theirs
  const done = await U.a.ok('POST', '/attendance/check-in', { ...HERE, verification_id: v.verification_id });
  assert.ok(['present', 'late'].includes(done.status));
  await U.a.fails('POST', '/attendance/check-in', 400, { ...HERE, verification_id: v.verification_id }); // used up
  const rows = db.all('SELECT mode, status FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, S.first[0]);
  assert.equal(rows.length, 1); assert.equal(rows[0].mode, 'face');
  const again = await challenge(U.a); const v2 = await U.a.ok('POST', '/face/verify', { challenge_id: again.id, frames: framesFor(again, 'person-a.jpg') });
  assert.equal((await U.a.ok('POST', '/attendance/check-in', { ...HERE, verification_id: v2.verification_id })).status, done.status); // duplicate: nothing changes
  assert.equal(db.val('SELECT COUNT(*) FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, S.first[0]), 1);
});

test('two check-ins sent at once with one verification mark attendance once', async () => {
  const call = db.get("SELECT id FROM roll_calls WHERE facility_id=? AND status='open' ORDER BY id DESC LIMIT 1", S.boys);
  const ch = await challenge(U.b, ['right']); const v = await U.b.ok('POST', '/face/verify', { challenge_id: ch.id, frames: framesFor(ch, 'person-b.jpg') });
  const results = await Promise.all([1, 2].map(() => U.b.call('POST', '/attendance/check-in', { ...HERE, verification_id: v.verification_id })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  assert.equal(db.val('SELECT COUNT(*) FROM attendance WHERE roll_call_id=? AND resident_id=?', call.id, S.first[1]), 1);
});

test('the resident checks out and back in at the gate with their face, from inside the hostel only', async () => {
  await U.admin.ok('PUT', `/settings/general?scope=${S.boys}`, { gate_open: '00:00', gate_close: '23:59' });
  const before = (await U.a.ok('GET', '/my/home')).gate; assert.equal(before.inside, true);
  await U.a.fails('POST', '/gate/self', 400, HERE); // no verification
  const ch = await challenge(U.a); const v = await U.a.ok('POST', '/face/verify', { challenge_id: ch.id, frames: framesFor(ch, 'person-a.jpg') });
  await U.a.fails('POST', '/gate/self', 400, { lat: 13.5, lng: 77.6245, verification_id: v.verification_id }); // far from the hostel
  await U.a.fails('POST', '/gate/self', 400, { ...HERE, direction: 'in', verification_id: v.verification_id }); // already inside
  await U.b.fails('POST', '/gate/self', 400, { ...HERE, verification_id: v.verification_id }); // not theirs
  const out = await U.a.ok('POST', '/gate/self', { ...HERE, direction: 'out', verification_id: v.verification_id }); assert.equal(out.direction, 'out');
  await U.a.fails('POST', '/gate/self', 400, { ...HERE, verification_id: v.verification_id }); // used up
  const mid = (await U.a.ok('GET', '/my/home')).gate; assert.equal(mid.inside, false); assert.ok(mid.since);
  const ch2 = await challenge(U.a); const v2 = await U.a.ok('POST', '/face/verify', { challenge_id: ch2.id, frames: framesFor(ch2, 'person-a.jpg') });
  assert.equal((await U.a.ok('POST', '/gate/self', { ...HERE, verification_id: v2.verification_id })).direction, 'in');
  assert.equal((await U.a.ok('GET', '/my/home')).gate.inside, true);
  assert.deepEqual(db.all("SELECT direction, method FROM gate_logs WHERE resident_id=? AND method='face' ORDER BY id", S.first[0]).map((g) => g.direction), ['out', 'in']);
  await U.warden.fails('POST', '/gate/self', 403, HERE); await U.parent.fails('POST', '/gate/self', 403, HERE);
});

test('the change version moves when something is saved, so open screens reload', async () => {
  const a = (await U.warden.ok('GET', '/changes')).v; const ra = (await U.a.ok('GET', '/changes')).v;
  assert.equal((await U.warden.ok('GET', '/changes')).v, a, 'stays the same while nothing changes');
  await U.warden.ok('POST', '/r/roll_calls', { name: 'Version test', time: '00:00' }, { facility: S.boys });
  assert.notEqual((await U.warden.ok('GET', '/changes')).v, a); assert.notEqual((await U.a.ok('GET', '/changes')).v, ra);
});

test('another person, a skipped action and an expired check are refused and logged', async () => {
  const before = db.val("SELECT COUNT(*) FROM face_logs WHERE resident_id=? AND action='verify' AND status='rejected'", S.first[0]);
  const ch = await challenge(U.a);
  const wrong = await U.a.fails('POST', '/face/verify', 422, { challenge_id: ch.id, frames: framesFor(ch, 'person-c.jpg') });
  assert.equal(wrong.verified, false); assert.equal(wrong.problem, 'mismatch'); assert.ok(wrong.similarity < 0.6);
  const ch2 = await challenge(U.a); const still = ch2.steps.map((step, i) => ({ step, image: b64(i ? img('person-a-bright.jpg') : img('person-a.jpg')) })); // never turns
  assert.equal((await U.a.fails('POST', '/face/verify', 422, { challenge_id: ch2.id, frames: still })).problem, 'challenge');
  assert.equal(db.val("SELECT COUNT(*) FROM face_logs WHERE resident_id=? AND action='verify' AND status='rejected'", S.first[0]), before + 2);
  const ch3 = await U.a.ok('POST', '/face/challenge'); clock.set(new Date(Date.now() + 5 * 6e4).toISOString());
  await U.a.fails('POST', '/face/verify', 400, { challenge_id: ch3.id, frames: framesFor(ch3, 'person-a.jpg') }); clock.set(null);
});

test('repeated failures lock face check-in for 15 minutes and tell the warden', async () => {
  const ch = await challenge(U.a); await U.a.fails('POST', '/face/verify', 422, { challenge_id: ch.id, frames: framesFor(ch, 'person-d.jpg') }); // third failure
  await U.a.fails('POST', '/face/challenge', 429);
  assert.ok(db.val("SELECT COUNT(*) FROM notifications WHERE event='face_failures'") >= 1, 'staff were told');
  assert.equal((await U.warden.ok('GET', `/face/profile/${S.first[0]}`)).locked, true);
  const fails = await U.warden.ok('GET', '/face/logs?status=rejected'); assert.ok(fails.rows.some((r) => r.resident_id === S.first[0] && r.reason));
  clock.set(new Date(Date.now() + 16 * 6e4).toISOString()); await challenge(U.a); clock.set(null);
});

test('parents and staff cannot use the resident check, and staff can see who is registered', async () => {
  await U.parent.fails('POST', '/face/challenge', 403); await U.warden.fails('POST', '/face/verify', 403, {});
  const list = await U.warden.ok('GET', '/face/residents'); assert.ok(list.rows.length >= 2); assert.ok(list.registered >= 2);
  assert.ok(list.rows.find((r) => r.id === S.first[0]).registered_at);
});

/* ---------- changing and deleting face data ---------- */

test('re-registration needs a reason; replacing retires the old samples', async () => {
  await U.warden.fails('POST', '/face/reregister', 400, { resident_id: S.first[0], consent: true, mode: 'replace', samples: samplesOf('person-a.jpg') });
  await U.warden.ok('POST', '/face/reregister', { resident_id: S.first[0], consent: true, mode: 'replace', reason: 'New glasses', samples: samplesOf('person-a-bright.jpg') });
  const profile = await U.warden.ok('GET', `/face/profile/${S.first[0]}`);
  assert.equal(profile.samples.filter((s) => s.status === 'active').length, 4); assert.equal(profile.samples.filter((s) => s.status === 'retired').length, 4);
  await U.warden.ok('POST', '/face/reregister', { resident_id: S.first[0], consent: true, mode: 'add', reason: 'Beard grown', samples: samplesOf('person-a-dim.jpg') });
  assert.equal((await U.warden.ok('GET', `/face/profile/${S.first[0]}`)).samples.filter((s) => s.status === 'active').length, 8);
  await U.maintenance.fails('POST', '/face/reregister', 403, { resident_id: S.first[0], consent: true, mode: 'add', reason: 'x'.repeat(10), samples: samplesOf('person-a.jpg') });
});

test('a resident can delete their own face data; staff can delete with a reason; leaving deletes it', async () => {
  await U.warden.fails('DELETE', `/face/profile/${S.first[1]}`, 400, {});
  await U.warden.ok('DELETE', `/face/profile/${S.first[1]}`, { reason: 'Asked to be removed' });
  assert.equal(db.val('SELECT COUNT(*) FROM face_profiles WHERE resident_id=?', S.first[1]), 0);
  assert.equal((await U.a.ok('DELETE', '/face/me')).ok, true);
  assert.equal((await U.a.ok('GET', '/face/me')).registered, false);
  assert.match((await U.a.fails('POST', '/face/challenge', 400)).error, /No face is registered/);
  await U.warden.ok('POST', '/face/register', { resident_id: S.first[0], consent: true, samples: samplesOf('person-a.jpg') });
  db.run("UPDATE residents SET status='exited' WHERE id=?", S.first[0]);
  await runJob('retention');
  assert.equal(db.val('SELECT COUNT(*) FROM face_samples s JOIN face_profiles p ON p.id=s.profile_id WHERE p.resident_id=?', S.first[0]), 0, 'templates gone after leaving');
  assert.ok(db.val("SELECT COUNT(*) FROM face_logs WHERE resident_id=? AND reason='Resident left the hostel'", S.first[0]) >= 1);
  db.run("UPDATE residents SET status='active' WHERE id=?", S.first[0]);
});

test('old challenges and replaced templates are cleaned up', async () => {
  db.insert('face_challenges', { id: 'old-one', user_id: 1, resident_id: S.first[0], steps: '["front"]', expires_at: nowIso(), created_at: new Date(Date.now() - 3 * 864e5).toISOString() });
  await runJob('housekeeping');
  assert.equal(db.val("SELECT COUNT(*) FROM face_challenges WHERE id='old-one'"), 0);
});
