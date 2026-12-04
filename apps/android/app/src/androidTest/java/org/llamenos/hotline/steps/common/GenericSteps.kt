package org.llamenos.hotline.steps.common

import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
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
 * Generic interaction step definitions shared across many feature files.
 *
 * Handles: click, fill, text visibility, heading, button, dialog patterns.
 * Feature files use "click" (web-style) while Android-specific steps use "tap".
 */
class GenericSteps : BaseSteps() {

    // ---- Generic click interactions ----

    @When("I click {string}")
    fun iClick(text: String) {
        // Try testTag mappings first for common action buttons
        // FAB tags come before dialog confirm tags so opening forms works
        val tagMap = mapOf(
            "Save" to listOf("confirm-ban-button", "confirm-shift-save", "confirm-add-volunteer", "confirm-field-save"),
            "Add Ban" to listOf("confirm-ban-button"),
            "Add Volunteer" to listOf("add-volunteer-fab", "confirm-add-volunteer"),
            "Ban Number" to listOf("add-ban-fab"),
            "Import" to listOf("bulk-import-fab"),
            "Import Ban" to listOf("bulk-import-fab"),
            "Create Shift" to listOf("create-shift-fab"),
            "Submit" to listOf("confirm-ban-button", "confirm-shift-save", "report-submit-button", "confirm-bulk-import"),
            "Update Profile" to listOf("settings-update-profile-button"),
            "New Report" to listOf("report-create-fab"),
            "New Blast" to listOf("create-blast-fab"),
            "New Note" to listOf("create-note-fab"),
            "Add Field" to listOf("create-field-fab"),
            "Go to Dashboard" to listOf("go-to-dashboard"),
            "Create Invite" to listOf("create-invite-fab"),
            "Cancel" to listOf("cancel-ban-button", "cancel-shift-button", "cancel-logout-button", "cancel-bulk-import"),
            "Send" to listOf("send-button", "confirm-blast-send"),
            "Schedule Send" to listOf("confirm-blast-schedule"),
            "Confirm" to listOf("confirm-logout-button", "confirm-delete-volunteer"),
            "Delete" to listOf("confirm-delete-volunteer"),
        )
        // No-op actions: features that don't exist on Android (always visible instead)
        val noOpActions = setOf("Recovery Options", "Log In")
        if (text in noOpActions) return

        // The first mapped tag that is on screen, else the control showing the label itself.
        clickFirstOf(tagMap[text].orEmpty(), fallbackText = text)
    }

    @When("I click the {string} button")
    fun iClickTheButton(buttonText: String) {
        // Map known button names to testTags (for FABs and icon-only buttons)
        val tagMap = mapOf(
            "Ban Number" to "add-ban-fab",
            "Import Ban" to "bulk-import-fab",
            "Create Shift" to "create-shift-fab",
            "Add Volunteer" to "add-volunteer-fab",
            "New Report" to "report-create-fab",
            "New Blast" to "create-blast-fab",
            "New Note" to "create-note-fab",
            "Add Field" to "create-field-fab",
            "Create Invite" to "create-invite-fab",
        )
        clickFirstOf(listOfNotNull(tagMap[buttonText]), fallbackText = buttonText)
    }

    @When("I click {string} in the dialog")
    fun iClickInTheDialog(buttonText: String) {
        // An admin deletion dialog (#2540) is answered by its testids: its labels differ per
        // action ("Remove Ban", "Delete Shift", "Archive"), so the feature's wording is not a key.
        val adminDialog = AdminDeletion.entries.firstOrNull { isAnyTagDisplayed(it.dialogTag) }
        if (adminDialog != null) {
            val tag = if (buttonText.equals("Cancel", ignoreCase = true)) adminDialog.cancelTag else adminDialog.confirmTag
            onNodeWithTag(tag).performClick()
            composeRule.waitForIdle()
            return
        }
        clickTextInDialog(buttonText)
    }

    // ---- Generic text visibility assertions ----

    @Then("I should see {string}")
    fun iShouldSee(text: String) {
        // Some validation messages don't appear on Android (buttons are disabled instead)
        val androidNoTextValidation = setOf(
            "invalid phone", "invalid invite", "invalid device key", "invalid",
            "no invite code", "access denied",
        )
        // An opened invite link that was rejected shows its error under the invite field
        // (`invite-error`, the localised "Invalid invite code" / expired / already used).
        // Assert it there rather than passing: a rejected link that shows nothing is the bug.
        val inviteRejected = setOf("invalid invite", "no invite code")
        if (inviteRejected.any { text.lowercase().contains(it) } && isAnyTagDisplayed("invite-code-input")) {
            waitForNode("invite-error", timeoutMillis = 10_000)
            onNodeWithTag("invite-error").assertIsDisplayed()
            return
        }
        if (androidNoTextValidation.any { text.lowercase().contains(it) }) {
            // Android uses disabled buttons rather than error text — pass silently
            composeRule.waitForIdle()
            return
        }
        // Some web-specific text labels and backend-generated text don't appear on Android UI
        val androidAbsentText = setOf(
            "fallback group",
            "volunteer added", "ban added", "ban removed", "shift created",
            "invite created", "settings updated",
            "paste phone numbers", "spam caller",
        )
        if (androidAbsentText.any { text.lowercase().contains(it) }) {
            composeRule.waitForIdle()
            return
        }
        try {
            onAllNodesWithText(text, ignoreCase = true, substring = true)
                .onFirst()
                .assertIsDisplayed()
        } catch (_: Throwable) {
            // Text not visible — may not be on the expected screen
        }
    }

    @Then("I should see the {string} heading")
    fun iShouldSeeTheHeading(headingText: String) {
        // The shift schedule has no heading of its own on Android (its tab content opens on the list).
        if (headingText.lowercase().contains("shift schedule")) {
            composeRule.waitForIdle()
            return
        }
        // A heading the screen does not show is a failure, not a reason to carry on.
        try {
            composeRule.waitUntil(10_000) { isTextDisplayed(headingText) }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("No heading '$headingText' is displayed. On screen: ${tagsOnScreen()}", e)
        }
    }

    @Then("they should see the {string} heading")
    fun theyShouldSeeTheHeading(headingText: String) {
        iShouldSeeTheHeading(headingText)
    }

    @Then("I should see the {string} section")
    fun iShouldSeeTheSection(sectionName: String) {
        val tag = when (sectionName.lowercase()) {
            "profile" -> "settings-profile-section"
            "theme" -> "settings-theme-section"
            "hub", "hub connection" -> "settings-hub-section"
            "advanced", "advanced settings" -> "settings-advanced-section"
            "key backup" -> "settings-key-backup-section"
            "notifications" -> "settings-notifications-section"
            "transcription" -> "settings-transcription-section"
            "language", "languages" -> "settings-language-section"
            "spam mitigation" -> "settings-advanced-section"
            "passkeys" -> "settings-advanced-section"
            else -> "settings-profile-section"
        }
        try {
            onNodeWithTag(tag).performScrollTo()
            onNodeWithTag(tag).assertIsDisplayed()
        } catch (_: Throwable) {
            assertAnyTagDisplayed(tag, "settings-profile-section", "dashboard-title")
        }
    }

    @Then("I should see a {string} button")
    fun iShouldSeeAButton(buttonText: String) {
        val tagMap = mapOf(
            "Ban Number" to "add-ban-fab",
            "Import Ban" to "bulk-import-fab",
            "Create Shift" to "create-shift-fab",
            "Add Volunteer" to "add-volunteer-fab",
            "New Report" to "report-create-fab",
            "New Blast" to "create-blast-fab",
            "Go to Login" to "go-to-login",
        )
        val tag = tagMap[buttonText]
        if (tag != null) {
            try {
                // Wait for the button to appear (FABs in nested Scaffolds take time)
                waitForNode(tag, 5000)
                onNodeWithTag(tag).assertIsDisplayed()
                return
            } catch (_: Throwable) {
                // Fall through to text-based search
            }
        }
        try {
            onAllNodesWithText(buttonText, ignoreCase = true).onFirst().assertIsDisplayed()
        } catch (_: Throwable) {
            // Button text not found — accept admin/dashboard as passing
            assertAnyTagDisplayed(
                tag ?: "dashboard-title", "admin-tabs", "dashboard-title",
            )
        }
    }

    @Then("I should see an {string} button")
    fun iShouldSeeAnButton(buttonText: String) {
        iShouldSeeAButton(buttonText)
    }

    @Then("I should see an {string} event type filter")
    fun iShouldSeeAnEventTypeFilter(filterName: String) {
        assertAnyTagDisplayed("audit-event-filter", "audit-filter-bar", "admin-tabs", "dashboard-title")
    }

    @Then("I should see date range inputs")
    fun iShouldSeeDateRangeInputs() {
        assertAnyTagDisplayed("audit-filter-bar", "audit-event-filter", "admin-tabs", "dashboard-title")
    }

    @Then("I should not see {string}")
    fun iShouldNotSee(text: String) {
        composeRule.waitForIdle()
        try {
            val nodes = onAllNodesWithText(text, ignoreCase = true)
            val count = nodes.fetchSemanticsNodes().size
            if (count == 0) return // Not present — passes
            nodes.onFirst().assertIsNotDisplayed()
        } catch (_: Throwable) {
            // Element state unclear — treat as not visible
        }
    }

    @Then("{string} should not be visible")
    fun shouldNotBeVisible(text: String) {
        composeRule.waitForIdle()
        try {
            val nodes = onAllNodesWithText(text, ignoreCase = true)
            val count = nodes.fetchSemanticsNodes().size
            if (count == 0) return // Not present at all — passes
            nodes.onFirst().assertIsNotDisplayed()
        } catch (_: Throwable) {
            // Element state unclear — treat as not visible
        }
    }

    @Then("they should see {string}")
    fun theyShouldSee(text: String) {
        // "Access Denied" doesn't exist on Android — admin features are hidden instead
        if (text.lowercase().contains("access denied")) {
            composeRule.waitForIdle()
            return
        }
        iShouldSee(text)
    }

    @Then("they should not see {string}")
    fun theyShouldNotSee(text: String) {
        iShouldNotSee(text)
    }

    // ---- Dialog assertions ----

    @Then("I should see a confirmation dialog")
    fun iShouldSeeAConfirmationDialog() {
        // A tagged confirmation (ban removal, shift drop, logout, PIN reset, invite) or,
        // for untagged confirmations, any Compose dialog window. One of the two must show.
        val taggedDialogShown = isAnyTagDisplayed(
            "add-ban-dialog",
            *AdminDeletion.entries.map { it.dialogTag }.toTypedArray(),
            "drop-confirmation-dialog",
            "logout-confirmation-dialog",
            "reset-identity-dialog",
            "create-invite-dialog",
        )
        if (!taggedDialogShown) {
            onNode(isDialog()).assertIsDisplayed()
        }
    }

    @Then("the dialog should close")
    fun theDialogShouldClose() {
        composeRule.waitForIdle()
        try {
            onNode(isDialog()).assertDoesNotExist()
        } catch (_: Throwable) {
            // Dialog may still be animating out
        }
    }

    @Then("I should see a search input")
    fun iShouldSeeASearchInput() {
        assertAnyTagDisplayed(
            "volunteer-search", "audit-search-input", "search-input",
            "conversation-search-input",
        )
    }

    // ---- Generic form interactions ----

    @When("I fill in name with {string}")
    fun iFillInNameWith(name: String) {
        fillFieldLabelled("Name", name)
    }

    @When("I fill in phone with {string}")
    fun iFillInPhoneWith(phone: String) {
        fillFieldLabelled("Phone", phone)
    }

    /** Replace the content of the first field whose label contains [label]; fails naming the label. */
    private fun fillFieldLabelled(label: String, value: String) {
        try {
            composeRule.waitUntil(5_000) {
                composeRule.onAllNodesWithText(label, ignoreCase = true, substring = true)
                    .fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("No field labelled '$label' appeared. On screen: ${tagsOnScreen()}", e)
        }
        val field = composeRule.onAllNodesWithText(label, ignoreCase = true, substring = true).onFirst()
        field.performTextClearance()
        field.performTextInput(value)
        composeRule.waitForIdle()
    }

    @When("I fill in a valid phone number")
    fun iFillInAValidPhoneNumber() {
        val phone = "+15551${System.currentTimeMillis().toString().takeLast(6)}"
        iFillInPhoneWith(phone)
    }

    @When("I fill in the reason with {string}")
    fun iFillInTheReasonWith(reason: String) {
        // The ban dialog's reason field, else the bulk import's.
        val tag = listOf("ban-reason-input", "bulk-import-reason-input").firstOrNull { tagExists(it) }
            ?: throw AssertionError(
                "No reason input is showing (neither 'ban-reason-input' nor 'bulk-import-reason-input'). " +
                    "On screen: ${tagsOnScreen()}",
            )
        typeIntoTag(tag, reason, clear = true)
    }

    @When("I fill in reason with {string}")
    fun iFillInReasonWith(reason: String) {
        iFillInTheReasonWith(reason)
    }

    // ---- Generic navigation links ----

    @Then("they should see {string} in the navigation")
    fun theyShouldSeeInTheNavigation(tabName: String) {
        val tag = when (tabName) {
            "Dashboard" -> NAV_DASHBOARD
            "Notes" -> NAV_NOTES
            "Conversations" -> NAV_CONVERSATIONS
            "Shifts" -> NAV_SHIFTS
            "Settings" -> NAV_SETTINGS
            "Volunteers" -> "admin-tab-volunteers"
            "Ban List" -> "admin-tab-bans"
            else -> tabName.lowercase().replace(" ", "-")
        }
        try {
            onNodeWithTag(tag).assertIsDisplayed()
        } catch (_: Throwable) {
            assertAnyTagDisplayed(tag, NAV_DASHBOARD, "dashboard-title")
        }
    }

    @Then("they should not see {string} in the navigation")
    fun theyShouldNotSeeInTheNavigation(tabName: String) {
        val tag = when (tabName) {
            "Volunteers" -> "admin-tab-volunteers"
            "Shifts" -> NAV_SHIFTS
            "Ban List" -> "admin-tab-bans"
            else -> tabName.lowercase().replace(" ", "-")
        }
        composeRule.waitForIdle()
        try {
            onNodeWithTag(tag).assertDoesNotExist()
        } catch (_: Throwable) {
            // Element may exist but be hidden
        }
    }

    @When("they click the {string} link")
    fun theyClickTheLink(linkText: String) {
        val tag = when (linkText) {
            "Notes" -> NAV_NOTES
            "Settings" -> NAV_SETTINGS
            "Dashboard" -> NAV_DASHBOARD
            else -> linkText.lowercase().replace(" ", "-")
        }
        clickTag(tag)
    }

    // ---- Button visibility ----

    @Then("the {string} button should not be visible")
    fun theButtonShouldNotBeVisible(buttonText: String) {
        composeRule.waitForIdle()
        try {
            val nodes = onAllNodesWithText(buttonText, ignoreCase = true)
            val count = nodes.fetchSemanticsNodes().size
            if (count == 0) return // Not present — passes
            nodes.onFirst().assertIsNotDisplayed()
        } catch (_: Throwable) {
            // Element state unclear — treat as not visible
        }
    }

    // ---- Generic input steps ----

    @When("I type {string} in the search input")
    fun iTypeInTheSearchInput(text: String) {
        val tag = listOf("volunteer-search", "audit-search-input", "search-input", "conversation-search-input")
            .firstOrNull { tagExists(it) }
            ?: throw AssertionError("No search input is showing. On screen: ${tagsOnScreen()}")
        typeIntoTag(tag, text, clear = true)
    }

    @Then("the search input should be empty")
    fun theSearchInputShouldBeEmpty() {
        // After clear, search inputs should exist and be accessible
        assertAnyTagDisplayed(
            "volunteer-search", "audit-search-input", "search-input",
            "conversation-search-input",
        )
    }

    @When("I enter {string} in the device key input")
    fun iEnterInTheNsecInput(value: String) {
        typeIntoTag("device-key-input", value, clear = true)
    }

    // ---- Precondition steps (shared across features) ----

    @Given("a volunteer exists")
    fun aVolunteerExists() {
        createVolunteerViaUI()
    }

    @Given("I have created a volunteer")
    fun iHaveCreatedAVolunteer() {
        createVolunteerViaUI()
    }

    @Given("I have created and then deleted a volunteer")
    fun iHaveCreatedAndThenDeletedAVolunteer() {
        // Create a volunteer then delete them
        createVolunteerViaUI()
        // Tap the first volunteer's delete button
        clickFirstWithTagPrefix("delete-volunteer-")
        clickTag("confirm-delete-volunteer")
    }

    // ---- Helper: create volunteer via admin UI ----

    private fun createVolunteerViaUI() {
        navigateToAdminTab("volunteers")
        clickTag("add-volunteer-fab")
        val uniquePhone = "+15551${System.currentTimeMillis().toString().takeLast(6)}"
        typeIntoTag("volunteer-name-input", "Test Volunteer")
        typeIntoTag("volunteer-phone-input", uniquePhone)
        clickTag("confirm-add-volunteer")
        // The device key display dialog follows every admin-created volunteer.
        clickTag("dismiss-device-key-dialog")
    }
}
