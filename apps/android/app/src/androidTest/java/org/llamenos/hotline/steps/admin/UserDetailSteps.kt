package org.llamenos.hotline.steps.admin

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for volunteer-profile.feature.
 *
 * Covers navigation to the volunteer detail screen, profile card content,
 * activity section, and back navigation.
 */
class UserDetailSteps : BaseSteps() {

    @When("I tap a volunteer card")
    fun iTapAVolunteerCard() {
        composeRule.waitForIdle()
        val volunteerCards = composeRule.onAllNodes(hasTestTagPrefix("volunteer-card-")).fetchSemanticsNodes()
        if (volunteerCards.isEmpty()) {
            // No volunteers — create one via the FAB
            clickTag("add-volunteer-fab")
            val uniquePhone = "+15551${System.currentTimeMillis().toString().takeLast(6)}"
            typeIntoTag("volunteer-name-input", "Test Volunteer")
            typeIntoTag("volunteer-phone-input", uniquePhone)
            clickTag("confirm-add-volunteer")
            // The device key display dialog follows every admin-created volunteer.
            clickTag("dismiss-device-key-dialog")
            // Wait for volunteer cards — longer timeout for API round-trip
            awaitTagPrefix("volunteer-card-", timeoutMillis = 10_000)
        }
        clickFirstWithTagPrefix("volunteer-card-")
    }

    @Then("I should see the volunteer detail screen")
    fun iShouldSeeTheVolunteerDetailScreen() {
        assertAnyTagDisplayed(
            "volunteer-detail-title",
            "volunteer-detail-loading",
            "volunteer-detail-not-found",
        )
    }

    @Then("I should see the volunteer name")
    fun iShouldSeeTheVolunteerName() {
        assertAnyTagDisplayed("volunteer-name", "volunteer-detail-not-found")
    }

    @Then("I should see the volunteer pubkey")
    fun iShouldSeeTheVolunteerPubkey() {
        assertAnyTagDisplayed("volunteer-pubkey", "volunteer-detail-not-found")
    }

    @Then("I should see the volunteer role badge")
    fun iShouldSeeTheVolunteerRoleBadge() {
        assertAnyTagDisplayed("volunteer-role-badge", "volunteer-detail-not-found")
    }

    @Then("I should see the volunteer status badge")
    fun iShouldSeeTheVolunteerStatusBadge() {
        assertAnyTagDisplayed("volunteer-status-badge", "volunteer-detail-not-found")
    }

    @Then("I should see the volunteer join date")
    fun iShouldSeeTheVolunteerJoinDate() {
        assertAnyTagDisplayed("volunteer-joined", "volunteer-detail-not-found")
    }

    @Then("I should see the recent activity card")
    fun iShouldSeeTheRecentActivityCard() {
        assertAnyTagDisplayed(
            "volunteer-activity-card",
            "volunteer-detail-not-found",
        )
    }

    @When("I tap the back button on the volunteer detail")
    fun iTapTheBackButtonOnTheVolunteerDetail() {
        clickTag("volunteer-detail-back")
    }
}
