package org.llamenos.hotline.crypto

import android.content.Context
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.R
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.hotline.ui.LockFailureNoticeDialog
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * A lock never reports the app as locked unless the native session cleared its device keys
 * (#4065). A clear that throws is retried once; if it throws again, the app ends its process
 * instead of showing itself locked, and the next launch tells the user why it closed.
 *
 * The hard lock is the app's [ProcessHardLock]; only the call that ends the process is
 * replaced, so the record-then-end ordering checked here is the one that ships.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class)
class CryptoServiceLockTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()

    /** How many times the process would have ended. */
    private var hardLocks = 0
    /** Whether the notice was already on disk when the process would have ended. */
    private var recordedBeforeEnd: Boolean? = null
    private val hardLock = ProcessHardLock(context) {
        hardLocks++
        recordedBeforeEnd = LockFailureNotice.isRecorded(context)
    }

    private fun noticeDialog() = composeRule.setContent {
        LockFailureNoticeDialog(
            isRecorded = { LockFailureNotice.isRecorded(context) },
            onDismiss = { LockFailureNotice.clear(context) },
        )
    }

    private val unlocked = DeviceKeyState(
        deviceId = "device-1",
        signingPubkeyHex = "aa".repeat(32),
        encryptionPubkeyHex = "bb".repeat(32),
        kemPubkeyHex = "cc".repeat(1216),
    )

    private fun unlockedService(clear: () -> Unit) = CryptoService().apply {
        hardLock = this@CryptoServiceLockTest.hardLock
        clearNativeSession = clear
        adopt(unlocked)
        assertTrue("the service starts unlocked", unlockedState.value)
    }

    @Before
    fun clearNotice() {
        LockFailureNotice.clear(context)
    }

    @Test
    fun `a native lock that keeps throwing is never shown as locked, and the user is told`() {
        var clears = 0
        val service = unlockedService { clears++; throw IllegalStateException("poisoned") }

        service.lock()

        assertEquals("the clear is retried once", 2, clears)
        assertTrue("the app must not show itself locked while the keys may be in memory", service.unlockedState.value)
        assertEquals("the process is ended instead", 1, hardLocks)
        assertEquals("the notice is on disk before the process ends", true, recordedBeforeEnd)

        // The next launch says why the app closed.
        noticeDialog()
        composeRule.onNodeWithTag("lock-failed-notice").assertIsDisplayed()
        composeRule.onNodeWithText(context.getString(R.string.one_tap_lock_failed_closed)).assertIsDisplayed()
        assertTrue("showing the notice does not forget it", LockFailureNotice.isRecorded(context))
        composeRule.onNodeWithTag("lock-failed-notice-ok").performClick()
        composeRule.onNodeWithTag("lock-failed-notice").assertDoesNotExist()
        assertFalse("dismissing it does: it says so once", LockFailureNotice.isRecorded(context))
    }

    @Test
    fun `a launch that ends before the user dismisses the notice shows it again`() {
        unlockedService { throw IllegalStateException("poisoned") }.lock()

        // A launch shows the notice, and its process dies before anyone taps OK.
        noticeDialog()
        composeRule.onNodeWithTag("lock-failed-notice").assertIsDisplayed()

        assertTrue("the next launch still has it to show", LockFailureNotice.isRecorded(context))
    }

    @Test
    fun `a native lock that throws once and then clears locks normally`() {
        var clears = 0
        val service = unlockedService { if (clears++ == 0) throw IllegalStateException("transient") }

        service.lock()

        assertEquals(2, clears)
        assertFalse("the second clear took: the app is locked", service.unlockedState.value)
        assertEquals("nothing to end", 0, hardLocks)
        assertFalse("nothing to tell", LockFailureNotice.isRecorded(context))
    }

    @Test
    fun `a native lock that clears locks once, with no retry and nothing to tell`() {
        var clears = 0
        val service = unlockedService { clears++ }

        service.lock()

        assertEquals(1, clears)
        assertFalse(service.unlockedState.value)
        assertEquals(0, hardLocks)
        assertFalse(LockFailureNotice.isRecorded(context))
    }

    @Test
    fun `a launch with no recorded failure shows no notice`() {
        noticeDialog()
        composeRule.onNodeWithTag("lock-failed-notice").assertDoesNotExist()
    }
}
