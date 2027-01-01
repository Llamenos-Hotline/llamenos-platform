package org.llamenos.hotline.service

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore
import org.llamenos.hotline.ScriptedBackend
import org.llamenos.hotline.ScriptedBackend.Answer
import org.llamenos.hotline.signedInAs
import org.llamenos.hotline.api.NetworkMonitor

/**
 * What a replayed write's answer does to it (#3661): it leaves the queue only when the server
 * applied it, and a refusal stays where the user can see it.
 */
class OfflineQueueRefusalTest {

    private val notePath = "/api/hubs/hub-a/notes"
    private val queuedNote = """{"encryptedContent":"abc"}"""

    private val conflict = Answer(409, """{"error":"The note's author no longer holds the hub","code":"note_conflict"}""")

    private val store = InMemoryKeyValueStore()
    private val networkMonitor = mockk<NetworkMonitor> {
        every { isOnline } returns MutableStateFlow(true)
    }

    private fun queueAgainst(backend: ScriptedBackend) =
        OfflineQueue(store, networkMonitor, signedInAs("identity-a")).also { it.apiService = backend.apiService }

    @Test
    fun `a queued write refused with a code stays in the queue`() = runTest {
        val backend = ScriptedBackend { conflict }
        val queue = queueAgainst(backend)
        val id = queue.enqueue(notePath, "POST", queuedNote)

        queue.replay()

        assertEquals("the refused change must not vanish", listOf(id), queue.getQueue().map { it.id })
        assertEquals("marked failed", listOf(id), queue.refused.value.map { it.id })
        assertEquals("with the server's reason", Refusal(409, "note_conflict"), queue.refused.value.single().refusal)
        assertEquals(QueuedOperationType.NOTE_CREATE, queue.refused.value.single().type)
        assertEquals("it is no longer waiting to sync", 0, queue.pendingCount.value)
        val restarted = queueAgainst(backend)
        assertEquals(
            "and must still be refused after the app restarts",
            listOf(Refusal(409, "note_conflict")),
            restarted.refused.value.map { it.refusal },
        )
    }

    @Test
    fun `discarding a refusal is the one way it leaves the queue`() = runTest {
        val backend = ScriptedBackend { conflict }
        val queue = queueAgainst(backend)
        queue.enqueue(notePath, "POST", queuedNote)
        queue.replay()

        queue.remove(queue.refused.value.single().id)

        assertEquals(emptyList<QueuedOperation>(), queue.refused.value)
        assertEquals(emptyList<QueuedOperation>(), queueAgainst(backend).getQueue())
    }

    @Test
    fun `a refusal is not sent again by a later replay`() = runTest {
        val backend = ScriptedBackend { conflict }
        val queue = queueAgainst(backend)
        queue.enqueue(notePath, "POST", queuedNote)

        queue.replay()
        queue.replay()

        assertEquals(1, backend.posts(notePath).size)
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
        val backend = ScriptedBackend { Answer(201, """{"id":"n1"}""") }
        val queue = queueAgainst(backend)
        queue.enqueue(notePath, "POST", queuedNote)

        queue.replay()

        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
    }

    /**
     * #4083: a hub chain append is never held — the queue refuses it at enqueue, and one an
     * earlier build stored is dropped on replay, never sent: its signed link was made over a head
     * the chain has since moved past, and a group_epoch among them would claim a key whose wraps
     * were never stored.
     */
    @Test
    fun `a hub chain append is never queued, and one an earlier build stored is dropped unsent`() = runTest {
        val chainPath = "/api/hubs/hub-a/chain"
        val link = """{"link":{"hub":"hub-a","seq":5,"entryHash":"${"a".repeat(64)}"}}"""
        val backend = ScriptedBackend { Answer(201, "{}") }
        assertEquals(null, queueAgainst(backend).enqueue(chainPath, "POST", link))

        // As an earlier build stored it: typed ROLE_CHANGE, a type this build no longer has, and
        // queued ahead of a note — which must survive the unknown type and still be sent.
        val chainOp = buildJsonObject {
            put("id", "stored-chain"); put("type", "ROLE_CHANGE"); put("path", chainPath); put("method", "POST")
            put("body", link); put("queuedAt", "2026-12-01T00:00:00Z"); put("identity", "identity-a")
        }
        val note = QueuedOperation(
            id = "stored-note", type = QueuedOperationType.NOTE_CREATE, path = notePath, method = "POST",
            body = queuedNote, queuedAt = "2026-12-01T00:00:01Z", identity = "identity-a",
        )
        store.store("offline-queue", JsonArray(listOf(chainOp, Json.encodeToJsonElement(note))).toString())
        val queue = queueAgainst(backend)
        assertEquals(listOf("stored-chain", "stored-note"), queue.getQueue().map { it.id })
        assertEquals(QueuedOperationType.GENERIC_WRITE, queue.getQueue().first().type)

        queue.replay()

        assertEquals(emptyList<QueuedOperation>(), queue.getQueue())
        assertEquals("the chain append is never sent; the note is", listOf(notePath), backend.sent.map { it.path })
    }

    /** #4297, #4247: what an earlier build queued is not acted on hours later either. */
    @Test
    fun `a hang-up and a device wipe an earlier build stored are dropped unsent`() = runTest {
        val stored = listOf("/api/hubs/hub-a/calls/c1/hangup", "/api/hubs/hub-a/erasure/u1/wipe-device/d1", notePath)
            .mapIndexed { i, path ->
                QueuedOperation(
                    id = "op-$i", path = path, method = "POST", body = null,
                    queuedAt = "2026-12-01T00:00:0${i}Z", identity = "identity-a",
                )
            }
        store.store("offline-queue", Json.encodeToString(stored))
        val backend = ScriptedBackend { Answer(200, "{}") }
        val queue = queueAgainst(backend)

        queue.replay()

        assertEquals(listOf(notePath), backend.sent.map { it.path })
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
