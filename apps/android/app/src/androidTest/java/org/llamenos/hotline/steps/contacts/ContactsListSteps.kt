package org.llamenos.hotline.steps.contacts

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import io.cucumber.java.en.And
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.llamenos.hotline.R
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for core/contacts.feature, the list half: navigation from the dashboard,
 * the list or empty state, pull-to-refresh, contact identifiers and back navigation.
 *
 * Every step reads the contacts screen itself. None accepts the dashboard (`dashboard-title`)
 * in its place: the dashboard is what is on screen when the tap did not land (#3323).
 */
class ContactsListSteps : BaseSteps() {

    // ---- Navigation ----

    @When("I tap the view contacts button")
    fun iTapTheViewContactsButton() {
        clickTag("contacts-card")
    }

    @Then("I should see the contacts screen")
    fun iShouldSeeTheContactsScreen() {
        assertTagDisplayed("contacts-title")
        assertTrue(
            "The dashboard is still showing, so this is not the contacts screen. On screen: ${tagsOnScreen()}",
            !tagExists("dashboard-title"),
        )
    }

    @Then("I should see the contacts title")
    fun iShouldSeeTheContactsTitle() {
        assertTagDisplayed("contacts-title")
        assertEquals(appString(R.string.contacts_title), displayedText("contacts-title"))
    }

    /** Taps back, and waits for the screen it leads to: a back that did not pop would fail here, naming the tags on screen. */
    @And("I tap the back button on contacts")
    fun iTapTheBackButtonOnContacts() {
        clickTag("contacts-back")
        waitForNode("dashboard-title")
        assertTrue(
            "The contacts screen is still showing after back. On screen: ${tagsOnScreen()}",
            !tagExists("contacts-title"),
        )
    }

    // ---- Content state ----

    @Then("I should see the contacts content or empty state")
    fun iShouldSeeTheContactsContentOrEmptyState() {
        assertContactsSettled()
    }

    /**
     * Pull to refresh is a touch swipe down the list area, and what it is observed doing is what
     * the screen's own refresh does first: it clears the search box (`ContactsViewModel.refresh`).
     * A query is typed, the swipe is made, and the box must be empty again; a swipe that never
     * started a refresh leaves the query where it was and fails the step.
     */
    @Then("the contacts screen should support pull to refresh")
    fun theContactsScreenShouldSupportPullToRefresh() {
        assertContactsSettled()
        typeIntoTag("contacts-search", "zz")
        assertEquals("zz", searchQuery())
        swipeDownOver("contacts-pull-refresh")
        composeRule.waitUntil(5_000) { searchQuery().isEmpty() }
        assertContactsSettled()
    }

    // ---- Dashboard card ----

    @Then("I should see the contacts card on the dashboard")
    fun iShouldSeeTheContactsCardOnDashboard() {
        assertTagDisplayed("contacts-card")
        assertEquals(appString(R.string.contacts_title), displayedText("contacts-card"))
    }

    // ---- Search ----

    @Then("I should see the contacts search field")
    fun iShouldSeeTheContactsSearchField() {
        assertTagDisplayed("contacts-search")
    }

    // ---- Contact identifiers ----

    @Then("I should see contacts with identifiers or the empty state")
    fun iShouldSeeContactsWithIdentifiersOrEmptyState() {
        assertContactsSettled()
        if (tagExists("contacts-list")) {
            val identifiers = identifierTexts()
            assertTrue(
                "The contacts list is showing but no contact shows an identifier. On screen: ${tagsOnScreen()}",
                identifiers.isNotEmpty() && identifiers.all { it.isNotBlank() },
            )
        }
    }

    /**
     * Waits for the list to have loaded, as a list of contacts or as the empty state (not the
     * spinner), and fails if the screen is showing an error: an error card sits beside the empty
     * state, so "empty" alone would pass a screen whose load failed.
     */
    private fun assertContactsSettled() {
        try {
            composeRule.waitUntil(10_000) { tagExists("contacts-list") || tagExists("contacts-empty") }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "The contacts screen showed neither a list nor the empty state within 10s. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        assertTrue(
            "The contacts screen is showing an error. On screen: ${tagsOnScreen()}",
            !tagExists("contacts-error"),
        )
    }

    private fun searchQuery(): String =
        onNodeWithTag("contacts-search").fetchSemanticsNode()
            .config.getOrNull(SemanticsProperties.EditableText)?.text.orEmpty()

    /** The identifier each listed contact shows. Read from the unmerged tree: a card's clickable root merges its children away. */
    private fun identifierTexts(): List<String> =
        composeRule.onAllNodesWithTag("contact-identifier", useUnmergedTree = true).fetchSemanticsNodes().map { node ->
            node.config.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text }.orEmpty()
        }
}
