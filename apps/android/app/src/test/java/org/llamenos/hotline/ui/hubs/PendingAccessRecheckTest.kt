package org.llamenos.hotline.ui.hubs

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStore
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.MountedRoutes
import org.llamenos.hotline.MountedRoutes.Companion.json
import org.llamenos.hotline.MountedRoutes.Route
import org.llamenos.hotline.MountedServer
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.AdminJobRunner
import org.llamenos.hotline.service.DeviceRegistrationManager

/**
 * The member jobs are the app's duty, not a screen's (#2961). A member's own user group is
 * created by their device alone, and the app learns that an admin signed them in only by
 * looking again. So the next look must not depend on any composable: a loop owned by the
 * main screen's composition stops when the user opens a note, is cancelled in the middle of
 * a chain write, and runs on whatever clock the composition has.
 *
 * Nothing here composes anything: only the ViewModel is alive.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class PendingAccessRecheckTest {

    private val main = StandardTestDispatcher()
    private lateinit var server: MountedServer
    private var passes = 0
    private val store = ViewModelStore()

    @Before
    fun setUp() {
        Dispatchers.setMain(main)
        server = MountedServer(
            MountedRoutes(
                Route("GET", "/api/hubs/pending") { json("""{"pending":[]}""") },
                Route("GET", "/api/hubs") { json("""{"hubs":[]}""") },
            ),
        )
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        server.shutdown()
    }

    private fun newViewModel(): PendingAccessViewModel {
        val crypto = mockk<CryptoService> { every { signingPubkeyHex } returns "ab".repeat(32) }
        val jobs = mockk<AdminJobRunner> { coEvery { run(any(), any()) } answers { passes++ } }
        val identity = mockk<DeviceRegistrationManager> { every { verifiedUserPubkey() } returns null }
        return PendingAccessViewModel(server.apiService, crypto, jobs, identity)
            .also { store.put("pending-access", it as ViewModel) }
    }

    /** The ViewModel's loop never ends by itself, so it is cleared before runTest drains the scheduler. */
    private fun recheckTest(body: suspend TestScope.(PendingAccessViewModel) -> Unit) = runTest(main) {
        try {
            body(newViewModel())
        } finally {
            store.clear()
        }
    }

    @Test
    fun `the jobs run when the main screen is first shown, and not before`() = recheckTest { vm ->
        advanceTimeBy(RECHECK_MS * 2)
        assertEquals(0, passes)

        vm.onMainScreenShown()
        runCurrent()
        assertEquals(1, passes)
    }

    @Test
    fun `they run again every interval with no screen asking`() = recheckTest { vm ->
        vm.onMainScreenShown()
        runCurrent()

        advanceTimeBy(RECHECK_MS)
        runCurrent()
        assertEquals(2, passes)

        advanceTimeBy(RECHECK_MS)
        runCurrent()
        assertEquals(3, passes)
    }

    @Test
    fun `coming back to the main screen runs them at once`() = recheckTest { vm ->
        vm.onMainScreenShown()
        runCurrent()

        advanceTimeBy(1_000)
        vm.onMainScreenShown()
        runCurrent()
        assertEquals(2, passes)
    }

    @Test
    fun `they stop with the ViewModel, which locking clears`() = recheckTest { vm ->
        vm.onMainScreenShown()
        runCurrent()

        store.clear()
        advanceTimeBy(RECHECK_MS * 3)
        runCurrent()
        assertEquals(1, passes)
    }
}
