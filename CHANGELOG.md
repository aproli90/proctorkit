# Changelog

## 0.2.9

- The camera step checks live. After the camera is allowed, a status line under the step says what is happening ("Getting the camera check ready…", "Looking for your face…", "Checking that your head and shoulders are in the picture…", with a spinner) and what to change ("Your shoulders aren't fully in the picture. Tilt your screen down a little, or sit back slightly.", or a hint to sit facing the camera or turn on a light). The step passes by itself as soon as everything is right; the candidate no longer presses the button again after fixing it.
- The face and pose models start downloading as soon as `runChecks()` begins, while the candidate reads the step and allows the camera, so the check is usually ready when the camera turns on.
- `prepareFaceDetection(onProgress)` takes an optional callback for headless hosts to do the same; without it, it still gives up after `faceSetupWaitSec`.

## 0.2.8

- New framing check: the head and both shoulders must be in the picture, with room below the shoulders of at least a quarter of the shoulder width, so the camera also shows the desk edge and the hands. It runs on the device with MediaPipe's pose model (about 6 MB, loaded when a test starts; `poseModelUrl` to host it yourself). At setup the camera step does not pass until the framing is right, asking the candidate to tilt the screen down a little or sit back slightly (or to turn on a light in a very dark room). During the test a reminder comes after 4 seconds out of frame and `framing_lost` (warn) after 10; `framing_returned` logs how long it lasted. Dark clothes, dim light or no body found never block anyone, and if the pose model cannot be loaded the check is skipped and logged. New settings `framingCheck`, `shoulderGapRatio`, `framingPromptSec`, `framingReportSec`; new option `faceDetection.pose` for your own body points; `runChecks()` can return `reason: 'framing'`. The setup preview now reads "Keep your head and shoulders in this picture".
- Exported `loadPoseFinder`, `poseDefaults` and `framing` (the rule itself).

## 0.2.7

- Fix: clicking into a frame on the test page, such as an embedded Google Form, video or code editor, was reported as `focus_lost`, and the time away ran until the candidate clicked back outside the frame. Focus inside the page's own frames now counts as being on the test. Switching to another app or tab from inside the frame is still reported: the page checks every quarter of a second whether the browser window still has the focus, because it gets no event from inside the frame. A frame that a browser extension adds still counts as leaving. New setting `framesArePage` (default `true`); set it to `false` for the old behaviour.

## 0.2.6

- New event `virtual_machine` (warn), reported once at `start()`: the browser draws with a virtual machine's graphics card (VMware, VirtualBox, Parallels, QEMU and similar), as WebGL names it. Anything open on the real computer is out of sight of the screen share, so a reviewer should take a look. A virtual machine set up to hide its graphics card is not caught, and software rendering on a real computer is not reported. New setting `virtualMachineNames` holds the name fragments.
- README: `virtual_camera` and the camera-name setting are now documented.

## 0.2.5

- A covered camera is detected on the device: no face and a picture with almost no detail that is dark, or glows red as light comes through a fingertip, for 3 seconds (`coverReportSec`) reports `camera_blocked` (high) instead of `no_face`, and the candidate sees "Your camera is covered or too dark. Uncover it, or turn on a light." `camera_uncovered` logs how long it lasted.
- Clearer message when the face check's files fail to download: "Part of the camera check didn't download." (was "The camera check could not be loaded.", which read like a camera permission problem).
- The changelog now ships in the npm package, and each release tag creates a GitHub release with that version's notes.
- README: a Troubleshooting section, and `sessionId` with a server key explained.

## 0.2.4

- The candidate is reminded to move back into view after 4 seconds out of frame (was 10), as an amber warning with an icon. `no_face` is still reported only after 10 seconds, so a candidate who moves back quickly is reminded, not flagged. New setting `absenceReportSec`; `absencePromptSec` now only sets the reminder.
- The reminder clears within about half a second of the candidate moving back (was up to 2 seconds or more): while no face is in view, the face check runs twice a second instead of every 2 seconds.

## 0.2.3

- README only: every example that uses a key names the test (`test: { id, name }`), and code blocks fit in 80 columns. No code changes.

## 0.2.2

- Fix: in apps built with a bundler (Next.js, webpack, Turbopack, Vite), the camera check failed with "The camera check could not be loaded". The face detector is loaded from a CDN at run time, and the published build had lost the markers that tell bundlers to leave that import alone. Pages that load `proctorkit.global.js` with a script tag were not affected.

## 0.2.1

- New event `page_closed` (warn): the tab was closed, reloaded or left while the test ran. It is sent as the page goes, so ProctorKit Cloud ends the session within about two minutes instead of waiting for the session token to expire.
- Shorter consent notice: "Video of your webcam and screen for the whole test, and when you leave the test window." It no longer gives the picture rate.

## 0.2.0

- **Session video.** The SDK now builds a video of the webcam and the screen for the whole test, in the browser: a picture about every 2 seconds, packed into one MP4 per half minute (Motion JPEG, no re-encoding). Clips go to the new `onClip` handler, or to ProctorKit Cloud with a key. Without `onClip`, a key or `cloud`, nothing is built. Turn it off with `clips: false`; tune it with `clips: { frameSec, windowSec }` or the `clipFrameSec`, `clipJitterSec` and `clipWindowSec` settings. Photos about every 10 seconds carry on as before.
- `clipFrames(mp4)` returns the JPEG pictures of a clip; `mjpegMp4(frames)` builds one.
- New events: `clip` and `clip_upload_failed`.
- The consent notice says plainly when the video is on.
- **With a page key, `candidate: { id, name }` is required** (`email` optional), so every report and dashboard row shows a real person. `test: { id, name }` is optional and groups candidates by test. `createProctor` throws if a page key is given without a candidate.
- `cloud` uploads clips to `POST {endpoint}/clip`.
- A query on the backend endpoint (such as a region hint) is kept on every upload route.
- Without a key, the consent notice states a retention period only if `consent.retentionDays` is set; otherwise it points candidates to the organisation's privacy notice.
- Installs straight from GitHub (`npm install github:aproli90/proctorkit#v0.2`), built on install.

## 0.1.0

First release.
