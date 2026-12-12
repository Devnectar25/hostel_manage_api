// Face measurements shared by the app (live guidance) and the server (the decision). The server never trusts the
// app's numbers: it measures the uploaded frames again with these same functions.
// Points are MediaPipe Face Mesh indices (468, or 478 with the iris model), as [x, y, z] in image pixels.

/** Eye aspect ratio: about 0.25-0.35 with the eye open, under ~0.15 when closed. */
const EYES = { right: [33, 160, 158, 133, 153, 144], left: [362, 385, 387, 263, 373, 380] };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export function eyeOpenness(mesh) {
  const ear = ([p1, p2, p3, p4, p5, p6]) => (dist(mesh[p2], mesh[p6]) + dist(mesh[p3], mesh[p5])) / (2 * dist(mesh[p1], mesh[p4]) || 1);
  return (ear(EYES.right) + ear(EYES.left)) / 2;
}

/**
 * Head turn from the nose tip against the outer eye corners, in image coordinates of an UNMIRRORED frame:
 * 0 is facing the camera; positive when the person turns to their own left (their nose moves to the image's right).
 */
export function headTurn(mesh) {
  const r = mesh[33]; const l = mesh[263]; const nose = mesh[1];
  const span = Math.abs(l[0] - r[0]) || 1;
  return (nose[0] - (r[0] + l[0]) / 2) / span;
}

/** Limits used by both sides. The server's values are the ones that count. */
export const FACE = {
  FRONT_MAX_TURN: 0.12, // "look straight"
  TURN_MIN: 0.2, // a deliberate head turn
  REGISTER_TURN: [0.08, 0.45], // registration side samples: a slight, natural turn
  EYES_OPEN_MIN: 0.2,
  EYES_CLOSED_MAX: 0.16,
  MIN_FACE_SHARE: 0.22, // face width / frame width: close enough to the camera
};

/** Liveness steps the server can ask for. 'front' always comes first. */
export const STEPS = {
  front: 'Look straight at the camera',
  left: 'Turn your head to your left',
  right: 'Turn your head to your right',
  blink: 'Blink slowly',
};

/** Whether a frame's measurements show the step being done. */
export function stepDone(step, m) {
  if (step === 'front') return Math.abs(m.turn) <= FACE.FRONT_MAX_TURN && m.eyes >= FACE.EYES_OPEN_MIN;
  if (step === 'left') return m.turn >= FACE.TURN_MIN;
  if (step === 'right') return m.turn <= -FACE.TURN_MIN;
  if (step === 'blink') return m.eyes <= FACE.EYES_CLOSED_MAX && Math.abs(m.turn) <= FACE.TURN_MIN;
  return false;
}

/** Registration samples, in the order they are taken. */
export const SAMPLES = [
  { kind: 'front', text: 'Look straight at the camera' },
  { kind: 'left', text: 'Turn your head slightly to your left' },
  { kind: 'right', text: 'Turn your head slightly to your right' },
  { kind: 'front2', text: 'Look straight again' },
];
export function sampleOk(kind, m) {
  if (kind === 'front' || kind === 'front2') return Math.abs(m.turn) <= FACE.FRONT_MAX_TURN && m.eyes >= FACE.EYES_OPEN_MIN;
  const [lo, hi] = FACE.REGISTER_TURN; const t = kind === 'left' ? m.turn : -m.turn;
  return t >= lo && t <= hi && m.eyes >= FACE.EYES_OPEN_MIN;
}
