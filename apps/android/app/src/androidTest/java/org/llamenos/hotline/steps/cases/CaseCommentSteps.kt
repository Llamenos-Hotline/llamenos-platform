package org.llamenos.hotline.steps.cases

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.And
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for adding comments to the case timeline.
 *
 * Covers: tapping the comment input to open the AddCommentSheet,
 * typing a comment, submitting it, and verifying the timeline updates.
 *
 * Comments are E2EE-encrypted via CryptoService before being sent to
 * the API as a "comment" interaction type.
 */
class CaseCommentSteps : BaseSteps() {

    // ---- When ----

    @When("I tap the comment input")
    fun iTapTheCommentInput() {
        // The comment input is at the bottom of the Timeline tab.
        // Make sure we're on the Timeline tab first.
        clickTag("case-tab-timeline")
        // Wait for the timeline content to load
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("case-comment-input").fetchSemanticsNodes().isNotEmpty()
        }
        // Tap the comment button (it's an OutlinedButton that opens the sheet)
        clickTag("case-comment-input")
        composeRule.waitForIdle()
        // Wait for the AddCommentSheet to appear
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTag("comment-sheet-title").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @And("I type {string}")
    fun iType(text: String) {
        // The comment input field inside the sheet
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTag("comment-input").fetchSemanticsNodes().isNotEmpty()
        }
        typeIntoTag("comment-input", text)
        composeRule.waitForIdle()
        typedComment = text
    }

    @And("I submit the comment")
    fun iSubmitTheComment() {
        onNodeWithTag("comment-submit").assertIsDisplayed()
        clickTag("comment-submit")
        composeRule.waitForIdle()
        // Wait for the sheet to dismiss (the ViewModel sets showCommentSheet = false)
        composeRule.waitUntil(10_000) {
            composeRule.onAllNodesWithTag("comment-sheet-title").fetchSemanticsNodes().isEmpty()
        }
    }

    // ---- Then ----

    @Then("the timeline should update with the new comment")
    fun theTimelineShouldUpdateWithTheNewComment() {
        // Submitting saves the comment, reloads the interactions and decrypts each one for display;
        // so the typed text appears in a timeline entry only if it was saved and can be read back.
        val typed = checkNotNull(typedComment) { "the scenario never typed a comment" }
        try {
            composeRule.waitUntil(10_000) {
                composeRule.onAllNodes(hasTestTagPrefix("timeline-content-")).fetchSemanticsNodes()
                    .any { node ->
                        node.config.getOrNull(SemanticsProperties.Text).orEmpty().any { it.text == typed }
                    }
            }
        } catch (e: ComposeTimeoutException) {
            val shown = composeRule.onAllNodes(hasTestTagPrefix("timeline-content-")).fetchSemanticsNodes()
                .flatMap { it.config.getOrNull(SemanticsProperties.Text).orEmpty() }.map { it.text }
            val failed = composeRule.onAllNodesWithTag("case-detail-action-error").fetchSemanticsNodes()
                .flatMap { it.config.getOrNull(SemanticsProperties.Text).orEmpty() }.joinToString(" | ") { it.text }
            throw AssertionError(
                "No timeline entry shows the comment '$typed'. Entries show $shown. " +
                    "Action error shown: '${failed.ifEmpty { "none" }}'",
                e,
            )
        }
    }

    /** The comment the scenario typed, which the timeline must then show. */
    private var typedComment: String? = null
}
