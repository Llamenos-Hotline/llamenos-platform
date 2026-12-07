package org.llamenos.hotline.steps.notes

import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.onAllNodesWithText
import io.cucumber.java.en.Given
import io.cucumber.java.en.Then
import org.junit.Assert.assertEquals

/**
 * Step definitions for the note thread scenarios of note-encryption.feature.
 */
class NoteThreadSteps : NoteFixtures() {

    private var repliedNoteId: String? = null

    @Given("I am on the note detail screen")
    fun iAmOnTheNoteDetailScreen() {
        openANote()
    }

    @Given("the note has no replies")
    fun theNoteHasNoReplies() {
        waitForNode("note-no-replies", timeoutMillis = 10_000)
    }

    /** The list as a volunteer finds it after replying to a note: the reply is sent from its thread. */
    @Given("I am on the notes list")
    fun iAmOnTheNotesList() {
        val noteId = createNoteThroughApp()
        repliedNoteId = noteId
        clickTag("note-card-$noteId")
        typeIntoTag("note-reply-input", REPLY_TEXT, timeoutMillis = 10_000)
        clickTag("note-reply-send")
        // Sending clears the input, so the text on screen is then the stored reply.
        try {
            composeRule.waitUntil(15_000) {
                composeRule.onAllNodesWithText(REPLY_TEXT).fetchSemanticsNodes().isNotEmpty() &&
                    tagExists("note-reply-count") && displayedText("note-reply-count") == "1"
            }
        } catch (e: ComposeTimeoutException) {
            throw AssertionError("The reply never appeared in the thread. On screen: ${tagsOnScreen()}", e)
        }
        clickTag("note-detail-back")
        waitForNode("notes-list")
    }

    @Then("I should see the thread replies section")
    fun iShouldSeeTheThreadRepliesSection() {
        assertTagDisplayed("note-thread-header")
    }

    @Then("I should see the no replies message")
    fun iShouldSeeTheNoRepliesMessage() {
        assertTagDisplayed("note-no-replies", timeoutMillis = 10_000)
    }

    @Then("I should see the reply count in the thread header")
    fun iShouldSeeTheReplyCountInTheThreadHeader() {
        waitForNode("note-no-replies", timeoutMillis = 10_000)
        assertEquals("0", displayedText("note-reply-count"))
    }

    @Then("I should see the reply input field")
    fun iShouldSeeTheReplyInputField() {
        assertTagDisplayed("note-reply-input")
    }

    @Then("I should see the send reply button")
    fun iShouldSeeTheSendReplyButton() {
        assertTagDisplayed("note-reply-send")
    }

    @Then("notes with replies should show a reply count badge")
    fun notesWithRepliesShouldShowAReplyCountBadge() {
        val noteId = checkNotNull(repliedNoteId) { "no note was replied to by an earlier step" }
        waitForNode("note-card-$noteId", timeoutMillis = 10_000)
        val badge = onAllNodes(hasTestTagPrefix("note-reply-badge-$noteId"), useUnmergedTree = true)
            .fetchSemanticsNodes()
        assertEquals("The replied note's card has no reply badge. On screen: ${tagsOnScreen()}", 1, badge.size)
        assertEquals(
            "1 ↩",
            badge.single().config[androidx.compose.ui.semantics.SemanticsProperties.Text].joinToString("") { it.text },
        )
    }

    private companion object {
        const val REPLY_TEXT = "Following up tomorrow"
    }
}
