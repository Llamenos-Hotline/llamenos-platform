# Screen capture and decrypted content (#3167)

**Policy (operator, 2026-11-28):** decrypted content must not be capturable on
any client — not by screenshot, screen recording, mirroring or screen sharing,
and not in app-switcher or Recents thumbnails. Protection covers the **whole
app while unlocked**, never one screen at a time, and there is **no in-app
setting** to turn it off. A feature being natively supported by the OS does not
make it something this app offers.

Per-screen opt-in is the failure mode this replaces (#2164): a new screen that
renders decrypted data was unprotected by default.

## What each client does

| Client | Control | Strength |
|--------|---------|----------|
| Android | `CaptureProtection.apply(this)` in `onCreate` of every declared `Activity` (`MainActivity`, `CallNotificationTapActivity`, `DeepLinkActivity`): `FLAG_SECURE` for the activity's lifetime, plus `setRecentsScreenshotEnabled(false)` on API 33+. A framework `AlertDialog` owns its own window and is passed to `CaptureProtection.apply(window)` explicitly | Blocks screenshots, recording, casting and the Recents thumbnail |
| iOS | Cannot block capture. While `UIScreen.isCaptured` the whole UI is covered by an overlay; the app-switcher overlay stays; `userDidTakeScreenshotNotification` is recorded as a warning | Blanks content during recording/mirroring/AirPlay. A screenshot is taken before the notification fires, so it is **not** a control |
| Desktop (Windows) | `contentProtected: true` on every window in `tauri.conf.json`, re-asserted at startup by `capture_protection::protect_all_windows` (`SetWindowDisplayAffinity`) | Windows 10 2004+ excludes the window from capture; older builds capture it as a black box |
| Desktop (macOS) | Same flag (`NSWindow.sharingType = .none`) | **Not reliable on macOS 15.4+** — see below |
| Desktop (Linux) | None available | See below |

## Known gap: Linux desktop

tao documents window content protection as **unsupported on Linux**. X11 and
Wayland expose no window-level capture-exclusion primitive, so a screenshot,
screen recording or screen share on Linux **can** capture decrypted content.
This cannot be fixed inside the app.

Operator decision: Linux still ships, with a persistent notice
(`CapturePolicyNotice`, mounted at the root route) stating that capture cannot
be blocked on this platform. It has no close control and no preference to hide
it. If the status cannot be read the notice is shown (unknown is not protected).

Residual risk accepted: an adversary with a screen-capture capability on a
Linux volunteer's machine (malware, a compromised compositor, a shared
screen) can read note content while it is displayed. Volunteers on Linux are
told not to use the app while anyone can see or record their screen.

## Known gap: macOS 15.4+ desktop

Developer reports (Apple Developer Forums thread 792152) say that on macOS
15.4 and later a window with `sharingType = .none` is still captured by
ScreenCaptureKit, the API QuickTime, Zoom and most current recorders use;
only the legacy `CGWindowListCreateImage` path still honours it. Apple has
not documented the change. The desktop client currently reports capture
protection as enforced on every macOS version, so a macOS user sees no
notice. macOS is not in the first user-testing wave; this needs a decision
(and a test against a real ScreenCaptureKit recorder) before it is.

## Guards

* Android: `CaptureProtectionGuardTest` (JVM) fails if a declared `Activity`
  does not call `CaptureProtection.apply(this)`, if an `Activity` subclass is
  undeclared, or if anything else touches or clears `FLAG_SECURE`;
  `CaptureProtectionTest` (Robolectric) reads `FLAG_SECURE` back off a real
  activity and dialog window after `apply`; the instrumented
  `PINScreenFlagSecureTest` reads it off `MainActivity`'s window on a non-PIN
  screen.
* iOS: `ScreenCaptureMonitorTests` drive the captured state and assert the
  shield appears and lifts.
* Desktop: `capture_protection.rs` tests fail if any configured window lacks
  `contentProtected`, any source builds a window without
  `content_protected(true)`, or Linux reports protection as enforced; a
  vitest asserts the Linux notice renders, cannot be dismissed, is mounted at
  the root, and that its text meets WCAG AA contrast (4.5:1) in both themes.

The runtime re-assertion in `lib.rs` (`protect_all_windows`) has no test of its
own; removing it leaves every suite green, because the config flag already
covers the one declared window.

## Accessibility

`FLAG_SECURE` and content protection do not affect TalkBack, VoiceOver or
Narrator, which read the accessibility tree rather than pixels. Not yet
verified: Windows Magnifier and macOS Zoom on a content-protected window — both
are pixel-based, so they need a check on real hardware before a low-vision
tester relies on them. The Linux notice is a `role="alert"` region, so screen
readers announce it. The iOS capture overlay carries an accessible label saying why content
is hidden and is not raised for VoiceOver or Switch Control, which are not
screen capture.
