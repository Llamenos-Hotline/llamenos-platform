package org.llamenos.hotline.ui.cms

import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.ui.admin.SchemaBrowserViewModel
import org.llamenos.hotline.ui.reports.ReportsViewModel
import org.llamenos.hotline.ui.triage.TriageViewModel

/**
 * A hub's entity types and CMS report types are the hub's own rows (#3683). The unscoped
 * `/api/settings/cms/...` lists answered with EVERY hub's rows, and three screens called them:
 * the schema browser, the report type picker and the triage queue. The server now refuses the
 * unscoped list (400), so each screen asks the active hub's path — and with no hub active asks
 * nothing, because a request with no hub in it is a request for every hub's rows.
 *
 * The fake server mounts the unscoped routes as tripwires that answer with another hub's rows,
 * so a client that still calls them shows the leak instead of an empty 404.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class CmsHubScopeTest {

    private lateinit var routes: MountedRoutes

    private fun mount(activeHub: String?): MountedServer {
        routes = MountedRoutes(
            Route("GET", "/api/settings/cms/entity-types") {
                json("""{"entityTypes":[{"id":"other-hub-type","name":"leak","label":"Leak","isArchived":false}]}""")
            },
            Route("GET", "/api/settings/cms/report-types") { json("""{"reportTypes":[]}""") },
            Route("GET", "/api/hubs/:hubId/settings/cms/entity-types") { call ->
                json("""{"entityTypes":[{"id":"type-of-${call.params["hubId"]}","name":"own","label":"Own","isArchived":false}]}""")
            },
            Route("GET", "/api/hubs/:hubId/settings/cms/report-types") { json("""{"reportTypes":[]}""") },
            Route("GET", "/api/hubs/:hubId/reports") { json("""{"conversations":[],"total":0}""") },
        )
        return MountedServer(routes, activeHub)
    }

    private fun unscopedListsRequested() =
        routes.seen().filter { it.startsWith("GET /api/settings/cms/") }

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `the schema browser lists the active hub's entity types and never calls the unscoped list`() =
        runTest(UnconfinedTestDispatcher()) {
            val server = mount("hub-a")
            val vm = SchemaBrowserViewModel(server.apiService)
            advanceUntilIdle()

            assertEquals(listOf("type-of-hub-a"), vm.uiState.value.entityTypes.map { it.id })
            assertTrue(routes.seen().contains("GET /api/hubs/hub-a/settings/cms/entity-types"))
            assertEquals(emptyList<String>(), unscopedListsRequested())
            server.shutdown()
        }

    @Test
    fun `the schema browser asks nothing when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val server = mount(null)
        SchemaBrowserViewModel(server.apiService)
        advanceUntilIdle()

        assertEquals(emptyList<String>(), routes.seen())
        server.shutdown()
    }

    @Test
    fun `the report type picker reads the active hub's report types`() = runTest(UnconfinedTestDispatcher()) {
        val server = mount("hub-a")
        val vm = ReportsViewModel(
            server.apiService,
            mockk<CryptoService>(relaxed = true),
            mockk<SessionState>(relaxed = true),
            server.activeHubState,
        )
        vm.loadReportTypes()
        advanceUntilIdle()

        assertTrue(routes.seen().contains("GET /api/hubs/hub-a/settings/cms/report-types"))
        assertEquals(emptyList<String>(), unscopedListsRequested())
        server.shutdown()
    }

    @Test
    fun `the report type picker asks nothing when no hub is active`() = runTest(UnconfinedTestDispatcher()) {
        val server = mount(null)
        val vm = ReportsViewModel(
            server.apiService,
            mockk<CryptoService>(relaxed = true),
            mockk<SessionState>(relaxed = true),
            server.activeHubState,
        )
        vm.loadReportTypes()
        advanceUntilIdle()

        assertEquals(emptyList<String>(), unscopedListsRequested())
        server.shutdown()
    }

    @Test
    fun `the triage queue reads the active hub's report types`() = runTest(UnconfinedTestDispatcher()) {
        val server = mount("hub-a")
        TriageViewModel(server.apiService, server.activeHubState)
        advanceUntilIdle()

        assertTrue(routes.seen().contains("GET /api/hubs/hub-a/settings/cms/report-types"))
        assertEquals(emptyList<String>(), unscopedListsRequested())
        server.shutdown()
    }
}
