# Technology and architecture

## Stack

| Part | Technology |
|---|---|
| API | Node.js (24+), Express 5, ES modules |
| Database | Postgres: Supabase in production (`DATABASE_URL`), PGlite (embedded Postgres) locally and in tests |
| Website | React 19, Vite, Tailwind CSS 4, TanStack Query |
| Mobile apps | Capacitor 9 (Android and iOS) loading the live website, with native plugins |
| Face check-in | Human 3.3.6 (MIT) on TensorFlow.js 4.22 (WebAssembly backend on the server, WebGL in the app) |
| Hosting | Vercel (website and API), Supabase (database) |

## Face check-in

### How it works

```
Staff phone (Face ID page)                     Resident phone (Home › I am here)
  consent + 4 guided samples                     POST /face/challenge → random actions (front + turn/blink)
  (straight, slight left, slight right,          live guidance in the app (detector + mesh + iris)
   straight)                                     frames captured automatically
        │ POST /face/register                           │ POST /face/verify
        ▼                                               ▼
  Server: decode JPEG → detect → mesh → embedding (1024 numbers) → quality, pose, liveness, anti-spoof, match
        │                                               │ verified → one-time verification id (3 minutes)
  encrypted templates (face_samples)                    ▼ POST /attendance/check-in (location + verification id)
                                                  attendance marked, mode = face
```

- **Recognition**: HSE FaceRes embeddings (1024 numbers) compared with Human's similarity measure. Default match
  threshold 0.60 (setting). Measured on test faces: same face across lighting, size and slight turns 0.66–1.00;
  different people 0.11–0.36.
- **Server decides**: the app only guides and captures. The server decodes and measures every frame itself with the same
  models and the same maths (`shared/face.js`) and makes every decision.
- **Liveness** (all on the server): a random, single-use, 2-minute challenge; "look straight" plus 1–3 random actions
  (turn left, turn right, blink) measured from the face mesh; every frame must be the same person; frames must differ
  (a replayed picture is refused); passive liveness and anti-spoof model scores must pass their minimums; failures are
  rate-limited and lock the check for 15 minutes, telling the warden.
- **Quality** (registration and check-in): exactly one face, detector confidence, face size in frame, brightness,
  sharpness (variance of the Laplacian), and pose for each sample angle.
- **Duplicates**: a face that matches another resident of the organisation cannot be registered again.

### Models (Human 3.3.6, bundled from node_modules, never fetched from the internet)

| Model | Used for | Where | Upstream licence |
|---|---|---|---|
| BlazeFace | face detection | app + server | Apache-2.0 (Google MediaPipe) |
| FaceMesh (468 points) | landmarks, head turn, eyes | app + server | Apache-2.0 (Google MediaPipe) |
| Iris | eye detail for blinks | app + server | Apache-2.0 (Google MediaPipe) |
| FaceRes | identity embedding | server | Apache-2.0 (HSE-asavchenko/HSE_FaceRec_tf) |
| Liveness | passive liveness score | server | Apache-2.0 (leokwu/livenessnet) |
| Anti-spoof | passive anti-spoof score | server | Not stated upstream (Kaggle notebook); redistributed by Human under MIT. Confirm before commercial use, or set its minimum to 0 to stop relying on it. |

The app copies its three models into `frontend/public/models/face/` with `scripts/face-models.mjs` before `dev` and
`build`.

### Files

- `shared/face.js` — eye openness, head turn, steps, sample angles (both repos).
- `backend/src/face/engine.js` — model loading, JPEG decoding with size limits, measurements.
- `backend/src/face/decide.js` — registration and verification decisions; random challenge steps.
- `backend/src/face/store.js` — AES-256-GCM template encryption (key from `FACE_KEY` or derived from `APP_SECRET`, the
  resident id bound in), profiles, samples, logs.
- `backend/src/face/routes.js` — the API.
- `frontend/src/lib/face.js`, `components/FaceCapture.jsx`, `FaceRegister.jsx`, `FaceCheckIn.jsx`, `pages/FaceAdmin.jsx`.

### Database (system tables, created automatically by `syncSchema`)

| Table | Columns |
|---|---|
| face_profiles | id, vendor_id, facility_id, resident_id (unique), status, consent_at, consent_by, registered_at, registered_by, updated_at |
| face_samples | id, profile_id, kind (front, left, right, front2), template (encrypted BYTEA: iv, 1024 float32, tag), model, status (active, retired), created_at, created_by, retired_at |
| face_challenges | id (random), user_id, resident_id, steps (JSON), expires_at, used_at, created_at |
| face_logs | id, vendor_id, facility_id, resident_id, user_id, user_name, action (register, reregister-add, reregister-replace, verify, delete), status (registered, verified, rejected, deleted), reason, similarity, liveness, antispoof, challenge_id, roll_call_id, used_at, at |

Attendance uses the existing `attendance` table with the new mode `face`. Templates are not generic resources, so the
automatic `/api/r/...` endpoints cannot reach them. On Supabase, row-level security blocks the public API as for every
table.

Retention: templates are deleted when the resident leaves (retention job) or asks (`DELETE /api/face/me`); replaced
templates after 30 days; challenges after a day; face logs (scores only) after about 13 months, like the audit log.

### Settings (Settings › Rules › Attendance, per facility)

`face_check` (off by default), `face_threshold` 0.6, `face_steps` 2, `face_min_liveness` 0.5, `face_min_antispoof` 0.25,
`face_lock_after` 5.

### API

All under `/api`, signed in. Writes need the `x-requested-with: hostel-web` header like the rest of the API. Errors are
`{ "error": "message" }` with 400, 403, 404, 409, 422 (check failed) or 429 (locked or rate-limited).

| Method and path | Who | Body / result |
|---|---|---|
| POST /face/register | staff with attendance approval, own facilities | `{ resident_id, consent: true, samples: [{ kind, image }] × 4 }` (kinds front, left, right, front2; image = JPEG base64 or data URL) → `{ ok, message, samples }`; 409 if already registered |
| POST /face/reregister | same | as above plus `mode: "add" \| "replace"`, `reason` (5+ characters) |
| GET /face/profile/:residentId | staff with attendance view | status, consent, samples (no templates), history, `locked` |
| DELETE /face/profile/:residentId | staff with attendance approval | `{ reason }` |
| GET /face/residents?q= | staff with attendance view | residents with status, samples, last check, failures in 7 days |
| GET /face/logs?status= | staff with attendance view | recent checks (scores and reasons, no biometric data) |
| GET /face/me | resident | `{ enabled, registered, registered_at, consent_at, locked }` |
| DELETE /face/me | resident | deletes their face data |
| POST /face/challenge | resident | `{ id, steps, expires_at }` (single use, 2 minutes) |
| POST /face/verify | resident | `{ challenge_id, frames: [{ step, image }] }` → `{ verified: true, verification_id, similarity }` or 422 `{ verified: false, error, problem, similarity, attempts_left }` |
| POST /attendance/check-in | resident | existing endpoint; with face check on it needs `verification_id` (unused, theirs, under 3 minutes) plus `lat`, `lng` |

Attendance history uses the existing endpoints: `GET /api/r/attendance` (records; residents see their own) and
`GET /api/attendance/month` (monthly grid). There is no check-out: hostel attendance is roll calls.

### Mobile permissions

- Android (`frontend/android/app/src/main/AndroidManifest.xml`): CAMERA, ACCESS_FINE/COARSE_LOCATION,
  POST_NOTIFICATIONS. The camera prompt appears when the face check opens; the app's first-run screen can ask earlier.
- iOS (`frontend/ios/App/App/Info.plist`): NSCameraUsageDescription, NSLocationWhenInUseUsageDescription,
  NSPhotoLibraryUsageDescription, NSPhotoLibraryAddUsageDescription.

### Deployment notes

- Vercel: the API function bundle is about 68 MB with the models (limit 250 MB), checked with `@vercel/nft`.
- The first face request on a cold server loads the models (about 1–2 seconds); later ones take ~60 ms per picture.

## Attendance device (Team Office Z-903)

A Windows program on the hostel's network, `device-bridge/`, reads new scans from the device through the vendor SDK and
sends each one to `POST /api/integrations/attendance` with the device's API key. It makes outgoing connections only. It changes
the device only when staff ask: to register or delete a face, or to save a name. Fingerprints and faces never leave the device.

- `Sdk.cs`: the SDK calls used. `Probe.cs`: read-only connection test. `Bridge.cs`: the bridge; its settings are listed at
  the top of the file and live in `dist/bridge.env` (not in git). `build.cmd` builds both with the compiler in Windows.
- `USERS` links a device user ID to a resident ID. A key works for one facility, so each facility has its own device record.
- The bridge remembers its place in the device's log. Scans older than 5 minutes are not sent, because the server records
  the time it receives a scan.
- Device use "Attendance and gate entry" (`purpose = both`, `deviceVisit` in app.js): in an open roll call, the first scan
  marks the resident present or late, and checks them in if they were out. Any other scan checks them out, or back in. A
  second scan within a minute is ignored. `scan` identifies a scan, so one sent twice counts once (table `synced`).
- With such a device (or a gate device) that has a key, `/my/home` returns it in `checkin.devices`, and the resident's Check in
  and Check out buttons wait for a scan at the device (`DeviceGate.jsx`). The window lists the devices with their state
  (`deviceState` in bridge.js): ready, offline, not_linked, or unknown when this server does not run that device.
- Where a hostel has such a face device with a key (`faceDevice`), no camera is used: `/face/register`, `/face/challenge` and, with
  face check or selfie on, `/attendance/check-in` refuse and point to the device.
- Registering a face (`DeviceRegister.jsx`, `POST /api/device-bridge/register`): after consent the server asks `bridge.exe`, on its
  input, to open the device's face screen (`RemoteEnroll`) for a new user number. The window follows `GET .../register/:id` until the
  face is on the device, or a minute has passed. The server then links the number to the resident in `USERS`, and records consent in
  `face_profiles` with status `device` and no samples. A face that is already on the device can be linked by its number. While the
  device's face screen is open it answers nothing else, so scans wait until it closes.
- After registering, the resident's name is saved on the device beside the number it was given (`SetUserName1`). A name the device
  already has is kept. For people registered earlier, staff use Face ID › menu › Save name on device (`POST .../register/:id/name`).
  Names are never printed or logged.
- Deleting a face (staff, the resident, or leaving the hostel) unlinks it at once and deletes it from the device, or when the device
  connects next (`dist/faces-to-remove`). Faces of the device's own managers are never deleted by the app; staff are told.
- `GET /my/scan` gives the resident's newest scan and what it did. The app shows it after every scan, on any page (`ScanNotice`)
  or in the open window. Repeated and refused scans are kept in the server's memory only. A scan also moves the live update
  counter, so open screens reload.
- `GET /gate/devices` gives the gate console its Face device card (`GateDevices.jsx`): each device's state and today's newest
  four scans with name, photo, room and result. Needs the right to scan passes and to view attendance.
- Attendance > Connect device (`backend/src/bridge.js`, `DeviceConnect.jsx`) starts and stops `bridge.exe`, changes
  `DEVICE_IP`, and shows the state, recent scans and linked residents: `GET /api/device-bridge`, `POST .../connect`,
  `POST .../disconnect`. It needs the right to approve attendance and access to a linked resident's facility. Only local
  network addresses are accepted. Keys and the device password are never returned.
- Nearby devices (`POST .../find`, run when the page opens and when the connection is lost) tries `DEVICE_PORT` on the 254 addresses around this computer, then asks each one that answers
  through the SDK (`bridge.exe check <address>`), so another computer using the port is not taken for the device. If the
  device has a communication password, it is sent to each computer that answers on that port.
- It works only when the server runs on a Windows PC on the device's network and `dist/` is built; an online server answers
  `available: false`. The program stops when the server stops. `dist/keep-connected` exists from Connect until
  Disconnect, and a server that starts while it exists connects again (`resumeDevice`). Recent scans are kept in
  memory, and `dist/bridge.log` keeps all lines. `BRIDGE_DIR` points to another folder (used by the tests).

## Pickers that depend on another choice

A picker can fit its list to another field of the form. The field says which one: `with: { resident: 'resident_id' }` sends the
chosen resident with the request for options. The listed resource then declares `optionsFit` (leaves records out) or
`optionsWhy` (keeps them, with the reason they cannot be picked). Used for beds: booking, check-in and transfer offer no bed in a
boys hostel to a woman or in a girls hostel to a man. The rule is `wrongHostel` in `modules/setup.js`; `checkBed` still
checks it when saving. Gender "other" and co-living or working hostels are not restricted.

Fee plans follow the chosen bed in the same way: only active plans of its hostel and room type (the rule of `checkPlan`). With `first`,
a picker waits for the other choice, says so, and is cleared when that choice changes.

## Setup and commands

```bash
# Backend (this repo)
cd hostel_manage_api/backend
npm install                 # includes @vladmandic/human, @tensorflow/tfjs-core, -converter, -backend-wasm, jpeg-js
npm run seed                # first time only: demo data in the local database (data/pg)
npm run dev                 # API on http://localhost:4000 (restarts on file changes)
npm test                    # all backend tests, including face tests

# Frontend (hostel_manage repo)
cd hostel_manage/frontend
npm install                 # includes @vladmandic/human and the Capacitor plugins
npm run dev                 # copies the face models, then serves http://localhost:5173
npm run build               # production build (also copies the models)
npm run android:apk         # debug APK (needs Java 21: brew install openjdk@21)
npx cap sync ios && npx cap open ios   # iOS project in Xcode
```

Environment (backend `.env`, all optional locally): `DATABASE_URL` (production Postgres), `APP_SECRET` (required in
production; also derives the face key), `FACE_KEY` (optional separate 64-hex key for face templates), `OWNER_EMAIL`,
`OWNER_PASSWORD`, `CRON_SECRET`, `SHOW_OTP_ON_SCREEN`. No new variable is required for face check-in.

Model files need no separate download: they come with `npm install` (`@vladmandic/human/models`). The browser models are
copied into `frontend/public/models/face/` by `scripts/face-models.mjs` (git-ignored).
