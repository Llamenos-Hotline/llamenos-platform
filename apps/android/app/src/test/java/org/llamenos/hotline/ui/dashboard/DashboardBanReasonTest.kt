package org.llamenos.hotline.ui.dashboard

import io.mockk.coEvery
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
import org.junit.Assert.assertNotNull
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
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.api.ShiftClockRepository
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.EncryptedCase
import org.llamenos.hotline.crypto.NoAdminReaderException
import org.llamenos.hotline.hub.HubRepository
import org.llamenos.hotline.mockPushRegistrationManager
import org.llamenos.hotline.model.LlamenosEvent
import org.llamenos.hotline.service.AttributedHubEvent
import org.llamenos.hotline.telephony.EndedCallHold
import org.llamenos.hotline.telephony.SipRegistrar
import java.io.IOException

/**
 * #3697: banning and hanging up a live, abusive caller never depends on sealing the reason.
 *
 * The reason is sealed to the call's hub's admin readers before the request is sent. Before this
 * change a failure to resolve them (a hub with no admin reader, an unverified chain, a reader list
 * that does not load) failed the whole action: no ban, no hang-up, the call card still up. Now the
 * ban request goes without the reason, the call ends, and the typed text is kept with a notice.
 *
 * The server is a [MountedRoutes] mirror; reader resolution is forced to fail at its source,
 * [SessionState.adminReaders]. Everything after that is the real view model.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DashboardBanReasonTest {

    private val me = "aa".repeat(32)
    private val reason = "threatened the volunteer"

    private var banLands = true
    private var banHangsUp = true
    private lateinit var events: MutableSharedFlow<AttributedHubEvent<LlamenosEvent>>
    private lateinit var routes: MountedRoutes
    private lateinit var server: MountedServer
    private lateinit var sessionState: SessionState
    private lateinit var crypto: CryptoService

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        banLands = true
        banHangsUp = true
        events = MutableSharedFlow(extraBufferCapacity = 8)
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/calls/active") {
                json("""{"calls":[{"id":"call-1","answeredBy":"$me","startedAt":"2026-10-26T10:00:00.000Z","status":"in-progress"}]}""")
            },
            Route("POST", "/api/hubs/:hubId/calls/:id/ban") { json("""{"banned":$banLands,"hungUp":$banHangsUp}""") },
            Route("POST", "/api/hubs/:hubId/calls/:id/hangup") { json("""{"ok":true}""") },
        )
        server = MountedServer(routes, activeHub = "hub-a")
        sessionState = mockk(relaxed = true)
        crypto = mockk(relaxed = true)
        every { crypto.signingPubkeyHex } returns me
        coEvery { crypto.sealBanReason(any(), any()) } returns EncryptedCase(ciphertextHex = "sealed", envelopes = emptyList())
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel(): DashboardViewModel {
        val ws = mockk<WebSocketService>(relaxed = true)
        every { ws.connectionState } returns MutableStateFlow(WebSocketService.ConnectionState.DISCONNECTED)
        every { ws.typedEvents } returns events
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
            sessionState,
        )
    }

    private suspend fun kotlinx.coroutines.test.TestScope.onACall(): DashboardViewModel {
        val vm = viewModel()
        events.emit(AttributedHubEvent(hubId = "hub-a", event = LlamenosEvent.CallAnswered("call-1", me)))
        advanceUntilIdle()
        assertNotNull(vm.uiState.value.currentCall)
        return vm
    }

    private fun bansSent(): List<String> = routes.bodiesSentTo("POST /api/hubs/hub-a/calls/call-1/ban")

    @Test
    fun `a hub with no admin reader still bans and hangs up, keeps the text and says so`() = runTest(UnconfinedTestDispatcher()) {
        coEvery { sessionState.adminReaders(any(), any()) } throws NoAdminReaderException()
        val vm = onACall()

        vm.banAndHangup(reason)
        advanceUntilIdle()

        val sent = bansSent()
        assertEquals("the ban went out exactly once", 1, sent.size)
        assertFalse("and without a reason", sent.single().contains("encryptedReason\":{"))
        assertFalse(sent.single().contains(reason))
        assertNull("the call card is gone: the caller is hung up", vm.uiState.value.currentCall)
        assertNull("no error: the safety action succeeded", vm.uiState.value.errorRes)
        assertEquals("the volunteer's text is kept", reason, vm.uiState.value.unsavedBanReason)
    }

    @Test
    fun `an unverified chain or a reader list that fails to load does not stop the ban either`() = runTest(UnconfinedTestDispatcher()) {
        for (failure in listOf<Exception>(IllegalStateException("hub chain unverified"), IOException("readers did not load"))) {
            coEvery { sessionState.adminReaders(any(), any()) } throws failure
            val vm = onACall()

            vm.banAndHangup(reason)
            advanceUntilIdle()

            assertNull("${failure.message}: hung up", vm.uiState.value.currentCall)
            assertEquals("${failure.message}: text kept", reason, vm.uiState.value.unsavedBanReason)
        }
        assertEquals("both bans reached the server", 2, bansSent().size)
    }

    @Test
    fun `dismissing the notice drops the held text`() = runTest(UnconfinedTestDispatcher()) {
        coEvery { sessionState.adminReaders(any(), any()) } throws NoAdminReaderException()
        val vm = onACall()
        vm.banAndHangup(reason)
        advanceUntilIdle()
        assertNotNull(vm.uiState.value.unsavedBanReason)

        vm.dismissUnsavedBanReason()

        assertNull(vm.uiState.value.unsavedBanReason)
    }

    @Test
    fun `a ban the server could not record is said, and no notice claims the caller is banned`() = runTest(UnconfinedTestDispatcher()) {
        coEvery { sessionState.adminReaders(any(), any()) } throws NoAdminReaderException()
        banLands = false
        val vm = onACall()

        vm.banAndHangup(reason)
        advanceUntilIdle()

        assertNull("the caller is hung up all the same", vm.uiState.value.currentCall)
        assertEquals(R.string.call_actions_ban_failed, vm.uiState.value.errorRes)
        assertNull("that notice says the caller was banned", vm.uiState.value.unsavedBanReason)
    }

    @Test
    fun `while the caller is still connected no notice says the call ended, and the text is not lost`() = runTest(UnconfinedTestDispatcher()) {
        coEvery { sessionState.adminReaders(any(), any()) } throws NoAdminReaderException()
        banHangsUp = false
        val vm = onACall()

        vm.banAndHangup(reason)
        advanceUntilIdle()

        assertNotNull(vm.uiState.value.currentCall)
        assertNull(vm.uiState.value.unsavedBanReasonNotice)

        vm.hangupCall()
        advanceUntilIdle()

        assertEquals(reason, vm.uiState.value.unsavedBanReasonNotice)
    }

    @Test
    fun `when the readers resolve the reason travels sealed and nothing is held`() = runTest(UnconfinedTestDispatcher()) {
        coEvery { sessionState.adminReaders(any(), any()) } returns listOf("bb".repeat(32))
        val vm = onACall()

        vm.banAndHangup(reason)
        advanceUntilIdle()

        assertTrue(bansSent().single().contains("\"encryptedContent\":\"sealed\""))
        assertFalse(bansSent().single().contains(reason))
        assertNull(vm.uiState.value.currentCall)
        assertNull(vm.uiState.value.unsavedBanReason)
    }

    @Test
    fun `a ban with no reason never asks for readers`() = runTest(UnconfinedTestDispatcher()) {
        coEvery { sessionState.adminReaders(any(), any()) } throws NoAdminReaderException()
        val vm = onACall()

        vm.banAndHangup("   ")
        advanceUntilIdle()

        assertEquals(1, bansSent().size)
        assertNull(vm.uiState.value.currentCall)
        assertNull("nothing was dropped, so nothing is held", vm.uiState.value.unsavedBanReason)
    }
}
