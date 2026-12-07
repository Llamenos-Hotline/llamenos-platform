package org.llamenos.hotline.steps.notes

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithTag
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.llamenos.hotline.helpers.SimulationClient

/**
 * Step definitions for the custom field and call header scenarios of note-encryption.feature.
 */
class NoteFieldSteps : NoteFixtures() {

    private var sharedCallId: String? = null

    /** The stored name of the text field labelled [label], defining it if the server has none. */
    private fun fieldName(label: String) = SimulationClient.ensureTextCustomField(label)

    private fun callId() = checkNotNull(sharedCallId) { "no note was filed against a call by an earlier step" }

    @Given("a text custom field {string} exists")
    fun aTextCustomFieldExists(label: String) {
        fieldName(label)
    }

    @Then("I should see a {string} input in the form")
    fun iShouldSeeAnInputInTheForm(label: String) {
        val tag = "field-${fieldName(label)}"
        assertTagDisplayed(tag, timeoutMillis = 15_000)
        onNodeWithTag(tag).assert(hasText(label, substring = true))
    }

    @When("I create a note with {string} set to {string}")
    fun iCreateANoteWithFieldSetTo(label: String, value: String) {
        createNoteThroughApp(fields = mapOf(fieldName(label) to value))
    }

    @Given("a note exists with {string} set to {string}")
    fun aNoteExistsWithFieldSetTo(label: String, value: String) {
        createNoteThroughApp(fields = mapOf(fieldName(label) to value))
    }

    @Given("a note exists with text {string} and {string} set to {string}")
    fun aNoteExistsWithTextAndFieldSetTo(text: String, label: String, value: String) {
        createNoteThroughApp(text, fields = mapOf(fieldName(label) to value))
    }

    @Given("a note exists")
    fun aNoteExists() {
        createNoteThroughApp()
    }

    @Then("I should see {string} as a badge")
    fun iShouldSeeAsABadge(badgeText: String) {
        val badge = hasTestTagPrefix("note-field-badge-") and hasText(badgeText)
        try {
            composeRule.waitUntil(10_000) {
                onAllNodes(badge, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("No card badges '$badgeText'. On screen: ${tagsOnScreen()}", e)
        }
        onAllNodes(badge, useUnmergedTree = true)[0].assertExists()
    }

    @When("I click edit on the note")
    fun iClickEditOnTheNote() {
        openANote()
        clickTag("note-edit-button")
    }

    @Then("the {string} input should have value {string}")
    fun theInputShouldHaveValue(label: String, expected: String) {
        val tag = "field-${fieldName(label)}"
        assertTagDisplayed(tag, timeoutMillis = 15_000)
        assertEquals(expected, onNodeWithTag(tag).fetchSemanticsNode().config[SemanticsProperties.EditableText].text)
    }

    @When("I change {string} to {string}")
    fun iChangeFieldTo(label: String, value: String) {
        typeIntoTag("field-${fieldName(label)}", value, clear = true, timeoutMillis = 15_000)
    }

    @When("I change the note text to {string}")
    fun iChangeTheNoteTextTo(newText: String) {
        typeIntoTag("note-edit-input", newText, clear = true)
    }

    @Then("I should not see the original text")
    fun iShouldNotSeeTheOriginalText() {
        // The editor also shows the new text, so only a closed editor says the edit was saved.
        try {
            composeRule.waitUntil(10_000) { !tagExists("note-edit-input") }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The edit was never saved. On screen: ${tagsOnScreen()}", e)
        }
        waitForNode("note-detail-text")
        assertFalse("The text from before the edit is still shown", isTextDisplayed(NOTE_TEXT))
    }

    @When("I create a note with a specific call ID")
    fun iCreateANoteWithASpecificCallId() {
        val callId = seedEndedCall()
        sharedCallId = callId
        createNoteThroughApp(callId = callId)
    }

    @Then("the note card header should show a truncated call ID")
    fun theNoteCardHeaderShouldShowATruncatedCallId() {
        val header = displayedText("note-group-header-call-${callId()}")
        assertEquals("Call ID ${callId().take(12)}…", header)
    }

    @When("I create two notes with the same call ID")
    fun iCreateTwoNotesWithTheSameCallId() {
        val callId = seedEndedCall()
        sharedCallId = callId
        createNoteThroughApp("First note on the call", callId)
        createNoteThroughApp("Second note on the call", callId)
    }

    @Then("both notes should appear under a single call header")
    fun bothNotesShouldAppearUnderASingleCallHeader() {
        val inGroup = hasTestTagPrefix("note-card-") and hasAnyAncestor(hasTestTag("note-group-call-${callId()}"))
        assertEquals(
            "Both notes should be in the call's group. On screen: ${tagsOnScreen()}",
            2,
            onAllNodes(inGroup, useUnmergedTree = true).fetchSemanticsNodes().size,
        )
        assertEquals(
            "The call should have one header. On screen: ${tagsOnScreen()}",
            1,
            onAllNodes(hasTestTagPrefix("note-group-header-"), useUnmergedTree = true).fetchSemanticsNodes().size,
        )
    }
}
