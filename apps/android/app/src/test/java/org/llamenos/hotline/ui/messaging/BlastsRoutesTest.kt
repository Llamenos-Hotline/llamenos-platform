package org.llamenos.hotline.ui.messaging

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.SocketPolicy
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
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.R
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.api.RetryInterceptor
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.signedInAs
import org.llamenos.protocol.BlastStatus
import java.time.Instant

/**
 * The Blasts screen (#1997, #1149), against a real [org.llamenos.hotline.api.ApiService] and
 * a fake server that answers **only** what `apps/worker/routes/blasts.ts` mounts under
 * `/api/hubs/:hubId/blasts` and 404s everything else.
 *
 * What was wrong: the screen called `GET`/`POST /api/admin/blasts`, which is not mounted,
 * and posted `{ message, recipientIds, scheduled }` — a blast to hub members. The server's
 * blasts go to opted-in subscribers and take `createBlastBodySchema`
 * (`{ name, content: { body }, channels }`), then are sent with `POST /:id/send`. The list
 * decoded `message` and `recipientCount`, neither of which the server sends.
 *
 * The fake is stateful, so each test asserts what the user sees after the round trip — the
 * created blast is listed with the status the server gave it — not merely that a request
 * was made.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class BlastsRoutesTest {

    private lateinit var server: MountedServer
    private lateinit var routes: MountedRoutes

    /** What the fake server holds, shaped exactly as `blastResponseSchema`. */
    private val stored = mutableListOf<JsonObject>()

    /** Do what is asked on a path ending so, then drop the connection instead of answering. */
    private var losesAnswerTo: String? = null

    private fun answer(call: MountedRoutes.Call, response: MockResponse): MockResponse =
        if (losesAnswerTo?.let { call.request.path.orEmpty().endsWith(it) } == true) {
            MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
        } else {
            response
        }

    private fun blastRow(id: String, name: String, body: JsonObject, channels: String, status: String): JsonObject =
        Json.parseToJsonElement(
            """{"id":"$id","name":"$name","content":$body,"status":"$status","targetChannels":$channels,""" +
                """"createdAt":"2026-10-22T10:00:00.000Z","updatedAt":"2026-10-22T10:00:00.000Z"}""",
        ).jsonObject

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        routes = MountedRoutes(
            Route("GET", "/api/hubs/:hubId/blasts") {
                json("""{"blasts":${stored.joinToString(",", "[", "]")},"total":${stored.size},"page":1,"limit":20}""")
            },
            Route("POST", "/api/hubs/:hubId/blasts") { call ->
                val req = Json.parseToJsonElement(call.body).jsonObject
                val row = blastRow(
                    id = "blast-${stored.size + 1}",
                    name = req.getValue("name").jsonPrimitive.content,
                    body = req.getValue("content").jsonObject,
                    channels = req.getValue("channels").toString(),
                    // The create route schedules the draft when the body carries `scheduledAt`.
                    status = if (req["scheduledAt"] != null) "scheduled" else "draft",
                ).let { row ->
                    val at = req["scheduledAt"] ?: return@let row
                    JsonObject(row + ("scheduledAt" to at))
                }
                stored += row
                answer(call, json("""{"blast":$row}""", code = 201))
            },
            Route("POST", "/api/hubs/:hubId/blasts/:id/send") { call ->
                val index = stored.indexOfFirst { it.getValue("id").jsonPrimitive.content == call.params.getValue("id") }
                if (index < 0) return@Route json("""{"error":"Blast not found"}""", code = 404)
                val sent = JsonObject(stored[index] + ("status" to Json.parseToJsonElement("\"sending\"")))
                stored[index] = sent
                answer(call, json("""{"blast":$sent}"""))
            },
        )
        server = MountedServer(routes)
        // The app's own retry rules: the server drops a pooled connection below, which is when
        // OkHttp would send a write a second time by itself.
        server.apiService.client = OkHttpClient.Builder().addInterceptor(RetryInterceptor()).build()
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun newViewModel() = BlastsViewModel(server.apiService, server.activeHubState)

    @Test
    fun `the list loads from the hub-scoped blasts route and reads the server's shape`() = runTest {
        stored += blastRow(
            id = "blast-multi",
            name = "Multi-language",
            body = Json.parseToJsonElement("""{"es":{"body":"Hola"},"en":{"body":"Hello"}}""").jsonObject,
            channels = """["sms"]""",
            status = "sent",
        )

        val vm = newViewModel()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertNull(state.error)
        val blast = state.blasts.single()
        assertEquals("Multi-language", blast.name)
        assertEquals("Hola", blast.messagePreview)
        assertEquals(BlastStatus.Sent, blast.status)
        assertTrue(routes.seen().contains("GET /api/hubs/hub-a/blasts"))
    }

    @Test
    fun `send now creates the blast with the create schema and then sends it`() = runTest {
        val vm = newViewModel()
        advanceUntilIdle()

        vm.createBlast("Shift update", "Evening shift starts at 6", listOf("sms", "signal"), sendNow = true)
        advanceUntilIdle()

        val created = Json.parseToJsonElement(routes.bodiesSentTo("POST /api/hubs/hub-a/blasts").single()).jsonObject
        assertEquals("Shift update", created.getValue("name").jsonPrimitive.content)
        assertEquals("Evening shift starts at 6", created.getValue("content").jsonObject.getValue("body").jsonPrimitive.content)
        assertEquals(listOf("sms", "signal"), created.getValue("channels").jsonArray.map { it.jsonPrimitive.content })
        assertTrue(routes.seen().contains("POST /api/hubs/hub-a/blasts/blast-1/send"))

        val state = vm.uiState.value
        assertNull(state.error)
        val listed = state.blasts.single()
        assertEquals("Shift update", listed.name)
        assertEquals("Evening shift starts at 6", listed.messagePreview)
        assertEquals(BlastStatus.Sending, listed.status)
    }

    @Test
    fun `save draft stores a draft and a draft can be sent later from the list`() = runTest {
        val vm = newViewModel()
        advanceUntilIdle()

        vm.createBlast("Draft", "Not yet", listOf("whatsapp"), sendNow = false)
        advanceUntilIdle()

        assertTrue(routes.seen().none { it.endsWith("/send") })
        assertEquals(BlastStatus.Draft, vm.uiState.value.blasts.single().status)

        vm.sendBlast("blast-1")
        advanceUntilIdle()

        assertEquals(BlastStatus.Sending, vm.uiState.value.blasts.single().status)
    }

    @Test
    fun `scheduling sends the time with the create body and lists the blast as scheduled`() = runTest {
        val vm = newViewModel()
        advanceUntilIdle()
        val at = Instant.parse("2031-03-04T15:00:00Z")

        vm.createBlast("Later", "See you then", listOf("sms"), sendNow = false, scheduledAt = at)
        advanceUntilIdle()

        val created = Json.parseToJsonElement(routes.bodiesSentTo("POST /api/hubs/hub-a/blasts").single()).jsonObject
        assertEquals("2031-03-04T15:00:00Z", created.getValue("scheduledAt").jsonPrimitive.content)
        assertTrue(routes.seen().none { it.endsWith("/send") })

        val state = vm.uiState.value
        assertNull(state.error)
        val listed = state.blasts.single()
        assertEquals(BlastStatus.Scheduled, listed.status)
        assertEquals("2031-03-04T15:00:00Z", listed.scheduledAt)
    }

    @Test
    fun `a blast sent now carries no scheduledAt`() = runTest {
        val vm = newViewModel()
        advanceUntilIdle()

        vm.createBlast("Now", "Right away", listOf("sms"), sendNow = true)
        advanceUntilIdle()

        val created = Json.parseToJsonElement(routes.bodiesSentTo("POST /api/hubs/hub-a/blasts").single()).jsonObject
        assertNull(created["scheduledAt"])
    }

    @Test
    fun `a failed send surfaces the error instead of an empty screen`() = runTest {
        val vm = newViewModel()
        advanceUntilIdle()

        vm.sendBlast("does-not-exist")
        advanceUntilIdle()

        assertNotNull(vm.uiState.value.error)
    }

    /** The queue a write the network drops would go to, were it one that may be replayed. */
    private fun withOfflineQueue(): OfflineQueue {
        val monitor = mockk<NetworkMonitor> { every { isOnline } returns MutableStateFlow(false) }
        return OfflineQueue(InMemoryKeyValueStore(), monitor, signedInAs("identity-a"))
            .also { server.apiService.offlineQueue = it }
    }

    @Test
    fun `a send whose answer is lost is not queued, and is said to be unknown`() = runTest {
        val queue = withOfflineQueue()
        val vm = newViewModel()
        advanceUntilIdle()
        losesAnswerTo = "/send"

        vm.createBlast("Now", "Right away", listOf("sms"), sendNow = true)
        advanceUntilIdle()

        assertEquals(0, queue.pendingCount.value)
        assertEquals(R.string.blast_outcome_unknown, vm.uiState.value.errorRes)
        assertEquals("the list was read again", BlastStatus.Sending, vm.uiState.value.blasts.single().status)
        assertEquals(1, routes.seen().count { it.endsWith("/send") })
    }

    @Test
    fun `a scheduled create whose answer is lost is not queued, and is said to be unknown`() = runTest {
        val queue = withOfflineQueue()
        val vm = newViewModel()
        advanceUntilIdle()
        vm.showCreateDialog()
        losesAnswerTo = "/blasts"

        vm.createBlast("Later", "See you then", listOf("sms"), sendNow = false, scheduledAt = Instant.parse("2031-03-04T15:00:00Z"))
        advanceUntilIdle()

        assertEquals(0, queue.pendingCount.value)
        assertEquals(R.string.blast_outcome_unknown, vm.uiState.value.errorRes)
        assertEquals("the list was read again", BlastStatus.Scheduled, vm.uiState.value.blasts.single().status)
        assertEquals(1, routes.seen().count { it == "POST /api/hubs/hub-a/blasts" })
        assertFalse("the filled-in form would invite a second copy", vm.uiState.value.showCreateDialog)
    }

    @Test
    fun `a create that sends nothing keeps the dialog open when its answer is lost`() = runTest {
        val vm = newViewModel()
        advanceUntilIdle()
        vm.showCreateDialog()
        losesAnswerTo = "/blasts"

        vm.createBlast("Draft", "Not yet", listOf("sms"), sendNow = false)
        advanceUntilIdle()

        assertNotNull(vm.uiState.value.error)
        assertTrue(vm.uiState.value.showCreateDialog)
    }

    @Test
    fun `switching hubs closes the create dialog, so its blast cannot go to the other hub`() = runTest {
        val vm = newViewModel()
        advanceUntilIdle()
        vm.showCreateDialog()
        assertTrue(vm.uiState.value.showCreateDialog)

        server.hubFlow.value = "hub-b"
        advanceUntilIdle()

        assertFalse(vm.uiState.value.showCreateDialog)
    }
}
