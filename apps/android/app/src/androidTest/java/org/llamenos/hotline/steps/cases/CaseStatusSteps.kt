package org.llamenos.hotline.steps.cases

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import io.cucumber.java.en.And
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for status changes via the QuickStatusSheet.
 *
 * Covers: opening the status picker from the status pill, verifying
 * status options are listed, selecting a different status, and verifying
 * the status pill updates after the change.
 *
 * Status changes trigger a PATCH /api/records/:id call and create a
 * status_change interaction in the timeline.
 */
class CaseStatusSteps : BaseSteps() {

    // ---- When ----

    @When("I tap the status pill")
    fun iTapTheStatusPill() {
        // Defensive wait: the case detail body (which hosts the status pill)
        // loads asynchronously after "a case detail is open" navigates in.
        // Don't rely solely on the Given step's own wait — assert here too so
        // this step is robust regardless of what precedes it.
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-status-pill").fetchSemanticsNodes().isNotEmpty()
        }
        onNodeWithTag("case-status-pill").assertIsDisplayed()
        clickTag("case-status-pill")
        composeRule.waitForIdle()
    }

    @When("I select a different status")
    fun iSelectADifferentStatus() {
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTag("status-sheet-title").fetchSemanticsNodes().isNotEmpty()
        }
        val pillBefore = mergedTextOf("case-status-pill")
        // Pick an option whose label differs from the current one by what the user reads, not by
        // position: the first listed option is not necessarily the current status. A case whose
        // entity type offers no other status cannot exercise this step, and says so.
        val options = composeRule.onAllNodes(hasTestTagPrefix("status-option-"))
        val labels = options.fetchSemanticsNodes().map { node ->
            node.config.getOrNull(SemanticsProperties.Text).orEmpty().joinToString(" ") { it.text }
        }
        val index = labels.indexOfFirst { it.isNotBlank() && it != pillBefore }
        check(index >= 0) { "no status option differs from the current status '$pillBefore': options were $labels" }
        statusBefore = pillBefore
        statusChosen = labels[index]
        options[index].performClick()
        composeRule.waitForIdle()
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("status-sheet-title").fetchSemanticsNodes().isEmpty()
        }
    }

    // ---- Then ----

    @Then("the status picker sheet should appear")
    fun theStatusPickerSheetShouldAppear() {
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTag("status-sheet-title").fetchSemanticsNodes().isNotEmpty()
        }
        onNodeWithTag("status-sheet-title").assertIsDisplayed()
    }

    @And("status options should be listed")
    fun statusOptionsShouldBeListed() {
        // At least one status option should be visible in the sheet
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodes(hasTestTagPrefix("status-option-"))
                .fetchSemanticsNodes().isNotEmpty()
        }
        onAllNodes(hasTestTagPrefix("status-option-")).onFirst().assertIsDisplayed()
    }

    @Then("the status pill should reflect the new status")
    fun theStatusPillShouldReflectTheNewStatus() {
        val chosen = checkNotNull(statusChosen) { "the scenario never selected a status" }
        val before = checkNotNull(statusBefore)
        // The pill is derived from the case after the change was saved and reloaded, so it shows
        // the new status only if the change took effect. Waiting on that, not on a fixed time.
        try {
            composeRule.waitUntil(10_000) {
                composeRule.onAllNodesWithTag("case-status-pill").fetchSemanticsNodes().isNotEmpty() &&
                    mergedTextOf("case-status-pill") == chosen
            }
        } catch (e: ComposeTimeoutException) {
            val shown = composeRule.onAllNodesWithTag("case-detail-action-error")
                .fetchSemanticsNodes()
                .flatMap { it.config.getOrNull(SemanticsProperties.Text).orEmpty() }
                .joinToString(" | ") { it.text }
            val pill = mergedTextOf("case-status-pill")
            // A refused change leaves the pill where it was, and the screen has to say why. An
            // error that is composed but has no room to be drawn reads as "none" to a volunteer
            // (#3684), so it only counts when it is displayed.
            val visible = shown.isNotEmpty() &&
                composeRule.onAllNodesWithTag("case-detail-action-error").onFirst().isDisplayed()
            val error = when {
                shown.isEmpty() -> "none"
                visible -> "'$shown'"
                else -> "'$shown' (in the tree, but not displayed)"
            }
            throw AssertionError(
                "The status pill reads '$pill' but should read '$chosen' (it read '$before' before). " +
                    "Action error shown: $error. On screen: ${tagsOnScreen()}",
                e,
            )
        }
    }

    /** The pill's text before the change, and the label of the option the scenario picked. */
    private var statusBefore: String? = null
    private var statusChosen: String? = null
}
