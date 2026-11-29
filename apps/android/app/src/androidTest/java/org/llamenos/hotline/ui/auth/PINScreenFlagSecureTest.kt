package org.llamenos.hotline.ui.auth

import android.view.WindowManager
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.MainActivity
import kotlin.test.assertTrue

/**
 * Capture protection is a property of the window, for the activity's whole lifetime (#3167) —
 * not of the PIN screens that used to opt in one by one (#2164).
 *
 * Both tests read the real flag off the real [MainActivity] window. The second one puts a
 * non-PIN screen (a note detail) in the composition and asserts the flag is still set, which
 * is what fails if protection ever goes back to being something a screen has to request.
 * `CaptureProtectionGuardTest` (JVM) covers the other half: every declared Activity applies it.
 */
@RunWith(AndroidJUnit4::class)
class PINScreenFlagSecureTest {

    @get:Rule
    val composeRule = createAndroidComposeRule<MainActivity>()

    private fun assertWindowIsSecure(what: String) {
        composeRule.activityRule.scenario.onActivity { activity: MainActivity ->
            val flags: Int = activity.window.attributes.flags
            assertTrue(
                (flags and WindowManager.LayoutParams.FLAG_SECURE) != 0,
                "$what must be under FLAG_SECURE so it cannot be screenshotted or recorded",
            )
        }
    }

    @Test
    fun pinUnlockScreenHasFlagSecure() {
        assertWindowIsSecure("the PIN unlock screen")
    }

    @Test
    fun noteDetailScreenHasFlagSecure() {
        composeRule.setContent { Text("decrypted note body", modifier = Modifier.testTag("note-detail-text")) }
        composeRule.onNodeWithTag("note-detail-text").assertIsDisplayed()
        assertWindowIsSecure("a non-PIN screen (note detail)")
    }
}
