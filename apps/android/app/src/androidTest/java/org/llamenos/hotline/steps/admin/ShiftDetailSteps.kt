package org.llamenos.hotline.steps.admin

import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.onNodeWithTag
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for the shift detail scenarios of shift-management.feature: opening a shift
 * from the schedule, its info card, the volunteer assignment list, and going back.
 */
class ShiftDetailSteps : BaseSteps() {

    /** What the tapped card showed, which the detail screen must show too. */
    private var tappedName: String? = null
    private var tappedTime: String? = null
    private var countBeforeToggle: String? = null

    @When("I tap a shift card")
    fun iTapAShiftCard() {
        // The scenarios name no precondition for the card, so one is made on the server.
        val id = seedShiftOnShiftsTab()
        tappedName = textInCard("shift-name-$id")
        tappedTime = textInCard("shift-time-$id")
        clickTag("shift-card-$id")
    }

    @Then("I should see the shift detail screen")
    fun iShouldSeeTheShiftDetailScreen() {
        waitForNode("shift-info-card", timeoutMillis = 10_000)
        assertTagDisplayed("shift-detail-back")
        assertEquals("The detail screen's shift", tappedName, displayedText("shift-detail-name"))
    }

    @Then("I should see the shift info card")
    fun iShouldSeeTheShiftInfoCard() {
        waitForNode("shift-info-card", timeoutMillis = 10_000)
        assertTagDisplayed("shift-info-card")
        assertEquals("Name on the info card", tappedName, textInCard("shift-detail-name"))
        assertEquals("Hours on the info card", tappedTime, textInCard("shift-detail-time"))
    }

    @Then("I should see the volunteer assignment section")
    fun iShouldSeeTheVolunteerAssignmentSection() {
        waitForNode("shift-assigned-count", timeoutMillis = 10_000)
        assertTagDisplayed("shift-assigned-count")
        awaitTagPrefix("volunteer-assign-")
    }

    @When("I tap a volunteer assignment card")
    fun iTapAVolunteerAssignmentCard() {
        waitForNode("shift-assigned-count", timeoutMillis = 10_000)
        countBeforeToggle = displayedText("shift-assigned-count")
        clickFirstWithTagPrefix("volunteer-assign-")
    }

    @Then("the volunteer assignment should toggle")
    fun theVolunteerAssignmentShouldToggle() {
        val before = checkNotNull(countBeforeToggle) { "No assignment card was tapped" }
        try {
            composeRule.waitUntil(5_000) { displayedText("shift-assigned-count") != before }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The assigned count stayed '$before' after tapping a volunteer", e)
        }
    }

    @When("I tap the back button on the shift detail")
    fun iTapTheBackButtonOnTheShiftDetail() {
        waitForNode("shift-info-card", timeoutMillis = 10_000)
        clickTag("shift-detail-back")
        onNodeWithTag("shift-info-card").assertDoesNotExist()
    }
}
