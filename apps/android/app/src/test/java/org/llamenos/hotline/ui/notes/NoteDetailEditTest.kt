package org.llamenos.hotline.ui.notes

import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.EncryptedNote
import org.llamenos.hotline.crypto.HpkeEnvelope
import org.llamenos.hotline.crypto.NoteEnvelope
import org.llamenos.hotline.model.NotePayload
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.hotline.telephony.EndedCallHold
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Editing a note from its detail screen offers the note's custom field values for editing and
 * stores what was entered. A finished edit leaves no "saved" signal behind: the editor for a
 * NEW note closes itself on that signal, so a leftover one closed the next "+" on arrival.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class)
class NoteDetailEditTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val me = "ab".repeat(32)
    private val sealed = mutableListOf<String>()
    private lateinit var routes: MountedRoutes
    private lateinit var server: MountedServer

    private val stored =
        """{"id":"note-1","authorPubkey":"$me","encryptedContent":"00","callId":"call-1",
        |"createdAt":"2026-12-05T10:00:00.000Z","updatedAt":"2026-12-05T10:00:00.000Z"}""".trimMargin()

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/notes") { json("""{"notes":[],"total":0,"page":1,"limit":20}""") },
            Route("GET", "/api/hubs/:hubId/notes/:id/replies") { json("""{"replies":[]}""") },
            Route("PATCH", "/api/hubs/:hubId/notes/:id") { json("""{"note":$stored}""") },
            Route("GET", "/api/settings/custom-fields") {
                json(
                    """{"fields":[{"id":"f1","name":"priority_level","label":"Priority Level","type":"text",
                    |"required":false,"visibleToUsers":true,"editableByUsers":true,"context":"all","order":0,
                    |"createdAt":"2026-12-05T10:00:00.000Z"}]}""".trimMargin(),
                )
            },
        )
        server = MountedServer(routes, activeHub = "hub-a")
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel(): NotesViewModel {
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.encryptionPubkeyHex } returns me
        coEvery { crypto.encryptNote(any(), any()) } answers {
            sealed += firstArg<String>()
            EncryptedNote(
                ciphertextHex = "deadbeef",
                envelopes = secondArg<List<String>>().map { pub ->
                    NoteEnvelope(pub, HpkeEnvelope(enc = "enc-$pub", ct = "ct-$pub"))
                },
            )
        }
        val session = mockk<SessionState>(relaxed = true)
        coEvery { session.adminReaders(any(), any()) } returns listOf("bb".repeat(32))
        return NotesViewModel(server.apiService, crypto, session, server.activeHubState, EndedCallHold())
    }

    private fun exists(tag: String) = composeRule.onAllNodes(hasTestTag(tag)).fetchSemanticsNodes().isNotEmpty()

    @Test
    fun `the edit form is prefilled with the note's field values and saves the changed one`() {
        val vm = viewModel()
        vm.selectNote(
            DecryptedNote(
                id = "note-1",
                text = "Note text to preserve",
                fields = mapOf("priority_level" to JsonPrimitive("Medium")),
                authorPubkey = me,
                callId = "call-1",
                conversationId = null,
                createdAt = "2026-12-05T10:00:00.000Z",
                updatedAt = null,
            ),
        )
        composeRule.setContent { NoteDetailScreen(viewModel = vm, onNavigateBack = {}) }

        composeRule.onNodeWithTag("note-edit-button").performClick()
        composeRule.waitUntil(5_000) { exists("field-priority_level") }
        composeRule.onNodeWithTag("field-priority_level").assertTextContains("Medium")

        composeRule.onNodeWithTag("field-priority_level").performScrollTo().performTextReplacement("Low")
        composeRule.onNodeWithTag("note-save-button").performClick()
        composeRule.waitUntil(5_000) { exists("note-detail-text") }
        composeRule.waitForIdle()

        assertEquals(
            NotePayload("Note text to preserve", mapOf("priority_level" to JsonPrimitive("Low"))),
            Json.decodeFromString<NotePayload>(sealed.single()),
        )
        composeRule.onNodeWithTag("note-field-priority_level").assertTextContains("Priority Level: Low")
        assertFalse("a finished edit must not leave the new-note editor's close signal set", vm.uiState.value.saveSuccess)
    }
}
