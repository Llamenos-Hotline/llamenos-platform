package org.llamenos.hotline.service

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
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
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.signedInAs

/** A stored queue that cannot be read is kept and reported, never written over (#4296). */
class OfflineQueueUnreadableTest {

    private val notePath = "/api/hubs/hub-a/notes"
    private val damaged = """[{"id":"unsent","path":"""

    private val store = InMemoryKeyValueStore().also { it.store("offline-queue", damaged) }
    private val networkMonitor = mockk<NetworkMonitor> {
        every { isOnline } returns MutableStateFlow(true)
    }
    private val backend = ScriptedBackend { Answer(201, "{}") }

    private fun queueOver(store: KeyValueStore) =
        OfflineQueue(store, networkMonitor, signedInAs("identity-a")).also { it.apiService = backend.apiService }

    private fun stored(): String? = store.retrieve("offline-queue")

    @Test
    fun `it is reported, and no write, replay or removal changes what is stored`() = runTest {
        val queue = queueOver(store)

        assertTrue(queue.unreadable.value)
        assertNull("a write is not reported as queued when it cannot be saved", queue.enqueue(notePath, "POST", "{}"))
        queue.replay() // drops what other identities queued, which is a change that saves
        queue.remove("unsent")

        assertEquals(damaged, stored())
        assertEquals(0, queue.pendingCount.value)
        assertTrue("and it is still reported after the app restarts", queueOver(store).unreadable.value)
    }

    @Test
    fun `once discarded, the same identity can queue again without signing in again`() {
        val queue = queueOver(store)

        queue.discardUnreadable()

        assertFalse(queue.unreadable.value)
        assertNull(stored())
        assertNotNull(queue.enqueue(notePath, "POST", "{}"))
        val restarted = queueOver(store)
        assertFalse(restarted.unreadable.value)
        assertEquals(1, restarted.pendingCount.value)
    }

    @Test
    fun `discarding does nothing to a queue that was read`() {
        store.delete("offline-queue")
        val queue = queueOver(store)
        queue.enqueue(notePath, "POST", "{}")

        queue.discardUnreadable()

        assertEquals(1, queue.pendingCount.value)
        assertEquals(1, queueOver(store).pendingCount.value)
    }

    @Test
    fun `a store that fails to read it is reported, and not written over`() {
        store.store("offline-queue", "[]")
        val failing = object : KeyValueStore by store {
            override fun retrieve(key: String): String? = throw SecurityException("could not decrypt value")
        }
        val queue = queueOver(failing)

        assertTrue(queue.unreadable.value)
        assertNull(queue.enqueue(notePath, "POST", "{}"))
        assertEquals("[]", stored())
    }

    @Test
    fun `a logout or a wipe deletes it`() {
        val queue = queueOver(store)
        queue.clear()
        assertFalse(queue.unreadable.value)
        assertNull(stored())
    }
}
