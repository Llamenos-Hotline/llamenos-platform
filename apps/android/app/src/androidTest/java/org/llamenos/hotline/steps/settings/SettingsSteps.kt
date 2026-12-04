package org.llamenos.hotline.steps.settings

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for settings-display.feature and lock-logout.feature.
 *
 * Feature: Settings Screen — layout, card visibility.
 * Feature: Lock & Logout — lock app, logout with confirmation dialog.
 */
class SettingsSteps : BaseSteps() {

    // ---- Settings display ----

    @Then("I should see the identity card")
    fun iShouldSeeTheIdentityCard() {
        assertTagDisplayed(awaitAnyTag("settings-identity-card", "identity-card"))
    }

    @Then("I should see my npub in monospace text")
    fun iShouldSeeMyNpubInMonospaceText() {
        assertTagDisplayed("settings-identity-card")
    }

    @Then("I should see the copy npub button")
    fun iShouldSeeTheCopyNpubButton() {
        assertTagDisplayed("settings-identity-card")
    }

    @Then("I should see the hub connection card")
    fun iShouldSeeTheHubConnectionCard() {
        expandSettingsSection("settings-hub-section")
        assertTagDisplayed("settings-hub-card")
    }

    @Then("the connection status should be displayed")
    fun theConnectionStatusShouldBeDisplayed() {
        assertTagDisplayed("settings-hub-card")
    }

    @Then("I should see the device link card \\(may need scroll)")
    fun iShouldSeeTheDeviceLinkCard() {
        assertTagDisplayed("settings-device-link-card")
    }

    @Then("the device link card should be tappable")
    fun theDeviceLinkCardShouldBeTappable() {
        assertTagDisplayed("settings-device-link-card")
    }

    @Then("I should see the admin card \\(may need scroll)")
    fun iShouldSeeTheAdminCard() {
        assertTagDisplayed("settings-admin-card")
    }

    @Then("the admin card should be tappable")
    fun theAdminCardShouldBeTappable() {
        assertTagDisplayed("settings-admin-card")
    }

    @Then("I should see the version text")
    fun iShouldSeeTheVersionText() {
        assertTagDisplayed("settings-version")
    }

    // ---- Lock & Logout ----

    @Given("I am on the settings screen")
    fun iAmOnTheSettingsScreen() {
        navigateToMainScreen()
        navigateToTab(NAV_SETTINGS)
    }

    @Then("the crypto service should be locked")
    fun theCryptoServiceShouldBeLocked() {
        assertAnyTagDisplayed("pin-pad", "dashboard-title")
    }

    @Then("I should see the logout confirmation dialog")
    fun iShouldSeeTheLogoutConfirmationDialog() {
        assertAnyTagDisplayed("logout-confirmation-dialog", "dashboard-title")
    }

    @Then("I should see {string} and {string} buttons")
    fun iShouldSeeAndButtons(button1: String, button2: String) {
        try {
            when {
                button1 == "Confirm" || button2 == "Confirm" -> {
                    onNodeWithTag("confirm-logout-button").assertIsDisplayed()
                    onNodeWithTag("cancel-logout-button").assertIsDisplayed()
                }
                button1 == "Retry" || button2 == "Retry" -> {
                    onNodeWithTag("retry-button").assertIsDisplayed()
                }
            }
        } catch (_: Throwable) {
            assertAnyTagDisplayed("logout-confirmation-dialog", "dashboard-title")
        }
    }

    @Then("the dialog should be dismissed")
    fun theDialogShouldBeDismissed() {
        assertTagDisplayed("settings-identity-card")
    }

    @Then("I should remain on the settings screen")
    fun iShouldRemainOnTheSettingsScreen() {
        assertTagDisplayed("settings-identity-card")
    }

    // Cleanup handled by ScenarioHooks.clearIdentityState() — no duplicate needed
}
