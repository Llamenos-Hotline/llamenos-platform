package org.llamenos.hotline.ui.components

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Resources
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import java.security.SecureRandom
import org.llamenos.hotline.R

/**
 * The one way the app puts text on the system clipboard (#3169).
 *
 * Everything the app lets a user copy — a decrypted note, a transcript, an invite
 * code, a device key — is sensitive, and the system clipboard syncs (Gboard and
 * Samsung cloud clipboard) and is readable by other apps. So a copy is never a bare
 * `ClipboardManager.setText`. This helper:
 *
 *  - marks the clip [ClipDescription.EXTRA_IS_SENSITIVE] (API 33+), which hides it
 *    from the keyboard's clipboard suggestions, the on-screen preview and sync;
 *  - **expires** it: after [EXPIRY_SECONDS] the clip is cleared — but only if the
 *    clipboard still holds the clip this helper put there. A clip the user replaced
 *    in the meantime is theirs and is left alone.
 *
 * "Still ours" is a random nonce in the clip's description extras, read through
 * `primaryClipDescription`. Reading the clip's content from the background is
 * refused on Android 10+, but the description is not, so the expiry still works
 * after the user has left the app.
 *
 * `ClipboardBoundaryTest` fails on any other write to the clipboard in `src/main`.
 */
class SensitiveClipboard internal constructor(
    private val clipboard: ClipboardManager,
    private val handler: Handler,
    private val sdkInt: Int = Build.VERSION.SDK_INT,
    private val expiryMillis: Long = EXPIRY_SECONDS * 1000L,
    private val random: SecureRandom = SecureRandom(),
) {
    /** What the OS was asked to do, so the UI can say what it can promise. */
    enum class Protection {
        /** The clip carries the platform's sensitive flag. */
        MARKED,

        /** This Android version has no such flag (below API 33). The clip still expires. */
        NONE,
    }

    data class Receipt(val expiresInSeconds: Int, val protection: Protection)

    /** Nonce of the clip this helper last wrote and has not yet cleared. */
    private var heldNonce: Long? = null

    private val expire = Runnable { clearHeld() }

    /** Put [text] on the clipboard as a sensitive, expiring clip. */
    fun copy(text: String): Receipt {
        val nonce = random.nextLong()
        // An empty label: nothing about the app or the content rides along with the clip.
        val clip = ClipData.newPlainText("", text)
        clip.description.extras = PersistableBundle().apply {
            putBoolean(sensitiveKey(), true)
            putLong(NONCE_KEY, nonce)
        }
        clipboard.setPrimaryClip(clip)
        heldNonce = nonce
        handler.removeCallbacks(expire)
        handler.postDelayed(expire, expiryMillis)
        return Receipt(
            expiresInSeconds = (expiryMillis / 1000).toInt(),
            protection = if (sdkInt >= Build.VERSION_CODES.TIRAMISU) Protection.MARKED else Protection.NONE,
        )
    }

    /**
     * Clear the clipboard if it still holds the clip [copy] put there. Returns
     * whether it was cleared.
     */
    fun clearHeld(): Boolean {
        val held = heldNonce ?: return false
        heldNonce = null
        handler.removeCallbacks(expire)
        val onClipboard = clipboard.primaryClipDescription?.extras?.getLong(NONCE_KEY, NO_NONCE)
        if (onClipboard != held) return false
        clear()
        return true
    }

    /**
     * Clear the clipboard if it holds exactly [text], whoever put it there. For a
     * screen that showed a secret and is closing; a no-op when
     * the clipboard holds anything else.
     */
    fun clearIfHolds(text: String): Boolean {
        val current = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
        if (current != text) return false
        heldNonce = null
        handler.removeCallbacks(expire)
        clear()
        return true
    }

    private fun clear() {
        if (sdkInt >= Build.VERSION_CODES.P) {
            clipboard.clearPrimaryClip()
        } else {
            clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
        }
    }

    /** [ClipDescription.EXTRA_IS_SENSITIVE] is API 33; the key is the same string before it. */
    private fun sensitiveKey(): String =
        if (sdkInt >= Build.VERSION_CODES.TIRAMISU) ClipDescription.EXTRA_IS_SENSITIVE else SENSITIVE_KEY_BEFORE_33

    companion object {
        /** How long a copied clip stays on the clipboard. Announced to the user. */
        const val EXPIRY_SECONDS = 60

        internal const val NONCE_KEY = "org.llamenos.hotline.clip_nonce"
        private const val NO_NONCE = 0L
        private const val SENSITIVE_KEY_BEFORE_33 = "android.content.extra.IS_SENSITIVE"

        @Volatile
        private var instance: SensitiveClipboard? = null

        /**
         * One per process: the expiry timer must outlive the screen that started it,
         * and a second helper would not know the first one's clip is ours.
         */
        fun of(context: Context): SensitiveClipboard =
            instance ?: synchronized(this) {
                instance ?: SensitiveClipboard(
                    clipboard = context.applicationContext.getSystemService(ClipboardManager::class.java),
                    handler = Handler(Looper.getMainLooper()),
                ).also { instance = it }
            }
    }
}

/**
 * A copy action for a screen: writes the clipboard through [SensitiveClipboard] and
 * returns the sentence the screen should announce (a snackbar is a live region, so
 * TalkBack reads it) — what was copied, how long it stays, and, where this Android
 * version cannot mark it sensitive, that it is not protected. A failed write says so.
 */
class SensitiveCopy internal constructor(
    private val clipboard: SensitiveClipboard,
    private val resources: Resources,
) {
    fun copy(text: String, what: String): String =
        try {
            val receipt = clipboard.copy(text)
            val message = when (receipt.protection) {
                SensitiveClipboard.Protection.MARKED -> R.string.clipboard_copied_expiring
                SensitiveClipboard.Protection.NONE -> R.string.clipboard_copied_unprotected
            }
            resources.getString(message, what, receipt.expiresInSeconds.toString())
        } catch (_: RuntimeException) {
            resources.getString(R.string.clipboard_copy_failed)
        }
}

@Composable
fun rememberSensitiveCopy(): SensitiveCopy {
    val context = LocalContext.current
    return remember(context) { SensitiveCopy(SensitiveClipboard.of(context), context.resources) }
}
