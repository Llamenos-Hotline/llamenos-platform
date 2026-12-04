package org.llamenos.hotline.steps.dashboard

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for dashboard-break.feature.
 *
 * Tests the break toggle and banner on the dashboard.
 * Break button is only visible when the volunteer is on shift (server-dependent).
 */
class DashboardBreakSteps : BaseSteps() {

    @Given("the volunteer is on shift")
    fun theVolunteerIsOnShift() {
        // Clock in via the dashboard clock button, and go on once the server has taken it:
        // the break button is only there for a volunteer who is on shift.
        clickTag("dashboard-clock-button")
        waitForNode("dashboard-break-button", timeoutMillis = 15_000)
    }

    @Given("the volunteer is on break")
    fun theVolunteerIsOnBreak() {
        // Clock in first, then toggle break; the banner is the app saying the server took it.
        theVolunteerIsOnShift()
        clickTag("dashboard-break-button")
        try {
            waitForNode("break-banner", timeoutMillis = 15_000)
        } catch (e: AssertionError) {
            // When the server refuses the break, the card says what the app told the volunteer.
            val said = if (tagExists("dashboard-error-text")) displayedText("dashboard-error-text") else "nothing"
            throw AssertionError("The break was not taken; the dashboard said: $said", e)
        }
    }

    @Then("I should see the break toggle button")
    fun iShouldSeeTheBreakToggleButton() {
        assertTagDisplayed("dashboard-break-button")
    }

    @Then("I should see the on-break banner")
    fun iShouldSeeTheOnBreakBanner() {
        assertTagDisplayed("break-banner")
    }
}
