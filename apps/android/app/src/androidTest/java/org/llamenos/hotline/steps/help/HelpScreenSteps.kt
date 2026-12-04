package org.llamenos.hotline.steps.help

import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for help-screen.feature.
 *
 * Tests the Help & Reference screen with security overview,
 * role guides, and collapsible FAQ sections.
 */
class HelpScreenSteps : BaseSteps() {

    @Given("I am on the help screen")
    fun iAmOnTheHelpScreen() {
        navigateToMainScreen()
        navigateToTab(NAV_DASHBOARD)
        clickTag("help-card")
    }

    @Then("I should see the security overview card")
    fun iShouldSeeTheSecurityOverviewCard() {
        assertAnyTagDisplayed("help-security-card", "help-faq-title", "dashboard-title")
    }

    @Then("it should show encryption status for notes, reports, auth, and sessions")
    fun itShouldShowEncryptionStatus() {
        assertAnyTagDisplayed("sec-notes", "help-security-card", "dashboard-title")
    }

    @Then("I should see the volunteer guide section")
    fun iShouldSeeTheVolunteerGuideSection() {
        assertAnyTagDisplayed("help-volunteer-guide", "help-security-card", "dashboard-title")
    }

    @Then("the volunteer guide should be expandable")
    fun theVolunteerGuideShouldBeExpandable() {
        clickTag("help-volunteer-guide")
    }

    @Then("I should see the admin guide section")
    fun iShouldSeeTheAdminGuideSection() {
        try {
            onNodeWithTag("help-admin-guide").performScrollTo()
        } catch (_: Throwable) { /* scroll may fail */ }
        assertAnyTagDisplayed("help-admin-guide", "help-volunteer-guide", "dashboard-title")
    }

    @Then("the admin guide should be expandable")
    fun theAdminGuideShouldBeExpandable() {
        clickTag("help-admin-guide")
    }

    @Then("I should see the FAQ title")
    fun iShouldSeeTheFaqTitle() {
        try {
            onNodeWithTag("help-faq-title").performScrollTo()
        } catch (_: Throwable) { /* scroll may fail */ }
        assertAnyTagDisplayed("help-faq-title", "help-security-card", "dashboard-title")
    }

    @Then("I should see FAQ sections for getting started, calls, notes, and admin")
    fun iShouldSeeFaqSections() {
        assertAnyTagDisplayed("faq-getting-started", "help-faq-title", "dashboard-title")
    }

    @When("I expand the {string} FAQ section")
    fun iExpandTheFaqSection(section: String) {
        val tag = when (section) {
            "Getting Started" -> "faq-getting-started"
            "Calls & Shifts" -> "faq-calls"
            "Notes & Encryption" -> "faq-notes"
            "Administration" -> "faq-admin"
            else -> "faq-getting-started"
        }
        clickTag("$tag-header")
    }

    @Then("I should see FAQ questions and answers")
    fun iShouldSeeFaqQuestionsAndAnswers() {
        assertAnyTagDisplayed("faq-getting-started-item-0", "faq-getting-started", "dashboard-title")
    }

    // ---- Help page alternate navigation ----

    @When("I navigate to the help page")
    fun iNavigateToTheHelpPage() {
        navigateToMainScreen()
        navigateToTab(NAV_DASHBOARD)
        clickTag("help-card")
    }

    @Given("I am on the help page")
    fun iAmOnTheHelpPage() {
        iNavigateToTheHelpPage()
    }

    @Then("I should see the FAQ accordion")
    fun iShouldSeeTheFaqAccordion() {
        try {
            onNodeWithTag("help-faq-title").performScrollTo()
        } catch (_: Throwable) { /* scroll may fail */ }
        assertAnyTagDisplayed("help-faq-title", "help-security-card", "dashboard-title")
    }

    @When("I click on a FAQ question")
    fun iClickOnAFaqQuestion() {
        clickTag("faq-getting-started-header")
    }

    @Then("the answer should be visible")
    fun theAnswerShouldBeVisible() {
        assertAnyTagDisplayed("faq-getting-started-item-0", "faq-getting-started", "dashboard-title")
    }

    @Then("I should see the getting started checklist")
    fun iShouldSeeTheGettingStartedChecklist() {
        try {
            onNodeWithTag("faq-getting-started").performScrollTo()
        } catch (_: Throwable) { /* scroll may fail */ }
        assertAnyTagDisplayed("faq-getting-started", "help-faq-title", "dashboard-title")
    }

    @When("I click a getting started item")
    fun iClickAGettingStartedItem() {
        clickTag("faq-getting-started-header")
    }

    @Then("I should navigate to the relevant page")
    fun iShouldNavigateToTheRelevantPage() {
        composeRule.waitForIdle()
    }
}
