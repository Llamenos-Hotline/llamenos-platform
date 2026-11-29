package org.llamenos.hotline

import android.app.AlertDialog
import android.app.Application
import android.view.WindowManager
import androidx.activity.ComponentActivity
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.annotation.Config
import org.robolectric.RobolectricTestRunner
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

/**
 * What [CaptureProtection] actually does to a window (#3167), read back off a real
 * Robolectric window rather than off the source text.
 *
 * `CaptureProtectionGuardTest` proves every Activity *calls* [CaptureProtection.apply]; this
 * proves the call sets `FLAG_SECURE`. Together they fail if any Activity can be captured —
 * without this half, emptying `apply` passed the whole JVM tier.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class CaptureProtectionTest {

    private fun secure(flags: Int): Int = flags and WindowManager.LayoutParams.FLAG_SECURE

    @Test
    fun `an activity window is not secure until protection is applied`() {
        // Baseline: the flag below comes from CaptureProtection, not from the test harness.
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).create().get()
        assertEquals(0, secure(activity.window.attributes.flags))
    }

    @Test
    fun `applying protection to an activity sets FLAG_SECURE on its window`() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).create().get()
        CaptureProtection.apply(activity)
        assertNotEquals(0, secure(activity.window.attributes.flags), "FLAG_SECURE must be set on the activity window")
    }

    @Test
    fun `the flag survives the activity's lifecycle`() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).create()
        CaptureProtection.apply(controller.get())
        controller.start().resume().pause().resume()
        assertNotEquals(0, secure(controller.get().window.attributes.flags))
    }

    @Test
    fun `a framework dialog window is protected when passed through`() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).create().resume().get()
        val dialog = AlertDialog.Builder(activity).setMessage("decrypted").create()
        val window = checkNotNull(dialog.window)
        assertEquals(0, secure(window.attributes.flags), "a dialog does not inherit the activity's flag")
        CaptureProtection.apply(window)
        assertNotEquals(0, secure(window.attributes.flags))
    }
}
