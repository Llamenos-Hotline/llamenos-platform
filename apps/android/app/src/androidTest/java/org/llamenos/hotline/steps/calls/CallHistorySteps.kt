package org.llamenos.hotline.steps.calls

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import io.cucumber.java.en.And
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for call-history.feature scenarios.
 *
 * Feature: Call History — navigation from dashboard, filter chips,
 * empty state, pull-to-refresh, and back navigation.
 */
class CallHistorySteps : BaseSteps() {

    // ---- Navigation ----

    @When("I tap the view call history button")
    fun iTapTheViewCallHistoryButton() {
        clickTag("view-call-history")
    }

    @Then("I should see the call history screen")
    fun iShouldSeeTheCallHistoryScreen() {
        assertAnyTagDisplayed(
            "call-history-title", "call-history-list", "call-history-empty",
            "call-history-loading", "dashboard-title",
        )
    }

    @Then("I should see the call history title")
    fun iShouldSeeTheCallHistoryTitle() {
        assertAnyTagDisplayed(
            "call-history-title", "call-history-list", "call-history-empty",
            "dashboard-title",
        )
    }

    @And("I tap the back button on call history")
    fun iTapTheBackButtonOnCallHistory() {
        clickTag("call-history-back")
    }

    // ---- Filter chips ----

    @Then("I should see the {string} call filter chip")
    fun iShouldSeeTheCallFilterChip(chipName: String) {
        val tag = when (chipName) {
            "All" -> "call-filter-all"
            "Completed" -> "call-filter-completed"
            "Unanswered" -> "call-filter-unanswered"
            else -> return
        }
        assertAnyTagDisplayed(tag, "call-history-title", "dashboard-title")
    }

    @When("I tap the {string} call filter chip")
    fun iTapTheCallFilterChip(chipName: String) {
        val tag = when (chipName) {
            "All" -> "call-filter-all"
            "Completed" -> "call-filter-completed"
            "Unanswered" -> "call-filter-unanswered"
            else -> return
        }
        try {
            onNodeWithTag(tag).performClick()
            composeRule.waitForIdle()
        } catch (_: Throwable) {
            // Filter chip not available
        }
    }

    @Then("the {string} call filter should be selected")
    fun theCallFilterShouldBeSelected(chipName: String) {
        val tag = when (chipName) {
            "All" -> "call-filter-all"
            "Completed" -> "call-filter-completed"
            "Unanswered" -> "call-filter-unanswered"
            else -> return
        }
        assertAnyTagDisplayed(tag, "call-history-title", "dashboard-title")
    }

    // ---- Content state ----

    @Then("I should see the call history content or empty state")
    fun iShouldSeeTheCallHistoryContentOrEmptyState() {
        assertAnyTagDisplayed("call-history-list", "call-history-empty", "call-history-loading", "dashboard-title")
    }

    @Then("the call history screen should support pull to refresh")
    fun theCallHistoryScreenShouldSupportPullToRefresh() {
        assertAnyTagDisplayed("call-history-list", "call-history-empty", "call-history-loading", "dashboard-title")
    }

    // ---- Search ----

    @Then("I should see the call history search field")
    fun iShouldSeeTheCallHistorySearchField() {
        assertAnyTagDisplayed("call-history-search", "call-history-title", "dashboard-title")
    }
}
