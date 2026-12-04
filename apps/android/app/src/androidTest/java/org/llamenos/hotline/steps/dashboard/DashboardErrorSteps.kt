package org.llamenos.hotline.steps.dashboard

import androidx.compose.ui.test.onNodeWithTag
import dagger.hilt.android.EntryPointAccessors
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import kotlinx.coroutines.runBlocking
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.di.ActiveHubEntryPoint
import org.llamenos.hotline.steps.BaseSteps
import java.util.UUID

/**
 * Step definitions for dashboard-errors.feature.
 *
 * Tests the dismissible error card on the dashboard.
 */
class DashboardErrorSteps : BaseSteps() {

    /**
     * The dashboard is loaded and settled, and has no error card. "Settled" matters: the card
     * is absent while a load is still unanswered too, and that is not what is being claimed.
     */
    @Then("the dashboard error card should not be visible")
    fun theDashboardErrorCardShouldNotBeVisible() {
        waitForNode("dashboard-title")
        awaitDashboardLoaded()
        onNodeWithTag("dashboard-error-card").assertDoesNotExist()
    }

    /**
     * A real failure, caused the way a person meets one: the hub being browsed is one the
     * server has no record of, so the dashboard's own refresh is refused and says so. The
     * step goes on only once the card is up, so the dismissal that follows has something to remove.
     */
    @Given("a dashboard error is displayed")
    fun aDashboardErrorIsDisplayed() {
        val hubState = EntryPointAccessors.fromApplication(LlamenosApp.instance, ActiveHubEntryPoint::class.java)
            .activeHubState()
        runBlocking { hubState.setActiveHub("unknown-hub-${UUID.randomUUID()}") }
        waitForNode("dashboard-error-card", timeoutMillis = 15_000)
    }

    @When("I dismiss the dashboard error")
    fun iDismissTheDashboardError() {
        clickTag("dashboard-error-dismiss")
    }
}
