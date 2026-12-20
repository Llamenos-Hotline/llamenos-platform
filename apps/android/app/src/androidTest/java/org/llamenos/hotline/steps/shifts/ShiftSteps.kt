package org.llamenos.hotline.steps.shifts

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollToNode
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.llamenos.hotline.R
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks
import org.llamenos.hotline.ui.admin.AdminDeletion

/**
 * Step definitions for shift-management.feature: the volunteer's Shifts tab and clock card,
 * and the admin panel's Shifts tab (schedule, roster counts, fallback group).
 */
class ShiftSteps : BaseSteps() {

    /** The shift this scenario made or found, and the name its card is expected to show. */
    private var shiftId: String? = null
    private var shiftName: String? = null
    private var originalShiftName: String? = null

    // ---- Shifts list (volunteer-facing) ----

    @Then("I should see the clock in\\/out card")
    fun iShouldSeeTheClockInOutCard() {
        assertTagDisplayed("clock-card")
    }

    @Then("the clock status text should be displayed")
    fun theClockStatusTextShouldBeDisplayed() {
        assertTagDisplayed("clock-status-text")
    }

    @Then("the {string} button should be visible")
    fun theButtonShouldBeVisible(buttonText: String) {
        assertTagDisplayed(clockButtonTag(buttonText))
    }

    @Then("I should see either the shifts list, empty state, or loading indicator")
    fun iShouldSeeEitherTheShiftsListEmptyStateOrLoadingIndicator() {
        assertAnyTagDisplayed("shifts-list", "shifts-empty", "shifts-loading")
    }

    // ---- Clock in/out ----

    @Given("I am authenticated and on the shifts screen")
    fun iAmAuthenticatedAndOnTheShiftsScreen() {
        navigateToMainScreen()
        // The server refuses a clock-in from a key it does not know.
        promoteCurrentIdentityToAdminAndReloadDashboard()
        navigateToTab(NAV_SHIFTS)
    }

    @Then("the clock status should update")
    fun theClockStatusShouldUpdate() {
        val onShift = appString(R.string.shifts_on_shift)
        awaitClockStatus(onShift)
        assertEquals("Clock status", onShift, displayedText("clock-status-text"))
    }

    @Then("the button should change to {string}")
    fun theButtonShouldChangeTo(buttonText: String) {
        val tag = clockButtonTag(buttonText)
        waitForNode(tag, timeoutMillis = 15_000)
        assertTagDisplayed(tag)
        val other = if (tag == "clock-in-button") "clock-out-button" else "clock-in-button"
        assertTrue("'$other' is still offered", !tagExists(other))
    }

    @Then("the shift timer should appear")
    fun theShiftTimerShouldAppear() {
        waitForNode("clock-started-at", timeoutMillis = 15_000)
        assertTagDisplayed("clock-started-at")
    }

    @Then("the clock status should show {string}")
    fun theClockStatusShouldShow(status: String) {
        awaitClockStatus(status)
        assertEquals("Clock status", status, displayedText("clock-status-text"))
    }

    private fun clockButtonTag(buttonText: String): String = when (buttonText) {
        "Clock In" -> "clock-in-button"
        "Clock Out" -> "clock-out-button"
        else -> throw AssertionError("The step names a clock button this suite has no tag for: '$buttonText'")
    }

    private fun awaitClockStatus(expected: String) {
        await("The clock card did not read '$expected'", 15_000) {
            composeRule.onAllNodes(hasTestTag("clock-status-text")).fetchSemanticsNodes().firstOrNull()
                ?.config?.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text } == expected
        }
    }

    // ---- Shift scheduling (admin CRUD via admin panel Shifts tab) ----

    @Then("I should see shifts or the {string} message")
    fun iShouldSeeShiftsOrTheMessage(emptyMessage: String) {
        // The schedule was read: a list, or the empty state. A spinner or an error is neither.
        assertAnyTagDisplayed("admin-shifts-list", "admin-shifts-empty", timeoutMillis = 10_000)
        assertTrue("The schedule reports an error", !tagExists("admin-shifts-error"))
    }

    @Given("a shift exists")
    fun aShiftExists() {
        val id = seedShiftOnShiftsTab()
        shiftId = id
        originalShiftName = textInCard("shift-name-$id")
            ?: throw AssertionError("The seeded shift's card shows no name. On screen: ${tagsOnScreen()}")
    }

    @When("I fill in the shift name with a unique name")
    fun iFillInTheShiftNameWithAUniqueName() {
        enterShiftName("Shift ${System.currentTimeMillis()}")
    }

    @When("I set the start time to {string}")
    fun iSetTheStartTimeTo(time: String) {
        typeIntoTag("shift-start-input", time, clear = true)
    }

    @When("I set the end time to {string}")
    fun iSetTheEndTimeTo(time: String) {
        typeIntoTag("shift-end-input", time, clear = true)
    }

    @Then("the shift should appear in the schedule")
    fun theShiftShouldAppearInTheSchedule() {
        val id = awaitShiftNamed(checkNotNull(shiftName) { "No step has named a shift" })
        shiftId = id
        assertTagDisplayed("shift-card-$id")
    }

    /** [text] is either the card's hours ("08:00 - 16:00") or its roster size ("1 volunteer"). */
    @Then("the shift should show {string}")
    fun theShiftShouldShow(text: String) {
        val id = shiftId ?: awaitShiftNamed(checkNotNull(shiftName) { "No step has named a shift" })
        val isCount = text.endsWith("volunteer")
        val tag = if (isCount) "shift-volunteer-count-$id" else "shift-time-$id"
        val accepted = if (isCount) setOf(text, "${text}s") else setOf(text)
        await("'$tag' never showed '$text'", 10_000) { textInCard(tag) in accepted }
        assertTrue("'$tag' shows '${textInCard(tag)}', not '$text'", textInCard(tag) in accepted)
    }

    @When("I click {string} on the shift")
    fun iClickOnTheShift(action: String) {
        val id = checkNotNull(shiftId) { "No shift to act on" }
        when (action.lowercase()) {
            "edit" -> clickTag("edit-shift-$id")
            "delete" -> {
                clickTag("delete-shift-$id")
                // Deleting a shift asks first (#2540); this step is the admin who answers yes.
                clickTag(AdminDeletion.SHIFT.confirmTag)
            }
            else -> throw AssertionError("No action '$action' on a shift card")
        }
    }

    @When("I change the shift name")
    fun iChangeTheShiftName() {
        enterShiftName("Updated Shift ${System.currentTimeMillis()}")
    }

    @Then("the updated shift name should be visible")
    fun theUpdatedShiftNameShouldBeVisible() {
        val id = awaitShiftNamed(checkNotNull(shiftName) { "No step has renamed a shift" })
        assertEquals("The edit made a second shift instead of renaming this one", shiftId, id)
    }

    @Then("the shift should no longer be visible")
    fun theShiftShouldNoLongerBeVisible() {
        val id = checkNotNull(shiftId) { "No shift was deleted" }
        // The schedule has been read again and does not hold it.
        await("The deleted shift is still listed", 10_000) {
            !tagExists("shift-card-$id") && (tagExists("admin-shifts-empty") || tagExists("admin-shifts-list"))
        }
        assertTrue("The delete reported an error", !tagExists("admin-shifts-error"))
    }

    @Then("the shift form should be visible")
    fun theShiftFormShouldBeVisible() {
        assertTagDisplayed("shift-name-input")
    }

    @Then("the shift form should not be visible")
    fun theShiftFormShouldNotBeVisible() {
        composeRule.waitForIdle()
        onNodeWithTag("shift-name-input").assertDoesNotExist()
    }

    @Then("the original shift name should still be visible")
    fun theOriginalShiftNameShouldStillBeVisible() {
        val id = checkNotNull(shiftId) { "No shift to look for" }
        onNodeWithTag("shift-name-input").assertDoesNotExist()
        assertEquals("The card's name", originalShiftName, textInCard("shift-name-$id"))
    }

    /**
     * Android assigns from the shift's own screen: create the shift, open it and tick the
     * volunteer. The scenario's "Save" then saves the roster.
     */
    @When("I create a shift and assign the volunteer")
    fun iCreateAShiftAndAssignTheVolunteer() {
        val volunteer = checkNotNull(ScenarioHooks.seededVolunteerPubkey) { "No volunteer to assign" }
        createShiftThroughTheForm("Test Shift ${System.currentTimeMillis()}", "09:00", "17:00")
        val id = checkNotNull(shiftId)
        clickTag("shift-card-$id")
        waitForNode("shift-info-card", timeoutMillis = 10_000)
        clickTagInList("shift-detail-list", "volunteer-assign-$volunteer")
        // The save button is the list's last item, and a lazy list composes only what is shown.
        onNodeWithTag("shift-detail-list").performScrollToNode(hasTestTag("shift-save-assignments"))
    }

    @When("I create a shift without assigning volunteers")
    fun iCreateAShiftWithoutAssigningVolunteers() {
        createShiftThroughTheForm("Empty Shift ${System.currentTimeMillis()}", "18:00", "22:00")
    }

    @Then("the edit form should be visible")
    fun theEditFormShouldBeVisible() {
        onNodeWithTag("shift-name-input").assertIsDisplayed()
    }

    // ---- Fallback group ----

    @When("I add the volunteer to the fallback group")
    fun iAddTheVolunteerToTheFallbackGroup() {
        val volunteer = checkNotNull(ScenarioHooks.seededVolunteerPubkey) { "No volunteer to add" }
        // The volunteer was made after the tab read the hub's members.
        reshowAdminShiftsTab()
        waitForNode("fallback-group-section", timeoutMillis = 10_000)
        await("The fallback group could not be edited", 10_000) {
            composeRule.onAllNodes(hasTestTag("edit-fallback-group") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        clickTag("edit-fallback-group")
        // The member list is re-read when the tab is shown; the dialog offers them as it arrives.
        val row = "fallback-volunteer-$volunteer"
        awaitListHolds("fallback-group-choices", row)
        clickTag(row)
        clickTag("confirm-fallback-save")
    }

    @Then("the volunteer badge should appear in the fallback group")
    fun theVolunteerBadgeShouldAppearInTheFallbackGroup() {
        val volunteer = checkNotNull(ScenarioHooks.seededVolunteerPubkey) { "No volunteer was added" }
        waitForNode("fallback-member-$volunteer", timeoutMillis = 10_000)
        assertEquals("The badge reads", "Test Volunteer", displayedText("fallback-member-$volunteer"))
        assertEquals(
            "The server's fallback group",
            listOf(volunteer),
            SimulationClient.getFallbackGroup(ScenarioHooks.currentHubId),
        )
    }

    // ---- Shift signup/drop (using existing ShiftsScreen UI) ----

    @When("I sign up for a shift")
    fun iSignUpForAShift() {
        clickFirstWithTagPrefix("shift-signup-")
    }

    @When("I drop a shift")
    fun iDropAShift() {
        clickFirstWithTagPrefix("shift-drop-")
        clickTag("confirm-drop-button")
    }

    // ---- Helpers ----

    private fun enterShiftName(name: String) {
        shiftName = name
        typeIntoTag("shift-name-input", name, clear = true)
    }

    private fun createShiftThroughTheForm(name: String, start: String, end: String) {
        clickTag("create-shift-fab")
        enterShiftName(name)
        typeIntoTag("shift-start-input", start)
        typeIntoTag("shift-end-input", end)
        clickTag("confirm-shift-save")
        shiftId = awaitShiftNamed(name)
    }

    /** Wait for a card showing [name] and return that shift's id. */
    private fun awaitShiftNamed(name: String): String {
        fun find(): String? = shiftCardIds().firstOrNull { textInCard("shift-name-$it") == name }
        await("No shift card shows the name '$name'", 10_000) { find() != null }
        return checkNotNull(find())
    }

    private fun await(failure: String, timeoutMillis: Long, condition: () -> Boolean) {
        try {
            composeRule.waitUntil(timeoutMillis, condition)
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("$failure within ${timeoutMillis}ms. On screen: ${tagsOnScreen()}", e)
        }
    }
}
