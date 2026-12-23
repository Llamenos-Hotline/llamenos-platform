package org.llamenos.hotline.api

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.llamenos.hotline.InMemoryKeyValueStore

/**
 * [DeviceAccessMonitor] (#3945): a 401 counts as the server withdrawing this device's
 * access only when the server had accepted that same signing key before.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DeviceAccessMonitorTest {

    private val signer = "a".repeat(64)
    private val otherSigner = "b".repeat(64)

    private val me = DeviceAccessMonitor.ACCEPTING_PATH

    /** An answer to a request to [path] signed by [key]. */
    private data class Answer(val status: Int, val key: String, val path: String)

    private infix fun Int.to(key: String) = Answer(this, key, me)

    /** Records [answers] in order and returns whether a refusal was emitted. */
    private fun outcome(monitor: DeviceAccessMonitor, vararg answers: Answer): Boolean {
        var seen = false
        runTest(UnconfinedTestDispatcher()) {
            val refusal = async { withTimeoutOrNull(1_000) { monitor.refusals.first() } }
            answers.forEach { (status, key, path) -> monitor.record(status, key, path) }
            // Nothing emitted: release the waiter so the test does not sit out the timeout.
            seen = if (refusal.isCompleted) refusal.await() != null else {
                refusal.cancel()
                false
            }
        }
        return seen
    }

    @Test
    fun `a 401 to a key the server accepted before is reported`() {
        val monitor = DeviceAccessMonitor(InMemoryKeyValueStore())
        assertEquals(true, outcome(monitor, 200 to signer, 401 to signer))
    }

    @Test
    fun `a 401 to a key the server never accepted is not reported`() {
        // A fresh identity before an admin adds it: every request is 401, and its keys stay.
        val monitor = DeviceAccessMonitor(InMemoryKeyValueStore())
        assertEquals(false, outcome(monitor, 401 to signer, 401 to signer))
    }

    @Test
    fun `an earlier identity's acceptance does not carry over to a new key`() {
        val monitor = DeviceAccessMonitor(InMemoryKeyValueStore())
        assertEquals(false, outcome(monitor, 200 to otherSigner, 401 to signer))
    }

    @Test
    fun `a public route's 2xx does not count as the server knowing the key`() {
        // The interceptor signs /api/config too; it answers 200 to a key nobody registered.
        val monitor = DeviceAccessMonitor(InMemoryKeyValueStore())
        assertEquals(false, outcome(monitor, Answer(200, signer, "/api/config"), Answer(401, signer, "/api/notes")))
    }

    @Test
    fun `a refusal on any route counts once auth me accepted the key`() {
        val monitor = DeviceAccessMonitor(InMemoryKeyValueStore())
        assertEquals(true, outcome(monitor, 200 to signer, Answer(401, signer, "/api/notes")))
    }

    @Test
    fun `other refusals and outages are not reported`() {
        val monitor = DeviceAccessMonitor(InMemoryKeyValueStore())
        assertEquals(false, outcome(monitor, 200 to signer, 403 to signer, 404 to signer, 503 to signer, 500 to signer))
    }

    @Test
    fun `the accepted key survives a restart through the store`() {
        val store = InMemoryKeyValueStore()
        DeviceAccessMonitor(store).record(204, signer, me)
        assertEquals(true, outcome(DeviceAccessMonitor(store), 401 to signer))
    }

    @Test
    fun `logout clearing the store forgets the accepted key`() {
        val store = InMemoryKeyValueStore()
        DeviceAccessMonitor(store).record(200, signer, me)
        assertNotNull(store.retrieve(DeviceAccessMonitor.KEY_ACCEPTED_SIGNER))
        store.clear()
        assertNull(store.retrieve(DeviceAccessMonitor.KEY_ACCEPTED_SIGNER))
        assertEquals(false, outcome(DeviceAccessMonitor(store), 401 to signer))
    }
}
