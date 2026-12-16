package org.llamenos.hotline.service

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.api.NetworkMonitor

/**
 * What a replayed write's answer does to it (#3661): it leaves the queue only when the server
 * applied it, and a refusal stays where the user can see it.
 */
class OfflineQueueRefusalTest {

    private val chainPath = "/api/hubs/hub-a/chain"
    private val ourHash = "a".repeat(64)
    private val theirHash = "b".repeat(64)

    /** The signed role link this device queued at seq 5. */
    private val queuedLink = """{"link":{"hub":"hub-a","seq":5,"entryHash":"$ourHash"}}"""

    private val lastAdmin =
        Answer(409, """{"error":"After this link no member of the hub could manage roles","code":"chain_last_admin"}""")

    private fun headMoved(seq: Int, hash: String) =
        Answer(409, """{"error":"The hub chain head moved","code":"chain_head_moved","head":{"seq":$seq,"hash":"$hash"}}""")

    private val store = InMemoryKeyValueStore()
    private val networkMonitor = mockk<NetworkMonitor> {
        every { isOnline } returns MutableStateFlow(true)
    }

    private fun queueAgainst(backend: ScriptedBackend) =
        OfflineQueue(store, networkMonitor).also { it.apiService = backend.apiService }

    @Test
    fun `a queued role change refused as chain_last_admin stays in the queue`() = runTest {
        val backend = ScriptedBackend { lastAdmin }
        val queue = queueAgainst(backend)
        val id = queue.enqueue(chainPath, "POST", queuedLink)

        queue.replay()

        assertEquals("the refused change must not vanish", listOf(id), queue.getQueue().map { it.id })
        assertEquals("marked failed", listOf(id), queue.refused.value.map { it.id })
        assertEquals("with the server's reason", Refusal(409, "chain_last_admin"), queue.refused.value.single().refusal)
        assertEquals(QueuedOperationType.ROLE_CHANGE, queue.refused.value.single().type)
        assertEquals("it is no longer waiting to sync", 0, queue.pendingCount.value)
        val restarted = queueAgainst(backend)
        assertEquals(
            "and must still be refused after the app restarts",
            listOf(Refusal(409, "chain_last_admin")),
            restarted.refused.value.map { it.refusal },
        )
    }

    @Test
    fun `discarding a refusal is the one way it leaves the queue`() = runTest {
        val backend = ScriptedBackend { lastAdmin }
        val queue = queueAgainst(backend)
        queue.enqueue(chainPath, "POST", queuedLink)
        queue.replay()

        queue.remove(queue.refused.value.single().id)

        assertEquals(emptyList<QueuedOperation>(), queue.refused.value)
        assertEquals(emptyList<QueuedOperation>(), queueAgainst(backend).getQueue())
    }

    @Test
    fun `a refusal is not sent again by a later replay`() = runTest {
        val backend = ScriptedBackend { lastAdmin }
        val queue = queueAgainst(backend)
        queue.enqueue(chainPath, "POST", queuedLink)

        queue.replay()
        queue.replay()

        assertEquals(1, backend.posts(chainPath).size)
        assertEquals(1, queue.getQueue().size)
    }

    @Test
    fun `a 409 with no code stays in the queue`() = runTest {
        val backend = ScriptedBackend { Answer(409, """{"error":"Note was modified since it was last read"}""") }
        val queue = queueAgainst(backend)
        queue.enqueue("/api/hubs/hub-a/notes/n1", "PATCH", """{"encryptedContent":"00"}""")

        queue.replay()

        assertEquals(1, queue.getQueue().size)
        assertEquals(Refusal(409), queue.refused.value.single().refusal)
    }

    @Test
    fun `a refusal is never discarded however many times replay runs`() = runTest {
        val backend = ScriptedBackend { Answer(403, """{"error":"Forbidden"}""") }
        val queue = queueAgainst(backend)
        queue.enqueue("/api/hubs/hub-a/bans", "POST", "{}")

        repeat(12) { queue.replay() }

        assertEquals(1, queue.getQueue().size)
        assertEquals("a refusal is not retried", 1, backend.sent.size)
    }

    @Test
    fun `an operation the server accepts is dequeued`() = runTest {
        val backend = ScriptedBackend { Answer(201, """{"head":{"seq":5,"hash":"$ourHash"}}""") }
        val queue = queueAgainst(backend)
        queue.enqueue(chainPath, "POST", queuedLink)

        queue.replay()

        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `a head-moved conflict naming the queued link as the head is already applied`() = runTest {
        val backend = ScriptedBackend { headMoved(5, ourHash) }
        val queue = queueAgainst(backend)
        queue.enqueue(chainPath, "POST", queuedLink)

        queue.replay()

        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
        assertEquals("the head alone proves it: no chain read", listOf("POST"), backend.sent.map { it.method })
    }

    @Test
    fun `a head-moved conflict whose chain holds the queued link further back is already applied`() = runTest {
        val backend = ScriptedBackend {
            if (it.method == "GET") {
                Answer(200, """{"links":[{"hub":"hub-a","seq":5,"entryHash":"$ourHash"}],"head":{"seq":7,"hash":"$theirHash"},"hasMore":false}""")
            } else {
                headMoved(7, theirHash)
            }
        }
        val queue = queueAgainst(backend)
        queue.enqueue(chainPath, "POST", queuedLink)

        queue.replay()

        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
        assertEquals(chainPath to "from=5", backend.sent.last().path to backend.sent.last().query)
    }

    @Test
    fun `a head-moved conflict where another link took the seq stays in the queue`() = runTest {
        val backend = ScriptedBackend {
            if (it.method == "GET") {
                Answer(200, """{"links":[{"hub":"hub-a","seq":5,"entryHash":"$theirHash"}],"head":{"seq":5,"hash":"$theirHash"},"hasMore":false}""")
            } else {
                headMoved(5, theirHash)
            }
        }
        val queue = queueAgainst(backend)
        queue.enqueue(chainPath, "POST", queuedLink)

        queue.replay()
        queue.replay()

        assertEquals(1, queue.getQueue().size)
        assertEquals("the same signed bytes can never take that seq", 1, backend.posts(chainPath).size)
        assertEquals(Refusal(409, "chain_head_moved"), queue.refused.value.single().refusal)
    }

    @Test
    fun `a head-moved conflict that cannot be checked is kept and asked again`() = runTest {
        var chainReadable = false
        val backend = ScriptedBackend {
            when {
                it.method != "GET" -> headMoved(7, theirHash)
                chainReadable -> Answer(200, """{"links":[{"hub":"hub-a","seq":5,"entryHash":"$ourHash"}],"hasMore":false}""")
                else -> Answer(500, """{"error":"Internal server error"}""")
            }
        }
        val queue = queueAgainst(backend)
        queue.enqueue(chainPath, "POST", queuedLink)

        queue.replay()
        assertEquals("unproven is not applied", 1, queue.getQueue().size)
        assertEquals("nor refused: it is asked again", 1, queue.pendingCount.value)

        chainReadable = true
        queue.replay()
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `a write from an app too old for the server stays pending until the app is upgraded`() = runTest {
        var upgraded = false
        val backend = ScriptedBackend {
            if (upgraded) Answer(200, "{}") else Answer(426, """{"error":"Client version is no longer supported"}""")
        }
        val queue = queueAgainst(backend)
        queue.enqueue("/api/hubs/hub-a/bans", "POST", "{}")

        queue.replay()
        assertEquals("the write was not judged, only the app", 1, queue.pendingCount.value)

        upgraded = true
        queue.replay()
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    @Test
    fun `a server error keeps the operation pending and sends it again`() = runTest {
        var up = false
        val backend = ScriptedBackend {
            if (up) Answer(200, "{}") else Answer(503, """{"error":"unavailable"}""")
        }
        val queue = queueAgainst(backend)
        queue.enqueue("/api/hubs/hub-a/bans", "POST", "{}")

        queue.replay()
        assertEquals(1, queue.pendingCount.value)

        up = true
        queue.replay()
        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }
}
