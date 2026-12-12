# Progress

Last updated 2026-12-13.

## Done

- Responsive website for phones, tablets and computers (checked on every page at 320–1024 px).
- Android app (Capacitor 9): permissions screen, notifications, native back button, splash, status bar, pull to refresh,
  downloads through the share sheet. iOS project added and builds for the simulator.
- Local database closes cleanly on every stop (fixes the "PGlite failed to initialize" corruption).
- **Face check-in for residents** (this change):
  - Staff register a resident's face in person with consent: four guided samples, checked on the server (one face,
    quality, angle, same person, not already registered for someone else).
  - Re-registration by staff with a reason: add samples or replace them (old ones are kept as retired, then removed).
  - Residents check in with a random live challenge; the server verifies the frames and only then marks attendance.
  - Staff Face ID page: registration status, register, update, delete, history, failed checks.
  - Residents see their status and can delete their face data.
  - Encrypted templates, no photos stored, access control, rate limits, lockout with a warden alert, retention.

## Tests run (and their results)

- Backend: `npm test` — **77 of 77 pass** (57 existing + 20 face tests). The face tests use the real models on real
  images: detection, no face, two faces, blur, darkness, distance, wrong file type, same-face matching across light
  and size, different people, imitated head turns, eye openness and turn maths, random challenges, replayed pictures,
  who may register, bad samples, encryption and no template in responses, duplicate registration and duplicate face,
  full check-in, single-use challenge and verification, someone else's verification, two parallel check-ins with one
  verification (only one counts), wrong person, skipped action, expired challenge, lockout and warden alert, parents and
  staff blocked from resident endpoints, re-registration, deletion by staff and resident, deletion on leaving, clean-up.
- Browser end to end (Chrome, local app): staff registered a face through the real Face ID page and camera dialog; the
  resident checked in through the real app screen; the server matched the face; attendance was recorded with mode
  `face`. The camera was a virtual one showing a generated face, switched to a turned pose when the screen asked.
- Website build passes; Android APK builds; iOS builds for the simulator and opens the app.

## Not tested automatically (try on real phones — checklist below)

- Real head turns and blinks (the tests imitate turns by squeezing a still face; a still face cannot blink).
- Glasses, beards, hairstyles, different lighting rooms and camera angles on real people.
- Photo, screen and video spoofing attempts.
- Face check-in inside the Android or iOS app on a real device (the apps load the live site, so this needs a deploy).

## Known limitations

- **Spoofing**: the random challenge stops a printed photo or a still on a screen. It does **not** stop a video of the
  resident doing the right actions in the right order, a live puppeted deepfake, or a good 3D mask. The passive
  liveness and anti-spoof models help but were not calibrated on spoof data (on genuine test images the anti-spoof
  score was only 0.44–0.65). This is not production-grade anti-spoofing; for high-stakes use, pair it with the geofence
  (already required), staff spot checks, or a dedicated device with depth or infrared sensing.
- Head-turn and blink limits (`shared/face.js`) come from geometry and test images, not a study of real users. Tune
  them after trying real phones.
- Alerts reach phones while the app is open or reopened; delivery to a closed app needs Firebase push (not set up).
- Changing `FACE_KEY` (or `APP_SECRET` without `FACE_KEY`) makes registered faces unreadable; residents must be
  registered again.
- The anti-spoof model's upstream licence is not stated (see tech.md).

## Manual testing checklist

Setup: run the backend and frontend (see README in tech.md), sign in as `owner@demo.test` / `Demo@1234` on a phone or
laptop with a camera.

1. Settings › Rules › Attendance (choose a facility): turn on "Face check for app check-in". Keep threshold 0.6.
2. Attendance › Face ID: register a resident in person. Check: consent box needed; samples auto-capture; a second face
   in view is refused; covering the camera or poor light gives a clear message.
3. Register the same person as a second resident: it must be refused as a duplicate.
4. Open a roll call (Attendance › Roll call › Start roll call).
5. Sign in as that resident on their phone (code shown on screen in test mode), allow camera and location, tap
   "I am here": do each action; expect "Face matched" and the roll call shows them present (mode face).
6. Repeat with glasses on and off, in dim and bright light, holding the phone low and high.
7. Ask a different person to try on the resident's phone: expect "Your face did not match".
8. Hold up a printed photo and a photo on another screen: expect a failure at the turn or blink step.
9. Fail five times: expect the lock message and a "Face check failing" alert for the warden.
10. Face ID › Update: replace samples with a reason; check History shows it.
11. Resident › Profile › Delete my face data: check-in then asks the warden to register again.
12. Android app: the camera permission prompt appears the first time; denying it shows the "allow the camera" message.
