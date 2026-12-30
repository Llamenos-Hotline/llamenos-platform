package org.llamenos.hotline.ui.admin

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.InviteSigner
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.service.QueuedOperation
import org.llamenos.hotline.signedInAs
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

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
 *
 * The fake holds what a hub really holds (a row for every category) and refuses what
 * `RetentionService.upsertSettings` refuses: `security` and `devices`, which only the platform
 * operator sets, and a window below the platform floor. Either fails the whole request.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AdminRetentionRoutesTest {

    private lateinit var server: MountedServer
    private lateinit var routes: MountedRoutes

    /** Each hub's stored windows, seeded with `RETENTION_STARTING_LIMITS`' defaults. */
    private val hubs = mapOf("hub-a" to seeded(), "hub-b" to seeded().apply { put("notes", 45) })

    /** A request held in the fake server until the test lets it answer. */
    private class Gate(private val method: String) {
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)

        /** Suspends rather than blocks: the request is sent by a coroutine queued behind the caller. */
        suspend fun awaitArrival() = withContext(Dispatchers.IO) {
            assertTrue("the $method never reached the server", arrived.await(HANG_SECONDS, TimeUnit.SECONDS))
        }

        fun pass(request: String) {
            if (request != method || arrived.count == 0L) return
            arrived.countDown()
            check(release.await(HANG_SECONDS, TimeUnit.SECONDS)) { "the held $method was never released" }
        }
    }

    @Volatile
    private var gate: Gate? = null

    /** Methods whose answer never reaches the app: the server acts, then the connection drops. */
    private val lost: MutableSet<String> = java.util.Collections.synchronizedSet(mutableSetOf())

    private fun MockResponse.lostIf(method: String): MockResponse =
        if (method in lost) setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST) else this

    /** The app's real offline queue, behind the API service under test. */
    private fun offlineQueue(): OfflineQueue {
        val crypto = CryptoService().also { it.signedInAs("identity-a") }
        val queue = OfflineQueue(InMemoryKeyValueStore(), mockk<NetworkMonitor>(relaxed = true), crypto)
        server.apiService.offlineQueue = queue
        return queue
    }

    private fun row(hubId: String, category: String, days: Int) =
        """{"hubId":"$hubId","category":"$category","retentionDays":$days,"updatedAt":"2026-11-01T00:00:00.000Z","updatedBy":"${"aa".repeat(32)}"}"""

    private fun storedResponse(hubId: String): MockResponse =
        json("""{"settings":[${hubs.getValue(hubId).entries.joinToString(",") { row(hubId, it.key, it.value) }}]}""")

    private fun patch(call: MountedRoutes.Call): MockResponse {
        val body = Json.parseToJsonElement(call.body).jsonObject
        val sent = body["settings"]?.jsonArray?.map {
            it.jsonObject.getValue("category").jsonPrimitive.content to
                it.jsonObject.getValue("retentionDays").jsonPrimitive.content.toInt()
        }
        if (body.keys != setOf("settings") || sent.isNullOrEmpty()) return json("""{"error":"Invalid body"}""", 400)
        sent.forEach { (category, days) ->
            if (category in OPERATOR_ONLY) return json("""{"error":"only the platform operator sets $category"}""", 400)
            val floor = if (category == "audit_log") 730 else 30
            if (days < floor) return json("""{"error":"Retention for $category cannot be less than platform floor ($floor days)"}""", 400)
        }
        val hubId = call.params.getValue("hubId")
        sent.forEach { (category, days) -> hubs.getValue(hubId)[category] = days }
        return storedResponse(hubId)
    }

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/retention") { call ->
                gate?.pass("GET")
                storedResponse(call.params.getValue("hubId")).lostIf("GET")
            },
            Route("PATCH", "/api/hubs/:hubId/retention") { call ->
                gate?.pass("PATCH")
                patch(call).lostIf("PATCH")
            },
            // An ordinary write, to show that the network failures here are ones that queue.
            Route("POST", "/api/hubs/:hubId/notes") { json("{}").lostIf("POST") },
        )
        server = MountedServer(routes)
    }

    @After
    fun tearDown() {
        gate?.release?.countDown()
        // Nothing may still be running when Main goes away, or it fails a later test.
        runBlocking { viewModels.forEach { it.viewModelScope.coroutineContext.job.cancelAndJoin() } }
        Dispatchers.resetMain()
        server.shutdown()
    }

    private val viewModels = mutableListOf<AdminViewModel>()

    private fun viewModel() = AdminViewModel(
        server.apiService, SavedStateHandle(), mockk(relaxed = true), NO_INVITES, mockk(relaxed = true), mockk(), server.activeHubState,
    ).also { viewModels += it }

    /** Answers the held request and waits for the coroutine that sent it, which the hub change cancelled. */
    private suspend fun AdminViewModel.answerStale(held: Gate) {
        val stale = viewModelScope.coroutineContext.job.children.filter { it.isCancelled }.toList()
        assertTrue("the first hub's request is still out", stale.isNotEmpty())
        held.release.countDown()
        stale.joinAll()
    }

    private fun AdminViewModel.days(): Map<String, String> =
        uiState.value.retentionCategories.associate { it.category.value to it.daysText }

    private fun sentTo(hubId: String): List<Pair<String, Int>> {
        val body = Json.parseToJsonElement(routes.bodiesSentTo("PATCH /api/hubs/$hubId/retention").single()).jsonObject
        assertEquals("`settings` is the only key updateRetentionBodySchema reads: $body", setOf("settings"), body.keys)
        return body.getValue("settings").jsonArray.map {
            it.jsonObject.getValue("category").jsonPrimitive.content to
                it.jsonObject.getValue("retentionDays").jsonPrimitive.content.toInt()
        }
    }

    private fun AdminViewModel.type(category: String, text: String) =
        updateRetentionDays(uiState.value.retentionCategories.first { it.category.value == category }.category, text)

    @Test
    fun `load shows every category a hub admin can set, from the hub path`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.loadRetentionSettings()
        advanceUntilIdle()

        assertTrue("expected GET /api/hubs/hub-a/retention, saw ${routes.seen()}", "GET /api/hubs/hub-a/retention" in routes.seen())
        assertTrue("the hub-less path is a 400: ${routes.seen()}", "GET /api/retention" !in routes.seen())
        assertNull(vm.uiState.value.retentionError)
        assertEquals(
            (hubs.getValue("hub-a") - OPERATOR_ONLY).mapValues { it.value.toString() },
            vm.days(),
        )
        assertFalse("nothing is changed yet", vm.uiState.value.canSaveRetention)
    }

    @Test
    fun `save sends only the changed categories, so another admin's change survives`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()
        // Another admin shortens the bans window after this screen loaded.
        hubs.getValue("hub-a")["bans"] = 60

        vm.type("notes", "120")
        assertTrue(vm.uiState.value.canSaveRetention)
        vm.saveRetentionSettings()
        advanceUntilIdle()

        assertEquals(listOf("notes" to 120), sentTo("hub-a"))
        assertNull(vm.uiState.value.retentionError)
        assertEquals(120, hubs.getValue("hub-a")["notes"])
        assertEquals(60, hubs.getValue("hub-a")["bans"])
        assertEquals("the screen shows what the hub now holds", "60", vm.days()["bans"])
        assertFalse(vm.uiState.value.canSaveRetention)
    }

    @Test
    fun `an empty or non-numeric field blocks the save instead of sending the old value`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()

        for (text in listOf("", "9o", "1.5")) {
            vm.type("notes", "120")
            vm.type("bans", text)
            assertFalse("'$text' is not a number of days", vm.uiState.value.canSaveRetention)
            vm.saveRetentionSettings()
            advanceUntilIdle()
            assertEquals("'$text' stays on screen", text, vm.days()["bans"])
        }

        assertTrue(routes.bodiesSentTo("PATCH /api/hubs/hub-a/retention").isEmpty())
    }

    @Test
    fun `browsing another hub drops the first hub's rows and reads the second's`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.selectAdminSection("retention")
        advanceUntilIdle()
        vm.type("notes", "30")

        server.hubFlow.value = "hub-b"
        advanceUntilIdle()

        assertTrue("expected GET /api/hubs/hub-b/retention, saw ${routes.seen()}", "GET /api/hubs/hub-b/retention" in routes.seen())
        assertEquals("45", vm.days()["notes"])
        assertFalse("hub A's unsaved edit is gone", vm.uiState.value.canSaveRetention)
    }

    @Test
    fun `rows are never saved to a hub they were not read from`() = runTest {
        // Queued rather than immediate: the hub can move before the screen's collector runs.
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val vm = viewModel()
        // The collector's first delivery resets the screen; let it happen before loading.
        advanceUntilIdle()
        vm.loadRetentionSettings()
        advanceUntilIdle()
        vm.type("notes", "30")

        server.hubFlow.value = "hub-b"
        vm.saveRetentionSettings()

        assertFalse("no save may start for hub A's rows", vm.uiState.value.isSavingRetention)
        advanceUntilIdle()
        assertTrue(routes.seen().none { it.startsWith("PATCH") })
        // Only this test's scheduler can finish what it queued.
        vm.viewModelScope.cancel()
        advanceUntilIdle()
    }

    @Test
    fun `a load still in flight for the first hub does not land on the second`() = runTest(UnconfinedTestDispatcher()) {
        server.apiService.ioDispatcher = Dispatchers.IO
        val held = Gate("GET").also { gate = it }
        val vm = viewModel()
        vm.selectAdminSection("retention")
        held.awaitArrival()
        assertFalse("nothing can be saved while loading", vm.uiState.value.canSaveRetention)

        server.hubFlow.value = "hub-b"
        vm.uiState.first { it.retentionCategories.isNotEmpty() }
        vm.answerStale(held)

        assertEquals("45", vm.days()["notes"])
        assertEquals("hub-b", vm.uiState.value.retentionHubId)
    }

    @Test
    fun `a save still in flight for the first hub does not land on the second`() = runTest(UnconfinedTestDispatcher()) {
        server.apiService.ioDispatcher = Dispatchers.IO
        val vm = viewModel()
        vm.selectAdminSection("retention")
        vm.uiState.first { it.retentionCategories.isNotEmpty() }
        vm.type("notes", "30")
        val held = Gate("PATCH").also { gate = it }
        vm.saveRetentionSettings()
        held.awaitArrival()

        server.hubFlow.value = "hub-b"
        vm.uiState.first { it.retentionHubId == "hub-b" }
        vm.answerStale(held)

        assertEquals("45", vm.days()["notes"])
        assertFalse(vm.uiState.value.isSavingRetention)
        assertEquals("hub B was not written", 45, hubs.getValue("hub-b")["notes"])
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
        assertTrue(vm.uiState.value.retentionCategories.isEmpty())
    }

    @Test
    fun `a rejected save is an error and keeps what was typed`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()

        vm.type("audit_log", "365")
        vm.saveRetentionSettings()
        advanceUntilIdle()

        assertTrue(vm.uiState.value.retentionError?.isNotBlank() == true)
        assertFalse(vm.uiState.value.isSavingRetention)
        assertEquals("365", vm.days()["audit_log"])
        assertEquals(730, hubs.getValue("hub-a")["audit_log"])
    }

    @Test
    fun `a save whose answer is lost is not queued, and the screen reads what the hub holds`() = runTest(UnconfinedTestDispatcher()) {
        val queue = offlineQueue()
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()
        lost += "PATCH"

        vm.type("notes", "30")
        vm.saveRetentionSettings()
        advanceUntilIdle()

        // A queued copy would be replayed over whatever is saved next, and the purge would follow it.
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
        assertTrue("the failure reaches the screen", vm.uiState.value.retentionError?.isNotBlank() == true)
        assertFalse(vm.uiState.value.isSavingRetention)
        assertEquals("the write did arrive", 30, hubs.getValue("hub-a")["notes"])
        assertEquals("30", vm.days()["notes"])
        vm.type("notes", "730")
        assertTrue("the old window can be put back", vm.uiState.value.canSaveRetention)

        lost += "POST"
        runCatching { server.apiService.requestNoContent("POST", "/api/hubs/hub-a/notes") }
        assertEquals(listOf("/api/hubs/hub-a/notes"), queue.getQueue().map { it.path })
    }

    @Test
    fun `a save that fails with a server error reads what the hub holds`() = runTest(UnconfinedTestDispatcher()) {
        // A gateway can time out after the app behind it committed the write.
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/retention") { call -> storedResponse(call.params.getValue("hubId")) },
            Route("PATCH", "/api/hubs/:hubId/retention") { call ->
                patch(call)
                json("""{"error":"Gateway Timeout"}""", 504)
            },
        )
        server.shutdown()
        server = MountedServer(routes)
        val queue = offlineQueue()
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()

        vm.type("notes", "30")
        vm.saveRetentionSettings()
        advanceUntilIdle()

        assertTrue(vm.uiState.value.retentionError?.isNotBlank() == true)
        assertEquals("30", vm.days()["notes"])
        assertFalse("30 is what the hub holds", vm.uiState.value.canSaveRetention)
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `when the hub cannot be read after a failed save, no rows are left to save`() = runTest(UnconfinedTestDispatcher()) {
        val queue = offlineQueue()
        val vm = viewModel()
        vm.loadRetentionSettings()
        advanceUntilIdle()
        lost += listOf("PATCH", "GET")

        vm.type("notes", "30")
        vm.saveRetentionSettings()
        advanceUntilIdle()

        assertTrue(vm.uiState.value.retentionCategories.isEmpty())
        assertTrue(vm.uiState.value.retentionError?.isNotBlank() == true)
        assertFalse(vm.uiState.value.isSavingRetention)
        assertFalse(vm.uiState.value.canSaveRetention)
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    /**
     * Runs [test] with a queued Main, as on a device. An unconfined one checks for cancellation as
     * it resumes; a queued one hands a cancelled coroutine the exception its request ended in.
     */
    private fun runWithQueuedMain(test: suspend TestScope.(AdminViewModel) -> Unit) = runTest {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        server.apiService.ioDispatcher = Dispatchers.IO
        val vm = viewModel()
        try {
            // The hub collector's first delivery resets the screen; let it happen first.
            advanceUntilIdle()
            test(vm)
        } finally {
            gate?.release?.countDown()
            // Only this test's scheduler can finish what it queued.
            vm.viewModelScope.coroutineContext.job.cancelAndJoin()
        }
    }

    @Test
    fun `a load that fails after the hub changed shows nothing on the next hub`() = runWithQueuedMain { vm ->
        val held = Gate("GET").also { gate = it }
        vm.selectAdminSection("retention")
        advanceUntilIdle()
        held.awaitArrival()

        server.hubFlow.value = "hub-b"
        vm.uiState.first { it.retentionCategories.isNotEmpty() }
        lost += "GET"
        vm.answerStale(held)

        assertNull(vm.uiState.value.retentionError)
        assertEquals("45", vm.days()["notes"])
    }

    @Test
    fun `a save refused after the hub changed shows no refusal on the next hub`() = runWithQueuedMain { vm ->
        vm.selectAdminSection("retention")
        vm.uiState.first { it.retentionCategories.isNotEmpty() }
        // Below the audit log's floor, so the server refuses it.
        vm.type("audit_log", "365")
        val held = Gate("PATCH").also { gate = it }
        vm.saveRetentionSettings()
        advanceUntilIdle()
        held.awaitArrival()

        server.hubFlow.value = "hub-b"
        vm.uiState.first { it.retentionHubId == "hub-b" }
        vm.answerStale(held)

        assertNull(vm.uiState.value.retentionError)
        assertEquals("45", vm.days()["notes"])
    }

    @Test
    fun `the read after a failed save does not land on the next hub`() = runWithQueuedMain { vm ->
        vm.selectAdminSection("retention")
        vm.uiState.first { it.retentionCategories.isNotEmpty() }
        vm.type("notes", "30")
        lost += "PATCH"
        val held = Gate("GET").also { gate = it }
        vm.saveRetentionSettings()
        advanceUntilIdle()
        held.awaitArrival()

        server.hubFlow.value = "hub-b"
        vm.uiState.first { it.retentionHubId == "hub-b" && it.retentionCategories.isNotEmpty() }
        lost += "GET"
        vm.answerStale(held)

        assertNull(vm.uiState.value.retentionError)
        assertEquals("45", vm.days()["notes"])
    }

    @Test
    fun `fields cannot be edited while a save is out, so its answer replaces nothing typed`() = runTest(UnconfinedTestDispatcher()) {
        server.apiService.ioDispatcher = Dispatchers.IO
        val vm = viewModel()
        vm.selectAdminSection("retention")
        vm.uiState.first { it.retentionCategories.isNotEmpty() }
        assertTrue(vm.uiState.value.canEditRetention)
        vm.type("notes", "30")
        val held = Gate("PATCH").also { gate = it }
        vm.saveRetentionSettings()
        held.awaitArrival()

        assertFalse(vm.uiState.value.canEditRetention)
        vm.type("bans", "60")
        assertEquals("365", vm.days()["bans"])

        held.release.countDown()
        vm.uiState.first { !it.isSavingRetention }
        assertTrue(vm.uiState.value.canEditRetention)
        assertEquals("30", vm.days()["notes"])
    }

    private companion object {
        const val HANG_SECONDS = 30L
        val OPERATOR_ONLY = setOf("security", "devices")

        fun seeded() = linkedMapOf(
            "call_records" to 365,
            "notes" to 730,
            "messages" to 180,
            "audit_log" to 730,
            "records" to 730,
            "identities" to 180,
            "bans" to 365,
            "broadcasts" to 30,
            "security" to 90,
            "devices" to 90,
            "scheduling" to 365,
        )
    }
}

private val NO_INVITES = InviteSigner { _, _ -> error("retention does not sign invites") }
