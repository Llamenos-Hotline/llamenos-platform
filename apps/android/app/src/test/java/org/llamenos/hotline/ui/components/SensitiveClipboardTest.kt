package org.llamenos.hotline.ui.components

import android.app.Application
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import java.util.concurrent.TimeUnit
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

internal class SensitiveClipboardTestApp : Application()

/**
 * The clipboard policy (#3169), against Robolectric's real `ClipboardManager`: every
 * copy is sensitive and expires, and expiry clears only a clip that is still ours.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = SensitiveClipboardTestApp::class)
class SensitiveClipboardTest {

    private lateinit var clipboard: ClipboardManager
    private val looper get() = shadowOf(Looper.getMainLooper())

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        clipboard = context.getSystemService(ClipboardManager::class.java)
        clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
        prefs.edit().clear().commit()
    }

    private val prefs get() = ApplicationProvider.getApplicationContext<Context>()
        .getSharedPreferences("sensitive_clipboard_test", Context.MODE_PRIVATE)

    private fun helper(
        sdkInt: Int = 34,
        board: ClipboardManager = clipboard,
        now: () -> Long = System::currentTimeMillis,
    ) = SensitiveClipboard(
        clipboard = board,
        handler = Handler(Looper.getMainLooper()),
        sdkInt = sdkInt,
        prefs = prefs,
        clock = now,
    )

    private fun onClipboard(): String? = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()

    @Test
    fun `the text lands on the clipboard intact`() {
        helper().copy(NOTE)
        assertEquals(NOTE, onClipboard())
    }

    @Test
    fun `the clip carries the sensitive flag on API 33 and later`() {
        helper().copy(NOTE)
        val extras = clipboard.primaryClipDescription?.extras
        assertTrue(extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE) == true)
    }

    @Test
    fun `the receipt states the timeout and, before API 33, that nothing protects the clip`() {
        assertEquals(
            SensitiveClipboard.Receipt(60, SensitiveClipboard.Protection.MARKED),
            helper(sdkInt = 34).copy(NOTE),
        )
        assertEquals(
            SensitiveClipboard.Receipt(60, SensitiveClipboard.Protection.NONE),
            helper(sdkInt = 30).copy(NOTE),
        )
    }

    @Test
    fun `the clip is cleared once the timeout has passed`() {
        helper().copy(NOTE)

        looper.idleFor(59, TimeUnit.SECONDS)
        assertEquals(NOTE, onClipboard())

        looper.idleFor(1, TimeUnit.SECONDS)
        assertNull(onClipboard())
    }

    @Test
    fun `a clip the user copied meanwhile is left alone`() {
        helper().copy(NOTE)
        clipboard.setPrimaryClip(ClipData.newPlainText("", "something the user copied"))

        looper.idleFor(60, TimeUnit.SECONDS)

        assertEquals("something the user copied", onClipboard())
    }

    @Test
    fun `an older copy's timer does not clear a newer copy early`() {
        val clip = helper()
        clip.copy("first")
        looper.idleFor(40, TimeUnit.SECONDS)
        clip.copy("second")

        looper.idleFor(30, TimeUnit.SECONDS) // 70 s after the first, 30 s after the second
        assertEquals("second", onClipboard())

        looper.idleFor(30, TimeUnit.SECONDS)
        assertNull(onClipboard())
    }

    @Test
    fun `an unreadable clipboard is cleared rather than trusted to be someone else's`() {
        // Android 10+ can refuse the description read from the background.
        val board = mockk<ClipboardManager>(relaxed = true)
        every { board.primaryClipDescription } returns null
        val clip = helper(board = board)
        clip.copy(NOTE)

        assertTrue(clip.clearHeld())

        verify { board.clearPrimaryClip() }
    }

    @Test
    fun `a process that died before the timer still clears the clip when the app next starts`() {
        var now = 1_000_000L
        helper(now = { now }).copy(NOTE)
        // The process dies: the timer and the in-memory nonce are gone; the clip stays.
        now += 61_000

        helper(now = { now }).recoverAfterProcessDeath()

        assertNull(onClipboard())
    }

    @Test
    fun `a restart inside the window finishes the remaining time instead of clearing early`() {
        var now = 1_000_000L
        helper(now = { now }).copy(NOTE)
        now += 20_000

        helper(now = { now }).recoverAfterProcessDeath()

        looper.idleFor(39, TimeUnit.SECONDS)
        assertEquals(NOTE, onClipboard())
        looper.idleFor(1, TimeUnit.SECONDS)
        assertNull(onClipboard())
    }

    @Test
    fun `clearIfHolds clears exactly the text it is given`() {
        val clip = helper()
        clipboard.setPrimaryClip(ClipData.newPlainText("", "other"))
        assertFalse(clip.clearIfHolds(NOTE))
        assertEquals("other", onClipboard())

        clipboard.setPrimaryClip(ClipData.newPlainText("", NOTE))
        assertTrue(clip.clearIfHolds(NOTE))
        assertNull(onClipboard())
    }

    private companion object {
        const val NOTE = "Caller reports ... (decrypted note body)"
    }
}
