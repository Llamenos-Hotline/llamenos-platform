package org.llamenos.hotline.ui.components

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import io.mockk.every
import io.mockk.mockk
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

internal class SensitiveClipboardApiBandsTestApp : Application()

/**
 * The API-level bands of the clipboard policy (#3169), with the level the helper believes
 * it is on injected: 26/27 (no `clearPrimaryClip`), 28–32 (`clearPrimaryClip`, no sensitive
 * flag), 33+ (both). The clipboard is a fake that throws [NoSuchMethodError] for a call the
 * level does not have, as an Android 8 device does, and stores what it is given, so a
 * secret left behind fails the test instead of passing unnoticed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = SensitiveClipboardApiBandsTestApp::class)
class SensitiveClipboardApiBandsTest {

    private val looper get() = shadowOf(Looper.getMainLooper())
    private val prefs get() = ApplicationProvider.getApplicationContext<Context>()
        .getSharedPreferences("sensitive_clipboard_api_bands_test", Context.MODE_PRIVATE)

    @Before
    fun setUp() {
        prefs.edit().clear().commit()
    }

    private fun helper(board: ClipboardManager, sdkInt: Int) = SensitiveClipboard(
        clipboard = board,
        handler = Handler(Looper.getMainLooper()),
        sdkInt = sdkInt,
        prefs = prefs,
    )

    @Test
    fun `at every API level the clipboard is empty after expiry and only 28 and later call clearPrimaryClip`() {
        for (level in levels) {
            val board = ClipboardAtLevel(level)
            val clip = helper(board = board.manager, sdkInt = level)

            clip.copy(NOTE)
            assertEquals("API $level: copy", NOTE, board.text())

            looper.idleFor(60, TimeUnit.SECONDS)

            assertTrue("API $level: clipboard still holds ${board.text()}", board.text().isNullOrEmpty())
            assertEquals(
                "API $level: clearPrimaryClip called",
                level >= Build.VERSION_CODES.P,
                board.clearPrimaryClipCalls > 0,
            )
        }
    }

    @Test
    fun `at every API level closing a screen clears the secret it showed`() {
        for (level in levels) {
            val board = ClipboardAtLevel(level)
            val clip = helper(board = board.manager, sdkInt = level)
            clip.copy(NOTE)

            assertTrue("API $level: clearIfHolds", clip.clearIfHolds(NOTE))

            assertTrue("API $level: clipboard still holds ${board.text()}", board.text().isNullOrEmpty())
        }
    }

    @Test
    fun `at every API level an unreadable clipboard is cleared, not trusted to be someone else's`() {
        for (level in levels) {
            val board = ClipboardAtLevel(level, descriptionReadable = false)
            val clip = helper(board = board.manager, sdkInt = level)
            clip.copy(NOTE)

            assertTrue("API $level: clearHeld", clip.clearHeld())

            assertTrue("API $level: clipboard still holds ${board.text()}", board.text().isNullOrEmpty())
        }
    }

    @Test
    fun `at every API level a clip that is not ours is left alone`() {
        for (level in levels) {
            val board = ClipboardAtLevel(level)
            val clip = helper(board = board.manager, sdkInt = level)
            clip.copy(NOTE)
            board.manager.setPrimaryClip(ClipData.newPlainText("", "the user's"))

            assertFalse("API $level: clearHeld", clip.clearHeld())

            assertEquals("API $level", "the user's", board.text())
        }
    }

    /**
     * A clipboard that behaves like the one on [level]: it stores what it is given, and a
     * call the level does not have fails the way it does on a device — with
     * [NoSuchMethodError], which no `catch (RuntimeException)` swallows.
     */
    private class ClipboardAtLevel(level: Int, descriptionReadable: Boolean = true) {
        private var stored: ClipData? = null
        var clearPrimaryClipCalls = 0
            private set

        val manager: ClipboardManager = mockk(relaxed = true) {
            every { setPrimaryClip(any()) } answers { stored = firstArg() }
            every { primaryClip } answers { stored }
            every { primaryClipDescription } answers { if (descriptionReadable) stored?.description else null }
            every { clearPrimaryClip() } answers {
                clearPrimaryClipCalls++
                if (level < Build.VERSION_CODES.P) throw NoSuchMethodError("ClipboardManager.clearPrimaryClip (API 28)")
                stored = null
            }
        }

        fun text(): String? = stored?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
    }

    private companion object {
        const val NOTE = "Caller reports ... (decrypted note body)"

        /** 26/27 (no clearPrimaryClip), 28–32 (clearPrimaryClip, no sensitive flag), 33+ (both). */
        val levels = listOf(26, 27, 28, 29, 32, 33, 34)
    }
}
