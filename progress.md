# Progress

Last updated 2026-12-24.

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

- **Attendance device (Team Office Z-903), 2026-12-23**:
  - Bridge from the device to roll calls, tried with real scans for one resident in each hostel.
  - Check in and out at the device, from the app's buttons or by scanning only. Tested with simulated scans in a browser;
    check-out later confirmed with the real device.
  - 2026-12-24: Attendance > Connect device page. Tested in a browser with a stand-in for the device program, and the real
    program was started, stopped and left without its server against an address where nothing answers. Still to try:
    a full day of use. The search for nearby devices found the real device at its new address, and connecting from the page worked.
    Real scans for one resident: checked out, then marked present in a roll call. The device's Wi-Fi dropped once.
  - The device connects again by itself after a server restart, unless Disconnect was pressed.
  - Residents see the result of each scan: check-in done, check-out done, attendance done, already scanned, or why it was not
    saved. Tested in a browser with simulated scans.
  - The gate console shows the face devices and the latest scans. Tested in a browser with simulated scans.
  - The check-in window shows the hostel's device and whether it is ready. Tested in a browser with demo data.
  - The face engine now starts on Windows. A lost database connection no longer stops the local server.
  - Residents are registered at the device from Attendance > Face ID, and linked automatically. Cameras are no longer used in hostels
    with a face device. The real device opened and closed its face screen on request with its users unchanged; the rest is
    covered by app tests and a browser check with a stand-in. One real person was then registered, in 12 seconds.
  - The resident's name is saved on the device after registering, or with Save name on device. Tested with the stand-in only.
    Still to try on the real device: saving a name, and deleting a face.
  - The device's own IN/OUT label is not used: every log read so far had the same one.
- 2026-12-24: Booking, check-in and transfer list only beds in hostels meant for the resident's gender. If the bed is chosen
  first, residents it does not suit show the reason and cannot be picked. Covered by the app tests and tried in a browser.
- 2026-12-24: Convert to resident uses the gender saved on the enquiry and asks only when it is blank. Tried in a browser.
- 2026-12-24: Booking, check-in and transfer list only the fee plans that fit the chosen bed; changing the bed clears the plan.
  Covered by the app tests, and booking tried in a browser.
- 2026-12-24: A full mobile number box ignores more digits instead of dropping a leading 0 or 91; pasting +91 or 0 numbers still works.
  Covered by the app tests and tried in a browser on the sign-in page.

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
