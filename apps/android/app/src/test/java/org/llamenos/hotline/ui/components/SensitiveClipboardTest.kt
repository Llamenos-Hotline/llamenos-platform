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

private class SensitiveClipboardTestApp : Application()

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
    }

    private fun helper(sdkInt: Int = 34) = SensitiveClipboard(
        clipboard = clipboard,
        handler = Handler(Looper.getMainLooper()),
        sdkInt = sdkInt,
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
