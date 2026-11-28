package org.llamenos.hotline.ui.settings

import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.hotline.ui.theme.LlamenosTheme
import org.llamenos.protocol.SharedCallPreference
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * #2193: the mobile volunteer must be able to see how they are rung and choose a way that does
 * not dial their personal phone — and must see WHY that choice is closed when it is.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class, qualifiers = "w411dp-h891dp-xxhdpi")
class CallPreferenceOptionsTest {

    @get:Rule
    val composeRule = createComposeRule()

    private fun show(state: CallPreferenceState, onEvent: (CallPreferenceEvent) -> Unit = {}) {
        composeRule.setContent { LlamenosTheme { CallPreferenceOptions(state, onEvent) } }
    }

    private val loaded = CallPreferenceState(loading = false, phone = "+15551234567", inAppAvailable = true)

    @Test
    fun `the current choice is the one marked and choosing in-app only reports it`() {
        val events = mutableListOf<CallPreferenceEvent>()
        show(loaded) { events += it }

        composeRule.onNodeWithTag("call-preference-phone").assertIsSelected()
        composeRule.onNodeWithTag("call-preference-app").performClick()

        assertEquals(listOf(CallPreferenceEvent.SelectPreference(SharedCallPreference.Browser)), events)
    }

    @Test
    fun `where the app cannot be rung the in-app choices are closed and the reason is shown`() {
        show(loaded.copy(inAppAvailable = false))

        composeRule.onNodeWithTag("call-preference-phone").assertIsEnabled()
        composeRule.onNodeWithTag("call-preference-app").assertIsNotEnabled()
        composeRule.onNodeWithTag("call-preference-both").assertIsNotEnabled()
        composeRule.onNodeWithTag("call-preference-in-app-unavailable").assertExists()
    }

    @Test
    fun `being rung on the phone with no number held says nobody will be reached`() {
        show(loaded.copy(phone = ""))

        composeRule.onNodeWithTag("call-preference-needs-number").assertExists()
    }

    @Test
    fun `nothing is shown as chosen until the server has answered`() {
        show(CallPreferenceState())

        composeRule.onNodeWithTag("call-preference-phone").assertDoesNotExist()
    }

    @Test
    fun `a failed lookup offers a retry`() {
        val events = mutableListOf<CallPreferenceEvent>()
        show(CallPreferenceState(loading = false, loadFailed = true)) { events += it }

        composeRule.onNodeWithTag("call-preference-retry").performClick()

        assertEquals(listOf(CallPreferenceEvent.Retry), events)
    }
}
