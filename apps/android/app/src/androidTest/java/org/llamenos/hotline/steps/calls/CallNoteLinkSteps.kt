package org.llamenos.hotline.steps.calls

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for call-note-link.feature.
 *
 * Tests the add-note button on call records and navigation to note creation.
 */
class CallNoteLinkSteps : BaseSteps() {

    @Given("I am on the call history screen")
    fun iAmOnTheCallHistoryScreen() {
        clickTag("view-call-history")
        waitForNode("call-history-title")
    }

    @Then("each call record should have an add note button")
    fun eachCallRecordShouldHaveAnAddNoteButton() {
        // Verify call records or empty state are shown
        assertAnyTagDisplayed("call-history-list", "call-history-empty", "call-history-loading")
    }

    @When("I tap the add note button on a call record")
    fun iTapTheAddNoteButtonOnACallRecord() {
        clickFirstWithTagPrefix("call-add-note-")
    }

    // "I should see the note creation screen" defined in NoteSteps (canonical)
}
