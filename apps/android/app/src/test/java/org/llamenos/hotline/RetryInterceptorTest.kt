package org.llamenos.hotline

import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.llamenos.hotline.api.RetryInterceptor
import java.io.IOException

/**
 * Unit tests for RetryInterceptor retry logic.
 *
 * Runs the interceptor in a real OkHttp chain ending in a [FakeServer] that answers with
 * configurable HTTP status codes, so retry behavior is verified without network calls.
 */
class RetryInterceptorTest {

    private val interceptor = RetryInterceptor()

    @Test
    fun `200 response is returned immediately without retry`() {
        val server = FakeServer(listOf(200))
        val response = call(server)

        assertEquals(200, response.code)
        assertEquals(1, server.callCount)
    }

    @Test
    fun `404 client error is not retried`() {
        val server = FakeServer(listOf(404))
        val response = call(server)

        assertEquals(404, response.code)
        assertEquals(1, server.callCount)
    }

    @Test
    fun `401 unauthorized is not retried`() {
        val server = FakeServer(listOf(401))
        val response = call(server)

        assertEquals(401, response.code)
        assertEquals(1, server.callCount)
    }

    @Test
    fun `500 server error retries and succeeds on second attempt`() {
        val server = FakeServer(listOf(500, 200))
        val response = call(server)

        assertEquals(200, response.code)
        assertEquals(2, server.callCount)
    }

    @Test
    fun `502 bad gateway retries and succeeds on third attempt`() {
        val server = FakeServer(listOf(502, 503, 200))
        val response = call(server)

        assertEquals(200, response.code)
        assertEquals(3, server.callCount)
    }

    @Test
    fun `exhausts retries and returns last error response`() {
        val server = FakeServer(listOf(500, 502, 503))
        val response = call(server)

        assertEquals(503, response.code)
        assertEquals(3, server.callCount)
    }

    @Test
    fun `429 too many requests is retried`() {
        val server = FakeServer(listOf(429, 200))
        val response = call(server)

        assertEquals(200, response.code)
        assertEquals(2, server.callCount)
    }

    @Test
    fun `408 request timeout is retried`() {
        val server = FakeServer(listOf(408, 200))
        val response = call(server)

        assertEquals(200, response.code)
        assertEquals(2, server.callCount)
    }

    @Test
    fun `a blast write is sent once, because a second copy is a second message`() {
        val failing = FakeServer(listOf(502, 200))
        val post = Request.Builder().post("{}".toRequestBody())

        assertEquals(502, call(failing, post.url("https://hub.example.com/api/hubs/h1/blasts").build()).code)
        assertEquals(1, failing.callCount)

        val dropping = FakeServer(emptyList(), dropsConnection = true)
        assertThrows(IOException::class.java) {
            call(dropping, post.url("https://hub.example.com/api/hubs/h1/blasts/b1/send").build())
        }
        assertEquals(1, dropping.callCount)
    }

    @Test
    fun `reading blasts, and any other write, is still retried`() {
        for (request in listOf(
            Request.Builder().url("https://hub.example.com/api/hubs/h1/blasts").build(),
            Request.Builder().url("https://hub.example.com/api/hubs/h1/notes").post("{}".toRequestBody()).build(),
        )) {
            val server = FakeServer(listOf(502, 200))
            recordWaits()
            assertEquals(200, call(server, request).code)
            assertEquals(2, server.callCount)
        }
    }

    // ─── Retry-After, and the wait budget ───────────────────────────────────
    //
    // The server's own rate limiters answer 429 with `Retry-After: 60`
    // (apps/worker/routes/invites.ts and middleware/rate-limit.ts). Honouring that
    // literally is what froze the app: two sleeps capped at 30s each, on the OkHttp
    // call thread, with no `callTimeout` on the client to abort them. The onboarding
    // screen has no way to show anything during those ~60s — it just spins.
    //
    // These tests record the requested waits instead of serving them, so they assert
    // the budget rather than the wall clock. The eight tests above assert only call
    // counts and status codes, which is why a minute of blocking was invisible to them.

    @Test
    fun `a 429 asking for a 60s wait is returned to the caller, not slept on`() {
        val server = FakeServer(listOf(429, 429, 429), mapOf("Retry-After" to "60"))
        val waits = recordWaits()

        val response = call(server)

        assertEquals(429, response.code)
        assertEquals(
            "a Retry-After longer than the budget must not be waited out; waits=$waits",
            emptyList<Long>(),
            waits,
        )
        assertEquals("the 429 must be surfaced on the first attempt", 1, server.callCount)
    }

    @Test
    fun `total wait across retries never exceeds the budget`() {
        for (retryAfter in listOf("1", "2", "5", "30", "60", "3600")) {
            val server = FakeServer(listOf(429, 429, 429), mapOf("Retry-After" to retryAfter))
            val waits = recordWaits()

            call(server)

            assertTrue(
                "Retry-After: $retryAfter slept ${waits.sum()}ms, over the " +
                    "${RetryInterceptor.MAX_TOTAL_WAIT_MS}ms budget; waits=$waits",
                waits.sum() <= RetryInterceptor.MAX_TOTAL_WAIT_MS,
            )
        }
    }

    @Test
    fun `a Retry-After inside the budget is still honoured`() {
        val server = FakeServer(listOf(429, 200), mapOf("Retry-After" to "2"))
        val waits = recordWaits()

        val response = call(server)

        assertEquals(200, response.code)
        assertEquals("the server's own 2s backoff must be used", listOf(2_000L), waits)
    }

    @Test
    fun `plain exponential backoff stays within the budget`() {
        val server = FakeServer(listOf(503, 503, 503))
        val waits = recordWaits()

        call(server)

        assertTrue(
            "unheadered backoff slept ${waits.sum()}ms, over the budget; waits=$waits",
            waits.sum() <= RetryInterceptor.MAX_TOTAL_WAIT_MS,
        )
    }

    /** Swap the interceptor's sleep for a recorder: assert the budget, do not serve it. */
    private fun recordWaits(): List<Long> {
        val waits = mutableListOf<Long>()
        interceptor.sleep = { waits += it }
        return waits
    }

    /** One call through a real chain: [interceptor], then [server] in place of the network. */
    private fun call(
        server: FakeServer,
        request: Request = Request.Builder().url("https://hub.example.com/api/test").build(),
    ): Response = OkHttpClient.Builder()
        .addInterceptor(interceptor)
        .addInterceptor(server)
        .build()
        .newCall(request)
        .execute()

    /**
     * Terminal interceptor that answers with preconfigured status codes.
     * Each request that reaches it gets the next status code in the list.
     */
    private class FakeServer(
        private val statusCodes: List<Int>,
        private val responseHeaders: Map<String, String> = emptyMap(),
        private val dropsConnection: Boolean = false,
    ) : Interceptor {
        var callCount = 0
            private set

        override fun intercept(chain: Interceptor.Chain): Response {
            callCount++
            if (dropsConnection) throw IOException("connection reset")
            val code = statusCodes.getOrElse(callCount - 1) { statusCodes.last() }
            return Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_2)
                .code(code)
                .message("Status $code")
                .apply { responseHeaders.forEach { (name, value) -> header(name, value) } }
                .body("{}".toResponseBody("application/json".toMediaType()))
                .build()
        }
    }
}
