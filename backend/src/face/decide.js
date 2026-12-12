// The decisions, separate from HTTP so they can be tested on their own. Every input here was measured on the server.
import { SAMPLES, STEPS, sampleOk, stepDone } from '../../../shared/face.js';
import { PROBLEMS, similarity, thumbDifference } from './engine.js';

/** Frames of one check that look the same as each other: a replayed or repeated picture. */
const SAME_PICTURE = 1.0;
/** Two pictures of the same person at different angles stay above this; different people stay far below. */
const SAME_PERSON = 0.5;

const mean = (xs) => { const v = xs.filter((x) => typeof x === 'number'); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const reject = (reason, extra = {}) => ({ ok: false, reason, ...extra });

/**
 * Registration samples: one face each, good quality, at the asked angle, all the same person, and not a face that is
 * already registered for another resident. `items` is [{ kind, result }] with `result` from engine.analyse.
 */
export async function checkRegistration(items, others, threshold) {
  if (items.length !== SAMPLES.length || items.some((x, i) => x.kind !== SAMPLES[i].kind)) return reject('Take all four samples in order');
  for (const [i, { kind, result }] of items.entries()) {
    if (result.problem) return reject(`Sample ${i + 1}: ${PROBLEMS[result.problem]}`, { problem: result.problem });
    if (!sampleOk(kind, result.face)) return reject(`Sample ${i + 1}: ${SAMPLES[i].text}`, { problem: 'angle' });
  }
  const front = items[0].result.face.embedding;
  for (const [i, { result }] of items.entries()) {
    if (i && (await similarity(front, result.face.embedding)) < SAME_PERSON) return reject('The samples do not look like the same person. Start again with only the resident in view.', { problem: 'mixed' });
  }
  for (const o of others) {
    for (const { result } of items) {
      if ((await similarity(result.face.embedding, o.embedding)) >= threshold) return reject('This face is already registered for another resident.', { problem: 'duplicate', otherResidentId: o.residentId });
    }
  }
  return { ok: true, samples: items.map(({ kind, result }) => ({ kind, embedding: result.face.embedding })) };
}

/**
 * One check-in attempt: the frames must answer the server's challenge in order, show one live face doing each step,
 * be the same person throughout, be different pictures, and the front frame must match the resident's templates.
 * `frames` is [{ step, result }]; `templates` is [{ embedding }]; `s` is the attendance settings.
 */
export async function checkVerification(steps, frames, templates, s) {
  const scores = {};
  if (!templates.length) return reject('No face is registered for you yet. Ask the warden to register it.', scores);
  if (frames.length !== steps.length || frames.some((f, i) => f.step !== steps[i])) return reject('The check was not completed. Start again.', scores);
  for (const { result } of frames) if (result.problem) return reject(PROBLEMS[result.problem], { problem: result.problem, ...scores });
  const front = frames[0].result.face;
  if (!stepDone('front', front)) return reject('Look straight at the camera with your eyes open.', { problem: 'challenge', ...scores });
  // Identity first, from the straight-on frame: a stranger is told the face did not match, whatever else they did.
  scores.similarity = Math.max(...(await Promise.all(templates.map((t) => similarity(front.embedding, t.embedding)))));
  scores.liveness = mean(frames.map((f) => f.result.face.live));
  scores.antispoof = mean(frames.map((f) => f.result.face.real));
  if (scores.similarity < s.face_threshold) return reject('Your face did not match. Try again, or ask the warden to mark you.', { problem: 'mismatch', ...scores });
  for (const { step, result } of frames.slice(1)) {
    if (!stepDone(step, result.face)) return reject(`${STEPS[step]} was not seen. Try again.`, { problem: 'challenge', ...scores });
  }
  for (let i = 1; i < frames.length; i++) {
    if ((await similarity(front.embedding, frames[i].result.face.embedding)) < SAME_PERSON) return reject('The face changed during the check. Try again on your own.', { problem: 'mixed', ...scores });
  }
  for (let i = 0; i < frames.length; i++) for (let j = i + 1; j < frames.length; j++) {
    if (thumbDifference(frames[i].result.thumb, frames[j].result.thumb) < SAME_PICTURE) return reject('The same picture was sent more than once. Try again with the live camera.', { problem: 'replay', ...scores });
  }
  if (scores.liveness != null && scores.liveness < s.face_min_liveness) return reject('This did not look like a live face. Try again in good light, facing the camera.', { problem: 'liveness', ...scores });
  if (scores.antispoof != null && scores.antispoof < s.face_min_antispoof) return reject('This looked like a photo or a screen. Try again with your own face.', { problem: 'spoof', ...scores });
  return { ok: true, ...scores };
}

/** A random challenge: always "look straight" first, then `count` different actions in random order. */
export function newSteps(count, random = Math.random) {
  const pool = ['left', 'right', 'blink'];
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  return ['front', ...pool.slice(0, Math.max(1, Math.min(3, count)))];
}
