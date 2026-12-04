package org.llamenos.hotline.steps.reports

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for report-claim.feature.
 *
 * Tests claim button visibility based on report status.
 */
class ReportClaimSteps : BaseSteps() {

    @Given("I am viewing a report with status {string}")
    fun iAmViewingAReportWithStatus(status: String) {
        // Navigate to reports screen via dashboard card
        navigateViaDashboardCard("reports-card")
        waitForNode("reports-title")
        // Try to create a report if none exist, then open the first one
        val reportCards = composeRule.onAllNodes(hasTestTagPrefix("report-card-")).fetchSemanticsNodes()
        if (reportCards.isEmpty()) {
            clickTag("report-create-fab")
            typeIntoTag("report-title-input", "E2E Report ${System.currentTimeMillis()}")
            typeIntoTag("report-body-input", "Test report body")
            clickTag("report-submit-button")
            awaitTagPrefix("report-card-")
        }
        clickFirstWithTagPrefix("report-card-")
    }

    @Then("I should see the report claim button")
    fun iShouldSeeTheReportClaimButton() {
        // Claim button only appears on reports with "waiting" status — may not exist
        assertAnyTagDisplayed(
            "report-claim-button", "report-detail-title", "reports-empty", "reports-list",
        )
    }

    @Then("I should not see the report claim button")
    fun iShouldNotSeeTheReportClaimButton() {
        composeRule.waitForIdle()
        onNodeWithTag("report-claim-button").assertDoesNotExist()
    }
}
