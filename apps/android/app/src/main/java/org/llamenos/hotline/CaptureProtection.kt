package org.llamenos.hotline

import android.app.Activity
import android.os.Build
import android.view.Window
import android.view.WindowManager

/**
 * App-wide screen-capture protection (#3167, folds #2164).
 *
 * Decrypted content must not be capturable — not by screenshot, screen recording, casting,
 * or the Recents thumbnail. The protection belongs to every [Activity]'s window for its whole
 * lifetime, set once in `onCreate`. It is never applied per screen, never cleared, and has no
 * user setting: a screen that is added later is covered without anyone remembering to opt in,
 * which is exactly how #2164 arose.
 *
 * `FLAG_SECURE` does not affect TalkBack, which reads the accessibility tree, not pixels.
 *
 * `CaptureProtectionGuardTest` fails if an Activity is declared without calling this.
 */
object CaptureProtection {

    /** Protect [activity]'s window and, on API 33+, its Recents snapshot. */
    fun apply(activity: Activity) {
        apply(activity.window)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            activity.setRecentsScreenshotEnabled(false)
        }
    }

    /**
     * Protect a window. Dialogs created through the framework (`AlertDialog`) own a separate
     * window that does not inherit the Activity's flag, so they must be passed here too.
     * Compose dialogs, popups and bottom sheets inherit it (`SecureFlagPolicy.Inherit`).
     */
    fun apply(window: Window) {
        window.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE,
        )
    }
}
