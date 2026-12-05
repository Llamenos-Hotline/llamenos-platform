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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.R
import org.llamenos.hotline.api.AnalyticsRepository
import org.llamenos.hotline.api.ShiftClockRepository
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.api.WebSocketService.ConnectionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.HubRepository
import org.llamenos.hotline.mockPushRegistrationManager
import org.llamenos.hotline.model.LlamenosEvent
import org.llamenos.hotline.service.AttributedHubEvent
import org.llamenos.hotline.telephony.EndedCallHold
import org.llamenos.hotline.telephony.SipRegistrar

/**
 * What the dashboard says about its own loads, and what the break toggle sends.
 *
 * The server is a [MountedRoutes] mirror of `GET /api/hubs/:hubId/shifts/my-status` and
 * `PATCH /api/auth/me/availability` (apps/worker/routes/shifts.ts, auth.ts).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DashboardRefreshTest {

    private var registered = false
    private lateinit var routes: MountedRoutes
    private lateinit var server: MountedServer

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/shifts/my-status") {
                if (registered) json("""{"onShift":false}""") else json("""{"error":"Authentication failed"}""", 401)
            },
            Route("PATCH", "/api/auth/me/availability") { json("""{"ok":true}""") },
        )
        server = MountedServer(routes, activeHub = "hub-a")
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel(): DashboardViewModel {
        val ws = mockk<WebSocketService>(relaxed = true)
        every { ws.connectionState } returns MutableStateFlow(ConnectionState.CONNECTED)
        every { ws.typedEvents } returns MutableSharedFlow<AttributedHubEvent<LlamenosEvent>>()
        every { ws.subscribedHubIds } returns setOf("hub-a")
        val crypto = mockk<CryptoService>(relaxed = true)
        every { crypto.signingPubkeyHex } returns "aa".repeat(32)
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
            EndedCallHold(),
            mockk<SessionState>(relaxed = true),
        )
    }

    @Test
    fun `a dashboard loaded before the identity was registered recovers on the next refresh`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()
            advanceUntilIdle()
            assertEquals(R.string.dashboard_error_refresh, vm.uiState.value.errorRes)
            assertFalse(vm.uiState.value.isRefreshing)

            registered = true
            vm.refresh()
            advanceUntilIdle()

            assertNull(vm.uiState.value.errorRes)
            assertFalse(vm.uiState.value.isRefreshing)
        }

    @Test
    fun `a refresh that fails again keeps saying so`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = viewModel()
            advanceUntilIdle()

            vm.refresh()
            advanceUntilIdle()

            assertEquals(R.string.dashboard_error_refresh, vm.uiState.value.errorRes)
            assertFalse(vm.uiState.value.isRefreshing)
        }

    @Test
    fun `going on break sends the availability body the route takes and shows the break`() =
        runTest(UnconfinedTestDispatcher()) {
            registered = true
            val vm = viewModel()
            advanceUntilIdle()

            vm.toggleBreak()
            advanceUntilIdle()

            assertEquals(listOf("""{"onBreak":true}"""), routes.bodiesSentTo("PATCH /api/auth/me/availability"))
            assertTrue(vm.uiState.value.isOnBreak)
            assertNull(vm.uiState.value.errorRes)
        }
}
