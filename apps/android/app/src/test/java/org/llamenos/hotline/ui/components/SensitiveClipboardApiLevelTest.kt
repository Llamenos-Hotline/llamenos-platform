package org.llamenos.hotline.ui.components

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

internal class SensitiveClipboardApiLevelTestApp : Application()

/**
 * "Every copy expires" has to hold on the real framework of every API level the app
 * supports, not on whichever one the emulator happens to run (#3169).
 * `ClipboardManager.clearPrimaryClip()` is API 28 — on API 26 the class does not have it,
 * so a call to it is a [NoSuchMethodError] here exactly as on a device, and the clip must
 * be overwritten instead. These run the unmodified helper (the API level is the one
 * Robolectric reports) and fail if the clipboard is left holding the secret.
 * `SensitiveClipboardApiBandsTest` covers the bands in between.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 34], application = SensitiveClipboardApiLevelTestApp::class)
class SensitiveClipboardApiLevelTest {

    private lateinit var clipboard: ClipboardManager
    private val looper get() = shadowOf(Looper.getMainLooper())
    private val prefs get() = ApplicationProvider.getApplicationContext<Context>()
        .getSharedPreferences("sensitive_clipboard_api_level_test", Context.MODE_PRIVATE)

    @Before
    fun setUp() {
        clipboard = ApplicationProvider.getApplicationContext<Context>().getSystemService(ClipboardManager::class.java)
        clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
        prefs.edit().clear().commit()
    }

    private fun helper(board: ClipboardManager = clipboard, sdkInt: Int = Build.VERSION.SDK_INT) = SensitiveClipboard(
        clipboard = board,
        handler = Handler(Looper.getMainLooper()),
        sdkInt = sdkInt,
        prefs = prefs,
    )

    private fun ClipboardManager.text(): String? =
        primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()

    /** The clipboard holds no text: nothing, or the empty clip an overwrite leaves. */
    private fun ClipboardManager.isEmpty(): Boolean = text().isNullOrEmpty()

    @Test
    fun `on the real framework of this API level the secret is gone from the clipboard after the timeout`() {
        helper().copy(NOTE)
        looper.idleFor(59, TimeUnit.SECONDS)
        assertEquals(NOTE, clipboard.text())

        looper.idleFor(1, TimeUnit.SECONDS)

        assertTrue("API ${Build.VERSION.SDK_INT}: clipboard still holds ${clipboard.text()}", clipboard.isEmpty())
    }

    @Test
    fun `on the real framework of this API level closing a screen clears the secret it showed`() {
        helper().copy(NOTE)

        assertTrue(helper().clearIfHolds(NOTE))

        assertTrue(clipboard.isEmpty())
    }

    @Test
    fun `on the real framework of this API level the user's own later copy survives the timeout`() {
        helper().copy(NOTE)
        clipboard.setPrimaryClip(ClipData.newPlainText("", "the user's"))

        looper.idleFor(60, TimeUnit.SECONDS)

        assertEquals("the user's", clipboard.text())
    }

    private companion object {
        const val NOTE = "Caller reports ... (decrypted note body)"
    }
}
