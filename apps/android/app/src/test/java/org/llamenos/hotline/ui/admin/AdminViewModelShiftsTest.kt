package org.llamenos.hotline.ui.admin

import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import androidx.lifecycle.SavedStateHandle
import io.mockk.every
import io.mockk.mockk
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubMembership
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext
import org.llamenos.hotline.hub.InviteSigner
import org.llamenos.hotline.hub.SignedInviteFields
import org.llamenos.protocol.ChainHead
import org.llamenos.protocol.InviterSignature
import org.llamenos.protocol.InviteAnchor

/**
 * AdminViewModel's shift CRUD and audit log calls, against a real [ApiService] and a
 * [MockWebServer] that answers **only** the method/path pairs the worker actually
 * mounts, and 404s everything else exactly as the real server does.
 *
 * That last part is the whole point, and the first version of this test got it wrong:
 * its dispatcher answered `PUT .../shifts/shift-1` with a 200 and the test then
 * asserted a `PUT` had been sent. The server mounts `shifts.patch('/:id')` and no
 * `PUT` on that path, so the test pinned a 404 as if it were the contract — a mock
 * that answers whatever the client asks confirms any bug the client has. See #1724,
 * where the same wrong-verb defect covers nine admin settings screens.
 *
 * The route table below is a mirror of the server's, not a source of truth.
 * `apps/worker/__tests__/unit/mobile-client-routes.test.ts` is what holds every
 * literal route the mobile clients call against the worker's real route table, so a
 * drift between this mirror and the server fails there (#1728).
 *
 * Also regression coverage for #1149: the admin client used to call a nonexistent
 * `/api/admin/shifts` / `/api/admin/audit` prefix, and `updateShift` had no `days`
 * parameter, so every edit silently rewrote recurrence to Mon-Fri.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AdminViewModelShiftsTest {

    private lateinit var server: MockWebServer
    private val hubFlow = MutableStateFlow<String?>("hub-a")
    private val membershipFlow = MutableStateFlow<HubMembership>(HubMembership.Loaded)

    /** What `GET .../shifts` and `GET .../shifts/fallback` answer; a test sets them before loading. */
    private var shiftsBody = """{"shifts":[]}"""
    private var fallbackResponse = 200 to """{"userPubkeys":[]}"""

    /**
     * What a held request waits on: a test closes a gate to keep one request pending on the server,
     * and opens it to let it finish. A held request is answered with what the server held when it
     * ARRIVED (a read) or applies its change when it is RELEASED (a write), as a real server does.
     */
    private var putGate: CountDownLatch? = null
    private var getFallbackGate: CountDownLatch? = null
    private var putResponse = 200
    private var savedFallbackBody: String? = null
    private val viewModels = mutableListOf<AdminViewModel>()
    /** Read while the server is still adding to it, which a synchronized list does not allow. */
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    private val bodies: MutableMap<String, String> = Collections.synchronizedMap(mutableMapOf())

    /**
     * One route the worker mounts: the method, a pattern for the path (`{id}` stands
     * for any single path segment, and a query string is always allowed), and the
     * body to answer with.
     */
    private data class Route(val method: String, val path: String, val body: String = """{"ok":true}""") {
        private val regex = Regex(
            "^" + Regex.escape(path).replace("{id}", "\\E[^/]+\\Q") + "(\\?.*)?$",
        )

        fun matches(request: RecordedRequest): Boolean =
            request.method == method && regex.matches(request.path.orEmpty())
    }

    /**
     * Every route this test's subject is allowed to reach — `apps/worker/routes/shifts.ts`
     * and `audit.ts`, mounted hub-scoped at `apps/worker/app.ts`. Note `PATCH` for a
     * shift update and `PUT` only for the fallback group: the two are genuinely
     * different verbs on the same router, which is how the mismatch survived review.
     */
    private val routes = listOf(
        Route("GET", "/api/hubs/hub-a/shifts", """{"shifts":[]}"""),
        Route("GET", "/api/hubs/hub-a/shifts/fallback"),
        Route("GET", "/api/hubs/hub-a/identity/members", DIRECTORY),
        Route("POST", "/api/hubs/hub-a/shifts"),
        Route("PATCH", "/api/hubs/hub-a/shifts/{id}"),
        Route("DELETE", "/api/hubs/hub-a/shifts/{id}"),
        Route("PUT", "/api/hubs/hub-a/shifts/fallback"),
        Route("GET", "/api/hubs/hub-a/audit", """{"entries":[],"limit":50,"page":1,"total":0}"""),
    )

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val body = request.body.readUtf8()
                if (body.isNotEmpty()) bodies["${request.method} ${request.path}"] = body
                // `/shifts/fallback` is listed before `/shifts/{id}` would match it,
                // but they differ by method, so order is not load-bearing here.
                val route = routes.firstOrNull { it.matches(request) }
                    ?: return MockResponse().setResponseCode(404).setBody("""{"error":"Not Found"}""")
                return when (route.method to route.path) {
                    "GET" to "/api/hubs/hub-a/shifts" -> MockResponse().setBody(shiftsBody)
                    "GET" to "/api/hubs/hub-a/shifts/fallback" -> {
                        val answer = savedFallbackBody?.let { 200 to it } ?: fallbackResponse
                        getFallbackGate?.await(HOLD_SECONDS, TimeUnit.SECONDS)
                        MockResponse().setResponseCode(answer.first).setBody(answer.second)
                    }
                    "PUT" to "/api/hubs/hub-a/shifts/fallback" -> {
                        putGate?.await(HOLD_SECONDS, TimeUnit.SECONDS)
                        if (putResponse == 200) savedFallbackBody = body
                        MockResponse().setResponseCode(putResponse).setBody(route.body)
                    }
                    else -> MockResponse().setBody(route.body)
                }
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        // A request still held on the server would resume on Main after it is reset and fail the
        // next test: let it go and wait for every view model's work to finish first.
        putGate?.countDown()
        getFallbackGate?.countDown()
        runBlocking { viewModels.forEach { it.viewModelScope.coroutineContext[Job]!!.cancelAndJoin() } }
        Dispatchers.resetMain()
        server.shutdown()
    }

    /**
     * [io] is what requests run on. The default is the test dispatcher, which runs a request on
     * the calling thread — a test that holds a request on the server needs a real one.
     */
    private fun newViewModel(io: CoroutineContext = UnconfinedTestDispatcher()): AdminViewModel {
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
        val activeHubState = mockk<ActiveHubState>(relaxed = true)
        every { activeHubState.activeHubId } returns hubFlow
        every { activeHubState.membership } returns membershipFlow
        val apiService = ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.client = OkHttpClient()
            it.ioDispatcher = io
        }
        return AdminViewModel(apiService, SavedStateHandle(), CryptoService(), TEST_INVITE_ANCHORS, mockk<SessionState>(relaxed = true), mockk(), activeHubState)
            .also { viewModels += it }
    }

    private fun seen() = requests.map { "${it.method} ${it.path}" }

    /** The body sent to the one shift-update request, whatever verb it used. */
    private fun shiftUpdateBody(): String =
        bodies.entries.single { it.key.contains("/shifts/shift-1") }.value

    @Test
    fun `a shift update uses PATCH, the only update verb the server mounts`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            vm.updateShift("shift-1", "Renamed", "09:00", "17:00", days = listOf(1, 2, 3, 4, 5))
            advanceUntilIdle()

            assertTrue(
                "expected PATCH /api/hubs/hub-a/shifts/shift-1, saw ${seen()}",
                seen().contains("PATCH /api/hubs/hub-a/shifts/shift-1"),
            )
            assertTrue(
                "PUT /api/shifts/:id is not mounted — the server answers 404 and the edit is lost",
                seen().none { it.startsWith("PUT ") && it.contains("/shifts/shift-1") },
            )
            // The outcome, not just the request: the dispatcher 404s an unmounted
            // method, and `requestNoContent` throws on a 404, so a wrong verb lands
            // here as an error on the screen.
            assertNull(
                "a shift update against the real route must not report an error",
                vm.uiState.value.adminShiftsError,
            )
        }

    @Test
    fun `updating a shift's name sends the existing recurrence unchanged, never a Mon-Fri default`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            // A weekend-only shift (Sun=0, Sat=6) — the edit dialog pre-fills `days` from
            // the shift being edited and always passes it through explicitly.
            vm.updateShift(
                shiftId = "shift-1",
                name = "Weekend Coverage",
                startTime = "10:00",
                endTime = "18:00",
                days = listOf(0, 6),
            )
            advanceUntilIdle()

            val sentDays = Json.parseToJsonElement(shiftUpdateBody()).jsonObject.getValue("days")
                .jsonArray.map { it.jsonPrimitive.content.toInt() }

            assertEquals(listOf(0, 6), sentDays)
            assertNull(vm.uiState.value.adminShiftsError)
        }

    @Test
    fun `updating a shift omits userPubkeys so the volunteer roster is never wiped by a rename`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            vm.updateShift("shift-1", "Renamed", "09:00", "17:00", days = listOf(1, 2, 3, 4, 5))
            advanceUntilIdle()

            assertTrue(
                "userPubkeys must be omitted (not null-serialized) so the server's .optional() leaves it untouched",
                !shiftUpdateBody().contains("userPubkeys"),
            )
        }

    @Test
    fun `shift create and update, and audit, target the real hub-scoped routes, never api-admin-shifts or api-admin-audit`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            advanceUntilIdle()

            vm.loadAdminShifts()
            vm.createShift("New Shift", "09:00", "17:00", days = listOf(1, 2, 3, 4, 5))
            vm.updateShift("shift-1", "Name", "09:00", "17:00", days = listOf(1, 2, 3, 4, 5))
            vm.setFallbackGroup(listOf("pk1"))
            vm.loadAuditLog()
            advanceUntilIdle()

            val seen = seen()
            assertTrue(seen.contains("GET /api/hubs/hub-a/shifts"))
            assertTrue(seen.contains("POST /api/hubs/hub-a/shifts"))
            assertTrue(seen.contains("PATCH /api/hubs/hub-a/shifts/shift-1"))
            assertTrue(seen.contains("PUT /api/hubs/hub-a/shifts/fallback"))
            assertTrue(seen.any { it.startsWith("GET /api/hubs/hub-a/audit") })
            assertTrue(
                "no call may hit the nonexistent /admin/shifts or /admin/audit prefix (issue #1149)",
                seen.none { it.contains("/admin/shifts") || it.contains("/admin/audit") },
            )
            // Every one of those reached a mounted route, so none of them 404'd.
            assertNull(vm.uiState.value.adminShiftsError)
            assertNull(vm.uiState.value.auditError)
        }

    private fun shiftJson(id: String) =
        """{"id":"$id","encryptedName":"Night","startTime":"09:00","endTime":"17:00","days":[1],"userPubkeys":[],"createdAt":"2026-01-01T00:00:00Z"}"""

    /**
     * Requests run on OkHttp's own threads, so an assertion on what a load produced has to wait
     * for the state itself rather than for the test dispatcher to go idle.
     */
    private suspend fun AdminViewModel.awaitState(predicate: (AdminUiState) -> Boolean): AdminUiState =
        uiState.first(predicate)

    /**
     * [awaitState] with a deadline in real time: `runTest` skips a plain `withTimeout` forward in
     * virtual time, which would fail a test that is only waiting on the server.
     */
    private suspend fun AdminViewModel.awaitStateWithin(predicate: (AdminUiState) -> Boolean): AdminUiState =
        withContext(Dispatchers.Default) {
            withTimeout(HOLD_SECONDS * 1000) { uiState.first(predicate) }
        }

    // ── the tab follows the hub (#3324, same shape as #2565) ─────────────────

    @Test
    fun `a pending hub membership is not shown as an error`() = runTest(UnconfinedTestDispatcher()) {
        hubFlow.value = null
        membershipFlow.value = HubMembership.Unknown
        val vm = newViewModel()

        vm.selectTab(AdminTab.SHIFTS)
        vm.loadShiftsTab()

        val state = vm.uiState.value
        assertNull("the hub list is still loading, which is not a failure", state.adminShiftsError)
        assertTrue("nothing is known yet, so the tab is still loading", state.isLoadingAdminShifts)
        assertNull(state.fallbackError)
    }

    @Test
    fun `the Shifts tab reloads when the hub list settles after a pending load`() =
        runTest(UnconfinedTestDispatcher()) {
            hubFlow.value = null
            membershipFlow.value = HubMembership.Unknown
            shiftsBody = """{"shifts":[${shiftJson("shift-1")}]}"""
            val vm = newViewModel()
            vm.selectTab(AdminTab.SHIFTS)
            vm.loadShiftsTab()

            hubFlow.value = "hub-a"

            val state = vm.awaitState { !it.isLoadingAdminShifts && it.adminShifts.isNotEmpty() }
            assertEquals(listOf("shift-1"), state.adminShifts.map { it.id })
            assertNull(state.adminShiftsError)
        }

    @Test
    fun `no hub shows the empty state, not an error`() = runTest(UnconfinedTestDispatcher()) {
        hubFlow.value = null
        val vm = newViewModel()

        vm.selectTab(AdminTab.SHIFTS)
        vm.loadShiftsTab()

        val state = vm.uiState.value
        assertNull(state.adminShiftsError)
        assertTrue(!state.isLoadingAdminShifts && state.adminShifts.isEmpty())
        assertNull("no hub, so there is no fallback group to show", state.fallbackPubkeys)
    }

    @Test
    fun `switching hubs drops the previous hub's shifts and fallback group`() =
        runTest(UnconfinedTestDispatcher()) {
            shiftsBody = """{"shifts":[${shiftJson("shift-1")}]}"""
            fallbackResponse = 200 to """{"userPubkeys":["$MEMBER"]}"""
            val vm = newViewModel()
            vm.loadShiftsTab()
            vm.awaitState { it.adminShifts.isNotEmpty() && it.fallbackPubkeys != null }

            // hub-b has no routes in this server: nothing of hub-a's may survive the switch.
            hubFlow.value = "hub-b"

            assertTrue(vm.uiState.value.adminShifts.isEmpty())
            assertNull(vm.uiState.value.fallbackPubkeys)
        }

    // ── fallback group ───────────────────────────────────────────────────────

    @Test
    fun `the fallback section lists the saved members`() = runTest(UnconfinedTestDispatcher()) {
        fallbackResponse = 200 to """{"userPubkeys":["$MEMBER"]}"""
        val vm = newViewModel()

        vm.loadShiftsTab()

        val state = vm.awaitState { it.fallbackPubkeys != null && it.fallbackCandidates.isNotEmpty() }
        assertEquals(listOf(MEMBER), state.fallbackPubkeys)
        assertEquals("Rosa", state.fallbackCandidates.single().displayName)
    }

    @Test
    fun `saving the fallback group sends PUT with the chosen pubkeys and shows them`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel()
            vm.loadShiftsTab()
            vm.awaitState { it.fallbackPubkeys != null }

            vm.setFallbackGroup(listOf(MEMBER))

            vm.awaitState { it.fallbackPubkeys == listOf(MEMBER) && !it.isSavingFallback }
            val sent = Json.parseToJsonElement(bodies.getValue("PUT /api/hubs/hub-a/shifts/fallback"))
                .jsonObject.getValue("userPubkeys").jsonArray.map { it.jsonPrimitive.content }
            assertEquals(listOf(MEMBER), sent)
            assertNull(vm.uiState.value.fallbackError)
        }

    @Test
    fun `a fallback group this user may not manage is not offered`() = runTest(UnconfinedTestDispatcher()) {
        fallbackResponse = 403 to """{"error":"Forbidden"}"""
        shiftsBody = """{"shifts":[${shiftJson("shift-1")}]}"""
        val vm = newViewModel()

        vm.loadShiftsTab()
        vm.awaitState { it.adminShifts.isNotEmpty() }
        advanceUntilIdle()

        assertNull(vm.uiState.value.fallbackPubkeys)
        assertNull(vm.uiState.value.adminShiftsError)
    }

    @Test
    fun `a fallback group that cannot be read is an error, never an empty group`() =
        runTest(UnconfinedTestDispatcher()) {
            fallbackResponse = 500 to """{"error":"boom"}"""
            val vm = newViewModel()

            vm.loadShiftsTab()

            val state = vm.awaitState { it.fallbackError != null }
            assertNull(state.fallbackPubkeys)
        }

    // ── a reload never costs the admin a save (#3324) ────────────────────────

    /** `loadShiftsTab` is what the Shifts tab calls each time it is shown (its `LaunchedEffect`). */
    @Test
    fun `reloading the Shifts tab while a fallback save is pending does not lose the save`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel(Dispatchers.IO)
            vm.loadShiftsTab()
            vm.awaitStateWithin { it.fallbackPubkeys != null && it.fallbackCandidates.isNotEmpty() }
            putGate = CountDownLatch(1)

            vm.setFallbackGroup(listOf(MEMBER))
            vm.awaitStateWithin { it.isSavingFallback }
            vm.loadShiftsTab()

            assertTrue("the save is still pending", vm.uiState.value.isSavingFallback)
            assertEquals("a pending save has not changed the group yet", emptyList<String>(), vm.uiState.value.fallbackPubkeys)
            putGate!!.countDown()

            val state = vm.awaitStateWithin { !it.isSavingFallback && it.fallbackPubkeys == listOf(MEMBER) }
            assertNull(state.fallbackError)
            // The reload ran after the save: it is asked once the save has gone through, so what it
            // reads is the saved group, not the old one.
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(HOLD_SECONDS)
            while (seen().count { it == "GET /api/hubs/hub-a/shifts/fallback" } < 2) {
                check(System.nanoTime() < deadline) { "the reload never read the group: ${seen()}" }
                Thread.sleep(5)
            }
            val order = seen().filter { it.endsWith("/shifts/fallback") }
            assertEquals(
                "the read is asked only once the save has gone through: $order",
                listOf("GET", "PUT", "GET"), order.map { it.substringBefore(' ') },
            )
            vm.awaitStateWithin { !it.isSavingFallback && it.fallbackCandidates.isNotEmpty() }
            assertEquals(listOf(MEMBER), vm.uiState.value.fallbackPubkeys)
            assertTrue(!vm.uiState.value.isSavingFallback)
            vm.showFallbackDialog()
            assertTrue("editing is available again", vm.uiState.value.showFallbackDialog)
        }

    @Test
    fun `a read asked before a save finishes cannot put the old group back`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel(Dispatchers.IO)
            getFallbackGate = CountDownLatch(1)
            vm.loadFallbackGroup()
            // The read is on the server, holding the old (empty) group.
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(HOLD_SECONDS)
            while (seen().none { it == "GET /api/hubs/hub-a/shifts/fallback" }) {
                check(System.nanoTime() < deadline) { "the read never reached the server" }
                Thread.sleep(5)
            }

            vm.setFallbackGroup(listOf(MEMBER))
            vm.awaitStateWithin { it.fallbackPubkeys == listOf(MEMBER) && !it.isSavingFallback }
            getFallbackGate!!.countDown()
            // Let the released read finish, then ask what the screen holds.
            vm.loadFallbackGroup()
            val state = vm.awaitStateWithin { it.fallbackCandidates.isNotEmpty() }

            assertEquals(listOf(MEMBER), state.fallbackPubkeys)
        }

    @Test
    fun `a failed fallback save reports the error, keeps the old group and re-enables editing`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel(Dispatchers.IO)
            vm.loadShiftsTab()
            vm.awaitStateWithin { it.fallbackPubkeys != null }
            putResponse = 500
            putGate = CountDownLatch(1)

            vm.setFallbackGroup(listOf(MEMBER))
            vm.awaitStateWithin { it.isSavingFallback }
            vm.loadShiftsTab()
            putGate!!.countDown()

            val state = vm.awaitStateWithin { !it.isSavingFallback && it.fallbackError != null }
            assertEquals(emptyList<String>(), state.fallbackPubkeys)
            vm.showFallbackDialog()
            assertTrue(vm.uiState.value.showFallbackDialog)
        }

    @Test
    fun `a save cancelled by a hub switch stops saving and does not land on the next hub`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel(Dispatchers.IO)
            vm.loadShiftsTab()
            vm.awaitStateWithin { it.fallbackPubkeys != null }
            putGate = CountDownLatch(1)

            vm.setFallbackGroup(listOf(MEMBER))
            vm.awaitStateWithin { it.isSavingFallback }
            hubFlow.value = "hub-b"
            putGate!!.countDown()

            val state = vm.awaitStateWithin { !it.isSavingFallback }
            assertNull("hub-a's save must not be shown on hub-b", state.fallbackPubkeys)
            assertNull(state.fallbackError)
        }

    @Test
    fun `a save queued behind another is dropped by a hub switch too`() =
        runTest(UnconfinedTestDispatcher()) {
            val vm = newViewModel(Dispatchers.IO)
            vm.loadShiftsTab()
            vm.awaitStateWithin { it.fallbackPubkeys != null }
            putGate = CountDownLatch(1)

            vm.setFallbackGroup(listOf(MEMBER))
            vm.awaitStateWithin { it.isSavingFallback }
            vm.setFallbackGroup(emptyList())
            hubFlow.value = "hub-b"
            // The view model has seen the switch once it stops showing hub-a's save as pending.
            vm.awaitStateWithin { !it.isSavingFallback }
            putGate!!.countDown()

            // A read waits for every save before it, so once hub-b's read has answered (hub-b has
            // no routes here: 404) both of hub-a's saves are over.
            vm.loadFallbackGroup()
            val state = vm.awaitStateWithin { it.fallbackError != null }
            assertNull("hub-a's saves must not be shown on hub-b", state.fallbackPubkeys)
            assertTrue(!state.isSavingFallback)
            assertEquals(
                "only the save that was already on the wire is sent",
                1, seen().count { it.startsWith("PUT ") },
            )
        }

    /// The mock is a server, not an echo: it must refuse a method the worker does not
    /// mount. Without this, the dispatcher's 404 branch is never exercised and the
    /// assertions above could pass against a mock that answers anything.
    @Test
    fun `the mock refuses a verb the server does not mount`() =
        runTest(UnconfinedTestDispatcher()) {
            val store = InMemoryKeyValueStore()
            store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
            val activeHubState = mockk<ActiveHubState>(relaxed = true)
            every { activeHubState.activeHubId } returns hubFlow
            val apiService = ApiService(
                authInterceptor = mockk(relaxed = true),
                retryInterceptor = mockk(relaxed = true),
                keystoreService = store,
                activeHubState = activeHubState,
            ).also {
                it.client = OkHttpClient()
                it.ioDispatcher = UnconfinedTestDispatcher()
            }

            val error = runCatching {
                apiService.requestNoContent("PUT", "/api/hubs/hub-a/shifts/shift-1")
            }.exceptionOrNull()

            assertTrue(
                "PUT on a PATCH-only route must 404, or this suite proves nothing about verbs; got $error",
                error is org.llamenos.hotline.api.ApiException && error.code == 404,
            )
        }
}

private const val HOLD_SECONDS = 10L

private val MEMBER = "ab".repeat(32)

private val DIRECTORY =
    """{"members":[{"id":"u1","pubkey":"$MEMBER","displayName":"Rosa","role":"volunteer","status":"active","createdAt":"2026-01-01T00:00:00Z"}]}"""

/** The invite anchor the view model asks for (#3133): the crate is not loaded on the JVM. */
private val TEST_INVITE_ANCHORS = InviteSigner { hubId, _ ->
    SignedInviteFields(
        anchor = InviteAnchor(hash = "c".repeat(64), hub = hubId, seq = 1),
        code = "00000000-0000-4000-8000-000000000001",
        signature = InviterSignature(inviterDevice = "d".repeat(64), inviterUserHead = ChainHead(hash = "e".repeat(64), seq = 1), sig = "f".repeat(128)),
    )
}
