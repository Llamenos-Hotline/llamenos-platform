package org.llamenos.hotline.ui.conversations

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.WebSocketService

/**
 * A conversation's messages are shown only while that conversation is the selected one
 * (#2961 review of #3247).
 *
 * Opening a conversation brings its thread key current before reading its messages, and
 * minting a new generation can be slow. A volunteer who opens A (slow), backs out and
 * opens B (current) must keep seeing B: if A's load later wrote its messages, B would
 * stay selected with another caller's messages on screen — and a reply typed there is
 * sealed and sent to B's contact. Both orders that await the key and then load — opening
 * and assigning — are held here with a gate, never a sleep, and so is a load already
 * past its check of what is selected, suspended while it opens the messages.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ConversationsStaleLoadTest {

    private lateinit var server: MountedServer
    private val threadKeys = FakeThreadKeys().apply { openedTextFor = { id -> "a message of $id" } }

    private fun conversationJson(id: String) =
        """{"id":"$id","channelType":"sms","contactIdentifierHash":"${"9f".repeat(32)}",
        |"createdAt":"2026-10-20T10:00:00.000Z","updatedAt":"2026-10-20T10:05:00.000Z","messageCount":1,
        |"status":"active"}""".trimMargin()

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MountedServer(
            MountedRoutes(
                Route("GET", "/api/hubs/:hubId/conversations") {
                    json("""{"conversations":[${conversationJson("conv-a")},${conversationJson("conv-b")}],"total":2,"page":1,"limit":20}""")
                },
                Route("GET", "/api/hubs/:hubId/conversations/:id/messages") { call ->
                    val id = call.params.getValue("id")
                    json(
                        """{"messages":[{"id":"msg-$id","conversationId":"$id","direction":"inbound","cryptoFormat":2,
                        |"encryptedContent":"a1b2c3d4","readerEnvelopes":[],"headers":${HEADERS},
                        |"createdAt":"2026-10-20T10:06:00.000Z","status":"delivered"}],"total":1,"page":1,"limit":50}""".trimMargin(),
                    )
                },
                Route("PATCH", "/api/hubs/:hubId/conversations/:id") { json("{}") },
            ),
        )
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
    fun `a slow open of one conversation never writes its messages into the one opened after it`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()
            advanceUntilIdle()
            val (a, b) = vm.uiState.value.conversations
            val gateA = CompletableDeferred<Unit>().also { threadKeys.bringCurrentGates[a.id] = it }

            vm.openConversation(a) // held: A's new generation is still being minted
            advanceUntilIdle()
            vm.openConversation(b)
            advanceUntilIdle()
            assertEquals(listOf("a message of conv-b"), vm.uiState.value.messages.map { it.text })

            gateA.complete(Unit) // A's key finishes only now, and A's load runs
            advanceUntilIdle()

            val state = vm.uiState.value
            assertEquals("conv-b", state.selectedConversation?.id)
            assertEquals(listOf("a message of conv-b"), state.messages.map { it.text })
        }

    @Test
    fun `a slow assignment of one conversation never writes its messages into the one opened after it`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()
            advanceUntilIdle()
            val (a, b) = vm.uiState.value.conversations
            vm.openConversation(a)
            advanceUntilIdle()
            val gateA = CompletableDeferred<Unit>().also { threadKeys.bringCurrentGates[a.id] = it }

            vm.assignConversation(ASSIGNEE) // held after the PATCH, while A's generation is minted
            advanceUntilIdle()
            vm.openConversation(b)
            advanceUntilIdle()

            gateA.complete(Unit)
            advanceUntilIdle()

            val state = vm.uiState.value
            assertEquals("conv-b", state.selectedConversation?.id)
            assertEquals(listOf("a message of conv-b"), state.messages.map { it.text })
        }

    @Test
    fun `a load suspended while opening one conversation's messages never writes them into the one opened after it`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()
            advanceUntilIdle()
            val (a, b) = vm.uiState.value.conversations
            val gateA = CompletableDeferred<Unit>().also { threadKeys.openGates[a.id] = it }

            vm.openConversation(a) // A's load has read A as selected, and is opening its messages
            advanceUntilIdle()
            vm.openConversation(b)
            advanceUntilIdle()
            assertEquals(listOf("a message of conv-b"), vm.uiState.value.messages.map { it.text })

            gateA.complete(Unit) // A's messages open only now
            advanceUntilIdle()

            val state = vm.uiState.value
            assertEquals("conv-b", state.selectedConversation?.id)
            assertEquals(listOf("a message of conv-b"), state.messages.map { it.text })
        }

    private companion object {
        const val ASSIGNEE = "7e3a9c1f2b4d6e8a0c2e4f6a8b0d2f4a6c8e0a2c4e6f8a0b2d4f6a8c0e2a4c6e"
        val HEADERS =
            """[{"ct":"ef01","enc":"${"cd".repeat(32)}","epoch":2,"head":{"hash":"${"aa".repeat(32)}","seq":3},"rid":"${"bb".repeat(16)}","rk":2,"tier":4}]"""
    }
}
