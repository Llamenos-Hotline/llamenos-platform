package org.llamenos.hotline.steps.messaging

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import io.cucumber.java.en.When
import org.llamenos.hotline.steps.BaseSteps

/**
 * Step definitions for admin/blast-campaign.feature.
 *
 * Blasts UI: BlastsScreen lists the hub's blasts; the create dialog takes a name,
 * a message, the channels to send on and, optionally, a send time. Recipients are the
 * hub's opted-in subscribers on those channels, so "selecting recipients" selects
 * channels (individually, or all at once) — there is no per-person picker, because the
 * server's blasts do not target hub members (apps/worker/routes/blasts.ts).
 *
 * Every Then asserts something only the app can make true: the blast it names is on
 * the list (found by the name this scenario composed, not by the list existing), with
 * the status the server stored. None accepts the dashboard as a pass.
 */
class BlastSteps : BaseSteps() {

    /** The name [iComposeABlastMessage] typed — what the list assertions look for. */
    private var composedName: String? = null

    /** The send time shown in the dialog when it was set, as the blast card will print it. */
    private var scheduledLabel: String? = null

    private val channelTags = listOf("blast-channel-sms", "blast-channel-whatsapp", "blast-channel-signal")

    // ---- Compose ----

    @When("I compose a blast message")
    fun iComposeABlastMessage() {
        if (!isAnyTagDisplayed("blast-name-input")) {
            waitForNode("create-blast-fab", timeoutMillis = 10_000)
            onNodeWithTag("create-blast-fab").performClick()
        }
        waitForNode("blast-name-input", timeoutMillis = 10_000)
        val stamp = System.currentTimeMillis()
        val name = "Test blast $stamp"
        onNodeWithTag("blast-name-input").performTextInput(name)
        onNodeWithTag("blast-message-input").performTextInput("Test blast message $stamp")
        composeRule.waitForIdle()
        composedName = name
    }

    @When("I select recipients")
    fun iSelectRecipients() {
        waitForNode("blast-channel-sms", timeoutMillis = 10_000)
        onNodeWithTag("blast-channel-sms").performClick()
        composeRule.waitForIdle()
        onNodeWithTag("blast-channel-sms").assertIsOn()
    }

    // ---- The list ----

    @Then("the blast should appear in the blast list")
    fun theBlastShouldAppearInTheBlastList() {
        assertBlastListed(requireComposedName())
    }

    @Then("I should see the recipient selection interface")
    fun iShouldSeeTheRecipientSelectionInterface() {
        waitForNode("blast-channels-label", timeoutMillis = 10_000)
        for (tag in listOf("blast-channels-label", "blast-select-all") + channelTags) {
            onNodeWithTag(tag).assertIsDisplayed()
        }
    }

    @Then("I should be able to select individual volunteers")
    fun iShouldBeAbleToSelectIndividualVolunteers() {
        // Recipients are channels: pick each one on its own, see it on, put it back.
        for (tag in channelTags) {
            onNodeWithTag(tag).assertIsOff()
            onNodeWithTag(tag).performClick()
            composeRule.waitForIdle()
            onNodeWithTag(tag).assertIsOn()
        }
        // Having picked every channel one by one, "all" is what the dialog now reads.
        onNodeWithTag("blast-select-all").assertIsOn()
        for (tag in channelTags) {
            onNodeWithTag(tag).performClick()
            composeRule.waitForIdle()
            onNodeWithTag(tag).assertIsOff()
        }
    }

    @Then("I should be able to select all volunteers")
    fun iShouldBeAbleToSelectAllVolunteers() {
        onNodeWithTag("blast-select-all").assertIsOff()
        onNodeWithTag("blast-select-all").performClick()
        composeRule.waitForIdle()
        onNodeWithTag("blast-select-all").assertIsOn()
        for (tag in channelTags) onNodeWithTag(tag).assertIsOn()
    }

    // ---- Scheduling ----

    @When("I set a future send time")
    fun iSetAFutureSendTime() {
        waitForNode("blast-schedule-toggle", timeoutMillis = 10_000)
        onNodeWithTag("blast-schedule-toggle").performClick()
        composeRule.waitForIdle()
        onNodeWithTag("blast-schedule-toggle").assertIsOn()
        waitForNode("blast-schedule-time")
        onNodeWithTag("blast-schedule-time").assertIsDisplayed()
        scheduledLabel = textOf("blast-schedule-time")
    }

    @Then("the blast should appear as {string}")
    fun theBlastShouldAppearAs(status: String) {
        val id = blastIdNamed(requireComposedName())
        awaitStatus(id, setOf(status))
        // A scheduled blast carries the time it was scheduled for, as the dialog showed it.
        if (status.equals("Scheduled", ignoreCase = true)) {
            val label = checkNotNull(scheduledLabel) { "the scenario never set a send time" }
            waitForNode("blast-scheduled-at-$id", timeoutMillis = 10_000)
            val shown = textOf("blast-scheduled-at-$id")
            check(shown.contains(label)) { "blast $id is scheduled for '$shown', not the '$label' that was set" }
        }
    }

    // ---- Delivery ----

    @Given("a blast has been sent")
    fun aBlastHasBeenSent() {
        navigateViaDashboardCard("blasts-card")
        waitForNode("create-blast-fab", timeoutMillis = 10_000)
        iComposeABlastMessage()
        iSelectRecipients()
        waitForNode("confirm-blast-send")
        onNodeWithTag("confirm-blast-send").performClick()
        composeRule.waitForIdle()
        // Sent means the server took it past draft: sending or sent.
        awaitStatus(blastIdNamed(requireComposedName()), DELIVERY_STATUSES)
    }

    @Then("I should see the delivery status for the blast")
    fun iShouldSeeTheDeliveryStatusForTheBlast() {
        // Delivery status on Android is the card's status badge for a blast that left draft.
        val id = blastIdNamed(requireComposedName())
        awaitStatus(id, DELIVERY_STATUSES)
        onNodeWithTag("blast-status-$id", useUnmergedTree = true).assertIsDisplayed()
    }

    // ---- Helpers ----

    /** Fails unless the list shows a blast named [name]. */
    private fun assertBlastListed(name: String) {
        blastIdNamed(name)
    }

    private fun requireComposedName(): String =
        checkNotNull(composedName) { "the scenario never composed a blast" }

    /** The id of the blast card named [name], waiting for the list to show it. */
    private fun blastIdNamed(name: String): String {
        val prefix = "blast-name-"
        try {
            composeRule.waitUntil(15_000) { blastNameTagFor(name) != null }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "No blast named '$name' appeared on the list within 15s. On screen: ${tagsOnScreen()}",
                e,
            )
        }
        return checkNotNull(blastNameTagFor(name)).removePrefix(prefix)
    }

    private fun blastNameTagFor(name: String): String? =
        // `blast-name-input` is the dialog's own field, which holds the same text until it closes.
        composeRule.onAllNodes(
            hasTestTagPrefix("blast-name-") and !hasTestTag("blast-name-input") and hasText(name),
            useUnmergedTree = true,
        )
            .fetchSemanticsNodes()
            .firstOrNull()
            ?.config?.get(SemanticsProperties.TestTag)

    /** Wait for blast [id]'s status badge to read one of [statuses] (case-insensitive). */
    private fun awaitStatus(id: String, statuses: Set<String>) {
        val matches = statuses.map { status ->
            SemanticsMatcher.expectValue(SemanticsProperties.TestTag, "blast-status-$id") and
                hasAnyDescendant(hasText(status, ignoreCase = true))
        }
        try {
            composeRule.waitUntil(20_000) {
                matches.any { composeRule.onAllNodes(it, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError(
                "Blast $id never showed a status of ${statuses.joinToString(" or ") { "'$it'" }} within 20s. " +
                    "On screen: ${tagsOnScreen()}",
                e,
            )
        }
    }

    /** The text of the node tagged [tag] — a Text composable that carries its own tag. */
    private fun textOf(tag: String): String {
        val node = onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
        return checkNotNull(node.config.getOrNull(SemanticsProperties.Text)) { "'$tag' holds no text" }
            .joinToString(" ") { it.text }
    }

    private companion object {
        /** A blast that has left draft: the server is delivering it, or has. */
        val DELIVERY_STATUSES = setOf("Sending", "Sent")
    }
}
