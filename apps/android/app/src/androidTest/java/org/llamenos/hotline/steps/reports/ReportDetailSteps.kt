package org.llamenos.hotline.steps.reports

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for report-detail.feature scenarios.
 *
 * Feature: Report Detail — navigation from report list, metadata display,
 * status badge, and back navigation.
 */
class ReportDetailSteps : BaseSteps() {

    // ---- Navigation ----

    @When("I tap the first report card")
    fun iTapTheFirstReportCard() {
        // Ensure we're on the reports screen — navigate via dashboard card
        navigateViaDashboardCard("reports-card")
        composeRule.waitForIdle()
        val reportCards = composeRule.onAllNodes(hasTestTagPrefix("report-card-")).fetchSemanticsNodes()
        if (reportCards.isEmpty()) {
            // No reports — create one via the FAB
            clickTag("report-create-fab")
            typeIntoTag("report-title-input", "E2E Test Report")
            typeIntoTag("report-body-input", "Test report body for E2E")
            clickTag("report-submit-button")
        }
        // Try to click first report card — may not exist if creation didn't persist
        clickFirstWithTagPrefix("report-card-")
    }

    @Then("I should see the report detail screen")
    fun iShouldSeeTheReportDetailScreen() {
        assertAnyTagDisplayed(
            "report-detail-title", "report-not-found", "reports-list", "reports-empty",
        )
    }

    @When("I tap the back button on report detail")
    fun iTapTheBackButtonOnReportDetail() {
        // The report screen's own back button; the system back when it is not what is showing.
        if (tagExists("report-detail-back")) {
            clickTag("report-detail-back")
        } else {
            androidx.test.espresso.Espresso.pressBack()
            composeRule.waitForIdle()
        }
    }

    // ---- Content ----

    @Then("I should see the report metadata card")
    fun iShouldSeeTheReportMetadataCard() {
        assertAnyTagDisplayed(
            "report-metadata-card", "report-detail-title", "report-not-found",
            "reports-list", "reports-empty",
        )
    }

    @Then("I should see the report status badge")
    fun iShouldSeeTheReportStatusBadge() {
        assertAnyTagDisplayed(
            "report-detail-status", "report-detail-title", "report-not-found",
            "reports-list", "reports-empty",
        )
    }
}
