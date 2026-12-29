package org.llamenos.hotline.hub

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.telephony.EndedCallHold
import org.llamenos.hotline.ui.calls.CallHistoryViewModel
import org.llamenos.hotline.ui.cases.CaseManagementViewModel
import org.llamenos.hotline.ui.contacts.ContactsViewModel
import org.llamenos.hotline.ui.events.EventsViewModel
import org.llamenos.hotline.ui.notes.NotesViewModel
import org.llamenos.hotline.ui.reports.ReportsViewModel
import org.llamenos.hotline.ui.triage.TriageViewModel

/**
 * A hub-owned list with no active hub (#2405, #2461).
 *
 * Notes, reports, contacts and the audit log have no unscoped route (#2395), nor
 * have records, events, evidence, calls, shifts and ring groups (#2461), so
 * [ApiService.activeHubPath] throws [org.llamenos.hotline.api.NoActiveHubException]
 * when no hub is active and the hub list says the user belongs to none. There is then nothing to browse: the screen must settle on
 * its empty state, not on an error, and must not ask the server for the bare path.
 *
 * The hub URL IS configured here, so the reason is the missing active hub. The
 * deployment-wide settings a screen also reads (entity and report types) answer
 * normally; everything else answers 404. The control case — a hub active, its
 * reports route answering 404 — must still report an error, so the empty state is
 * not the list swallowing every failure.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class NoActiveHubListTest {

    private lateinit var server: MockWebServer
    private val requested = mutableListOf<String>()

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty().substringBefore('?')
                synchronized(requested) { requested += path }
                val body = when {
                    path.endsWith("/settings/cms/entity-types") -> """{"entityTypes":[]}"""
                    path.endsWith("/settings/cms/report-types") -> """{"reportTypes":[]}"""
                    else -> return MockResponse().setResponseCode(404).setBody("""{"error":"Not Found"}""")
                }
                return MockResponse().setResponseCode(200).setBody(body)
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
        Dispatchers.resetMain()
    }

    /** No request may name a hub-owned resource outside `/api/hubs/:hubId`. */
    private fun assertNoUnscopedHubOwnedRequest() {
        val unscoped = synchronized(requested) { requested.toList() }.filter { path ->
            listOf(
                "/api/reports", "/api/notes", "/api/contacts", "/api/audit",
                // #2461: the server wrote these into hub "" and read any hub's row by id.
                "/api/records", "/api/events", "/api/evidence", "/api/calls", "/api/shifts", "/api/ring-groups",
            ).any { prefix ->
                path == prefix || path.startsWith("$prefix/")
            }
        }
        assertEquals("A hub-owned list has no unscoped route to ask", emptyList<String>(), unscoped)
    }

    /**
     * The hub list has been read: with [hubId] null the user belongs to no hub. A list that
     * could not be read is a different state with a different answer — see
     * [HubMembershipFailureTest].
     */
    private fun activeHubState(hubId: String?): ActiveHubState {
        val state = mockk<ActiveHubState>(relaxed = true)
        every { state.activeHubId } returns MutableStateFlow(hubId)
        every { state.membership } returns MutableStateFlow(HubMembership.Loaded)
        return state
    }

    private fun apiService(activeHubState: ActiveHubState): ApiService {
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
        return ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.client = OkHttpClient()
            it.ioDispatcher = UnconfinedTestDispatcher()
        }
    }

    private fun reportsViewModel(hubId: String?): ReportsViewModel {
        val hubs = activeHubState(hubId)
        return ReportsViewModel(
            apiService(hubs),
            mockk<CryptoService>(relaxed = true),
            mockk<SessionState>(relaxed = true),
            hubs,
        )
    }

    @Test
    fun `reports settle empty without an error when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val vm = reportsViewModel(hubId = null)

        vm.loadReports()

        val state = vm.uiState.value
        assertNull("No hub is nothing to load, not a failure", state.error)
        assertTrue(state.reports.isEmpty())
        assertFalse(state.isLoading)
        assertNoUnscopedHubOwnedRequest()
    }

    @Test
    fun `reports still report a refused request with a hub active`() = runTest(UnconfinedTestDispatcher()) {
        val vm = reportsViewModel(hubId = "hub-1")

        vm.loadReports()

        assertNotNull("A failed request is an error, not an empty list", vm.uiState.value.error)
    }

    @Test
    fun `notes settle empty without an error when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val hubs = activeHubState(null)
        val vm = NotesViewModel(
            apiService(hubs),
            mockk<CryptoService>(relaxed = true),
            mockk<SessionState>(relaxed = true),
            hubs,
            EndedCallHold(),
        )

        vm.loadNotes()

        val state = vm.uiState.value
        assertNull(state.error)
        assertTrue(state.notes.isEmpty())
        assertFalse(state.isLoading)
        assertNoUnscopedHubOwnedRequest()
    }

    @Test
    fun `contacts settle empty without an error when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val hubs = activeHubState(null)
        val vm = ContactsViewModel(apiService(hubs), hubs)

        vm.loadContacts()

        val state = vm.uiState.value
        assertNull(state.error)
        assertTrue(state.contacts.isEmpty())
        assertFalse(state.isLoading)
        assertNoUnscopedHubOwnedRequest()
    }

    private fun caseManagementViewModel(hubId: String?): CaseManagementViewModel {
        val hubs = activeHubState(hubId)
        return CaseManagementViewModel(
            apiService(hubs),
            mockk<CryptoService>(relaxed = true),
            mockk<SessionState>(relaxed = true),
            hubs,
        )
    }

    private fun entityTypeRequests(): List<String> =
        synchronized(requested) { requested.filter { it.endsWith("/settings/cms/entity-types") } }

    @Test
    fun `case tabs settle empty without an error when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val vm = caseManagementViewModel(hubId = null)

        vm.loadEntityTypes()

        val state = vm.uiState.value
        assertNull("No hub is no tabs, not a failure", state.entityTypesError)
        assertTrue(state.entityTypes.isEmpty())
        assertFalse(state.isLoadingEntityTypes)
        assertEquals("The unscoped route answers every hub's types", emptyList<String>(), entityTypeRequests())
    }

    @Test
    fun `case tabs are the active hub's entity types, never every hub's`() = runTest(UnconfinedTestDispatcher()) {
        val vm = caseManagementViewModel(hubId = "hub-1")

        vm.loadEntityTypes()

        val asked = entityTypeRequests()
        assertTrue("The entity types were never requested", asked.isNotEmpty())
        assertEquals(
            "Every request names the hub, because the unscoped route lists the types of all of them",
            asked.map { "/api/hubs/hub-1/settings/cms/entity-types" },
            asked,
        )
    }

    @Test
    fun `triage settles empty without an error when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val hubs = activeHubState(null)
        val vm = TriageViewModel(apiService(hubs), hubs)

        vm.loadTriageQueue()

        val state = vm.uiState.value
        assertNull(state.error)
        assertTrue(state.reports.isEmpty())
        assertFalse(state.isLoading)
        assertNoUnscopedHubOwnedRequest()
    }

    private fun eventsViewModel(hubId: String?): EventsViewModel {
        val hubs = activeHubState(hubId)
        return EventsViewModel(
            apiService(hubs),
            hubs,
            mockk<CryptoService>(relaxed = true),
            mockk<SessionState>(relaxed = true),
        )
    }

    @Test
    fun `events settle empty without an error when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val vm = eventsViewModel(hubId = null)

        vm.loadEntityTypes()

        val state = vm.uiState.value
        assertNull("No hub is no events, not a failure", state.error)
        assertTrue(state.entityTypes.isEmpty())
        assertFalse(state.isLoading)
        assertFalse(state.isLoadingEntityTypes)
        assertEquals("The unscoped route answers every hub's types", emptyList<String>(), entityTypeRequests())
        assertNoUnscopedHubOwnedRequest()
    }

    @Test
    fun `events read the active hub's entity types, never every hub's`() = runTest(UnconfinedTestDispatcher()) {
        val vm = eventsViewModel(hubId = "hub-1")

        vm.loadEntityTypes()

        val asked = entityTypeRequests()
        assertTrue("The entity types were never requested", asked.isNotEmpty())
        assertEquals(
            "Every request names the hub, because the unscoped route lists the types of all of them",
            asked.map { "/api/hubs/hub-1/settings/cms/entity-types" },
            asked,
        )
    }

    @Test
    fun `triage asks for no entity types when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val hubs = activeHubState(null)
        val vm = TriageViewModel(apiService(hubs), hubs)

        vm.loadTriageQueue()

        assertTrue(vm.uiState.value.entityTypes.isEmpty())
        assertNull("No hub is nothing to pick from, not a failure", vm.uiState.value.error)
        assertEquals("The unscoped route answers every hub's types", emptyList<String>(), entityTypeRequests())
    }

    @Test
    fun `triage reads the active hub's entity types, never every hub's`() = runTest(UnconfinedTestDispatcher()) {
        val hubs = activeHubState("hub-1")
        val vm = TriageViewModel(apiService(hubs), hubs)

        vm.loadTriageQueue()

        val asked = entityTypeRequests()
        assertTrue("The entity types were never requested", asked.isNotEmpty())
        assertEquals(
            "Every request names the hub, because the unscoped route lists the types of all of them",
            asked.map { "/api/hubs/hub-1/settings/cms/entity-types" },
            asked,
        )
    }

    @Test
    fun `call history settles empty without an error when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val hubs = activeHubState(null)
        val vm = CallHistoryViewModel(apiService(hubs), hubs, mockk<CryptoService>(relaxed = true))

        vm.loadCalls()

        val state = vm.uiState.value
        assertNull(state.error)
        assertTrue(state.calls.isEmpty())
        assertFalse(state.isLoading)
        assertNoUnscopedHubOwnedRequest()
    }

    @Test
    fun `call history still reports a refused request with a hub active`() = runTest(UnconfinedTestDispatcher()) {
        val hubs = activeHubState("hub-1")
        val vm = CallHistoryViewModel(apiService(hubs), hubs, mockk<CryptoService>(relaxed = true))

        vm.loadCalls()

        assertNotNull("A failed request is an error, not an empty list", vm.uiState.value.error)
    }
}
