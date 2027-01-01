package org.llamenos.hotline.ui.admin

import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.hub.HubMembership

/**
 * What the shift detail screen can say about a shift (#3324): loaded, not there, or not read.
 * A load that failed used to be shown as "Shift not found".
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ShiftDetailViewModelTest {

    private val member = "ab".repeat(32)
    private var shiftsStatus = 200
    private var directoryStatus = 200
    private val patches = CopyOnWriteArrayList<String>()
    private lateinit var server: MountedServer

    private val shift =
        """{"id":"shift-1","encryptedName":"Night","startTime":"09:00","endTime":"17:00","days":[1],"userPubkeys":["$member"],"createdAt":"2026-01-01T00:00:00Z"}"""

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MountedServer(
            MountedRoutes(
                MountedRoutes.Route("GET", "/api/hubs/hub-a/shifts") { _ -> json("""{"shifts":[$shift]}""", shiftsStatus) },
                MountedRoutes.Route("PATCH", "/api/hubs/hub-a/shifts/shift-1") { request ->
                    patches.add(request.body)
                    json(shift)
                },
                MountedRoutes.Route("GET", "/api/hubs/hub-a/identity/members") { _ ->
                    json(
                        """{"members":[{"id":"u1","pubkey":"$member","displayName":"Rosa","role":"volunteer","status":"active","createdAt":"2026-01-01T00:00:00Z"}]}""",
                        directoryStatus,
                    )
                },
            ),
        )
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel() = ShiftDetailViewModel(server.apiService, server.activeHubState)

    private suspend fun ShiftDetailViewModel.settled(): ShiftDetailUiState = uiState.first { !it.isLoading }

    @Test
    fun `a failed shift load is an error state, not not-found`() = runTest(UnconfinedTestDispatcher()) {
        shiftsStatus = 500
        val vm = viewModel()

        vm.loadShift("shift-1")

        val state = vm.settled()
        assertNull(state.shift)
        assertNotNull("the screen must say the load failed", state.error)
    }

    @Test
    fun `a shift id that is not in the loaded list is not-found`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()

        vm.loadShift("gone")

        val state = vm.settled()
        assertNull(state.shift)
        assertNull(state.error)
    }

    @Test
    fun `a member directory failure does not hide a loaded shift`() = runTest(UnconfinedTestDispatcher()) {
        directoryStatus = 500
        val vm = viewModel()

        vm.loadShift("shift-1")

        val state = vm.uiState.first { !it.isLoading && it.error != null }
        assertEquals("shift-1", state.shift?.id)
        assertEquals("the roster the server holds is kept", setOf(member), state.assignedPubkeys)
    }

    @Test
    fun `the detail reloads when the hub resolves`() = runTest(UnconfinedTestDispatcher()) {
        server.hubFlow.value = null
        server.membershipFlow.value = HubMembership.Unknown
        val vm = viewModel()
        vm.loadShift("shift-1")
        assertTrue("nothing is known yet", vm.uiState.value.isLoading)
        assertNull(vm.uiState.value.error)

        server.hubFlow.value = "hub-a"

        assertEquals("shift-1", vm.uiState.first { it.shift != null }.shift?.id)
    }

    @Test
    fun `saving the roster sends who joined and who left, never the whole list`() = runTest(UnconfinedTestDispatcher()) {
        val joiner = "cd".repeat(32)
        val vm = viewModel()
        vm.loadShift("shift-1")
        vm.settled()

        vm.toggleVolunteer(member)
        vm.toggleVolunteer(joiner)
        vm.saveAssignments()
        vm.uiState.first { it.saveSuccess }

        val body = Json.parseToJsonElement(patches.single()).jsonObject
        assertEquals(setOf("addUserPubkeys", "removeUserPubkeys"), body.keys)
        assertEquals(listOf(joiner), body.getValue("addUserPubkeys").jsonArray.map { it.jsonPrimitive.content })
        assertEquals(listOf(member), body.getValue("removeUserPubkeys").jsonArray.map { it.jsonPrimitive.content })
    }

    @Test
    fun `saving an untouched roster writes nothing`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.loadShift("shift-1")
        vm.settled()

        vm.saveAssignments()
        vm.uiState.first { it.saveSuccess }

        assertTrue(patches.isEmpty())
    }
}
