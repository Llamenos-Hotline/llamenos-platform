package org.llamenos.hotline.steps.dashboard

import android.os.ParcelFileDescriptor
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.platform.app.InstrumentationRegistry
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
        waitForNode("dashboard-pull-refresh")
        swipeDownOverDashboard()
        awaitDashboardLoaded()
    }

    private fun swipeDownOverDashboard() {
        val node = onNodeWithTag("dashboard-pull-refresh").fetchSemanticsNode()
        val x = (node.positionOnScreen.x + node.size.width / 2).toInt()
        val fromY = (node.positionOnScreen.y + node.size.height * 0.2f).toInt()
        val toY = (node.positionOnScreen.y + node.size.height * 0.8f).toInt()
        val swipe = InstrumentationRegistry.getInstrumentation().uiAutomation
            .executeShellCommand("input swipe $x $fromY $x $toY 600")
        // Reading to EOF waits for the gesture to finish.
        ParcelFileDescriptor.AutoCloseInputStream(swipe).use { it.readBytes() }
        composeRule.waitForIdle()
    }
}
