package org.llamenos.hotline.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.R
import org.llamenos.hotline.model.ActiveCall
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.hotline.ui.components.HoldBannersWhilePressed
import org.llamenos.hotline.ui.components.holdHeightWhilePressed
import org.llamenos.hotline.ui.dashboard.DashboardScreen
import org.llamenos.hotline.ui.dashboard.DashboardUiState
import org.llamenos.hotline.ui.dashboard.DashboardViewModel
import org.llamenos.hotline.ui.notes.NotesUiState
import org.llamenos.hotline.ui.notes.NotesViewModel
import org.llamenos.hotline.ui.settings.TestSettingsScreen
import org.llamenos.hotline.ui.theme.LlamenosTheme
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * A one-tap security control (Lock, Log out, Emergency wipe, Hang up) never silently fails
 * to happen (#4065).
 *
 * Each test puts a finger down on the control, makes something above it change height (a
 * banner or notice arriving, or the dashboard's error card), then moves the finger 1px (as a
 * held finger does) and lifts it, at the same place on screen. That is what dropped the M1 probe's Settings → Lock tap: the
 * button moved out from under the finger, so the UP landed outside it.
 *
 * - In the app's shell ([HoldBannersWhilePressed]), the control's action takes effect.
 * - Without it, the same shift moves the control, so the tap is lost. The control then tells
 *   the user so. These tests are also the negative control for the first group: they prove
 *   the injected shift really drops a tap that nothing holds.
 *
 * The screen is CI's emulator (320x640dp).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class, qualifiers = "w320dp-h640dp-mdpi")
class OneTapControlsTest {

    @get:Rule
    val composeRule = createComposeRule()

    private var bannerShown by mutableStateOf(false)

    private val dashboardState = MutableStateFlow(DashboardUiState())
    private val dashboardViewModel = mockk<DashboardViewModel>(relaxed = true).also {
        every { it.uiState } returns dashboardState
    }
    private val notesViewModel = mockk<NotesViewModel>(relaxed = true).also {
        every { it.uiState } returns MutableStateFlow(NotesUiState())
    }

    private val call = ActiveCall(id = "call-1", startedAt = "2026-12-24T09:00:00Z", status = "in-progress", hubId = "hub-1")

    private fun string(id: Int): String = ApplicationProvider.getApplicationContext<android.content.Context>().getString(id)

    /** A banner as tall as the pending-access notice with its fingerprint. */
    @Composable
    private fun Banner() {
        Box(Modifier.fillMaxWidth().height(200.dp).testTag("late-banner"))
    }

    /** The shell around the content, as MainScreen draws it, with or without the press hold. */
    @Composable
    private fun Shell(hold: Boolean, content: @Composable () -> Unit) {
        if (hold) HoldBannersWhilePressed(Modifier.fillMaxSize(), content) else Box(Modifier.fillMaxSize()) { content() }
    }

    /** Settings under the hub notices, as MainScreen draws every tab but the dashboard. */
    private fun setSettings(hold: Boolean, onLock: () -> Unit = {}) {
        composeRule.setContent {
            Shell(hold) {
                NoticesAboveTab(notices = { if (bannerShown) Banner() }) {
                    TestSettingsScreen(onLock = onLock)
                }
            }
        }
        composeRule.waitForIdle()
    }

    /** The dashboard under the shell's top banners (offline, incident, membership). */
    private fun setDashboard(hold: Boolean, onLock: () -> Unit = {}) {
        composeRule.setContent {
            Shell(hold) {
                Column(Modifier.fillMaxSize()) {
                    Column(Modifier.holdHeightWhilePressed()) { if (bannerShown) Banner() }
                    LlamenosTheme {
                        DashboardScreen(
                            viewModel = dashboardViewModel,
                            notesViewModel = notesViewModel,
                            onLock = onLock,
                            onLogout = {},
                            onNavigateToNotes = {},
                            onNavigateToNoteCreate = { _, _ -> },
                            onNavigateToNoteDetail = {},
                            onNavigateToCallHistory = {},
                            onNavigateToReports = {},
                            onNavigateToContacts = {},
                            onNavigateToCases = {},
                            onNavigateToBlasts = {},
                            onNavigateToHelp = {},
                        )
                    }
                }
            }
        }
        composeRule.waitForIdle()
    }

    /**
     * Finger down on [tag], then [shift] (something above it changes height), then the finger
     * lifts where it went down on screen. The gesture spans two `performTouchInput` calls, so
     * the shift is composed and laid out while the finger is down.
     */
    private fun tapWithLateShift(tag: String, scroll: Boolean, shift: () -> Unit = { bannerShown = true }) {
        val control = composeRule.onNodeWithTag(tag)
        if (scroll) control.performScrollTo()
        composeRule.waitForIdle()
        control.performTouchInput { down(center) }
        shift()
        composeRule.waitForIdle()
        // A held finger is never perfectly still: it reports small moves. With no move at all,
        // Compose judges the UP without a bounds check; the first move after the shift is what
        // finds the finger outside the control and cancels the tap. 1px is far inside touch slop.
        control.performTouchInput {
            moveBy(Offset(0f, 1f))
            up()
        }
        composeRule.waitForIdle()
    }

    private fun SemanticsNodeInteraction.top(): Float = fetchSemanticsNode().boundsInRoot.top

    /** After the finger is up, the shift did land: the control is no longer where it was. */
    private fun assertMoved(tag: String, topBefore: Float) {
        assertNotEquals("the injected shift must move $tag once the finger is up", topBefore, composeRule.onNodeWithTag(tag).top())
    }

    // ---- In the shell: the action takes effect ----

    @Test
    fun `Settings Lock locks when a hub notice lands between DOWN and UP`() {
        var locks = 0
        setSettings(hold = true, onLock = { locks++ })
        composeRule.onNodeWithTag("settings-lock-button").performScrollTo()
        val top = composeRule.onNodeWithTag("settings-lock-button").top()

        tapWithLateShift("settings-lock-button", scroll = false)

        assertEquals("the Lock tap must reach the lock", 1, locks)
        assertMoved("settings-lock-button", top)
    }

    @Test
    fun `Settings Log out asks for confirmation when a hub notice lands mid-tap`() {
        setSettings(hold = true)
        tapWithLateShift("settings-logout-button", scroll = true)
        composeRule.onNodeWithTag("logout-confirmation-dialog").assertIsDisplayed()
    }

    @Test
    fun `Settings Emergency wipe asks for confirmation when a hub notice lands mid-tap`() {
        setSettings(hold = true)
        tapWithLateShift("settings-panic-wipe-button", scroll = true)
        composeRule.onNodeWithTag("panic-wipe-dialog").assertIsDisplayed()
    }

    @Test
    fun `dashboard Lock locks when a shell banner lands between DOWN and UP`() {
        var locks = 0
        setDashboard(hold = true, onLock = { locks++ })
        val top = composeRule.onNodeWithTag("lock-button").top()

        tapWithLateShift("lock-button", scroll = false)

        assertEquals("the Lock tap must reach the lock", 1, locks)
        assertMoved("lock-button", top)
    }

    @Test
    fun `dashboard Log out asks for confirmation when a shell banner lands mid-tap`() {
        setDashboard(hold = true)
        tapWithLateShift("logout-button", scroll = false)
        composeRule.onNodeWithTag("logout-confirmation-dialog").assertIsDisplayed()
    }

    @Test
    fun `Hang up ends the call when an error card lands above it mid-tap`() {
        dashboardState.value = DashboardUiState(currentCall = call)
        setDashboard(hold = true)
        val top = composeRule.onNodeWithTag("hangup-button").top()

        tapWithLateShift("hangup-button", scroll = true) {
            dashboardState.update { it.copy(errorRes = R.string.calls_hangup_failed) }
        }

        verify(exactly = 1) { dashboardViewModel.hangupCall() }
        assertMoved("hangup-button", top)
    }

    @Test
    fun `Hang up ends the call when a shell banner lands mid-tap`() {
        dashboardState.value = DashboardUiState(currentCall = call)
        setDashboard(hold = true)
        tapWithLateShift("hangup-button", scroll = true)
        verify(exactly = 1) { dashboardViewModel.hangupCall() }
    }

    @Test
    fun `Ban and hang up asks for a reason when a shell banner lands mid-tap`() {
        dashboardState.value = DashboardUiState(currentCall = call)
        setDashboard(hold = true)
        tapWithLateShift("ban-hangup-button", scroll = true)
        // The reason dialog is the confirmation: nothing is banned or hung up by the tap alone.
        composeRule.onNodeWithTag("ban-dialog").assertIsDisplayed()
        verify(exactly = 0) { dashboardViewModel.banAndHangup(any()) }
    }

    // ---- A tap the shift did drop: the control says so ----

    @Test
    fun `a dropped Settings Lock tap says Not locked, and the next tap locks`() {
        var locks = 0
        setSettings(hold = false, onLock = { locks++ })

        tapWithLateShift("settings-lock-button", scroll = true)

        assertEquals("the unheld shift drops the tap", 0, locks)
        composeRule.onNodeWithTag("settings-lock-missed").assertIsDisplayed()
            .assertTextEquals(string(R.string.one_tap_not_locked))

        composeRule.onNodeWithTag("settings-lock-button").performScrollTo().performClick()
        composeRule.waitForIdle()
        assertEquals(1, locks)
        composeRule.onNodeWithTag("settings-lock-missed").assertDoesNotExist()
    }

    @Test
    fun `a dropped Settings Log out tap says it did not start`() {
        setSettings(hold = false)
        tapWithLateShift("settings-logout-button", scroll = true)
        composeRule.onNodeWithTag("logout-confirmation-dialog").assertDoesNotExist()
        composeRule.onNodeWithTag("settings-logout-missed").assertIsDisplayed()
            .assertTextEquals(string(R.string.one_tap_logout_not_started))
    }

    @Test
    fun `a dropped Settings Emergency wipe tap says it did not start`() {
        setSettings(hold = false)
        tapWithLateShift("settings-panic-wipe-button", scroll = true)
        composeRule.onNodeWithTag("panic-wipe-dialog").assertDoesNotExist()
        composeRule.onNodeWithTag("settings-panic-wipe-missed").assertIsDisplayed()
            .assertTextEquals(string(R.string.one_tap_panic_wipe_not_started))
    }

    @Test
    fun `a dropped dashboard Lock tap says Not locked`() {
        var locks = 0
        setDashboard(hold = false, onLock = { locks++ })
        tapWithLateShift("lock-button", scroll = false)
        assertEquals("the unheld shift drops the tap", 0, locks)
        composeRule.onNodeWithTag("lock-missed").assertIsDisplayed()
            .assertTextEquals(string(R.string.one_tap_not_locked))
    }

    @Test
    fun `a dropped dashboard Log out tap says it did not start`() {
        setDashboard(hold = false)
        tapWithLateShift("logout-button", scroll = false)
        composeRule.onNodeWithTag("logout-confirmation-dialog").assertDoesNotExist()
        composeRule.onNodeWithTag("logout-missed").assertIsDisplayed()
            .assertTextEquals(string(R.string.one_tap_logout_not_started))
    }

    @Test
    fun `a dropped Hang up tap says Call not ended`() {
        dashboardState.value = DashboardUiState(currentCall = call)
        setDashboard(hold = false)
        tapWithLateShift("hangup-button", scroll = true) {
            dashboardState.update { it.copy(errorRes = R.string.calls_hangup_failed) }
        }
        verify(exactly = 0) { dashboardViewModel.hangupCall() }
        composeRule.onNodeWithTag("hangup-missed").assertIsDisplayed()
            .assertTextEquals(string(R.string.one_tap_call_not_ended))
    }

    @Test
    fun `a dropped Ban and hang up tap says it did not open, and the next tap asks for a reason`() {
        dashboardState.value = DashboardUiState(currentCall = call)
        setDashboard(hold = false)
        tapWithLateShift("ban-hangup-button", scroll = true)
        composeRule.onNodeWithTag("ban-dialog").assertDoesNotExist()
        composeRule.onNodeWithTag("ban-hangup-missed").assertIsDisplayed()
            .assertTextEquals(string(R.string.one_tap_ban_not_started))

        composeRule.onNodeWithTag("ban-hangup-button").performScrollTo().performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("ban-dialog").assertIsDisplayed()
        composeRule.onNodeWithTag("ban-hangup-missed").assertDoesNotExist()
    }

    // ---- The user's own drag is not a missed tap ----

    @Test
    fun `dragging off Lock neither locks nor claims a missed tap`() {
        var locks = 0
        setSettings(hold = true, onLock = { locks++ })
        val lock = composeRule.onNodeWithTag("settings-lock-button").performScrollTo()
        lock.performTouchInput {
            down(center)
            moveTo(center + Offset(0f, -height * 3f))
            up()
        }
        composeRule.waitForIdle()
        assertEquals(0, locks)
        composeRule.onNodeWithTag("settings-lock-missed").assertDoesNotExist()
    }
}
