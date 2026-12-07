package org.llamenos.hotline.steps.notes

import androidx.compose.ui.test.ComposeTimeoutException
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertFalse

/**
 * Step definitions for the search scenarios of note-encryption.feature.
 */
class NoteSearchSteps : NoteFixtures() {

    @Given("I navigate to the notes tab")
    fun iNavigateToTheNotesTab() {
        navigateToTab(NAV_NOTES)
    }

    @Then("I should see the notes search input")
    fun iShouldSeeTheNotesSearchInput() {
        assertTagDisplayed("notes-search-input")
    }

    /** With a note the query matches and one it does not, so that searching has something to change. */
    @When("I type in the notes search input")
    fun iTypeInTheNotesSearchInput() {
        createNoteThroughApp(OTHER_TEXT)
        createNoteThroughApp(MATCHING_TEXT)
        typeIntoTag("notes-search-input", QUERY)
    }

    @Then("the notes list should update")
    fun theNotesListShouldUpdate() {
        assertListShowsText("notes-list", MATCHING_TEXT)
        try {
            composeRule.waitUntil(5_000) { !listHasText("notes-list", OTHER_TEXT) }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("A note not matching '$QUERY' is still listed. On screen: ${tagsOnScreen()}", e)
        }
    }

    @When("I clear the notes search")
    fun iClearTheNotesSearch() {
        clickTag("notes-search-clear")
    }

    @Then("I should see the full notes list")
    fun iShouldSeeTheFullNotesList() {
        assertListShowsText("notes-list", MATCHING_TEXT)
        assertListShowsText("notes-list", OTHER_TEXT)
        assertFalse("The search field still holds a query", tagExists("notes-search-clear"))
    }

    private companion object {
        const val QUERY = "interpreter"
        const val MATCHING_TEXT = "Needs an interpreter on callback"
        const val OTHER_TEXT = "Transport arranged for Friday"
    }
}
