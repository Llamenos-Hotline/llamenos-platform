package org.llamenos.hotline.ui.admin

import androidx.lifecycle.SavedStateHandle
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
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
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.hub.InviteSigner

/**
 * The retention screen (#3507), against a real [org.llamenos.hotline.api.ApiService] and a fake
 * that answers only what the worker mounts.
 *
 * The screen called the hub-less `GET /api/retention`, which the worker answers with
 * `400 "Hub context required"`, and saved `{"categories": [...]}` where the route's body
 * schema (`updateRetentionBodySchema`) and its answer both use `settings`:
 *
 *     GET   /api/retention   -> 400      mounted: GET   /api/hubs/:hubId/retention
 *     PATCH /api/retention   -> 400      mounted: PATCH /api/hubs/:hubId/retention
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AdminRetentionRoutesTest {

    private lateinit var server: MountedServer
    private lateinit var routes: MountedRoutes

    private fun row(category: String, days: Int) =
        """{"hubId":"hub-a","category":"$category","retentionDays":$days,"updatedAt":"2026-11-01T00:00:00.000Z","updatedBy":"${"aa".repeat(32)}"}"""

    private val stored = linkedMapOf("notes" to 90, "audit_log" to 365)

    private fun storedResponse() =
        json("""{"settings":[${stored.entries.joinToString(",") { row(it.key, it.value) }}]}""")

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/retention") { storedResponse() },
            Route("PATCH", "/api/hubs/:hubId/retention") { call ->
                val body = Json.parseToJsonElement(call.body).jsonObject
                val sent = body["settings"]?.jsonArray
                if (body.keys != setOf("settings") || sent.isNullOrEmpty()) {
                    json("""{"error":"Invalid body"}""", 400)
                } else {
                    sent.map { it.jsonObject }.forEach {
                        stored[it.getValue("category").jsonPrimitive.content] =
                            it.getValue("retentionDays").jsonPrimitive.content.toInt()
                    }
                    storedResponse()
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

    private fun viewModel() = AdminViewModel(
        server.apiService, SavedStateHandle(), mockk(relaxed = true), NO_INVITES, mockk(relaxed = true), mockk(), server.activeHubState,
    )

    @Test
    fun `load reads the active hub's retention settings from the hub path`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.loadRetentionSettings()
        advanceUntilIdle()

        assertTrue("expected GET /api/hubs/hub-a/retention, saw ${routes.seen()}", "GET /api/hubs/hub-a/retention" in routes.seen())
        assertTrue("the hub-less path is a 400: ${routes.seen()}", "GET /api/retention" !in routes.seen())
        assertNull(vm.uiState.value.retentionError)
        assertEquals(
            listOf("notes" to 90, "audit_log" to 365),
            vm.uiState.value.retentionCategories.map { it.category to it.retentionDays },
        )
    }

    @Test
    fun `save sends settings to the hub path and shows what the hub then holds`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()

        vm.updateRetentionDays("notes", 120)
        vm.saveRetentionSettings()
        advanceUntilIdle()

        val sent = Json.parseToJsonElement(routes.bodiesSentTo("PATCH /api/hubs/hub-a/retention").single()).jsonObject
        assertEquals("`settings` is the only key updateRetentionBodySchema reads: $sent", setOf("settings"), sent.keys)
        assertEquals(
            listOf("notes" to 120, "audit_log" to 365),
            sent.getValue("settings").jsonArray.map {
                it.jsonObject.getValue("category").jsonPrimitive.content to it.jsonObject.getValue("retentionDays").jsonPrimitive.content.toInt()
            },
        )
        assertNull(vm.uiState.value.retentionError)
        assertEquals(120, stored["notes"])
        assertEquals(120, vm.uiState.value.retentionCategories.first { it.category == "notes" }.retentionDays)
    }

    @Test
    fun `browsing another hub drops the first hub's rows and reads the second's`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.selectAdminSection("retention")
        advanceUntilIdle()
        assertEquals(2, vm.uiState.value.retentionCategories.size)

        stored.clear()
        stored["bans"] = 30
        server.hubFlow.value = "hub-b"
        advanceUntilIdle()

        assertTrue("expected GET /api/hubs/hub-b/retention, saw ${routes.seen()}", "GET /api/hubs/hub-b/retention" in routes.seen())
        assertEquals(listOf("bans" to 30), vm.uiState.value.retentionCategories.map { it.category to it.retentionDays })
    }

    @Test
    fun `a rejected load is an error, not an empty list`() = runTest(UnconfinedTestDispatcher()) {
        routes = MountedRoutes(Route("GET", "/api/hubs/:hubId/retention") { json("""{"error":"Hub context required"}""", 400) })
        server.shutdown()
        server = MountedServer(routes)
        val vm = viewModel()

        vm.loadRetentionSettings()
        advanceUntilIdle()

        assertTrue("the failure reaches the screen", vm.uiState.value.retentionError?.isNotBlank() == true)
        assertFalse(vm.uiState.value.isLoadingRetention)
    }

    @Test
    fun `a rejected save is an error`() = runTest(UnconfinedTestDispatcher()) {
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/retention") { storedResponse() },
            Route("PATCH", "/api/hubs/:hubId/retention") { json("""{"error":"below the platform floor"}""", 400) },
        )
        server.shutdown()
        server = MountedServer(routes)
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()

        vm.updateRetentionDays("notes", 1)
        vm.saveRetentionSettings()
        advanceUntilIdle()

        assertTrue(vm.uiState.value.retentionError?.isNotBlank() == true)
        assertFalse(vm.uiState.value.isSavingRetention)
    }
}

private val NO_INVITES = InviteSigner { _, _ -> error("retention does not sign invites") }
