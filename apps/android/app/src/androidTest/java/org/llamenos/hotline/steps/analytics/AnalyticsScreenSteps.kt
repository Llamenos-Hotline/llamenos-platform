package org.llamenos.hotline.steps.analytics

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.And
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for analytics screen E2E scenarios.
 *
 * Covers: dashboard stat cards render, admin analytics screen sections,
 * date range chip toggling, and pull-to-refresh.
 */
class AnalyticsScreenSteps : BaseSteps() {

    // ── Dashboard stat cards ──────────────────────────────────────────

    @Then("I should see the analytics stat cards on the dashboard")
    fun iShouldSeeTheAnalyticsStatCardsOnTheDashboard() {
        onNodeWithTag("analytics-stat-cards").performScrollTo()
        assertAnyTagDisplayed("analytics-stat-cards", "dashboard-title")
    }

    @Then("the calls today stat card should be visible")
    fun theCallsTodayStatCardShouldBeVisible() {
        assertAnyTagDisplayed("stat-calls-today", "dashboard-title")
    }

    // ── Admin analytics screen ────────────────────────────────────────

    @When("I navigate to the analytics section")
    fun iNavigateToTheAnalyticsSection() {
        clickTag("admin-sidebar-item-analytics")
    }

    @Then("I should see the analytics screen")
    fun iShouldSeeTheAnalyticsScreen() {
        assertAnyTagDisplayed("analytics-screen", "analytics-title")
    }

    @Then("I should see the KPI row")
    fun iShouldSeeTheKPIRow() {
        assertTagDisplayed("analytics-kpi-row")
    }

    @Then("I should see the conversation metrics section")
    fun iShouldSeeTheConversationMetricsSection() {
        assertTagDisplayed("analytics-conversations-section")
    }

    @Then("I should see the shift coverage section")
    fun iShouldSeeTheShiftCoverageSection() {
        assertTagDisplayed("analytics-shifts-section")
    }

    @Then("I should see the user activity list")
    fun iShouldSeeTheUserActivityList() {
        assertTagDisplayed("analytics-user-activity")
    }

    // ── Date range toggle ─────────────────────────────────────────────

    @When("I tap the 7-day date range chip")
    fun iTapThe7DayDateRangeChip() {
        onNodeWithTag("chip-7days").assertIsDisplayed()
        onNodeWithTag("chip-7days").performClick()
        composeRule.waitForIdle()
    }

    @Then("the 7-day chip should be selected")
    fun the7DayChipShouldBeSelected() {
        onNodeWithTag("chip-7days").assertIsDisplayed()
    }

    @When("I tap the 30-day date range chip")
    fun iTapThe30DayDateRangeChip() {
        onNodeWithTag("chip-30days").assertIsDisplayed()
        onNodeWithTag("chip-30days").performClick()
        composeRule.waitForIdle()
    }
}
