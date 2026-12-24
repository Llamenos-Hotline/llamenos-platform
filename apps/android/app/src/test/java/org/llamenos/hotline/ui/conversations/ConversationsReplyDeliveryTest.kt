package org.llamenos.hotline.ui.conversations

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.R
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.CryptoException

/**
 * A reply to an SMS / WhatsApp / Signal conversation must reach the carrier (#2500).
 *
 * The server keeps no plaintext, so an outbound message carries two things: the sealed
 * copy for the thread's readers (`sealed`, the `message` tier of document `id`, sealed to
 * the thread's key generation, #2961 wire §2.7) and the plaintext the carrier transmits
 * (`plaintextForSending`). Android sent only the first, so the reply was
 * stored `pending` and handed to no provider while the volunteer believed they had
 * answered someone in crisis.
 *
 * The fake `POST …/messages` below is a mirror of the worker's contract in
 * `apps/worker/routes/conversations.ts`: an external-channel send without
 * `plaintextForSending` is refused 422 and **nothing is stored**; a send with it is handed
 * to the (recorded) carrier. So the assertions are on what the carrier received and what
 * the screen then shows — not on "a function was called".
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ConversationsReplyDeliveryTest {

    private lateinit var server: MountedServer
    private lateinit var routes: MountedRoutes

    /** What the fake carrier (the messaging adapter behind the route) was handed. */
    private val handedToCarrier = mutableListOf<String>()

    /** Rows the fake server stored, exactly as `messageResponseSchema` shapes them. */
    private val storedMessages = mutableListOf<String>()

    /** What the carrier answers: `sent`, or `failed` when the provider rejects the message. */
    private var carrierOutcome = "sent"

    /** The conversation's assignee: an account (Ed25519 signing) pubkey, as the server sends it. */
    private var assignee: String? = null

    /** The thread-key seam: what each reply was sealed for. */
    private val threadKeys = FakeThreadKeys()

    private fun assignedToJson() = assignee?.let { ""","assignedTo":"$it"""" } ?: ""

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/conversations") {
                json(
                    """{"conversations":[{"id":"conv-1","channelType":"sms","contactIdentifierHash":"${"9f".repeat(32)}",
                    |"createdAt":"2026-10-20T10:00:00.000Z","updatedAt":"2026-10-20T10:05:00.000Z","messageCount":0,
                    |"status":"active"${assignedToJson()}}],"total":1,"page":1,"limit":20}""".trimMargin(),
                )
            },
            Route("GET", "/api/hubs/:hubId/conversations/:id/messages") {
                json("""{"messages":[${storedMessages.joinToString(",")}],"total":${storedMessages.size},"page":1,"limit":50}""")
            },
            Route("POST", "/api/hubs/:hubId/conversations/:id/messages") { call ->
                val body = Json.parseToJsonElement(call.body).jsonObject
                val plaintext = body["plaintextForSending"]?.jsonPrimitive?.content
                if (plaintext.isNullOrBlank()) {
                    // The refusal: nothing stored, nothing handed to a carrier.
                    json(
                        """{"error":"plaintextForSending is required to send on an external channel","code":"plaintext_for_sending_required"}""",
                        422,
                    )
                } else {
                    handedToCarrier += plaintext
                    // Without a client seal the server seals the plaintext it hands the carrier.
                    val sealed = body["sealed"]?.jsonObject ?: SERVER_SEALED
                    val row = """{"id":"${body.getValue("id").jsonPrimitive.content}","conversationId":"conv-1","direction":"outbound",
                        |"cryptoFormat":2,"encryptedContent":"${sealed.getValue("blob").jsonPrimitive.content}",
                        |"readerEnvelopes":[],"headers":${sealed.getValue("headers")},
                        |"createdAt":"2026-10-20T10:06:00.000Z","status":"$carrierOutcome"${
                        if (carrierOutcome == "failed") ""","failureReason":"Provider error"""" else ""
                    }}""".trimMargin()
                    storedMessages += row
                    json(row, 201)
                }
            },
        )
        server = MountedServer(routes)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel(): ConversationsViewModel {
        val webSocketService = mockk<WebSocketService>(relaxed = true)
        every { webSocketService.typedEvents } returns MutableSharedFlow()
        return ConversationsViewModel(
            apiService = server.apiService,
            webSocketService = webSocketService,
            activeHubState = server.activeHubState,
            threadKeys = threadKeys,
        )
    }

    @Test
    fun `a reply carries the sealed copy and the plaintext, and the carrier is handed the text`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()
            advanceUntilIdle()
            vm.openConversation(vm.uiState.value.conversations.single())
            advanceUntilIdle()

            vm.sendReply("We hear you. Help is on the way.")
            advanceUntilIdle()

            val sent = Json.parseToJsonElement(
                routes.bodiesSentTo("POST /api/hubs/hub-a/conversations/conv-1/messages").single(),
            ).jsonObject
            assertEquals(FakeThreadKeys.REPLY_ID, sent.getValue("id").jsonPrimitive.content)
            val sealed = sent.getValue("sealed").jsonObject
            assertEquals("a1b2c3d4", sealed.getValue("blob").jsonPrimitive.content)
            assertTrue("sealed copy lost its headers: $sent", sealed.getValue("headers").jsonArray.isNotEmpty())
            // A reader list chosen by this device is gone (#2961): no format-1 fields.
            assertFalse("a format-1 field was sent: $sent", "readerEnvelopes" in sent || "encryptedContent" in sent)
            assertEquals("We hear you. Help is on the way.", sent.getValue("plaintextForSending").jsonPrimitive.content)

            // The carrier — behind the route — received the reply text.
            assertEquals(listOf("We hear you. Help is on the way."), handedToCarrier)
            assertNull("a delivered reply must not show a send error: ${vm.uiState.value.sendError}", vm.uiState.value.sendError)
            assertFalse(vm.uiState.value.messages.single().deliveryFailed)
        }

    @Test
    fun `a reply the carrier rejected is shown as failed, not as sent`() =
        runTest(UnconfinedTestDispatcher()) {
            carrierOutcome = "failed"
            val vm = viewModel()
            advanceUntilIdle()
            vm.openConversation(vm.uiState.value.conversations.single())
            advanceUntilIdle()

            vm.sendReply("We hear you.")
            advanceUntilIdle()

            val message = vm.uiState.value.messages.single()
            assertEquals("outbound", message.direction)
            assertTrue("the thread must say the provider never took this reply", message.deliveryFailed)
        }

    @Test
    fun `a server refusal surfaces as a send error and stores nothing`() =
        runTest(UnconfinedTestDispatcher()) {
            // A server that refuses every send (as it does a body lacking plaintextForSending)
            // must put the failure in front of the volunteer rather than swallow it.
            val refusing = MountedRoutes(
                Route("GET", "/api/hubs/:hubId/conversations") {
                    json(
                        """{"conversations":[{"id":"conv-1","channelType":"sms","contactIdentifierHash":"${"9f".repeat(32)}",
                        |"createdAt":"2026-10-20T10:00:00.000Z","updatedAt":"2026-10-20T10:05:00.000Z","messageCount":0,
                        |"status":"active"}],"total":1,"page":1,"limit":20}""".trimMargin(),
                    )
                },
                Route("GET", "/api/hubs/:hubId/conversations/:id/messages") {
                    json("""{"messages":[],"total":0,"page":1,"limit":50}""")
                },
                Route("POST", "/api/hubs/:hubId/conversations/:id/messages") {
                    json("""{"error":"plaintextForSending is required","code":"plaintext_for_sending_required"}""", 422)
                },
            )
            server.shutdown()
            server = MountedServer(refusing)
            routes = refusing

            val vm = viewModel()
            advanceUntilIdle()
            vm.openConversation(vm.uiState.value.conversations.single())
            advanceUntilIdle()

            vm.sendReply("We hear you.")
            advanceUntilIdle()

            assertTrue("a refused send must be reported", vm.uiState.value.sendError != null)
            assertFalse(vm.uiState.value.isSending)
            assertTrue(vm.uiState.value.messages.isEmpty())
        }

    /**
     * While the hub's `admin` group has a memberless current epoch nothing is sealed (wire
     * spec §5.6, #3725): the reply fails with the message that the hub has no admin and who
     * can fix it — the crate's refusal on this device, or the server's — never the raw error.
     */
    @Test
    fun `a reply the keyring refuses for a memberless admin group says the hub has no admin`() =
        runTest(UnconfinedTestDispatcher()) {
            threadKeys.sealRefusal = CryptoException("v2 rejected (epoch_memberless): epoch 3 of the admin group was made while it had no members")
            val vm = viewModel()
            advanceUntilIdle()
            vm.openConversation(vm.uiState.value.conversations.single())
            advanceUntilIdle()

            vm.sendReply("We hear you.")
            advanceUntilIdle()

            assertEquals(R.string.group_keys_admin_memberless_refusal, vm.uiState.value.sendErrorRes)
            assertNull(vm.uiState.value.sendError)
            assertFalse(vm.uiState.value.isSending)
            assertTrue("nothing reached the carrier", handedToCarrier.isEmpty())

            vm.clearSendError()
            assertNull(vm.uiState.value.sendErrorRes)
        }

    @Test
    fun `a reply the server refuses for a memberless admin group says the hub has no admin`() =
        runTest(UnconfinedTestDispatcher()) {
            val refusing = MountedRoutes(
                Route("GET", "/api/hubs/:hubId/conversations") {
                    json(
                        """{"conversations":[{"id":"conv-1","channelType":"sms","contactIdentifierHash":"${"9f".repeat(32)}",
                        |"createdAt":"2026-10-20T10:00:00.000Z","updatedAt":"2026-10-20T10:05:00.000Z","messageCount":0,
                        |"status":"active"}],"total":1,"page":1,"limit":20}""".trimMargin(),
                    )
                },
                Route("GET", "/api/hubs/:hubId/conversations/:id/messages") {
                    json("""{"messages":[],"total":0,"page":1,"limit":50}""")
                },
                Route("POST", "/api/hubs/:hubId/conversations/:id/messages") {
                    json("""{"error":"The admin group has a memberless current epoch","code":"epoch_memberless"}""", 400)
                },
            )
            server.shutdown()
            server = MountedServer(refusing)
            routes = refusing

            val vm = viewModel()
            advanceUntilIdle()
            vm.openConversation(vm.uiState.value.conversations.single())
            advanceUntilIdle()

            vm.sendReply("We hear you.")
            advanceUntilIdle()

            assertEquals(R.string.group_keys_admin_memberless_refusal, vm.uiState.value.sendErrorRes)
            assertNull(vm.uiState.value.sendError)
        }

    /**
     * While a reader group awaits a removal rotation, the keyring refuses to seal for it.
     * A reply the carrier transmits in clear is not refused for that (#3247): it goes out
     * with only its plaintext, the server seals it, and the carrier is handed the text.
     */
    @Test
    fun `a reply the keyring cannot seal during a rotation still reaches the carrier`() =
        runTest(UnconfinedTestDispatcher()) {
            threadKeys.serverSeals = true
            val vm = viewModel()
            advanceUntilIdle()
            vm.openConversation(vm.uiState.value.conversations.single())
            advanceUntilIdle()

            vm.sendReply("We hear you.")
            advanceUntilIdle()

            val sent = Json.parseToJsonElement(
                routes.bodiesSentTo("POST /api/hubs/hub-a/conversations/conv-1/messages").single(),
            ).jsonObject
            assertFalse("no sealed copy is sent when the server seals: $sent", "sealed" in sent)
            assertEquals(FakeThreadKeys.REPLY_ID, sent.getValue("id").jsonPrimitive.content)
            assertEquals("We hear you.", sent.getValue("plaintextForSending").jsonPrimitive.content)
            assertEquals(listOf("We hear you."), handedToCarrier)
            assertNull(vm.uiState.value.sendError)
            assertEquals(1, vm.uiState.value.messages.size)
        }

    /**
     * The thread's readers are a rule (#2961, wire §2.7). A claimed conversation is
     * sealed for its assignee's user group and `admins`. This screen hands the
     * conversation, with its assignee as listed, to the thread keys and never picks
     * a reader list or key itself. #2552 was a key chosen here (the assignee's
     * signing key) that nobody could open with.
     */
    @Test
    fun `a reply is sealed for the conversation as listed, assignee included`() =
        runTest(UnconfinedTestDispatcher()) {
            assignee = ASSIGNEE_USER
            val vm = viewModel()
            advanceUntilIdle()
            vm.openConversation(vm.uiState.value.conversations.single())
            advanceUntilIdle()
            assertEquals(ASSIGNEE_USER, vm.uiState.value.selectedConversation?.assignedTo)

            vm.sendReply("We hear you.")
            advanceUntilIdle()

            assertEquals(listOf(ASSIGNEE_USER), threadKeys.sealedFor.map { it.assignedTo })
            assertEquals(
                "opening the thread brings its generation current first",
                listOf("conv-1"),
                threadKeys.broughtCurrent.map { it.id },
            )
        }

    private companion object {
        val ASSIGNEE_USER = "33".repeat(32)
        val SERVER_SEALED = Json.parseToJsonElement(
            """{"blob":"5e5e","headers":[{"ct":"ef02","enc":"${"cd".repeat(32)}","epoch":1,"head":{"hash":"${"aa".repeat(32)}","seq":3},"hk":2,"rid":"${"bb".repeat(16)}","tier":6}],"tier":6}""",
        ).jsonObject
    }
}
