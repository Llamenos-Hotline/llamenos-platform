package org.llamenos.hotline.api

import io.mockk.every
import io.mockk.mockk
import org.llamenos.hotline.signedInAs
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.protocol.DistributePukEnvelopesBody
import org.llamenos.protocol.DistributePukEnvelopesBodyEnvelope
import org.llamenos.protocol.SharedAuthorEnvelope
import java.io.IOException

/**
 * No identity-class write is ever held in the offline queue (#4083).
 *
 * Identity setup's PUK envelope POST, dropped by the network, used to be queued: setup
 * stopped at a genesis-only chain and the envelope was replayed later, out of order with
 * the retry that had by then drawn a new seed. A real [ApiService] against a
 * [MockWebServer] that drops the connection — the failure in which an ordinary write IS
 * queued — must fail the identity write and leave the queue empty; and the queue itself
 * refuses an identity route whoever hands it one.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class IdentityWritesNeverQueuedTest {

    private lateinit var server: MockWebServer
    private lateinit var apiService: ApiService
    private lateinit var queue: OfflineQueue

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, server.url("/").toString().trimEnd('/'))
        val activeHubState = mockk<ActiveHubState>(relaxed = true)
        every { activeHubState.activeHubId } returns MutableStateFlow("hub-a")
        val networkMonitor = mockk<NetworkMonitor> { every { isOnline } returns MutableStateFlow(false) }
        queue = OfflineQueue(InMemoryKeyValueStore(), networkMonitor, signedInAs("identity-a"))
        apiService = ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.client = OkHttpClient()
            it.ioDispatcher = UnconfinedTestDispatcher()
            it.offlineQueue = queue
        }
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun dropTheConnection() = server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))

    private suspend fun expectIOException(call: suspend () -> Unit) {
        try {
            call()
            fail("the connection was dropped, so the request cannot have succeeded")
        } catch (_: IOException) {
        }
    }

    @Test
    fun `a PUK envelope POST the network drops fails and is never queued`() = runTest {
        dropTheConnection()
        expectIOException {
            apiService.distributePukEnvelopes(
                DistributePukEnvelopesBody(
                    listOf(
                        DistributePukEnvelopesBodyEnvelope(
                            deviceID = "device-1",
                            dhPubkey = "ef".repeat(32),
                            envelope = SharedAuthorEnvelope(ct = "cd".repeat(48), enc = "ab".repeat(32)),
                            generation = 1,
                        ),
                    ),
                ),
            )
        }
        assertEquals(0, queue.pendingCount.value)
    }

    @Test
    fun `identity writes on every identity route fail and are never queued`() = runTest {
        val routes = listOf(
            "/api/users/abc/sigchain",
            "/api/devices/register",
            "/api/sessions/session-1",
            "/api/recovery-group/enroll",
            "/api/hubs/hub-a/keys/grants",
        )
        for (route in routes) {
            dropTheConnection()
            expectIOException { apiService.requestNoContent("POST", route) }
        }
        assertEquals(0, queue.pendingCount.value)
    }

    @Test
    fun `an ordinary write the network drops is still queued, so the failure above is one that queues`() = runTest {
        dropTheConnection()
        expectIOException { apiService.requestNoContent("POST", "/api/hubs/hub-a/notes") }
        assertEquals(1, queue.pendingCount.value)
    }

    @Test
    fun `the queue refuses every identity route whoever enqueues it`() {
        for (pattern in OfflineQueue.NEVER_QUEUED_IDENTITY_PATHS) {
            val route = pattern.replace("*", "x") + "/more"
            for (path in listOf(route, "/api$route", "/api/hubs/hub-1$route")) {
                assertNull(path, queue.enqueue(path, "POST", "{}"))
                assertFalse(path, OfflineQueue.isQueueable(path, "POST"))
            }
        }
        assertEquals(0, queue.pendingCount.value)
    }

    @Test
    fun `identity routes match whole segments`() {
        assertTrue(OfflineQueue.isIdentityPath("/api/users/abc/sigchain"))
        assertTrue(OfflineQueue.isIdentityPath("/api/puk/envelopes"))
        assertTrue(OfflineQueue.isIdentityPath("/api/hubs/h1/keys/headers/rewrap"))
        assertFalse(OfflineQueue.isIdentityPath("/api/users/abc"))
        assertFalse(OfflineQueue.isIdentityPath("/api/devicesx"))
        assertFalse(OfflineQueue.isIdentityPath("/api/hubs/h1/notes"))
        assertTrue(OfflineQueue.isQueueable("/api/hubs/h1/notes", "POST"))
    }

    @Test
    fun `every key-material write 4083 named is held back, and not its siblings`() {
        for (path in listOf(
            "/api/hubs", "/api/hubs/h1/chain", "/api/hubs/h1/conversations/c1/thread-keys",
            "/api/hubs/h1/conversations/c1/claim", "/api/hubs/h1/reports/r1/assignee-envelopes",
            "/api/hubs/h1/files/f1/share", "/api/hubs/h1/mls/commit", "/api/account/lockdown/complete",
        )) assertTrue(path, OfflineQueue.isIdentityPath(path))
        for (path in listOf(
            "/api/hubs/h1/conversations/c1/messages", "/api/hubs/h1/reports/r1/messages", "/api/hubs/h1/reports", "/api/account",
        )) assertFalse(path, OfflineQueue.isIdentityPath(path))
    }

    /** #4297: a call action or a clock-in acts on the moment it is made, so it fails at once. */
    @Test
    fun `real-time and irreversible writes the network drops fail and are never queued`() = runTest {
        val writes = listOf(
            "POST" to "/api/hubs/hub-a/calls/c1/answer",
            "POST" to "/api/hubs/hub-a/calls/c1/hangup",
            "POST" to "/api/hubs/hub-a/calls/c1/ban",
            "POST" to "/api/hubs/hub-a/calls/c1/spam",
            "POST" to "/api/hubs/hub-a/shifts/clock-in",
            "POST" to "/api/hubs/hub-a/shifts/clock-out",
            "POST" to "/api/hubs/hub-a/shifts/heartbeat",
            // #4247: erasure, device wipe and the account deletion that runs the same erasure.
            "POST" to "/api/hubs/hub-a/erasure/user-1",
            "POST" to "/api/hubs/hub-a/erasure/user-1/wipe-device/${"ab".repeat(32)}",
            "DELETE" to "/api/erasure/me",
            "DELETE" to "/api/users/user-1",
            "DELETE" to "/api/hubs/hub-a/users/user-1",
            "PATCH" to "/api/hubs/hub-a/retention",
            "POST" to "/api/hubs/hub-a/blasts/b1/send",
            "POST" to "/api/hubs/hub-a/records/r1/notify-contacts",
            "PATCH" to "/api/hubs/hub-a/settings/roles/role-1",
            "POST" to "/api/invites",
            "POST" to "/api/hubs/hub-a/records/r1/assign",
            "PATCH" to "/api/hubs/hub-a/conversations/c1",
            "POST" to "/api/hubs/hub-a/provider-setup/phone-numbers/provision",
            "POST" to "/api/provider-setup/configure",
            "POST" to "/api/provider-setup/a2p/brand",
            "POST" to "/api/provider-setup/signal/register",
            "POST" to "/api/hubs/hub-a/onboard/sub-account",
        )
        for ((method, path) in writes) {
            dropTheConnection()
            expectIOException { apiService.requestNoContent(method, path) }
            assertNull("$path handed straight to the queue", queue.enqueue(path, method, "{}"))
        }
        assertEquals(emptyList<String>(), queue.getQueue().map { it.path })
    }

    @Test
    fun `writes beside the real-time and irreversible ones are still queued`() {
        for (path in listOf(
            "/api/hubs/h1/bans", "/api/hubs/h1/shifts", "/api/hubs/h1/shifts/availability",
            "/api/hubs/h1/records/r1", "/api/hubs/h1/notes/n1",
            "/api/conversations/c1/messages", "/api/hubs/h1/conversations/c1/messages",
        )) assertTrue(path, OfflineQueue.isQueueable(path, "POST"))
    }
}
