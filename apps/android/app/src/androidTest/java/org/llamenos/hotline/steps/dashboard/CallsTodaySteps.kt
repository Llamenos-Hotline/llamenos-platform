package org.llamenos.hotline.steps.dashboard

import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertTrue
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for calls-today.feature.
 */
class CallsTodaySteps : BaseSteps() {

    @Then("I should see the calls today count on the dashboard")
    fun iShouldSeeTheCallsTodayCountOnTheDashboard() {
        assertTagDisplayed("calls-today-count")
        val shown = displayedText("calls-today-count")
        assertTrue("The calls-today count reads '$shown', which is not a count", shown.toIntOrNull()?.let { it >= 0 } == true)
    }

    /**
     * The gesture a volunteer makes: a real touch swipe down the page (`input swipe` — a
     * Compose-injected swipe never started the dashboard's refresh), then the wait for the
     * load it starts to finish. The load is over within a few hundred milliseconds of the
     * finger lifting, shorter than any poll could catch it running, so the step waits for
     * the dashboard to be settled rather than for the load to be seen.
     */
    @When("I pull to refresh the dashboard")
    fun iPullToRefreshTheDashboard() {
        swipeDownOver("dashboard-pull-refresh")
        awaitDashboardLoaded()
    }
}
