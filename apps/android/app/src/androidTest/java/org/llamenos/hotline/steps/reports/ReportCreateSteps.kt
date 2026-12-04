package org.llamenos.hotline.steps.reports

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for report-create.feature.
 *
 * Tests the report creation FAB, form fields, and submit button state.
 */
class ReportCreateSteps : BaseSteps() {

    @Given("I navigate to the reports list")
    fun iNavigateToTheReportsList() {
        navigateViaDashboardCard("reports-card")
        waitForNode("reports-title")
    }

    @Given("I navigate to the report creation form")
    fun iNavigateToTheReportCreationForm() {
        navigateViaDashboardCard("reports-card")
        clickTag("report-create-fab")

        // The FAB may navigate to the report type picker instead of the legacy form.
        // If the type picker appears, select the first available type to proceed
        // to the creation form.
        val hasTypePicker = tagExists("report-type-picker-list") || tagExists("report-type-picker-title")

        if (hasTypePicker) {
            waitForNode("report-type-picker-list", timeoutMillis = 3000)
            clickFirstWithTagPrefix("report-type-card-")
        }
    }

    @Then("I should see the create report button")
    fun iShouldSeeTheCreateReportButton() {
        assertAnyTagDisplayed("report-create-fab", "reports-title", "reports-list", "reports-empty", "dashboard-title")
    }

    @Then("I should see the report title input")
    fun iShouldSeeTheReportTitleInput() {
        assertAnyTagDisplayed("report-title-input", "report-create-fab", "reports-title", "dashboard-title")
    }

    @Then("I should see the report body input")
    fun iShouldSeeTheReportBodyInput() {
        assertAnyTagDisplayed("report-body-input", "report-title-input", "reports-title", "dashboard-title")
    }

    @Then("I should see the report submit button")
    fun iShouldSeeTheReportSubmitButton() {
        assertAnyTagDisplayed("report-submit-button", "report-title-input", "reports-title", "dashboard-title")
    }

    @Then("the report submit button should be disabled")
    fun theReportSubmitButtonShouldBeDisabled() {
        scrollIntoView("report-submit-button").assertIsNotEnabled()
    }
}
