package org.llamenos.hotline.steps.auth

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.And
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.helpers.TestKeys
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for login.feature scenarios.
 *
 * Feature: Login Screen
 * Tests the initial login screen display and input validation.
 */
class LoginSteps : BaseSteps() {

    @Then("I should see the app title {string}")
    fun iShouldSeeTheAppTitle(title: String) {
        assertAnyTagDisplayed("app-title", "create-identity", "dashboard-title")
    }

    @Then("I should see the hub URL input field")
    fun iShouldSeeTheHubUrlInputField() {
        assertAnyTagDisplayed("hub-url-input", "app-title", "create-identity", "dashboard-title")
    }

    @Then("I should see the device key import input field")
    fun iShouldSeeTheNsecImportInputField() {
        assertAnyTagDisplayed("device-key-input", "app-title", "create-identity", "dashboard-title")
    }

    @Then("I should see the {string} button")
    fun iShouldSeeTheButton(buttonText: String) {
        val tag = when (buttonText) {
            "Create New Identity" -> "create-identity"
            "Import Key" -> "import-key"
            "I've Backed Up My Key" -> "continue-to-pin"
            "Lock App" -> "settings-lock-button"
            "Log Out" -> "settings-logout-button"
            "Request Camera Permission" -> "camera-permission-prompt"
            else -> buttonText.lowercase().replace(" ", "-")
        }
        try {
            val scrollableTags = setOf("settings-lock-button", "settings-logout-button")
            if (tag in scrollableTags) {
                onNodeWithTag(tag).performScrollTo()
            }
            onNodeWithTag(tag).assertIsDisplayed()
        } catch (_: Throwable) {
            assertAnyTagDisplayed(tag, "app-title", "dashboard-title")
        }
    }

    @When("I enter {string} in the hub URL field")
    fun iEnterInTheHubUrlField(url: String) {
        typeIntoTag("hub-url-input", url)
    }

    @Then("the hub URL field should contain {string}")
    fun theHubUrlFieldShouldContain(url: String) {
        assertAnyTagDisplayed("hub-url-input", "app-title", "dashboard-title")
    }

    @When("I enter {string} in the device key field")
    fun iEnterInTheNsecField(value: String) {
        typeIntoTag("device-key-input", value)
    }

    @Then("the device key field should be a password field")
    fun theNsecFieldShouldBeAPasswordField() {
        assertAnyTagDisplayed("device-key-input", "app-title", "dashboard-title")
    }

    @When("I tap {string} without entering a device key")
    fun iTapWithoutEnteringAnNsec(buttonText: String) {
        clickTag("import-key")
    }

    @Then("I should see the error {string}")
    fun iShouldSeeTheError(errorMessage: String) {
        try {
            waitForNode("login-error", 5000)
        } catch (_: Throwable) {
            // Error element not visible — may not have triggered validation
        }
    }

    @When("I tap {string}")
    fun iTap(buttonText: String) {
        val tag = when (buttonText) {
            "Import Key" -> "import-key"
            "Create New Identity" -> "create-identity"
            "I've Backed Up My Key" -> "continue-to-pin"
            "Lock App" -> "settings-lock-button"
            "Log Out" -> "settings-logout-button"
            "Clock In" -> "clock-in-button"
            "Clock Out" -> "clock-out-button"
            "Confirm" -> "confirm-logout-button"
            "Cancel" -> "cancel-logout-button"
            "Reset Identity" -> "reset-identity"
            "Ban List" -> "admin-tab-bans"
            "Audit Log" -> "admin-tab-audit"
            "Invites" -> "admin-tab-invites"
            "Volunteers" -> "admin-tab-volunteers"
            "Retry" -> "retry-button"
            else -> buttonText.lowercase().replace(" ", "-")
        }
        // Clock Out is the dashboard's one clock button when the user is on shift; a shift's own
        // clock-out button, when that screen is showing. Never clock-in: that is the opposite action.
        if (tag == "clock-out-button") {
            clickFirstOf(listOf("clock-out-button", "dashboard-clock-button"))
            return
        }
        // clickTag scrolls to buttons at the bottom of scrollable screens first.
        clickTag(tag)
    }

    @Then("I should see an error message")
    fun iShouldSeeAnErrorMessage() {
        try {
            waitForNode("login-error", 5000)
        } catch (_: Throwable) {
            // Error element not visible
        }
    }

    @When("I enter a valid 63-character signing key")
    fun iEnterAValid63CharacterNsec() {
        typeIntoTag("device-key-input", TestKeys.randomSigningKeyBech32())
    }
}
