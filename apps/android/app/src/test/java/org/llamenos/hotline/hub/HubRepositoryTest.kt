package org.llamenos.hotline.hub

import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.model.Hub
import org.llamenos.hotline.model.HubsListResponse
import org.llamenos.protocol.SharedHubDetailResponseStatus
import java.io.IOException

class HubRepositoryTest {

    @get:Rule
    val tmpFolder = TemporaryFolder()

    private val apiService = mockk<ApiService>()
    private val activeHubState = mockk<ActiveHubState>(relaxed = true)

    private val webSocketService = mockk<WebSocketService>(relaxed = true)

    private val repo = HubRepository(apiService, activeHubState, webSocketService)

    /**
     * Real [ActiveHubState] backed by a throwaway Preferences DataStore, so selection
     * tests observe what the production code path actually persists — no mocked state,
     * no test hook writing the active hub ID.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    private fun makeRealActiveHubState(): ActiveHubState {
        val dispatcher = UnconfinedTestDispatcher()
        val scope = TestScope(dispatcher)
        val dataStore = PreferenceDataStoreFactory.create(
            scope = scope,
            produceFile = { tmpFolder.newFile("hub-${System.nanoTime()}.preferences_pb") },
        )
        return ActiveHubState(dataStore, scope)
    }

    private fun makeHub(id: String) = Hub(
        createdAt = "2026-01-01T00:00:00Z",
        createdBy = "admin-pubkey",
        id = id,
        name = "Hub $id",
        slug = id,
        status = SharedHubDetailResponseStatus.Active,
        timezone = "UTC",
        updatedAt = "2026-01-01T00:00:00Z",
    )

    @Test
    fun `switchHub persists the hub ID and fetches no key material`() = runTest {
        coEvery { activeHubState.setActiveHub(any()) } returns Unit

        repo.switchHub("hub-uuid-001")

        // Browsing context only: key material follows each member hub's chain (#2961),
        // whatever hub is on screen, so a switch asks the server for nothing.
        coVerify(exactly = 1) { activeHubState.setActiveHub("hub-uuid-001") }
        coVerify(exactly = 0) { apiService.getHubs() }
    }

    // ── A call notification's hub (#1019): switched to only once membership is confirmed ──

    @Test
    fun `switchToMemberHub switches to a hub the server lists`() = runTest {
        coEvery { apiService.getHubs() } returns HubsListResponse(listOf(makeHub("hub-a"), makeHub("hub-b")))

        assertTrue(repo.switchToMemberHub("hub-b"))

        coVerify(exactly = 1) { activeHubState.setActiveHub("hub-b") }
    }

    @Test
    fun `switchToMemberHub refuses a hub the user is not a member of`() = runTest {
        coEvery { apiService.getHubs() } returns HubsListResponse(listOf(makeHub("hub-a")))

        assertEquals(false, repo.switchToMemberHub("hub-forged"))

        coVerify(exactly = 0) { activeHubState.setActiveHub(any()) }
    }

    @Test
    fun `switchToMemberHub leaves the hub alone when membership cannot be checked`() = runTest {
        coEvery { apiService.getHubs() } throws IOException("offline")

        assertEquals(false, repo.switchToMemberHub("hub-b"))

        coVerify(exactly = 0) { activeHubState.setActiveHub(any()) }
    }

    // ── Relay membership (a hub joined while the app is open must reach the relay socket) ──

    @Test
    fun `syncMemberHubs tells the relay which hubs the user belongs to`() = runTest {
        repo.syncMemberHubs(listOf(makeHub("hub-a"), makeHub("hub-b")))

        coVerify(exactly = 1) { webSocketService.syncMemberHubs(listOf("hub-a", "hub-b")) }
    }

    @Test
    fun `loadInitialHub tells the relay which hubs the user belongs to`() = runTest {
        every { activeHubState.activeHubId } returns kotlinx.coroutines.flow.MutableStateFlow("hub-a")

        repo.loadInitialHub(listOf(makeHub("hub-a"), makeHub("hub-b")))

        coVerify(exactly = 1) { webSocketService.syncMemberHubs(listOf("hub-a", "hub-b")) }
    }

    // ── ensureInitialHub (issue #1340: must fire after login and on session restore) ──

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `ensureInitialHub selects the first hub when none is persisted`() =
        runTest(UnconfinedTestDispatcher()) {
            val state = makeRealActiveHubState()
            val api = mockk<ApiService>()
            coEvery { api.getHubs() } returns
                HubsListResponse(listOf(makeHub("hub-aaa"), makeHub("hub-bbb")))

            HubRepository(api, state, mockk(relaxed = true)).ensureInitialHub()

            assertEquals("hub-aaa", state.activeHubId.value)
            assertEquals(HubMembership.Loaded, state.membership.value)
        }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `ensureInitialHub keeps the persisted hub and never fetches the hub list`() =
        runTest(UnconfinedTestDispatcher()) {
            val state = makeRealActiveHubState()
            // Simulates session restore: the persisted choice is hydrated.
            state.setActiveHub("hub-chosen")
            val api = mockk<ApiService>(relaxed = true)

            HubRepository(api, state, mockk(relaxed = true)).ensureInitialHub()

            assertEquals("hub-chosen", state.activeHubId.value)
            coVerify(exactly = 0) { api.getHubs() }
        }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `ensureInitialHub does nothing when the user belongs to no hubs`() =
        runTest(UnconfinedTestDispatcher()) {
            val state = makeRealActiveHubState()
            val api = mockk<ApiService>()
            coEvery { api.getHubs() } returns HubsListResponse(emptyList())

            HubRepository(api, state, mockk(relaxed = true)).ensureInitialHub()

            assertNull(state.activeHubId.value)
            assertEquals("No hub, and known to be none", HubMembership.Loaded, state.membership.value)
        }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `ensureInitialHub survives a hub list fetch failure`() =
        runTest(UnconfinedTestDispatcher()) {
            val state = makeRealActiveHubState()
            val api = mockk<ApiService>()
            coEvery { api.getHubs() } throws java.io.IOException("offline")

            HubRepository(api, state, mockk(relaxed = true)).ensureInitialHub()

            assertNull(state.activeHubId.value)
            val membership = state.membership.value
            assertTrue("No hub, and NOT known to be none (#2565)", membership is HubMembership.Failed)
            assertEquals("offline", (membership as HubMembership.Failed).cause.message)
        }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `a hub list load the session cancelled failed nothing`() =
        runTest(UnconfinedTestDispatcher()) {
            val state = makeRealActiveHubState()
            val api = mockk<ApiService>()
            coEvery { api.getHubs() } throws kotlinx.coroutines.CancellationException("session ended")

            try {
                HubRepository(api, state, mockk(relaxed = true)).selectInitialHub()
            } catch (_: kotlinx.coroutines.CancellationException) {
                // Rethrown to the cancelled caller, as it must be.
            }

            assertEquals(HubMembership.Unknown, state.membership.value)
        }
}
