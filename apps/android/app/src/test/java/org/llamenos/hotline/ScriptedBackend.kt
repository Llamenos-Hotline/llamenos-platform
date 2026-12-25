package org.llamenos.hotline

import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState

/**
 * A real [ApiService] over a backend that answers in-process, so a test drives the actual
 * request/response path — status, error body and all — without a socket.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ScriptedBackend(private val answer: (Sent) -> Answer) {

    data class Sent(val method: String, val path: String, val query: String?, val body: String)

    data class Answer(val status: Int, val body: String)

    /**
     * Every request that reached the backend, in order. Synchronized: a test may drive requests
     * from several threads at once (a background run beside a user's write).
     */
    val sent: MutableList<Sent> = java.util.Collections.synchronizedList(mutableListOf())

    fun posts(path: String): List<Sent> = synchronized(sent) { sent.filter { it.method == "POST" && it.path == path } }

    val apiService: ApiService

    init {
        val store = InMemoryKeyValueStore()
        store.store(KeystoreService.KEY_HUB_URL, "http://hub.test")
        val activeHubState = mockk<ActiveHubState>(relaxed = true)
        every { activeHubState.activeHubId } returns MutableStateFlow(null)
        val backend = Interceptor { chain ->
            val request = chain.request()
            val body = Buffer().also { request.body?.writeTo(it) }.readUtf8()
            val seen = Sent(request.method, request.url.encodedPath, request.url.encodedQuery, body)
            sent += seen
            val reply = answer(seen)
            Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(reply.status)
                .message("scripted")
                .body(reply.body.toResponseBody("application/json".toMediaType()))
                .build()
        }
        apiService = ApiService(
            authInterceptor = mockk(relaxed = true),
            retryInterceptor = mockk(relaxed = true),
            keystoreService = store,
            activeHubState = activeHubState,
        ).also {
            it.client = OkHttpClient.Builder().addInterceptor(backend).build()
            it.ioDispatcher = UnconfinedTestDispatcher()
        }
    }
}
