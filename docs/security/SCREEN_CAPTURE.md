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
| Android | `FLAG_SECURE` on `MainActivity`'s window for the activity's lifetime; `setRecentsScreenshotEnabled(false)` on API 33+; every other `Activity` is `Theme.NoDisplay` (renders nothing) | Blocks screenshots, recording, casting and the Recents thumbnail |
| iOS | Cannot block capture. While `UIScreen.isCaptured` the whole UI is covered by an overlay; the app-switcher overlay stays; `userDidTakeScreenshotNotification` is recorded as a warning | Blanks content during recording/mirroring/AirPlay. A screenshot is taken before the notification fires, so it is **not** a control |
| Desktop (Windows, macOS) | `contentProtected: true` on every window in `tauri.conf.json`, re-asserted at startup by `capture_protection::protect_all_windows` | OS excludes the window from capture |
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

## Guards

* Android: an instrumented test asserts `FLAG_SECURE` on `MainActivity`'s window
  on a non-PIN screen, and a unit test fails if an `Activity` is declared in the
  manifest that is neither protected nor `Theme.NoDisplay`.
* iOS: a unit test drives the captured state and asserts the overlay appears.
* Desktop: `capture_protection.rs` tests fail if any configured window lacks
  `contentProtected` or any source builds a window without
  `content_protected(true)`; a vitest asserts the Linux notice.

## Accessibility

`FLAG_SECURE` and content protection do not affect TalkBack, VoiceOver or
Narrator. The iOS capture overlay carries an accessible label saying why content
is hidden and is not raised for VoiceOver or Switch Control, which are not
screen capture.
