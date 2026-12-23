package org.llamenos.hotline.steps.contacts

import androidx.compose.ui.test.ComposeTimeoutException
import io.cucumber.java.en.And
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.llamenos.hotline.R
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks

/**
 * Step definitions for core/contacts.feature, the timeline half: opening a contact from the
 * list, its identifier, its events or empty state, and back navigation.
 *
 * On Android a contact's timeline hangs off its profile: the list card opens the profile
 * (`contact-detail-*`) and the profile's timeline link opens the timeline (`timeline-*`).
 * Desktop shows both in one view, so the feature says "contact card" and "timeline screen";
 * here those are the two taps and two backs the app actually has.
 */
class ContactTimelineSteps : BaseSteps() {

    // ---- Navigation ----

    /**
     * Gives the hub a contact, opens the list fresh, and follows the card to its timeline.
     *
     * The list only shows contacts a note or a conversation has been recorded for, so an incoming
     * SMS to the scenario's hub is what makes one. The list was already loaded (empty) when this
     * step runs, so it goes back to the dashboard and in again, as a person would, rather than
     * relying on a refresh.
     */
    @When("I tap a contact card")
    fun iTapAContactCard() {
        // The hub admin's app gives a hub the groups a thread is sealed to on first open;
        // none runs here, so the harness plays it before the SMS arrives (#2961).
        SimulationClient.ensureThreadReaders(ScenarioHooks.currentHubId, listOf("sms"))
        val seeded = SimulationClient.simulateIncomingMessage(
            senderNumber = "+15551230${(1000..9999).random()}",
            body = "Contact for the timeline scenarios",
            channel = "sms",
            hubId = ScenarioHooks.currentHubId,
        )
        assertTrue("Seeding a contact failed: ${seeded.error ?: "unknown"} ${seeded.detail.orEmpty()}", seeded.ok)

        clickTag("contacts-back")
        waitForNode("dashboard-title")
        clickTag("contacts-card")
        waitForNode("contacts-title")

        clickFirstWithTagPrefix("contact-card-")
        waitForNode("contact-detail-content", timeoutMillis = 10_000)
        clickTag("contact-timeline-link")
        waitForNode("timeline-title")
    }

    @Then("I should see the timeline screen")
    fun iShouldSeeTheTimelineScreen() {
        assertTagDisplayed("timeline-title")
        assertEquals(appString(R.string.timeline_title), displayedText("timeline-title"))
    }

    /**
     * What the header shows is `R.string.timeline_contact_id` and nothing else: the string has no
     * placeholder, so the screen's `stringResource(..., hash)` drops the contact hash (the pinned
     * #1413 backlog in validate-strings). The header's presence and text are what can be read;
     * that it names the tapped contact cannot be, until the string carries the hash.
     */
    @Then("I should see the timeline contact identifier")
    fun iShouldSeeTheTimelineContactIdentifier() {
        assertEquals(appString(R.string.timeline_contact_id), displayedText("timeline-contact-id"))
    }

    @Then("I should see timeline events or the empty state")
    fun iShouldSeeTimelineEventsOrEmptyState() {
        try {
            composeRule.waitUntil(10_000) { tagExists("timeline-list") || tagExists("timeline-empty") }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "The timeline showed neither events nor the empty state within 10s. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        assertTrue("The timeline is showing an error. On screen: ${tagsOnScreen()}", !tagExists("timeline-error"))
    }

    /**
     * Back from the timeline to the contacts list: the timeline's back lands on the profile it
     * was opened from (checked), and the profile's back lands on the list.
     */
    @And("I tap the back button on timeline")
    fun iTapTheBackButtonOnTimeline() {
        clickTag("timeline-back")
        waitForNode("contact-detail-title")
        clickTag("contact-detail-back")
        waitForNode("contacts-title")
    }
}
