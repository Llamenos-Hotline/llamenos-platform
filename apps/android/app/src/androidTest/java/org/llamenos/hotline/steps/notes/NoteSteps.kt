package org.llamenos.hotline.steps.notes

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.llamenos.hotline.helpers.SimulationClient
import java.time.Year

/**
 * Step definitions for the list, creation and detail scenarios of note-encryption.feature.
 */
class NoteSteps : NoteFixtures() {

    // ---- Notes list ----

    @Then("the create note FAB should be visible")
    fun theCreateNoteFabShouldBeVisible() {
        assertTagDisplayed("create-note-fab")
    }

    @Then("I should see either the notes list, empty state, or loading indicator")
    fun iShouldSeeEitherTheNotesListEmptyStateOrLoadingIndicator() {
        assertAnyTagDisplayed("notes-list", "notes-empty", "notes-loading")
    }

    @When("I tap the create note FAB")
    fun iTapTheCreateNoteFab() {
        clickTag("create-note-fab")
    }

    @Then("I should see the note creation screen")
    fun iShouldSeeTheNoteCreationScreen() {
        assertTagDisplayed("note-create-title")
    }

    @Then("the note text input should be visible")
    fun theNoteTextInputShouldBeVisible() {
        assertTagDisplayed("note-text-input")
    }

    @Then("the save button should be visible")
    fun theSaveButtonShouldBeVisible() {
        assertTagDisplayed("note-save-button")
    }

    @Then("the back button should be visible")
    fun theBackButtonShouldBeVisible() {
        assertTagDisplayed("note-create-back")
    }

    // ---- Note creation ----

    @Given("I am authenticated and on the note creation screen")
    fun iAmAuthenticatedAndOnTheNoteCreationScreen() {
        navigateToMainScreen()
        promoteCurrentIdentityToAdminAndReloadDashboard()
        navigateToTab(NAV_NOTES)
        clickTag("create-note-fab")
    }

    @When("I type {string} in the note text field")
    fun iTypeInTheNoteTextField(text: String) {
        typeIntoTag("note-text-input", text)
    }

    @Then("the text {string} should be displayed")
    fun theTextShouldBeDisplayed(text: String) {
        onNodeWithText(text).assertIsDisplayed()
    }

    @Given("custom fields are configured for notes")
    fun customFieldsAreConfiguredForNotes() {
        SimulationClient.ensureTextCustomField(CONFIGURED_FIELD_LABEL)
        // The editor reads the definitions as it opens, so open it again.
        clickTag("note-create-back")
        clickTag("create-note-fab")
    }

    @Then("I should see custom field inputs below the text field")
    fun iShouldSeeCustomFieldInputsBelowTheTextField() {
        val name = SimulationClient.ensureTextCustomField(CONFIGURED_FIELD_LABEL)
        assertTagDisplayed("field-$name", timeoutMillis = 15_000)
        val input = onNodeWithTag("note-text-input").fetchSemanticsNode()
        val field = onNodeWithTag("field-$name").fetchSemanticsNode()
        assertTrue(
            "The custom field input is not below the note text input",
            field.positionInRoot.y >= input.positionInRoot.y + input.size.height,
        )
    }

    // ---- Note detail ----

    @Given("at least one note exists")
    fun atLeastOneNoteExists() {
        createNoteThroughApp()
    }

    @When("I navigate to a note's detail view")
    fun iNavigateToANoteDetailView() {
        openANote()
    }

    @Then("I should see the full note text")
    fun iShouldSeeTheFullNoteText() {
        assertEquals(NOTE_TEXT, displayedText("note-detail-text"))
    }

    @Then("I should see the creation date")
    fun iShouldSeeTheCreationDate() {
        val date = displayedText("note-detail-date")
        assertTrue("'$date' is not a date of this year", date.contains(Year.now().value.toString()))
    }

    @Then("I should see the author pubkey")
    fun iShouldSeeTheAuthorPubkey() {
        val pubkey = signingPubkey()
        assertEquals(pubkey.take(8) + "..." + pubkey.takeLast(8), displayedText("note-detail-author"))
    }

    @When("I am on a note detail view")
    fun iAmOnANoteDetailView() {
        openANote()
    }

    @Then("a copy button should be visible in the top bar")
    fun aCopyButtonShouldBeVisibleInTheTopBar() {
        assertTagDisplayed("note-copy-button")
    }

    private companion object {
        const val CONFIGURED_FIELD_LABEL = "Priority Level"
    }
}
