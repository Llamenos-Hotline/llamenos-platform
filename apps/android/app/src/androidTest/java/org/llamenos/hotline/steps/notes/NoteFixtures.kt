package org.llamenos.hotline.steps.notes

import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasText
import androidx.compose.ui.semantics.SemanticsProperties
import dagger.hilt.android.EntryPointAccessors
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.helpers.SimulationClient
import org.llamenos.hotline.steps.BaseSteps
import org.llamenos.hotline.steps.ScenarioHooks

/**
 * The notes a scenario needs, made the way a volunteer makes one (#3325): a finished call, then
 * the Notes tab's "+", the call picker, the text, Save. A note is filed against a call, so the
 * editor cannot save without one. The scenario's hub is its own, so the only notes on the list
 * are the ones the scenario made.
 */
abstract class NoteFixtures : BaseSteps() {

    protected fun signingPubkey(): String = checkNotNull(
        EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
            .cryptoService().signingPubkeyHex,
    ) { "No device identity — navigateToMainScreen() must run first" }

    /** A call of the scenario hub that the app's identity answered and that has ended. */
    protected fun seedEndedCall(): String {
        // The server accepts calls, notes and replies only from an identity it knows.
        promoteCurrentIdentityToAdminAndReloadDashboard()
        val pubkey = signingPubkey()
        val hubId = ScenarioHooks.currentHubId
        SimulationClient.createShift(pubkey, hubId)
        val call = SimulationClient.simulateIncomingCall(
            callerNumber = "+15558${System.nanoTime().toString().takeLast(6)}",
            hubId = hubId,
        )
        check(call.callId.isNotEmpty()) { "The backend did not simulate a call: ${call.status} ${call.error}" }
        val answered = SimulationClient.simulateAnswerCall(call.callId, pubkey)
        check(answered.error == null) { "The simulated call was not answered: ${answered.error}" }
        val ended = SimulationClient.simulateEndCall(call.callId)
        check(ended.error == null) { "The simulated call did not end: ${ended.error}" }
        return call.callId
    }

    /**
     * Write a note about [callId] in the app, with custom field values by field name, and
     * return its id once the notes list shows it.
     */
    protected fun createNoteThroughApp(
        text: String = NOTE_TEXT,
        callId: String = seedEndedCall(),
        fields: Map<String, String> = emptyMap(),
    ): String {
        navigateToTab(NAV_NOTES)
        clickTag("create-note-fab")
        clickTag("note-call-choice-$callId", timeoutMillis = 15_000)
        typeIntoTag("note-text-input", text)
        fields.forEach { (name, value) -> typeIntoTag("field-$name", value, timeoutMillis = 15_000) }
        clickTag("note-save-button")

        val saved = hasTestTagPrefix("note-card-") and hasAnyDescendant(hasText(text))
        try {
            composeRule.waitUntil(15_000) {
                onAllNodes(saved, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The saved note '$text' never reached the list. On screen: ${tagsOnScreen()}", e)
        }
        return onAllNodes(saved, useUnmergedTree = true).fetchSemanticsNodes().first()
            .config[SemanticsProperties.TestTag].removePrefix("note-card-")
    }

    /** Open a note's detail screen from the Notes tab, writing one first if there is none. */
    protected fun openANote() {
        navigateToTab(NAV_NOTES)
        awaitAnyTag("notes-list", "notes-empty", timeoutMillis = 15_000)
        if (onAllNodes(hasTestTagPrefix("note-card-")).fetchSemanticsNodes().isEmpty()) {
            createNoteThroughApp()
        }
        clickFirstWithTagPrefix("note-card-")
        waitForNode("note-detail-text", timeoutMillis = 10_000)
    }

    protected companion object {
        const val NOTE_TEXT = "Caller asked about shelter space"
    }
}
