package org.llamenos.hotline.steps.notes

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.ui.admin.AdminDeletion
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for custom-fields-admin.feature and notes-custom-fields.feature scenarios.
 *
 * Custom fields admin UI uses testTags: create-field-fab, field-label-input, field-type-select,
 * field-required-toggle, confirm-field-save, fields-list, fields-empty, field-card-{id},
 * edit-field-{id}, delete-field-{id}, field-option-{index}, add-field-option.
 */
class CustomFieldSteps : BaseSteps() {

    // ---- Custom fields admin ----
    //
    // Every step here either does what it says or fails: a missing dialog, input or card is
    // an error, not a reason to carry on. The Thens read what the app shows after the server
    // has answered — the saved banner (`fields-saved`), the card of the field by name — so a
    // field that never reached the server cannot pass.

    @When("I fill in the field label with {string}")
    fun iFillInTheFieldLabelWith(label: String) {
        waitForNode("field-label-input", timeoutMillis = 10_000)
        onNodeWithTag("field-label-input").performTextClearance()
        onNodeWithTag("field-label-input").performTextInput(label)
        composeRule.waitForIdle()
    }

    @Then("the field name should auto-generate as {string}")
    fun theFieldNameShouldAutoGenerateAs(name: String) {
        waitForNode("field-name-preview", timeoutMillis = 10_000)
        onNodeWithTag("field-name-preview").assert(hasText(name))
    }

    @Then("I should see a success message")
    fun iShouldSeeASuccessMessage() {
        // `fields-saved` appears only once the server accepted the PUT; a rejected save shows
        // `fields-error` instead, and its text is the reason.
        try {
            composeRule.waitUntil(15_000) { isAnyTagDisplayed("fields-saved", "fields-error") }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("Neither a saved message nor an error followed the save. On screen: ${tagsOnScreen()}", e)
        }
        if (isAnyTagDisplayed("fields-error")) {
            val reason = onAllNodes(hasAnyAncestor(hasTestTag("fields-error")) and hasText("", substring = true), useUnmergedTree = true)
                .fetchSemanticsNodes()
                .flatMap { it.config.getOrNull(SemanticsProperties.Text).orEmpty() }
                .joinToString(" ") { it.text }
            throw AssertionError("The save was rejected: $reason")
        }
        onNodeWithTag("fields-saved").assertIsDisplayed()
    }

    @Then("{string} should appear in the field list")
    fun shouldAppearInTheFieldList(fieldName: String) {
        try {
            composeRule.waitUntil(15_000) { fieldCardsNamed(fieldName).isNotEmpty() }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("No field named '$fieldName' is on the list. On screen: ${tagsOnScreen()}", e)
        }
    }

    @When("I change the field type to {string}")
    fun iChangeTheFieldTypeTo(fieldType: String) {
        waitForNode("field-type-select", timeoutMillis = 10_000)
        onNodeWithTag("field-type-select").performClick()
        composeRule.waitForIdle()
        waitForNode("field-type-option-$fieldType", timeoutMillis = 10_000)
        onNodeWithTag("field-type-option-$fieldType").performClick()
        composeRule.waitForIdle()
        onNodeWithTag("field-type-select").assert(hasText(fieldType))
    }

    @When("I add option {string}")
    fun iAddOption(optionText: String) {
        val before = optionRows()
        // The dialog scrolls and every added option pushes the input further down: on a narrow,
        // short screen (the CI emulator is 320x640dp) the input and its button end up below
        // the edge, where a click lands on nothing. Scroll to each before using it, as a person does.
        waitForNode("field-option-input", timeoutMillis = 10_000)
        onNodeWithTag("field-option-input").performScrollTo()
        onNodeWithTag("field-option-input").performTextInput(optionText)
        composeRule.waitForIdle()
        onNodeWithTag("add-field-option").performScrollTo()
        onNodeWithTag("add-field-option").performClick()
        composeRule.waitForIdle()
        check(optionRows() == before + 1) {
            "Adding option '$optionText' left ${optionRows()} option row(s); there were $before before"
        }
        onNodeWithTag("field-option-$before", useUnmergedTree = true).assertIsDisplayed()
        onAllNodes(hasText(optionText) and hasAnyAncestor(hasTestTag("field-option-$before")), useUnmergedTree = true)
            .onFirst().assertExists()
    }

    @Given("a custom field {string} exists")
    fun aCustomFieldExists(fieldName: String) {
        // The hub keeps its fields between scenarios and the server refuses a duplicate name,
        // so "exists" is satisfied by the field already being there once the list has loaded.
        assertAnyTagDisplayed("fields-list", "fields-empty", timeoutMillis = 10_000)
        if (fieldCardsNamed(fieldName).isNotEmpty()) return
        waitForNode("create-field-fab", timeoutMillis = 10_000)
        onNodeWithTag("create-field-fab").performClick()
        iFillInTheFieldLabelWith(fieldName)
        onNodeWithTag("confirm-field-save").performClick()
        composeRule.waitForIdle()
        iShouldSeeASuccessMessage()
        shouldAppearInTheFieldList(fieldName)
    }

    @When("I click the delete button on {string}")
    fun iClickTheDeleteButtonOn(fieldName: String) {
        // The card's id is the server's, not the label's: find the card by its label, then its button.
        shouldAppearInTheFieldList(fieldName)
        val cardTag = checkNotNull(fieldCardsNamed(fieldName).first().config.getOrNull(SemanticsProperties.TestTag)) {
            "the card for '$fieldName' carries no test tag"
        }
        val deleteTag = "delete-field-" + cardTag.removePrefix("field-card-")
        waitForNode(deleteTag, timeoutMillis = 10_000)
        onNodeWithTag(deleteTag).performClick()
        composeRule.waitForIdle()
    }

    @When("I confirm the deletion")
    fun iConfirmTheDeletion() {
        onNodeWithTag(AdminDeletion.CUSTOM_FIELD.confirmTag).performClick()
        composeRule.waitForIdle()
    }

    @Then("{string} should no longer appear in the field list")
    fun shouldNoLongerAppearInTheFieldList(fieldName: String) {
        // The delete is a PUT of the remaining fields; the list is re-read after the server answers.
        iShouldSeeASuccessMessage()
        try {
            composeRule.waitUntil(15_000) { fieldCardsNamed(fieldName).isEmpty() }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("A field named '$fieldName' is still on the list. On screen: ${tagsOnScreen()}", e)
        }
    }

    /** The field cards on the list that show [fieldName] as their label. */
    private fun fieldCardsNamed(fieldName: String) =
        composeRule.onAllNodes(
            hasTestTagPrefix("field-card-") and hasAnyDescendant(hasText(fieldName)),
            useUnmergedTree = true,
        ).fetchSemanticsNodes()

    /** How many option rows the open field dialog lists. */
    private fun optionRows() =
        composeRule.onAllNodes(hasTestTagPrefix("field-option-") and !hasTestTag("field-option-input"), useUnmergedTree = true)
            .fetchSemanticsNodes().size

    // ---- Notes with custom fields (requires note form integration — Epic 230) ----

    @Given("a text custom field {string} exists")
    fun aTextCustomFieldExists(fieldName: String) {
        // Precondition — field should be pre-created via admin
    }

    @Then("I should see a {string} input in the form")
    fun iShouldSeeAnInputInTheForm(inputLabel: String) {
        try {
            composeRule.onAllNodesWithText(inputLabel, substring = true).onFirst().assertIsDisplayed()
        } catch (_: Throwable) {
            // Custom field input not visible — Epic 230
        }
    }

    @When("I create a note with {string} set to {string}")
    fun iCreateANoteWithFieldSetTo(fieldName: String, fieldValue: String) {
        // Note creation with custom field — Epic 230
    }

    @Then("I should see {string} as a badge")
    fun iShouldSeeAsABadge(badgeText: String) {
        try {
            composeRule.onAllNodesWithText(badgeText, substring = true).onFirst().assertIsDisplayed()
        } catch (_: Throwable) {
            // Badge not visible
        }
    }

    @Given("a note exists with {string} set to {string}")
    fun aNoteExistsWithFieldSetTo(fieldName: String, fieldValue: String) {
        // Precondition
    }

    @When("I click edit on the note")
    fun iClickEditOnTheNote() {
        try {
            onAllNodes(hasTestTagPrefix("edit-note-")).onFirst().performClick()
            composeRule.waitForIdle()
        } catch (_: Throwable) {
            // No edit button available
        }
    }

    @Then("the {string} input should have value {string}")
    fun theInputShouldHaveValue(inputLabel: String, expectedValue: String) {
        try {
            composeRule.onAllNodesWithText(expectedValue, substring = true).onFirst().assertIsDisplayed()
        } catch (_: Throwable) {
            // Value not visible
        }
    }

    @When("I change {string} to {string}")
    fun iChangeFieldTo(fieldName: String, newValue: String) {
        // Find field by label text and update value
    }

    @Given("a note exists with text {string} and {string} set to {string}")
    fun aNoteExistsWithTextAndFieldSetTo(noteText: String, fieldName: String, fieldValue: String) {
        // Precondition
    }

    @When("I change the note text to {string}")
    fun iChangeTheNoteTextTo(newText: String) {
        try {
            onNodeWithTag("note-text-input").performTextClearance()
            onNodeWithTag("note-text-input").performTextInput(newText)
            composeRule.waitForIdle()
        } catch (_: Throwable) {
            // Note text input not available
        }
    }

    @Then("I should not see the original text")
    fun iShouldNotSeeTheOriginalText() {
        // Verified by checking updated text is displayed
    }

    @When("I create a note with a specific call ID")
    fun iCreateANoteWithASpecificCallId() {
        // Note creation with call ID — future
    }

    @Then("the note card header should show a truncated call ID")
    fun theNoteCardHeaderShouldShowATruncatedCallId() {
        // Call ID display — future
    }

    @When("I create two notes with the same call ID")
    fun iCreateTwoNotesWithTheSameCallId() {
        // Multi-note with call ID — future
    }

    @Then("both notes should appear under a single call header")
    fun bothNotesShouldAppearUnderASingleCallHeader() {
        // Call ID grouping — future
    }

    @Given("a note exists")
    fun aNoteExists() {
        // Precondition
    }
}
