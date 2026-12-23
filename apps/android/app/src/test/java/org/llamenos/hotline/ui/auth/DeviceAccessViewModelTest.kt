package org.llamenos.hotline.ui.auth

import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.DeviceAccessMonitor
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.model.AuthMeEventKeysResponse
import java.io.IOException

/**
 * [DeviceAccessViewModel] (#3945): a refusal the monitor reports ends access only when
 * a fresh `GET /api/auth/me` is refused too, it holds only for the refused key, and
 * Reconnect resumes when the server accepts the device again.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DeviceAccessViewModelTest {

    private val signer = "a".repeat(64)
    private lateinit var monitor: DeviceAccessMonitor
    private lateinit var api: ApiService
    private lateinit var crypto: CryptoService

    @Before
    fun setup() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        monitor = DeviceAccessMonitor(InMemoryKeyValueStore())
        api = mockk()
        crypto = mockk()
        every { crypto.isUnlocked } returns true
        every { crypto.signingPubkeyHex } returns signer
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun viewModel() = DeviceAccessViewModel(monitor, api, crypto)

    /** The server accepted this device earlier, and has now refused a request it signed. */
    private fun refuseAfterAccepting() {
        monitor.record(200, signer, DeviceAccessMonitor.ACCEPTING_PATH)
        monitor.record(401, signer, "/api/notes")
    }

    @Test
    fun `a confirmed refusal ends access for the refused key`() {
        coEvery { api.getAuthMe() } throws ApiException(401, """{"error":"Authentication failed"}""")
        val vm = viewModel()

        refuseAfterAccepting()

        assertTrue(vm.accessEnded())
        assertEquals(signer, vm.refusedSigner.value)
    }

    @Test
    fun `a new identity does not inherit the old key's refusal`() {
        coEvery { api.getAuthMe() } throws ApiException(401, "")
        val vm = viewModel()
        refuseAfterAccepting()

        // Logged out and set up again: the app now signs with another key.
        every { crypto.signingPubkeyHex } returns "b".repeat(64)

        assertFalse(vm.accessEnded())
    }

    @Test
    fun `a refusal the fresh check does not repeat leaves access alone`() {
        // One 401 can be a replayed token; the device is still accepted.
        coEvery { api.getAuthMe() } returns mockk<AuthMeEventKeysResponse>(relaxed = true)
        val vm = viewModel()

        refuseAfterAccepting()

        assertFalse(vm.accessEnded())
    }

    @Test
    fun `an outage or a network failure during the check says nothing against the device`() {
        coEvery { api.getAuthMe() } throws ApiException(503, "") andThenThrows IOException("offline")
        val vm = viewModel()

        refuseAfterAccepting()
        refuseAfterAccepting()

        assertFalse(vm.accessEnded())
    }

    @Test
    fun `a locked app does not check, because its 401 never reached the server`() {
        every { crypto.isUnlocked } returns false
        coEvery { api.getAuthMe() } throws ApiException(401, "")
        val vm = viewModel()

        refuseAfterAccepting()

        assertFalse(vm.accessEnded())
        coVerify(exactly = 0) { api.getAuthMe() }
    }

    @Test
    fun `a 401 to a key the server never accepted is not checked at all`() {
        coEvery { api.getAuthMe() } throws ApiException(401, "")
        val vm = viewModel()

        monitor.record(401, signer, DeviceAccessMonitor.ACCEPTING_PATH)

        assertFalse(vm.accessEnded())
        coVerify(exactly = 0) { api.getAuthMe() }
    }

    @Test
    fun `reconnect resumes when the server accepts the device again`() {
        coEvery { api.getAuthMe() } throws ApiException(401, "") andThen mockk<AuthMeEventKeysResponse>(relaxed = true)
        val vm = viewModel()
        refuseAfterAccepting()
        assertTrue(vm.accessEnded())

        vm.reconnect()

        assertFalse(vm.accessEnded())
    }

    @Test
    fun `reconnect keeps access ended while the server still refuses`() {
        coEvery { api.getAuthMe() } throws ApiException(401, "")
        val vm = viewModel()
        refuseAfterAccepting()

        vm.reconnect()

        assertTrue(vm.accessEnded())
    }
}
