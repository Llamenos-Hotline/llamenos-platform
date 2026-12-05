package org.llamenos.hotline.ui.dashboard

import org.llamenos.hotline.api.SessionState
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.AnalyticsRepository
import org.llamenos.hotline.api.ShiftClockRepository
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.api.WebSocketService.ConnectionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.HubRepository
import org.llamenos.hotline.mockPushRegistrationManager
import org.llamenos.hotline.model.LlamenosEvent
import org.llamenos.hotline.service.AttributedHubEvent
import org.llamenos.hotline.telephony.CallRef
import org.llamenos.hotline.telephony.EndedCallHold
import org.llamenos.hotline.telephony.SipRegistrar

/**
 * The dashboard's call card follows relay events, and an event the relay published while
 * this socket was not subscribed never arrives: during a reconnect after a drop, or the
 * re-authentication that subscribes to a hub just joined (`syncMemberHubs`, #3133 — a
 * volunteer an admin's device has just signed in can be rung straight away). So each time
 * the socket is connected again, the volunteer's own call is re-read from the server on
 * every hub the socket now hears from.
 *
 * The server is a [MountedRoutes] mirror answering each hub's active calls under that hub.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DashboardReconnectTest {

    private val me = "aa".repeat(32)

    private val activeCalls = mutableMapOf<String, String>()
    private val connection = MutableStateFlow(ConnectionState.RECONNECTING)
    private lateinit var routes: MountedRoutes
    private lateinit var server: MountedServer

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/calls/active") { call ->
                json("""{"calls":[${activeCalls[call.params.getValue("hubId")] ?: ""}]}""")
            },
        )
        server = MountedServer(routes, activeHub = "hub-a")
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun inProgress(id: String) =
        """{"id":"$id","answeredBy":"$me","startedAt":"2026-11-29T10:00:00.000Z","status":"in-progress"}"""

    private fun viewModel(subscribedHubs: Set<String>, hold: EndedCallHold = EndedCallHold()): DashboardViewModel {
        val ws = mockk<WebSocketService>(relaxed = true)
        every { ws.connectionState } returns connection
        every { ws.typedEvents } returns MutableSharedFlow<AttributedHubEvent<LlamenosEvent>>()
        every { ws.subscribedHubIds } returns subscribedHubs
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.signingPubkeyHex } returns me
        return DashboardViewModel(
            crypto,
            ws,
            server.apiService,
            server.activeHubState,
            mockk<AnalyticsRepository>(relaxed = true),
            ShiftClockRepository(mockk(relaxed = true)),
            mockk<SipRegistrar>(relaxed = true),
            mockk<HubRepository>(relaxed = true),
            mockPushRegistrationManager(),
            hold,
            mockk<SessionState>(relaxed = true),
        )
    }

    @Test
    fun `my call answered while the socket was re-subscribing is shown once it is connected again`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel(subscribedHubs = setOf("hub-a", "hub-b"))
            advanceUntilIdle()
            assertNull(vm.uiState.value.currentCall)

            // Answered on hub-b — not the hub being browsed — with no event to say so.
            activeCalls["hub-b"] = inProgress("call-9")
            connection.value = ConnectionState.CONNECTED
            advanceUntilIdle()

            assertEquals("call-9", vm.uiState.value.currentCall?.id)
            assertEquals("hub-b", vm.uiState.value.currentCall?.hubId)
        }

    @Test
    fun `my call that ended while the socket was down is cleared and held for a note`() =
        runTest(UnconfinedTestDispatcher()) {
            val hold = EndedCallHold()
            activeCalls["hub-a"] = inProgress("call-4")
            connection.value = ConnectionState.CONNECTED
            val vm = viewModel(subscribedHubs = setOf("hub-a"), hold = hold)
            advanceUntilIdle()
            assertEquals("call-4", vm.uiState.value.currentCall?.id)

            connection.value = ConnectionState.RECONNECTING
            activeCalls.remove("hub-a")
            connection.value = ConnectionState.CONNECTED
            advanceUntilIdle()

            assertNull(vm.uiState.value.currentCall)
            assertEquals(CallRef("call-4", "hub-a", "2026-11-29T10:00:00.000Z"), vm.uiState.value.endedCall)
        }
}
