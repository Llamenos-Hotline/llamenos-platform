package org.llamenos.hotline.ui.notes

import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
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
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.llamenos.hotline.telephony.CallRef
import org.llamenos.hotline.telephony.EndedCallHold
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The Notes tab's "+" opens the editor with no call, and the server refuses a note about
 * nothing, so Save could never enable (#3474). The editor now offers the calls the volunteer
 * may file a note against: Save stays disabled until a call is picked and there is text, and
 * the note is filed against that call's id and its own hub.
 *
 * The real [NoteCreateScreen], [NotesViewModel] and [NoteCallChoicesViewModel] run against a
 * fake server mounting the worker's routes; `POST /api/hubs/:hubId/notes` refuses a body with
 * neither `callId` nor `conversationId`, as the worker does.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class)
class NoteCreateCallPickerTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val me = "ab".repeat(32)
    private val adminPub = "bb".repeat(32)

    private lateinit var routes: MountedRoutes
    private lateinit var server: MountedServer
    private lateinit var hold: EndedCallHold

    private fun hubJson(id: String) =
        """{"id":"$id","name":"$id","slug":"$id","status":"active","timezone":"UTC","createdBy":"admin",
        |"createdAt":"2026-09-01T00:00:00Z","updatedAt":"2026-09-01T00:00:00Z"}""".trimMargin()

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        hold = EndedCallHold()
        routes = MountedRoutes(
            Route("GET", "/api/hubs") { json("""{"hubs":[${hubJson("hub-a")},${hubJson("hub-b")}]}""") },
            Route("GET", "/api/auth/me") {
                json(
                    """{"pubkey":"$me","roles":["role-volunteer"],"permissions":["calls:read-active"],
                    |"primaryRole":null,"name":"Sam","phone":"+15551234567","transcriptionEnabled":false,
                    |"spokenLanguages":["en"],"uiLanguage":"en","profileCompleted":true,"onBreak":false,
                    |"callPreference":"phone","webauthnRequired":false,"webauthnRegistered":false,
                    |"serverEventKeys":[],"eventKeyEpoch":20000,"eventKeyEpochDuration":86400}""".trimMargin(),
                )
            },
            Route("GET", "/api/hubs/:hubId/calls/active") {
                json("""{"calls":[{"id":"active-own","answeredBy":"$me","startedAt":"2026-12-05T10:00:00.000Z","status":"in-progress"}]}""")
            },
            Route("GET", "/api/hubs/:hubId/notes") { json("""{"notes":[],"total":0,"page":1,"limit":20}""") },
            Route("GET", "/api/settings/custom-fields") { json("""{"fields":[]}""") },
            Route("POST", "/api/hubs/:hubId/notes") { call ->
                val body = Json.parseToJsonElement(call.body).jsonObject
                if (body["callId"] == null && body["conversationId"] == null) {
                    json("""{"error":"callId or conversationId is required"}""", 400)
                } else {
                    json(
                        """{"note":{"id":"7c9e6679-7425-40de-944b-e07fc1f90ae7","authorPubkey":"$me",
                        |"encryptedContent":"deadbeef","createdAt":"2026-12-05T10:00:00.000Z",
                        |"updatedAt":"2026-12-05T10:00:00.000Z","callId":${body["callId"]}}}""".trimMargin(),
                        201,
                    )
                }
            },
        )
        server = MountedServer(routes, activeHub = "hub-a")
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun notesViewModel(): NotesViewModel {
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.encryptionPubkeyHex } returns me
        coEvery { crypto.encryptNote(any(), any()) } answers {
            EncryptedNote(
                ciphertextHex = "deadbeef",
                envelopes = secondArg<List<String>>().map { pub ->
                    NoteEnvelope(pub, HpkeEnvelope(enc = "enc-$pub", ct = "ct-$pub"))
                },
            )
        }
        val session = mockk<SessionState>(relaxed = true)
        coEvery { session.adminReaders(any(), any()) } returns listOf(adminPub)
        return NotesViewModel(server.apiService, crypto, session, server.activeHubState, hold)
    }

    private fun choicesViewModel(): NoteCallChoicesViewModel {
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.signingPubkeyHex } returns me
        return NoteCallChoicesViewModel(server.apiService, hold, crypto)
    }

    @Test
    fun `from the Notes tab Save enables only once a call is picked and text typed, and files to that call's hub`() {
        // The volunteer's call that just ended, on a hub other than the one being browsed.
        hold.hold(CallRef("ended-call", "hub-b", startedAt = "2026-12-05T08:00:00.000Z"))
        var navigatedBack = false

        composeRule.setContent {
            NoteCreateScreen(
                viewModel = notesViewModel(),
                choicesViewModel = choicesViewModel(),
                onNavigateBack = { navigatedBack = true },
            )
        }
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTagCount("note-call-choice-active-own") == 1
        }

        // No call picked, no text.
        composeRule.onNodeWithTag("note-save-button").assertIsNotEnabled()

        // Text without a call is still not a note about anything.
        composeRule.onNodeWithTag("note-text-input").performTextInput("what happened")
        composeRule.onNodeWithTag("note-save-button").assertIsNotEnabled()

        // A call without text is no note either: pick, then Save is enabled with both.
        composeRule.onNodeWithTag("note-call-choice-ended-call").performClick()
        composeRule.onNodeWithTag("note-save-button").assertIsEnabled()

        composeRule.onNodeWithTag("note-save-button").performClick()
        composeRule.waitUntil(5_000) { routes.seen().any { it.startsWith("POST") } }

        // Filed against the call's own hub (hub-b), not the browsed one (hub-a).
        val post = routes.seen().single { it.startsWith("POST") }
        assertEquals("POST /api/hubs/hub-b/notes", post)
        val sent = Json.parseToJsonElement(routes.bodiesSentTo(post).single()).jsonObject
        assertEquals("ended-call", sent.getValue("callId").jsonPrimitive.content)
        composeRule.waitUntil(5_000) { navigatedBack }
        assertTrue(navigatedBack)
    }

    @Test
    fun `a call passed in is preselected, so text alone enables Save`() {
        composeRule.setContent {
            NoteCreateScreen(
                viewModel = notesViewModel(),
                choicesViewModel = choicesViewModel(),
                onNavigateBack = {},
                callId = "active-own",
                hubId = "hub-a",
            )
        }
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTagCount("note-call-choice-active-own") == 1
        }

        composeRule.onNodeWithTag("note-save-button").assertIsNotEnabled()
        composeRule.onNodeWithTag("note-text-input").performTextInput("written up")
        composeRule.onNodeWithTag("note-save-button").assertIsEnabled()
    }

    @Test
    fun `with no call to choose the picker says why Save is unavailable`() {
        server.shutdown()
        routes = MountedRoutes(
            Route("GET", "/api/hubs") { json("""{"hubs":[${hubJson("hub-a")}]}""") },
            Route("GET", "/api/auth/me") {
                json(
                    """{"pubkey":"$me","roles":["role-volunteer"],"permissions":[],
                    |"primaryRole":null,"name":"Sam","phone":"+15551234567","transcriptionEnabled":false,
                    |"spokenLanguages":["en"],"uiLanguage":"en","profileCompleted":true,"onBreak":false,
                    |"callPreference":"phone","webauthnRequired":false,"webauthnRegistered":false,
                    |"serverEventKeys":[],"eventKeyEpoch":20000,"eventKeyEpochDuration":86400}""".trimMargin(),
                )
            },
            Route("GET", "/api/hubs/:hubId/notes") { json("""{"notes":[],"total":0,"page":1,"limit":20}""") },
            Route("GET", "/api/settings/custom-fields") { json("""{"fields":[]}""") },
        )
        server = MountedServer(routes, activeHub = "hub-a")

        composeRule.setContent {
            NoteCreateScreen(
                viewModel = notesViewModel(),
                choicesViewModel = choicesViewModel(),
                onNavigateBack = {},
            )
        }
        composeRule.waitUntil(5_000) {
            composeRule.onAllNodesWithTagCount("note-call-choices-empty") == 1
        }

        composeRule.onNodeWithTag("note-text-input").performTextInput("nowhere to file this")
        composeRule.onNodeWithTag("note-save-button").assertIsNotEnabled()
    }
}

private fun androidx.compose.ui.test.junit4.ComposeContentTestRule.onAllNodesWithTagCount(tag: String): Int =
    onAllNodes(androidx.compose.ui.test.hasTestTag(tag)).fetchSemanticsNodes().size
