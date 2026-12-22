package org.llamenos.hotline.logging

import android.util.Log
import kotlinx.serialization.SerializationException
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.hotline.api.ApiException

/**
 * #3916 release logcat decision, exercised at the log boundary: release builds may
 * log only fixed text, exception class names and HTTP status codes. The marker
 * string stands in for response content — an [ApiException] message IS the server's
 * response body, and a decoder exception's message can quote its input — so it must
 * never reach what would be written to logcat, in the message or via a throwable
 * (Log prints a passed throwable's message and stack trace).
 */
class AppLogTest {

    private data class Entry(val priority: Int, val tag: String, val message: String, val cause: Throwable?)

    private val captured = mutableListOf<Entry>()

    private fun capture() {
        AppLog.sink = { priority, tag, message, cause -> captured += Entry(priority, tag, message, cause) }
    }

    @After
    fun tearDown() {
        AppLog.sink = null
        AppLog.debugOverride = null
    }

    @Test
    fun `release logs fixed text plus exception class name and HTTP code, never the response body`() {
        AppLog.debugOverride = false
        capture()
        val e = ApiException(503, MARKER)
        AppLog.w(TAG, "hub list unavailable; incidents unchanged", cause = e)
        assertEquals(1, captured.size)
        assertEquals("hub list unavailable; incidents unchanged [ApiException HTTP 503]", captured[0].message)
        assertFalse(captured[0].message.contains(MARKER))
        assertNull("a passed throwable would print its message and stack trace", captured[0].cause)
    }

    @Test
    fun `release drops decoder exception messages that quote their input`() {
        AppLog.debugOverride = false
        capture()
        AppLog.w(TAG, "hub key unreadable", cause = SerializationException(MARKER))
        assertEquals(1, captured.size)
        assertTrue(captured[0].message.contains("SerializationException"))
        assertFalse(captured[0].message.contains(MARKER))
        assertNull(captured[0].cause)
    }

    @Test
    fun `release drops exception messages of every kind`() {
        AppLog.debugOverride = false
        capture()
        AppLog.e(TAG, "operation failed", cause = IllegalStateException(MARKER))
        AppLog.w(TAG, "operation failed", cause = java.io.IOException(MARKER))
        AppLog.i(TAG, "operation failed", cause = RuntimeException(MARKER))
        assertEquals(3, captured.size)
        for (entry in captured) {
            assertFalse(entry.message.contains(MARKER))
            assertNull(entry.cause)
        }
        assertTrue(captured[0].message.contains("IllegalStateException"))
    }

    @Test
    fun `release never logs identifiers passed as detail`() {
        AppLog.debugOverride = false
        capture()
        AppLog.w(TAG, "Dropped an undecryptable relay event", detail = "hub=$MARKER epoch=42")
        AppLog.i(TAG, "Re-authenticating to subscribe to newly joined hubs", detail = "3 newly joined hub(s)")
        AppLog.d(TAG, "fetchActiveCall: found call", detail = "id=$MARKER status=in_progress")
        assertEquals("debug-only d emits nothing in release", 2, captured.size)
        for (entry in captured) {
            assertFalse(entry.message.contains(MARKER))
            assertFalse(entry.message.contains("epoch="))
            assertFalse(entry.message.contains("hub(s)"))
        }
    }

    @Test
    fun `release keeps fixed text unchanged when there is no cause`() {
        AppLog.debugOverride = false
        capture()
        AppLog.e(TAG, "Refusing relay connection: endpoint is not TLS-protected")
        assertEquals("Refusing relay connection: endpoint is not TLS-protected", captured[0].message)
        assertEquals(Log.ERROR, captured[0].priority)
        assertNull(captured[0].cause)
    }

    @Test
    fun `debug keeps full detail and the throwable`() {
        AppLog.debugOverride = true
        capture()
        val e = ApiException(503, MARKER)
        AppLog.w(TAG, "hub list unavailable", detail = "hub=hub-123", cause = e)
        assertEquals(1, captured.size)
        assertEquals("hub list unavailable: hub=hub-123", captured[0].message)
        assertSame(e, captured[0].cause)
    }

    @Test
    fun `debug d emits detail`() {
        AppLog.debugOverride = true
        capture()
        AppLog.d(TAG, "fetchActiveCall: found call", detail = "id=call-1 status=in_progress")
        assertEquals(1, captured.size)
        assertEquals(Log.DEBUG, captured[0].priority)
        assertEquals("fetchActiveCall: found call: id=call-1 status=in_progress", captured[0].message)
    }

    private companion object {
        const val TAG = "AppLogTest"

        /** Stands in for response content / an identifier that must never reach logcat. */
        const val MARKER = "MARKER-SECRET-9f8e7d6c5b4a"
    }
}
