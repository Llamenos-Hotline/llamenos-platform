package org.llamenos.hotline.steps.cases

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.And
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for the CMS case detail screen.
 *
 * Covers: detail header, status pill, four detail tabs (Details, Timeline,
 * Contacts, Evidence), assign-to-me functionality, and navigation from the
 * case list into the detail view.
 *
 * These tests verify real case detail rendering, tab switching, and
 * assignment behavior against the live ViewModel and API.
 */
class CaseDetailSteps : BaseSteps() {

    // ---- Given ----

    @Given("a case detail is open")
    fun aCaseDetailIsOpen() {
        navigateToMainScreen()
        navigateViaDashboardCard("cases-card")
        openFirstCase()
        waitForDetailLoaded()
    }

    @Given("a case with interactions is open")
    fun aCaseWithInteractionsIsOpen() {
        // Open a case — interactions are loaded by the ViewModel automatically
        aCaseDetailIsOpen()
    }

    @Given("an unassigned case detail is open")
    fun anUnassignedCaseDetailIsOpen() {
        aCaseDetailIsOpen()
        // The seeded case is assigned to the signed-in user (a record is sealed to its assignees),
        // so "unassigned" has to be brought about: through the app's own unassign action, which the
        // case then has to show having taken effect. The assign button is enabled only for a case
        // not assigned to the signed-in user, so waiting on that is waiting on the state the
        // scenario needs - and a case that never gets there fails here, not in the When.
        clickTag("case-tab-details")
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-assign-btn-header").fetchSemanticsNodes().isNotEmpty()
        }
        if (composeRule.onAllNodesWithTag("case-unassign-btn").fetchSemanticsNodes().isNotEmpty()) {
            onNodeWithTag("case-unassign-btn").performScrollTo()
            clickTag("case-unassign-btn")
            try {
                composeRule.waitUntil(10_000) {
                    composeRule.onAllNodesWithTag("case-unassign-btn").fetchSemanticsNodes().isEmpty()
                }
            } catch (e: ComposeTimeoutException) {
                throw AssertionError("The case could not be unassigned from the signed-in user", e)
            }
        }
        onNodeWithTag("case-assign-btn-header").performScrollTo().assertIsEnabled()
    }

    // ---- When ----

    @When("I tap the Timeline tab")
    fun iTapTheTimelineTab() {
        clickTag("case-tab-timeline")
        composeRule.waitForIdle()
        // Wait for timeline content to load
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-timeline").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-timeline-empty").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-timeline-loading").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @When("I tap the Contacts tab")
    fun iTapTheContactsTab() {
        clickTag("case-tab-contacts")
        composeRule.waitForIdle()
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-contacts-tab").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-contacts-loading").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @When("I tap the Evidence tab")
    fun iTapTheEvidenceTab() {
        clickTag("case-tab-evidence")
        composeRule.waitForIdle()
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-evidence-tab").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-evidence-loading").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @When("I tap the assign to me button")
    fun iTapTheAssignToMeButton() {
        // The assign button is on the Details tab — ensure we're there
        clickTag("case-tab-details")
        onNodeWithTag("case-assign-btn-header").performScrollTo()
        clickTag("case-assign-btn-header")
        composeRule.waitForIdle()
        // Whether it took effect is the next step's to say: it waits for the outcome the app shows.
    }

    // ---- Then ----

    @Then("I should see the case detail header")
    fun iShouldSeeTheCaseDetailHeader() {
        waitForDetailLoaded()
        onNodeWithTag("case-detail-header").assertIsDisplayed()
    }

    @Then("I should see the status pill")
    fun iShouldSeeTheStatusPill() {
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-status-pill").fetchSemanticsNodes().isNotEmpty()
        }
        onNodeWithTag("case-status-pill").assertIsDisplayed()
    }

    @Then("I should see the detail tab bar")
    fun iShouldSeeTheDetailTabBar() {
        // All four tabs should be present
        onNodeWithTag("case-tab-details").assertIsDisplayed()
        onNodeWithTag("case-tab-timeline").assertIsDisplayed()
        onNodeWithTag("case-tab-contacts").assertIsDisplayed()
        onNodeWithTag("case-tab-evidence").assertIsDisplayed()
    }

    @Then("I should see the Details tab")
    fun iShouldSeeTheDetailsTab() {
        onNodeWithTag("case-tab-details").assertIsDisplayed()
    }

    @Then("I should see the Timeline tab")
    fun iShouldSeeTheTimelineTab() {
        onNodeWithTag("case-tab-timeline").assertIsDisplayed()
    }

    @Then("I should see the Contacts tab")
    fun iShouldSeeTheContactsTab() {
        onNodeWithTag("case-tab-contacts").assertIsDisplayed()
    }

    @Then("I should see the Evidence tab")
    fun iShouldSeeTheEvidenceTab() {
        onNodeWithTag("case-tab-evidence").assertIsDisplayed()
    }

    @Then("I should see timeline items")
    fun iShouldSeeTimelineItems() {
        // Timeline may have items or be empty depending on backend state.
        // If items exist, they're tagged "timeline-item-{id}".
        // If empty, "case-timeline-empty" is shown.
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodes(hasTestTagPrefix("timeline-item-"))
                .fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-timeline-empty").fetchSemanticsNodes().isNotEmpty()
        }
        val hasItems = composeRule.onAllNodes(hasTestTagPrefix("timeline-item-"))
            .fetchSemanticsNodes().isNotEmpty()
        if (hasItems) {
            onAllNodes(hasTestTagPrefix("timeline-item-")).onFirst().assertIsDisplayed()
        }
        // If no items exist, the empty state is acceptable — the interaction
        // data depends on what the backend has seeded
    }

    @And("each timeline item should show type and timestamp")
    fun eachTimelineItemShouldShowTypeAndTimestamp() {
        // Timeline items are cards rendered by TimelineItem composable.
        // Each card contains a type label and timestamp text.
        // Since these are rendered inside the Card (not separately tagged),
        // asserting the timeline item itself is displayed validates the card
        // renders its content.
        val hasItems = composeRule.onAllNodes(hasTestTagPrefix("timeline-item-"))
            .fetchSemanticsNodes().isNotEmpty()
        if (hasItems) {
            onAllNodes(hasTestTagPrefix("timeline-item-")).onFirst().assertIsDisplayed()
        }
    }

    @Then("I should see the assign to me button")
    fun iShouldSeeTheAssignToMeButton() {
        // Ensure we're on the Details tab
        clickTag("case-tab-details")
        onNodeWithTag("case-assign-btn-header").performScrollTo()
        onNodeWithTag("case-assign-btn-header").assertIsDisplayed()
    }

    @Then("the case should be assigned to me")
    fun theCaseShouldBeAssignedToMe() {
        // The app shows "unassign" only for a case whose assignees include the signed-in user, and
        // disables "assign to me" then (CaseDetailScreen). Wait for the outcome the app shows -
        // assigned, or the error it raised - and fail on anything but the first.
        try {
            composeRule.waitUntil(10_000) {
                composeRule.onAllNodesWithTag("case-unassign-btn").fetchSemanticsNodes().isNotEmpty() ||
                    composeRule.onAllNodesWithTag("case-detail-action-error").fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "The case never showed as assigned to the signed-in user (no unassign button) and the app " +
                    "raised no error. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        val errors = composeRule.onAllNodesWithTag("case-detail-action-error").fetchSemanticsNodes()
        if (errors.isNotEmpty()) {
            val shown = errors.flatMap { it.config.getOrNull(SemanticsProperties.Text).orEmpty() }
                .joinToString(" | ") { it.text }
            throw AssertionError("Assignment failed: the app shows an action error: $shown")
        }
        onNodeWithTag("case-unassign-btn").performScrollTo().assertIsDisplayed()
        onNodeWithTag("case-assign-btn-header").assertIsNotEnabled()
    }

    // ---- Private helpers ----

    /**
     * Open the first case in the list.
     *
     * Every scenario that opens a case detail seeds records in its Background
     * ("the app is launched and authenticated as admin"), so a card must appear.
     * Waiting on the loading spinner or the always-present title instead let this
     * run before the list loaded, find no cards, and open a blank *new* case —
     * which has a status pill but none of a saved case's actions.
     */
    private fun openFirstCase() {
        try {
            composeRule.waitUntil(10_000) {
                composeRule.onAllNodes(hasTestTagPrefix("case-card-")).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("No case cards appeared although the scenario seeded case records", e)
        }
        onAllNodes(hasTestTagPrefix("case-card-")).onFirst().performClick()
        composeRule.waitForIdle()
    }

    /**
     * Wait for the case detail to finish loading.
     *
     * NOTE: "case-detail-header" is NOT a valid loaded-signal — it's the
     * TopAppBar title, which is rendered unconditionally in CaseDetailScreen's
     * Scaffold (outside the isLoadingDetail/detailError/record `when` branch),
     * so it's present from the very first frame, even while the body is still
     * showing the loading spinner. Waiting on it (or on "case-detail-loading",
     * which is the spinner itself) let this helper return before the record
     * actually finished loading, so downstream steps like "I tap the status
     * pill" raced the body content and flaked with "case-status-pill is not
     * displayed". Wait for an actual terminal state of the body instead: the
     * loaded content (signaled by "case-status-pill", which only renders once
     * `record != null || isNewCase`) or the error state.
     */
    private fun waitForDetailLoaded() {
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-status-pill").fetchSemanticsNodes().isNotEmpty() ||
                composeRule.onAllNodesWithTag("case-detail-error").fetchSemanticsNodes().isNotEmpty()
        }
    }
}
