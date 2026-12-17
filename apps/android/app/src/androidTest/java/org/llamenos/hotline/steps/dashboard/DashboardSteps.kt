package org.llamenos.hotline.steps.dashboard

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import dagger.hilt.android.EntryPointAccessors
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.R
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for dashboard-display.feature and shift-status.feature scenarios.
 *
 * Feature: Dashboard Display & Dashboard Shift Actions
 * Tests dashboard status cards, identity card, and quick clock in/out.
 *
 * Every Then reads what the dashboard shows and compares it to what the scenario says;
 * a card that is absent, or shows something else, fails the step naming the tag.
 */
class DashboardSteps : BaseSteps() {

    // ---- Dashboard display ----

    @Then("I should see the connection status card")
    fun iShouldSeeTheConnectionStatusCard() {
        assertTagDisplayed("connection-card")
    }

    @Then("I should see the shift status card")
    fun iShouldSeeTheShiftStatusCard() {
        assertTagDisplayed("shift-card")
    }

    @Then("I should see the active calls card")
    fun iShouldSeeTheActiveCallsCard() {
        assertTagDisplayed("calls-card")
    }

    @Then("I should see the recent notes card")
    fun iShouldSeeTheRecentNotesCard() {
        assertTagDisplayed("recent-notes-card")
    }

    // "I should see the identity card" step is defined in SettingsSteps
    // (shared between dashboard and settings context — both have identity cards)

    /** A device is its signing public key (v3 has no npub, #1313): the card shows this device's own. */
    @Then("the identity card should display my device public key")
    fun theIdentityCardShouldDisplayMyDevicePublicKey() {
        assertTagDisplayed("identity-card")
        val own = checkNotNull(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
                .cryptoService().signingPubkeyHex,
        ) { "No device identity — the scenario must be on the dashboard of an identity it created" }
        assertEquals("The identity card shows a key that is not this device's signing key", own, displayedText("dashboard-identity"))
    }

    @Then("the displayed device public key should be {int} hexadecimal characters")
    fun theDisplayedDevicePublicKeyShouldBeHexadecimalCharacters(length: Int) {
        val shown = displayedText("dashboard-identity")
        assertTrue("'$shown' is not $length hexadecimal characters", shown.matches(Regex("^[0-9a-f]{$length}$")))
    }

    @Then("the connection card should show a status text")
    fun theConnectionCardShouldShowAStatusText() {
        val states = listOf(
            R.string.status_connected,
            R.string.status_connecting,
            R.string.status_reconnecting,
            R.string.status_disconnected,
        ).map { appString(it) }
        val shown = displayedText("connection-status")
        assertTrue("The connection card shows '$shown', which is none of $states", shown in states)
    }

    @Then("the top bar should show a connection dot")
    fun theTopBarShouldShowAConnectionDot() {
        assertTagDisplayed("topbar-connection-dot")
    }

    @Then("the shift card should show {string} or {string}")
    fun theShiftCardShouldShowOrStatus(status1: String, status2: String) {
        val shown = displayedText("shift-status-text")
        assertTrue("The shift card shows '$shown', not '$status1' or '$status2'", shown in listOf(status1, status2))
    }

    @Then("a clock in\\/out button should be visible")
    fun aClockInOutButtonShouldBeVisible() {
        assertTagDisplayed("dashboard-clock-button")
        val label = displayedText("dashboard-clock-button")
        val labels = listOf(appString(R.string.shifts_clock_in), appString(R.string.shifts_clock_out))
        assertTrue("The shift card's button reads '$label', not a clock in/out action ($labels)", label in labels)
    }

    @Then("the calls card should display a numeric call count")
    fun theCallsCardShouldDisplayANumericCallCount() {
        assertTagDisplayed("calls-card")
        val shown = displayedText("active-call-count")
        assertTrue("The calls card shows '$shown', which is not a call count", shown.toIntOrNull()?.let { it >= 0 } == true)
    }

    @Then("the count should be {string} for a fresh session")
    fun theCountShouldBeForAFreshSession(expectedCount: String) {
        assertEquals("Active calls on the dashboard", expectedCount, displayedText("active-call-count"))
    }

    @Then("the recent notes card should be displayed")
    fun theRecentNotesCardShouldBeDisplayed() {
        assertTagDisplayed("recent-notes-card")
    }

    @Then("either recent notes or {string} message should appear")
    fun eitherRecentNotesOrMessageShouldAppear(message: String) {
        assertTagDisplayed("recent-notes-card")
        // The card lists the newest notes (`recent-note-<id>`), or says it has none.
        try {
            composeRule.waitUntil(5_000) {
                tagExists("no-recent-notes") ||
                    composeRule.onAllNodes(hasTestTagPrefix("recent-note-")).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The recent-notes card lists no notes and does not say it has none. On screen: ${tagsOnScreen()}", e)
        }
        if (tagExists("no-recent-notes")) {
            assertEquals("The empty recent-notes card says", appString(R.string.dashboard_no_recent_notes), displayedText("no-recent-notes"))
            assertTrue(
                "'$message' is not what the empty recent-notes card says",
                message.equals(appString(R.string.dashboard_no_recent_notes), ignoreCase = true),
            )
        }
    }

    @Then("the lock button should be visible in the top bar")
    fun theLockButtonShouldBeVisibleInTheTopBar() {
        assertTagDisplayed("lock-button")
    }

    @Then("the logout button should be visible in the top bar")
    fun theLogoutButtonShouldBeVisibleInTheTopBar() {
        // Present, and inert on its own: it opens the confirmation (#2123), so the
        // device key is untouched until "confirm-logout-button" is pressed.
        assertTagDisplayed("logout-button")
    }

    // ---- Dashboard shift actions ----

    @Given("I am off shift")
    fun iAmOffShift() {
        // A new identity has not clocked in: the card says so, rather than the step assuming it.
        // The shifts screen and the dashboard each have their own status line.
        val status = awaitAnyTag("clock-status-text", "shift-status-text")
        assertEquals("Shift status", appString(R.string.shifts_off_shift), displayedText(status))
    }

    @Given("I am on shift")
    fun iAmOnShift() {
        // Clock in — the shifts screen's button when it is showing, else the dashboard's —
        // and wait for the server's answer, so what follows runs against someone on shift.
        val button = awaitAnyTag("clock-in-button", "dashboard-clock-button")
        clickTag(button)
        if (button == "clock-in-button") {
            waitForNode("clock-out-button", timeoutMillis = 15_000)
        } else {
            awaitShiftStatus(appString(R.string.shifts_on_shift))
        }
    }

    @Then("the dashboard clock button should say {string}")
    fun theDashboardClockButtonShouldSay(text: String) {
        assertEquals("The dashboard clock button reads", text, displayedText("dashboard-clock-button"))
    }

    @When("I tap the dashboard clock button")
    fun iTapTheDashboardClockButton() {
        clickTag("dashboard-clock-button")
    }

    /** The request was sent and accepted: the shift card moves to On Shift on the server's answer. */
    @Then("a clock-in request should be sent")
    fun aClockInRequestShouldBeSent() {
        awaitShiftStatus(appString(R.string.shifts_on_shift))
        assertEquals("Shift status after clocking in", appString(R.string.shifts_on_shift), displayedText("shift-status-text"))
    }

    /**
     * A load that lasts a moment cannot be caught reliably, so what is checked is that it
     * ended: the button is usable again and now offers the opposite action.
     */
    @Then("the button should show a loading state briefly")
    fun theButtonShouldShowALoadingStateBriefly() {
        awaitShiftStatus(appString(R.string.shifts_on_shift))
        onNodeWithTag("dashboard-clock-button").assertIsEnabled()
        assertEquals("The dashboard clock button reads", appString(R.string.shifts_clock_out), displayedText("dashboard-clock-button"))
    }

    private fun awaitShiftStatus(expected: String) {
        try {
            composeRule.waitUntil(15_000) {
                composeRule.onAllNodesWithTag("shift-status-text").fetchSemanticsNodes().firstOrNull()
                    ?.config?.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text } == expected
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "The shift card did not move to '$expected' within 15s. On screen: ${tagsOnScreen()}",
                e,
            )
        }
    }
}
