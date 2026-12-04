package org.llamenos.hotline.steps.settings

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for language-selection.feature.
 *
 * Covers app language selection and spoken languages multi-select.
 */
class LanguageSteps : BaseSteps() {

    @When("I expand the language section")
    fun iExpandTheLanguageSection() {
        clickTag("settings-language-section-header")
        composeRule.waitForIdle()
    }

    @When("I expand the profile section")
    fun iExpandTheProfileSection() {
        // Profile section is expanded by default — only toggle if content is hidden
        val contentNodes = composeRule.onAllNodesWithTag("settings-display-name-input").fetchSemanticsNodes()
        if (contentNodes.isEmpty()) {
            clickTag("settings-profile-section-header")
            composeRule.waitForIdle()
        }
    }

    @When("I tap a language chip")
    fun iTapALanguageChip() {
        clickTag("lang-es")
        composeRule.waitForIdle()
    }

    @When("I tap a spoken language chip")
    fun iTapASpokenLanguageChip() {
        clickTag("spoken-lang-es")
        composeRule.waitForIdle()
    }

    @Then("I should see the language options")
    fun iShouldSeeTheLanguageOptions() {
        onNodeWithTag("language-options").performScrollTo()
        onNodeWithTag("language-options").assertIsDisplayed()
    }

    @Then("I should see language chips for all supported locales")
    fun iShouldSeeLanguageChipsForAllSupportedLocales() {
        // Check a sample of languages are displayed (scroll to each)
        onNodeWithTag("lang-en").performScrollTo().assertIsDisplayed()
        onNodeWithTag("lang-es").performScrollTo().assertIsDisplayed()
        onNodeWithTag("lang-zh").performScrollTo().assertIsDisplayed()
        onNodeWithTag("lang-fr").performScrollTo().assertIsDisplayed()
    }

    @Then("the language chip should be selected")
    fun theLanguageChipShouldBeSelected() {
        onNodeWithTag("lang-es").performScrollTo()
        // FilterChip state update may be async (ViewModel → DataStore), wait for propagation
        composeRule.waitUntil(5000) {
            val node = composeRule.onAllNodesWithTag("lang-es")
                .fetchSemanticsNodes().firstOrNull()
            node != null && node.config.getOrElse(SemanticsProperties.Selected) { false }
        }
    }

    @Then("I should see the spoken languages chips")
    fun iShouldSeeTheSpokenLanguagesChips() {
        onNodeWithTag("spoken-languages-chips").performScrollTo().assertIsDisplayed()
    }

    @Then("the spoken language chip should be selected")
    fun theSpokenLanguageChipShouldBeSelected() {
        onNodeWithTag("spoken-lang-es").performScrollTo()
        // FilterChip state update may be async (ViewModel → DataStore), wait for propagation
        composeRule.waitUntil(5000) {
            val node = composeRule.onAllNodesWithTag("spoken-lang-es")
                .fetchSemanticsNodes().firstOrNull()
            node != null && node.config.getOrElse(SemanticsProperties.Selected) { false }
        }
    }
}
