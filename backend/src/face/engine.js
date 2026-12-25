// Face analysis on the server. Uses Human (MIT; MediaPipe face detector and mesh, HSE FaceRes embeddings, anti-spoof
// and liveness models) on TensorFlow.js with the WebAssembly backend, so it runs in plain Node with no native add-ons
// and no outside service. Images are decoded and measured in memory and never stored.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import jpeg from 'jpeg-js';
import { FACE, eyeOpenness, headTurn } from '../../../shared/face.js';
import { bad } from '../core/util.js';

const require = createRequire(import.meta.url);
// Every file is named with a fixed path so the deployment bundler (Vercel's file tracing) packs it with the function.
const FILES = {
  'blazeface.json': new URL('../../node_modules/@vladmandic/human/models/blazeface.json', import.meta.url),
  'blazeface.bin': new URL('../../node_modules/@vladmandic/human/models/blazeface.bin', import.meta.url),
  'facemesh.json': new URL('../../node_modules/@vladmandic/human/models/facemesh.json', import.meta.url),
  'facemesh.bin': new URL('../../node_modules/@vladmandic/human/models/facemesh.bin', import.meta.url),
  'iris.json': new URL('../../node_modules/@vladmandic/human/models/iris.json', import.meta.url),
  'iris.bin': new URL('../../node_modules/@vladmandic/human/models/iris.bin', import.meta.url),
  'faceres.json': new URL('../../node_modules/@vladmandic/human/models/faceres.json', import.meta.url),
  'faceres.bin': new URL('../../node_modules/@vladmandic/human/models/faceres.bin', import.meta.url),
  'antispoof.json': new URL('../../node_modules/@vladmandic/human/models/antispoof.json', import.meta.url),
  'antispoof.bin': new URL('../../node_modules/@vladmandic/human/models/antispoof.bin', import.meta.url),
  'liveness.json': new URL('../../node_modules/@vladmandic/human/models/liveness.json', import.meta.url),
  'liveness.bin': new URL('../../node_modules/@vladmandic/human/models/liveness.bin', import.meta.url),
  'tfjs-backend-wasm.wasm': new URL('../../node_modules/@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm.wasm', import.meta.url),
  'tfjs-backend-wasm-simd.wasm': new URL('../../node_modules/@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm-simd.wasm', import.meta.url),
  'tfjs-backend-wasm-threaded-simd.wasm': new URL('../../node_modules/@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm-threaded-simd.wasm', import.meta.url),
};
const MODELS = path.dirname(new URL(FILES['faceres.bin']).pathname);
const WASM = path.dirname(fileURLToPath(FILES['tfjs-backend-wasm.wasm']));
/** Stored with every template: templates from a different model cannot be compared and must be registered again. */
export const MODEL_ID = 'human-3.3.6/faceres';

const MAX_BYTES = 1_500_000;
const MAX_SIDE = 2560;
const MIN_SIDE = 160;

// Human loads its models with fetch(), and Node's fetch cannot read file:// URLs. Answer only those, from disk.
const realFetch = globalThis.fetch;
const modelUrl = `file://${MODELS}/`;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith(modelUrl)) return realFetch(input, init);
  const name = path.basename(new URL(url).pathname); const file = FILES[name];
  if (!file) return new Response('Not found', { status: 404 });
  return new Response(await fs.promises.readFile(file), { status: 200, headers: { 'content-type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream' } });
};

let human = null; let loading = null;
async function load() {
  if (human) return human;
  loading ??= (async () => {
    // The package's export map does not list this build, so it is loaded by path (a fixed one, for the bundler).
    const lib = require('../../node_modules/@vladmandic/human/dist/human.node-wasm.js');
    const Human = lib.Human ?? lib.default?.Human ?? lib.default;
    const h = new Human({
      backend: 'wasm', wasmPath: `${WASM}/`, modelBasePath: modelUrl, debug: false, cacheSensitivity: 0, filter: { enabled: false },
      face: {
        enabled: true, detector: { rotation: true, maxDetected: 4, minConfidence: 0.4, return: false },
        mesh: { enabled: true }, iris: { enabled: true }, description: { enabled: true }, attention: { enabled: false },
        emotion: { enabled: false }, antispoof: { enabled: true }, liveness: { enabled: true },
      },
      body: { enabled: false }, hand: { enabled: false }, object: { enabled: false }, gesture: { enabled: false }, segmentation: { enabled: false },
    });
    await h.load();
    human = h; return h;
  })();
  try { return await loading; } catch (e) { loading = null; throw e; }
}

// One analysis at a time: the models are shared and memory stays predictable.
let queue = Promise.resolve();
const serial = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

/** Decodes a JPEG safely: checked by content, size-limited, and capped in pixels so a crafted file cannot exhaust memory. */
export function decode(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw bad('The photo is empty');
  if (buffer.subarray(0, 3).toString('hex') !== 'ffd8ff') throw bad('Send the photo as a JPEG');
  if (buffer.length > MAX_BYTES) throw bad('The photo is too large. Use a smaller image.');
  let img;
  try { img = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 7, maxMemoryUsageInMB: 128 }); } catch { throw bad('The photo could not be read'); }
  if (img.width < MIN_SIDE || img.height < MIN_SIDE) throw bad('The photo is too small');
  if (img.width > MAX_SIDE || img.height > MAX_SIDE) throw bad('The photo is too large. Use a smaller image.');
  return img;
}

/** Mean brightness (0-255) and sharpness (variance of the Laplacian) of the face area, on a 96 px wide grey copy. */
function faceStats(img, [bx, by, bw, bh]) {
  const W = 96; const H = Math.max(8, Math.round((bh / bw) * W)); const g = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = Math.min(img.width - 1, Math.max(0, Math.floor(bx + (x / W) * bw))); const sy = Math.min(img.height - 1, Math.max(0, Math.floor(by + (y / H) * bh)));
      const i = (sy * img.width + sx) * 4; g[y * W + x] = 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
    }
  }
  let sum = 0; for (const v of g) sum += v;
  let lsum = 0; let lsq = 0; let n = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; const l = g[i - W] + g[i + W] + g[i - 1] + g[i + 1] - 4 * g[i]; lsum += l; lsq += l * l; n++; }
  return { brightness: sum / g.length, sharpness: n ? lsq / n - (lsum / n) ** 2 : 0 };
}

/** A 32x32 grey thumbnail of the whole frame, to spot the same picture being sent twice. */
function thumb(img) {
  const t = new Float32Array(32 * 32);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) { const i = (Math.floor((y / 32) * img.height) * img.width + Math.floor((x / 32) * img.width)) * 4; t[y * 32 + x] = (img.data[i] + img.data[i + 1] + img.data[i + 2]) / 3; }
  return t;
}
export const thumbDifference = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return d / a.length; };

/** Quality limits for a usable face. Exported so tests can show what each problem looks like. */
export const QUALITY = { minScore: 0.75, minBrightness: 35, maxBrightness: 225, minSharpness: 100 };

/**
 * Measures one JPEG. Returns { faces, problem, face }: `problem` is null when the frame is usable, otherwise a short code
 * (no_face, many_faces, too_far, too_dark, too_bright, blurry, unclear). `face` holds the measurements and the embedding.
 */
export async function analyse(buffer) {
  const img = decode(buffer);
  return serial(async () => {
    const h = await load();
    const rgb = new Uint8Array(img.width * img.height * 3);
    for (let i = 0, j = 0; i < img.data.length; i += 4) { rgb[j++] = img.data[i]; rgb[j++] = img.data[i + 1]; rgb[j++] = img.data[i + 2]; }
    const tensor = h.tf.tensor3d(rgb, [img.height, img.width, 3], 'int32');
    let res;
    try { res = await h.detect(tensor); } finally { tensor.dispose(); }
    const found = (res.face ?? []).filter((f) => (f.score ?? 0) >= 0.5);
    const out = { faces: found.length, problem: null, face: null, thumb: thumb(img) };
    if (!found.length) return { ...out, problem: 'no_face' };
    if (found.length > 1) return { ...out, problem: 'many_faces' };
    const f = found[0]; const mesh = f.mesh ?? [];
    const stats = faceStats(img, f.box);
    out.face = {
      score: f.score, box: f.box, share: f.box[2] / img.width,
      turn: mesh.length >= 468 ? headTurn(mesh) : 0, eyes: mesh.length >= 468 ? eyeOpenness(mesh) : 0,
      real: f.real ?? null, live: f.live ?? null, ...stats,
      embedding: f.embedding?.length ? Float32Array.from(f.embedding) : null,
    };
    const q = out.face;
    out.problem = !q.embedding || mesh.length < 468 || q.score < QUALITY.minScore ? 'unclear'
      : q.share < FACE.MIN_FACE_SHARE ? 'too_far'
        : q.brightness < QUALITY.minBrightness ? 'too_dark'
          : q.brightness > QUALITY.maxBrightness ? 'too_bright'
            : q.sharpness < QUALITY.minSharpness ? 'blurry' : null;
    return out;
  });
}

/** Cosine-style similarity used by Human for these embeddings: 1 is identical, different people are well under 0.5. */
export async function similarity(a, b) { const h = await load(); return h.match.similarity(Array.from(a), Array.from(b)); }

export const PROBLEMS = {
  no_face: 'No face was found. Look at the camera in good light.',
  many_faces: 'More than one face is in the picture. Only the resident should be in view.',
  too_far: 'Move closer so your face fills the oval.',
  too_dark: 'It is too dark. Move to better light.',
  too_bright: 'There is too much light behind or on the face.',
  blurry: 'The picture is blurred. Hold the phone steady.',
  unclear: 'The face is not clear enough. Look straight at the camera.',
};
/** Loads the models ahead of the first request, for example when the server starts. */
export const warmUp = () => load().then(() => true);
