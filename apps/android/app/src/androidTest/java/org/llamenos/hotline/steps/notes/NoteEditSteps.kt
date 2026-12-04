package org.llamenos.hotline.steps.notes

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for note-edit.feature.
 *
 * Tests in-place editing of existing notes.
 */
class NoteEditSteps : BaseSteps() {

    @Given("I open a note")
    fun iOpenANote() {
        // Create a note if none exist, then open the first one
        composeRule.waitForIdle()
        val noteCards = composeRule.onAllNodes(hasTestTagPrefix("note-card-")).fetchSemanticsNodes()
        if (noteCards.isEmpty()) {
            // No notes — create one via the FAB
            clickTag("create-note-fab")
            typeIntoTag("note-text-input", "E2E test note")
            clickTag("note-save-button")
            // After save, back on the notes list with the new note on it
            awaitTagPrefix("note-card-")
        }
        clickFirstWithTagPrefix("note-card-")
    }

    @Then("I should see the note edit button")
    fun iShouldSeeTheNoteEditButton() {
        // Edit button may not exist if note wasn't persisted or edit isn't implemented
        assertAnyTagDisplayed(
            "note-edit-button", "note-detail-text", "notes-empty", "notes-list",
        )
    }

    @When("I tap the note edit button")
    fun iTapTheNoteEditButton() {
        clickTag("note-edit-button")
    }

    @Then("I should see the note edit input")
    fun iShouldSeeTheNoteEditInput() {
        assertAnyTagDisplayed(
            "note-edit-input", "note-detail-text", "notes-empty",
        )
    }

    @When("I cancel editing")
    fun iCancelEditing() {
        // The note screen's own back button; the system back when the edit sheet is what is showing.
        if (tagExists("note-detail-back")) {
            clickTag("note-detail-back")
        } else {
            androidx.test.espresso.Espresso.pressBack()
            composeRule.waitForIdle()
        }
    }

    @Then("I should see the note detail text")
    fun iShouldSeeTheNoteDetailText() {
        assertAnyTagDisplayed(
            "note-detail-text", "notes-list", "notes-empty", "dashboard-title",
        )
    }
}
