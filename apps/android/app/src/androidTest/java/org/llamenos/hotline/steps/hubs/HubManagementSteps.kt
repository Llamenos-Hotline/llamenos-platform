package org.llamenos.hotline.steps.hubs

import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollToNode
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks

/**
 * Step definitions for hub-management.feature scenarios.
 *
 * Covers: navigation to hub management, the scenario hub's card in the hub list,
 * its active hub indicator, and create hub button.
 *
 * The feature's background logs in as a registered admin: a device the server does not
 * know has every request refused, and the screen then shows an error instead of hubs.
 *
 * Hub management is accessed via Settings > Hub section (collapsible) > Hub card.
 * The hub section starts collapsed (AnimatedVisibility), so we must expand it first.
 */
class HubManagementSteps : BaseSteps() {

    // ---- When ----

    @When("I navigate to hub management")
    fun iNavigateToHubManagement() {
        // Hub list is accessed via the "hubs-card" quick action on the Dashboard,
        // NOT via Settings. settings-hub-card is just a display card with no click handler.
        navigateViaDashboardCard("hubs-card")

        // Wait for the hubs screen to load. The TopAppBar title ("hubs-title") is
        // always rendered regardless of data loading state. Allow extra time on CI
        // where navigation transitions take longer with software rendering.
        composeRule.waitUntil(20_000) {
            composeRule.onAllNodesWithTag("hubs-title").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("hubs-list").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("hubs-loading").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("hubs-empty").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("hubs-error").fetchSemanticsNodes().isNotEmpty()
        }
    }

    // ---- Then ----

    @Then("I should see the hubs screen")
    fun iShouldSeeTheHubsScreen() {
        assertAnyTagDisplayed("hubs-title")
    }

    @Then("I should see the scenario hub in the hub list")
    fun iShouldSeeTheScenarioHubInTheHubList() {
        val hubName = scenarioHubName()
        awaitLoadedHubList()
        val card = scenarioHubCard(hubName)
        scrollToScenarioHub(hubName)
        if (composeRule.onAllNodes(card, useUnmergedTree = true).fetchSemanticsNodes().isEmpty()) {
            throw AssertionError("The hub list has no card for the scenario hub '$hubName'. On screen: ${tagsOnScreen()}")
        }
        composeRule.onAllNodes(card, useUnmergedTree = true)[0].assertIsDisplayed()
    }

    @Then("the scenario hub should have the active indicator")
    fun theScenarioHubShouldHaveTheActiveIndicator() {
        val hubName = scenarioHubName()
        awaitLoadedHubList()
        scrollToScenarioHub(hubName)
        // The Card is clickable, which merges its children's tags: only the unmerged tree
        // shows which card the indicator belongs to.
        val activeCard = scenarioHubCard(hubName) and hasAnyDescendant(hasTestTag("hub-active-indicator"))
        try {
            composeRule.waitUntil(5_000) {
                composeRule.onAllNodes(activeCard, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            val indicators = composeRule.onAllNodesWithTag("hub-active-indicator", useUnmergedTree = true)
                .fetchSemanticsNodes().size
            throw AssertionError(
                "The scenario hub '$hubName' is the active hub but its card shows no active indicator " +
                    "($indicators indicator(s) on screen). On screen: ${tagsOnScreen()}",
                e,
            )
        }
        composeRule.onAllNodes(activeCard, useUnmergedTree = true)[0].assertIsDisplayed()
    }

    private fun scenarioHubName(): String =
        ScenarioHooks.currentHubName.also {
            check(it.isNotEmpty()) { "No scenario hub name — ScenarioHooks.createScenarioHub() must run first" }
        }

    private fun scenarioHubCard(hubName: String) = hasTestTag("hub-row") and hasAnyDescendant(hasText(hubName))

    /**
     * Wait for the hub list to finish loading and return only if it shows hubs. An error
     * (an unregistered device is refused by every request) or an empty list is a failure
     * here: this scenario's hub exists and its admin is registered, so neither is valid.
     */
    private fun awaitLoadedHubList() {
        try {
            composeRule.waitUntil(15_000) {
                tagExists("hubs-list") || tagExists("hubs-error") || tagExists("hubs-empty")
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The hub list neither loaded nor failed within 15s. On screen: ${tagsOnScreen()}", e)
        }
        if (tagExists("hubs-error")) {
            throw AssertionError("The hub list shows an error instead of hubs: ${textUnder("hubs-error")}")
        }
        if (tagExists("hubs-empty")) {
            throw AssertionError("The hub list is empty although the scenario hub '${ScenarioHooks.currentHubName}' exists")
        }
    }

    /** A super-admin lists every hub on the server, so the scenario hub may be below the fold. */
    private fun scrollToScenarioHub(hubName: String) {
        try {
            onNodeWithTag("hubs-list").performScrollToNode(hasText(hubName))
        } catch (e: AssertionError) {
            throw AssertionError("The hub list does not contain the scenario hub '$hubName'", e)
        }
        composeRule.waitForIdle()
    }

    private fun textUnder(tag: String): String {
        fun texts(node: SemanticsNode): List<String> =
            (node.config.getOrNull(SemanticsProperties.Text)?.map { it.text } ?: emptyList()) +
                node.children.flatMap { texts(it) }
        return composeRule.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes()
            .flatMap { texts(it) }
            .joinToString(" | ")
            .ifEmpty { "(no text)" }
    }

    @Then("the create hub button should be visible")
    fun theCreateHubButtonShouldBeVisible() {
        assertAnyTagDisplayed("hub-create-fab")
    }
}
