package org.llamenos.hotline.steps.notes

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.onNodeWithTag
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse

/**
 * Step definitions for the note editing scenarios of note-encryption.feature.
 */
class NoteEditSteps : NoteFixtures() {

    @Given("I open a note")
    fun iOpenANote() {
        openANote()
    }

    @Then("I should see the note edit button")
    fun iShouldSeeTheNoteEditButton() {
        assertTagDisplayed("note-edit-button")
    }

    @When("I tap the note edit button")
    fun iTapTheNoteEditButton() {
        clickTag("note-edit-button")
    }

    @Then("I should see the note edit input")
    fun iShouldSeeTheNoteEditInput() {
        assertTagDisplayed("note-edit-input")
        val prefilled = onNodeWithTag("note-edit-input").fetchSemanticsNode()
            .config[SemanticsProperties.EditableText].text
        assertEquals(NOTE_TEXT, prefilled)
    }

    @When("I cancel editing")
    fun iCancelEditing() {
        // While editing, the screen's back button is the one that cancels.
        waitForNode("note-edit-input")
        clickTag("note-detail-back")
    }

    @Then("I should see the note detail text")
    fun iShouldSeeTheNoteDetailText() {
        assertEquals(NOTE_TEXT, displayedText("note-detail-text"))
        assertFalse("The note is still being edited", tagExists("note-edit-input"))
    }
}
