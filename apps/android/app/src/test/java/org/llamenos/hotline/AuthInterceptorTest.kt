package org.llamenos.hotline

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.llamenos.hotline.api.AuthInterceptor
import org.llamenos.hotline.api.DeviceAccessMonitor
import org.llamenos.hotline.api.UnsignedRequest
import org.llamenos.hotline.crypto.CryptoService

/**
 * Unit tests for [AuthInterceptor] (M30: synthetic 401 on signing failure).
 *
 * Verifies that the interceptor returns a synthetic 401 response instead of
 * dispatching an unauthenticated request when the CryptoService is locked
 * or signing fails.
 */
class AuthInterceptorTest {

    private lateinit var cryptoService: CryptoService
    private lateinit var interceptor: AuthInterceptor

    private val request = Request.Builder()
        .url("https://hub.example.com/api/test")
        .build()

    @Before
    fun setup() {
        cryptoService = CryptoService()
        interceptor = AuthInterceptor(cryptoService, DeviceAccessMonitor(InMemoryKeyValueStore()))
    }

    @Test
    fun `returns synthetic 401 when crypto service is locked`() {
        // CryptoService is not unlocked (no key loaded)
        val result = execute()

        assertEquals(401, result.response.code)
        assertEquals("Authentication failed", result.response.message)
        assertEquals(0, result.dispatched) // Should NOT dispatch the request
    }

    @Test
    fun `returns synthetic 401 when native lib not loaded`() {
        // Even if we set test key state, nativeLibLoaded is false in JVM tests,
        // so createAuthTokenSync will throw IllegalStateException
        cryptoService.setTestKeyState(
            signing = "a".repeat(64),
            encryption = "b".repeat(64),
            device = "test-device-id",
        )

        val result = execute()

        // The interceptor catches the exception and returns synthetic 401
        assertEquals(401, result.response.code)
        assertEquals("Authentication failed", result.response.message)
        assertEquals(0, result.dispatched) // Should NOT dispatch the request
    }

    @Test
    fun `dispatches a request tagged unsigned without an authorization header`() {
        val result = execute(request.newBuilder().tag(UnsignedRequest::class.java, UnsignedRequest).build())

        assertEquals(1, result.dispatched)
        assertEquals(200, result.response.code)
        assertNull(result.response.request.header("Authorization"))
    }

    @Test
    fun `synthetic 401 response has correct protocol and request`() {
        val response = execute().response

        assertEquals(Protocol.HTTP_1_1, response.protocol)
        assertEquals("https://hub.example.com/api/test", response.request.url.toString())
    }

    @Test
    fun `synthetic 401 response has empty body`() {
        val response = execute().response

        assertEquals("", response.body.string())
    }

    @Test
    fun `synthetic 401 has no authorization header on request`() {
        val response = execute().response

        // The original request should NOT have been modified
        assertNull(response.request.header("Authorization"))
    }

    private class Result(val response: Response, val dispatched: Int)

    /**
     * Runs [request] through a real OkHttp chain: [interceptor], then a terminal interceptor that
     * counts what reaches it and answers itself, so nothing goes to the network.
     */
    private fun execute(request: Request = this.request): Result {
        var dispatched = 0
        val client = OkHttpClient.Builder()
            .addInterceptor(interceptor)
            .addInterceptor { chain ->
                dispatched++
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_2)
                    .code(200)
                    .message("OK")
                    .body("{}".toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()
        val response = client.newCall(request).execute()
        return Result(response, dispatched)
    }
}
