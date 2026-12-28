package org.llamenos.hotline.service

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.flow.first
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.DeviceKeyState
import org.llamenos.hotline.signedInAs

/**
 * A queued write belongs to the identity that queued it (#3695): logout and a remote wipe leave
 * nothing of it behind, and a write one identity queued is never replayed or shown for another.
 */
class OfflineQueueIdentityTest {

    private val notePath = "/api/hubs/hub-a/notes"
    private val bansPath = "/api/hubs/hub-a/bans"

    private val store = InMemoryKeyValueStore()
    private val crypto: CryptoService = CryptoService().also { it.signedInAs("identity-a") }
    private val networkMonitor = mockk<NetworkMonitor> {
        every { isOnline } returns MutableStateFlow(true)
    }

    private fun queueAgainst(backend: ScriptedBackend) =
        OfflineQueue(store, networkMonitor, crypto).also { it.apiService = backend.apiService }

    private fun stored(): String? = store.retrieve("offline-queue")

    @Test
    fun `clear forgets every write in memory and on disk`() {
        val queue = queueAgainst(ScriptedBackend { Answer(200, "{}") })
        queue.enqueue(notePath, "POST", """{"encryptedContent":"first-identity-secret"}""")
        assertTrue(stored()!!.contains("first-identity-secret"))

        queue.clear()

        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
        assertEquals(0, queue.pendingCount.value)
        assertNull("nothing of the prior identity is left on disk", stored())
    }

    @Test
    fun `after a wipe the next write does not carry the wiped ones back to disk`() {
        val queue = queueAgainst(ScriptedBackend { Answer(200, "{}") })
        queue.enqueue(notePath, "POST", """{"encryptedContent":"first-identity-secret"}""")
        queue.enqueue(bansPath, "POST", """{"phone":"first-identity-ban"}""")

        queue.clear()
        store.clear() // the wipe of the store itself
        crypto.signedInAs("identity-b")
        queue.enqueue(notePath, "POST", """{"encryptedContent":"second"}""")

        val disk = stored()!!
        assertFalse(disk, disk.contains("first-identity-secret"))
        assertFalse(disk, disk.contains("first-identity-ban"))
        assertEquals(1, queue.getQueue().size)
    }

    @Test
    fun `a write one identity queued is not replayed under the next to sign in`() = runTest {
        val backend = ScriptedBackend { Answer(200, "{}") }
        val queue = queueAgainst(backend)
        queue.enqueue(notePath, "POST", """{"encryptedContent":"a-only"}""")
        // A's identity never went through clear(): another path ended the session (a lockout wipe).
        crypto.signedInAs("identity-b")

        queue.replay()

        assertEquals("nothing A queued is sent with B's signature", emptyList<ScriptedBackend.Sent>(), backend.sent)
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `a write one identity queued is not shown to the next, and does not reach disk beside theirs`() = runTest {
        val backend = ScriptedBackend { Answer(409, """{"error":"conflict","code":"note_conflict"}""") }
        val queue = queueAgainst(backend)
        queue.enqueue(notePath, "POST", """{"encryptedContent":"a-only"}""")
        queue.enqueue(bansPath, "POST", """{"phone":"a-ban"}""")
        queue.replay() // both refused: A's banner would show them
        assertEquals(2, queue.refused.value.size)
        crypto.signedInAs("identity-b")

        queue.enqueue(bansPath, "POST", """{"phone":"b-ban"}""")

        assertEquals("B sees none of A's refusals", emptyList<QueuedOperation>(), queue.refused.value)
        assertEquals(1, queue.pendingCount.value)
        assertEquals(listOf("identity-b"), queue.getQueue().map { it.identity })
        assertFalse(stored()!!.contains("a-only"))
    }

    @Test
    fun `a request in flight when the identity is destroyed does not queue itself afterwards`() {
        val queue = queueAgainst(ScriptedBackend { Answer(200, "{}") })
        val signedBy = queue.currentIdentity() // read before the request goes, as ApiService does

        queue.clear() // logout or a wipe, while the request is still going
        val id = queue.enqueue(notePath, "POST", """{"encryptedContent":"late"}""", signedBy) // it fails now

        assertNull(id)
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
        assertNull("nothing written back to the wiped disk", stored())
    }

    @Test
    fun `a request made as one identity is not queued for the one signed in when it fails`() {
        val queue = queueAgainst(ScriptedBackend { Answer(200, "{}") })
        val signedBy = queue.currentIdentity()
        crypto.signedInAs("identity-b")

        assertNull(queue.enqueue(notePath, "POST", "{}", signedBy))

        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `an identity's own queued writes still replay after it locks and unlocks`() = runTest {
        val backend = ScriptedBackend { Answer(201, "{}") }
        val queue = queueAgainst(backend)
        queue.enqueue(notePath, "POST", """{"encryptedContent":"mine"}""")
        crypto.lock()
        crypto.signedInAs("identity-a")

        queue.replay()

        assertEquals(1, backend.posts(notePath).size)
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `a write stored with no identity by an earlier build is never replayed`() = runTest {
        store.store(
            "offline-queue",
            """[{"id":"old","type":"NOTE_CREATE","path":"$notePath","method":"POST","body":"{}","queuedAt":"2026-12-01T00:00:00Z"}]""",
        )
        val backend = ScriptedBackend { Answer(200, "{}") }
        val queue = queueAgainst(backend)

        queue.replay()

        assertEquals(emptyList<ScriptedBackend.Sent>(), backend.sent)
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `a write with nobody signed in to own it is not queued`() {
        val queue = OfflineQueue(store, networkMonitor, CryptoService()) // never unlocked: no identity
        assertNull(queue.enqueue(notePath, "POST", "{}"))
        assertNull(stored())
    }

    @Test
    fun `a new identity signing in drops what the last one queued`() {
        val queue = queueAgainst(ScriptedBackend { Answer(200, "{}") })
        queue.startMonitoring()
        queue.enqueue(notePath, "POST", """{"encryptedContent":"a-only"}""")
        assertEquals(1, queue.pendingCount.value)

        crypto.adopt(deviceKeyState("identity-b"))

        runBlocking { withTimeout(5_000) { queue.pendingCount.first { it == 0 } } }
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
        assertNotNull(crypto.signingPubkeyHex)
        assertNull("and nothing of it is left on disk", stored()?.takeIf { it.contains("a-only") })
    }

    private fun deviceKeyState(signing: String) = DeviceKeyState(
        signingPubkeyHex = signing,
        encryptionPubkeyHex = "enc-$signing",
        kemPubkeyHex = "kem-$signing",
        deviceId = "device-$signing",
    )
}
