package org.llamenos.hotline.ui.admin

import androidx.lifecycle.SavedStateHandle
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.api.SessionState
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.MemberBundlesWriter
import org.llamenos.hotline.screenshots.ScreenshotTestApp
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Deleting a volunteer also signs them off the hub's chain, which is where a
 * removal re-keys (#2961): an account erased but left on the chain stays a
 * listed reader and nothing is ever due a rotation.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = ScreenshotTestApp::class)
class AdminViewModelRemovalTest {

    private val member = "b".repeat(64)

    /** What happened, in order: server requests and chain writes. */
    private val events = mutableListOf<String>()
    private var deleteStatus = 200
    private var pendingAfter = 0
    private var chainFails = false
    private lateinit var server: MountedServer

    private val writer = MemberBundlesWriter { hubId, user, bundleIds ->
        events += "chain $hubId ${user.take(1)} $bundleIds"
        if (chainFails) error("chain unavailable")
        pendingAfter
    }

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MountedServer(
            MountedRoutes(
                // The hub's mount: the unscoped one is refused to a hub admin (#4311).
                Route("DELETE", "/api/hubs/:hubId/users/:id") {
                    events += "delete"
                    json("""{"ok":true}""").setResponseCode(deleteStatus)
                },
                Route("GET", "/api/hubs/:hubId/identity/members") { json("""{"members":[]}""") },
            ),
        )
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun viewModel() = AdminViewModel(server.apiService, SavedStateHandle(), CryptoService(), mockk(), mockk<SessionState>(relaxed = true), writer, server.activeHubState)

    @Test
    fun `deleting a volunteer takes every bundle from them on the active hub's chain`() {
        val vm = viewModel()
        vm.deleteVolunteer(member)
        // The account first, while they are still a member of the hub.
        assertEquals(listOf("delete", "chain hub-a b []"), events)
        assertEquals(0, vm.uiState.value.rotationPendingGroups)
    }

    @Test
    fun `groups the removal could not re-key are shown as rotation pending`() {
        pendingAfter = 2
        val vm = viewModel()
        vm.deleteVolunteer(member)
        assertEquals(2, vm.uiState.value.rotationPendingGroups)
    }

    @Test
    fun `a refused account deletion signs nothing`() {
        deleteStatus = 403
        val vm = viewModel()
        vm.deleteVolunteer(member)
        assertEquals(listOf("delete"), events)
        assertNotNull(vm.uiState.value.volunteersError)
    }

    @Test
    fun `a chain write that fails is reported`() {
        chainFails = true
        val vm = viewModel()
        vm.deleteVolunteer(member)
        assertNotNull(vm.uiState.value.volunteersError)
    }
}
