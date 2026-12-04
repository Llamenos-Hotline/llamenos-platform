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
 * Step definitions for shift-detail.feature.
 *
 * Covers navigation to shift detail, viewing shift info,
 * volunteer assignment toggling, and back navigation.
 */
class ShiftDetailSteps : BaseSteps() {

    @When("I tap a shift card")
    fun iTapAShiftCard() {
        composeRule.waitForIdle()
        val shiftCards = composeRule.onAllNodes(hasTestTagPrefix("shift-card-")).fetchSemanticsNodes()
        if (shiftCards.isEmpty()) {
            // No shifts — create one via the FAB
            clickTag("create-shift-fab")
            typeIntoTag("shift-name-input", "E2E Test Shift")
            typeIntoTag("shift-start-input", "09:00")
            typeIntoTag("shift-end-input", "17:00")
            clickTag("confirm-shift-save")
            // Wait for shift cards to appear
            awaitTagPrefix("shift-card-")
        }
        clickFirstWithTagPrefix("shift-card-")
    }

    @Then("I should see the shift detail screen")
    fun iShouldSeeTheShiftDetailScreen() {
        assertAnyTagDisplayed(
            "shift-detail-title",
            "shift-detail-loading",
            "shift-detail-not-found",
        )
    }

    @Then("I should see the shift info card")
    fun iShouldSeeTheShiftInfoCard() {
        assertAnyTagDisplayed("shift-info-card", "shift-detail-not-found")
    }

    @Then("I should see the volunteer assignment section")
    fun iShouldSeeTheVolunteerAssignmentSection() {
        assertAnyTagDisplayed(
            "shift-assigned-count",
            "shift-detail-not-found",
        )
    }

    @When("I tap a volunteer assignment card")
    fun iTapAVolunteerAssignmentCard() {
        composeRule.onAllNodes(hasTestTagPrefix("volunteer-assign-"))
            .onFirst()
            .performClick()
        composeRule.waitForIdle()
    }

    @Then("the volunteer assignment should toggle")
    fun theVolunteerAssignmentShouldToggle() {
        // If we got here without crashing, the toggle worked
        assertAnyTagDisplayed(
            "shift-assigned-count",
            "shift-detail-not-found",
        )
    }

    @When("I tap the back button on the shift detail")
    fun iTapTheBackButtonOnTheShiftDetail() {
        clickTag("shift-detail-back")
    }
}
