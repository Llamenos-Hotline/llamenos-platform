package org.llamenos.hotline.ui.admin

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.model.ChannelAssignmentStatus
import org.llamenos.hotline.model.MessagingChannel

/**
 * The instance administrator's channel assignments screen (#3954): what it lists, what it sends
 * to give a channel or a number to a hub, and that a release is a request with no hub id. The
 * server here is a mirror of `PUT /api/provider-setup/{channel,number}-assignments`, which
 * answer with the list after the change.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChannelAssignmentsViewModelTest {

    private lateinit var server: MountedServer

    // The server's current state, changed by the PUT handlers the way the real route changes it.
    private var telegramHub: String? = null
    private var number: String? = "+15551234567"
    private var numberHub: String? = "hub-a"
    private var refusal: Int? = null

    private fun hubJson(id: String) =
        """{"id":"$id","name":"Hub $id","slug":"$id","status":"active","timezone":"UTC","createdBy":"p","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"}"""

    private fun listing(): String {
        val telegram = if (telegramHub == "hub-c") {
            """{"channel":"telegram","identity":"@desk_bot","hubId":"hub-c","status":"archived-hub"}"""
        } else if (telegramHub != null) {
            """{"channel":"telegram","identity":"@desk_bot","hubId":"$telegramHub","status":"assigned"}"""
        } else {
            """{"channel":"telegram","identity":"@desk_bot","hubId":null,"status":"unassigned"}"""
        }
        val numbers = if (number != null && numberHub != null) {
            val status = if (numberHub == "hub-c") "archived-hub" else "assigned"
            """[{"number":"$number","hubId":"$numberHub","source":"declared","status":"$status"}]"""
        } else {
            "[]"
        }
        return """{"channels":[$telegram,{"channel":"signal","identity":"+15557654321","hubId":null,"status":"only-hub"}],"numbers":$numbers,"activeHubIds":["hub-a","hub-b"]}"""
    }

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MountedServer(
            MountedRoutes(
                MountedRoutes.Route("GET", "/api/provider-setup/channel-assignments") { _ -> json(listing()) },
                MountedRoutes.Route("GET", "/api/hubs") { _ ->
                    // hub-c is archived: it is not in activeHubIds, so it is not a hub a channel can be given to.
                    json("""{"hubs":[${hubJson("hub-a")},${hubJson("hub-b")},${hubJson("hub-c").replace("active", "archived")}]}""")
                },
                MountedRoutes.Route("PUT", "/api/provider-setup/channel-assignments") { call ->
                    refusal?.let { return@Route json("""{"error":"That hub is not active"}""", it) }
                    val body = Json.parseToJsonElement(call.body).jsonObject
                    assertEquals("telegram", body["channel"]?.jsonPrimitive?.content)
                    telegramHub = body["hubId"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.content
                    json(listing())
                },
                MountedRoutes.Route("PUT", "/api/provider-setup/number-assignments") { call ->
                    val body = Json.parseToJsonElement(call.body).jsonObject
                    number = body["number"]?.jsonPrimitive?.content
                    numberHub = body["hubId"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.content
                    json(listing())
                },
            ),
            activeHub = "hub-a",
        )
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel() = ChannelAssignmentsViewModel(server.apiService)

    @Test
    fun `it lists each channel with its status and the active hubs only`() = runTest(UnconfinedTestDispatcher()) {
        val state = viewModel().uiState.value

        assertEquals(listOf(MessagingChannel.Telegram, MessagingChannel.Signal), state.channels.map { it.channel })
        assertEquals(listOf(ChannelAssignmentStatus.Unassigned, ChannelAssignmentStatus.OnlyHub), state.channels.map { it.status })
        assertEquals("a channel no hub holds is called out", listOf(MessagingChannel.Telegram), state.refusedChannels.map { it.channel })
        assertEquals(listOf("hub-a", "hub-b"), state.hubs.map { it.id })
        assertEquals(listOf("+15551234567"), state.numbers.map { it.number })
        assertNull(state.error)
        // The paths are the instance's, not the active hub's.
        assertTrue(server.routes.seen().all { it.endsWith("/api/provider-setup/channel-assignments") || it == "GET /api/hubs" })
    }

    // #3954: a channel its hub has switched off is refused (403); a number only its hub's own
    // provider account reaches is not refused but does not route the deployment's deliveries.
    // Both are called out; only the first is a refusal.
    @Test
    fun `a switched-off channel is refused and a hub-account number is called out without being refused`() {
        assertTrue(ChannelAssignmentStatus.SwitchedOff.refused)
        assertTrue(ChannelAssignmentStatus.SwitchedOff.warned)
        assertFalse(ChannelAssignmentStatus.HubAccount.refused)
        assertTrue(ChannelAssignmentStatus.HubAccount.warned)
        assertFalse(ChannelAssignmentStatus.Assigned.warned)
        assertFalse(ChannelAssignmentStatus.OnlyHub.warned)
    }

    // #3954: an archived hub keeps what it held, and its deliveries are refused until an
    // active hub is given it. The screen has to name the hub and call it refused.
    @Test
    fun `a channel and a number an archived hub holds are refused and name that hub`() = runTest(UnconfinedTestDispatcher()) {
        telegramHub = "hub-c"
        numberHub = "hub-c"
        val state = viewModel().uiState.value

        assertEquals(ChannelAssignmentStatus.ArchivedHub, state.channels.first { it.channel == MessagingChannel.Telegram }.status)
        assertEquals(listOf(MessagingChannel.Telegram), state.refusedChannels.map { it.channel })
        assertEquals(ChannelAssignmentStatus.ArchivedHub, state.numbers.single().status)
        assertTrue(state.numbers.single().status.refused)
        assertEquals("the archived hub is named, though it cannot be chosen", "Hub hub-c", state.hubName("hub-c"))
        assertEquals(listOf("hub-a", "hub-b"), state.hubs.map { it.id })
    }

    @Test
    fun `giving a channel to a hub sends that hub and shows the list the server answers with`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.assign(MessagingChannel.Telegram, "hub-b")

        val state = vm.uiState.value
        val body = Json.parseToJsonElement(server.routes.bodiesSentTo("PUT /api/provider-setup/channel-assignments").single()).jsonObject
        assertEquals("hub-b", body["hubId"]?.jsonPrimitive?.content)
        assertEquals(ChannelAssignmentStatus.Assigned, state.channels.first { it.channel == MessagingChannel.Telegram }.status)
        assertEquals("Hub hub-b", state.hubName("hub-b"))
        assertTrue(state.refusedChannels.isEmpty())
        assertFalse(state.isSaving)
    }

    @Test
    fun `releasing a channel sends no hub id and it is unassigned again`() = runTest(UnconfinedTestDispatcher()) {
        telegramHub = "hub-b"
        val vm = viewModel()

        vm.assign(MessagingChannel.Telegram, null)

        val body = Json.parseToJsonElement(server.routes.bodiesSentTo("PUT /api/provider-setup/channel-assignments").single()).jsonObject
        assertTrue("a release omits the hub; the server reads omitted and null alike", body["hubId"] == null || body["hubId"] is JsonNull)
        assertEquals(listOf(MessagingChannel.Telegram), vm.uiState.value.refusedChannels.map { it.channel })
    }

    @Test
    fun `a refused assignment keeps the list as it was and says why`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        refusal = 409

        vm.assign(MessagingChannel.Telegram, "hub-c")

        val state = vm.uiState.value
        assertNotNull(state.error)
        assertTrue(state.error!!.contains("not active"))
        assertEquals(ChannelAssignmentStatus.Unassigned, state.channels.first { it.channel == MessagingChannel.Telegram }.status)
        assertFalse(state.isSaving)
    }

    @Test
    fun `a number is given to the chosen hub and the form empties once it is accepted`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        assertFalse("no hub chosen yet", vm.uiState.value.canGiveNewNumber)

        vm.updateNewNumber(" +15559990000 ")
        vm.updateNewNumberHub("hub-b")
        assertTrue(vm.uiState.value.canGiveNewNumber)
        vm.giveNewNumber()

        val body = Json.parseToJsonElement(server.routes.bodiesSentTo("PUT /api/provider-setup/number-assignments").single()).jsonObject
        assertEquals("+15559990000", body["number"]?.jsonPrimitive?.content)
        assertEquals("hub-b", body["hubId"]?.jsonPrimitive?.content)
        assertEquals("", vm.uiState.value.newNumber)
    }

    @Test
    fun `moving a held number to another hub and releasing it`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.assign("+15551234567", "hub-b")
        assertEquals("hub-b", vm.uiState.value.numbers.single().hubID)

        vm.assign("+15551234567", null)
        assertTrue(vm.uiState.value.numbers.isEmpty())
    }
}
