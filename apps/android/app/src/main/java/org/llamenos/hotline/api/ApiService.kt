package org.llamenos.hotline.api

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.serializer
import okhttp3.CertificatePinner
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.RequestBody.Companion.toRequestBody
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubMembership
import org.llamenos.hotline.model.AuthMeEventKeysResponse
import org.llamenos.hotline.model.ClearPushTokenRequest
import org.llamenos.hotline.model.HubsListResponse
import org.llamenos.hotline.model.MemberDirectory
import org.llamenos.hotline.model.OkResponse
import org.llamenos.hotline.model.RegisterDeviceRequest
import org.llamenos.hotline.model.RecoveryContributeRequest
import org.llamenos.hotline.model.RecoveryContributeResponse
import org.llamenos.hotline.model.RecoveryEnrollRequest
import org.llamenos.hotline.model.RecoveryEnvelopeRequest
import org.llamenos.hotline.model.RecoveryGroupInfo
import org.llamenos.hotline.model.RecoveryInitiateRequest
import org.llamenos.hotline.model.RecoveryInitiateResponse
import org.llamenos.hotline.model.RecoveryLivenessRequest
import org.llamenos.hotline.model.RecoverySessionStatus
import org.llamenos.hotline.model.RecoveryVerifyRequest
import org.llamenos.hotline.model.RecoveryVerifyResponse
import org.llamenos.hotline.model.VoipTokenRequest
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.telephony.SipConnectionParams
import org.llamenos.protocol.AppendSigchainLinkBody
import org.llamenos.protocol.DistributePukEnvelopesBody
import org.llamenos.protocol.DistributePukEnvelopesResponse
import org.llamenos.protocol.PukEnvelopeResponse
import org.llamenos.protocol.HubChainConflictResponseCode
import org.llamenos.protocol.HubIncidentListResponse
import org.llamenos.protocol.SigchainLinkRecord
import org.llamenos.protocol.SigchainResponse
import java.io.IOException
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

class ApiException(val code: Int, override val message: String) : Exception("HTTP $code: $message") {

    /**
     * The `code` the error body names (`errorResponseSchema.code`), or null when it names none.
     * A status is not one thing: a 409 is a lost race, or a refusal that retrying cannot change.
     */
    val errorCode: String? by lazy {
        runCatching {
            Json.parseToJsonElement(message).jsonObject["code"]?.jsonPrimitive?.takeIf { it.isString }?.content
        }.getOrNull()
    }

    /** A chain append lost its compare-and-set to another writer: re-read, re-sign, try again. */
    val isChainHeadMoved: Boolean
        get() = code == 409 && errorCode == HubChainConflictResponseCode.ChainHeadMoved.value
}

/**
 * A request was made with no hub URL configured: the device is signed out (logout wipes it)
 * or has not finished enrolling, so there is no server to talk to (#2745).
 *
 * An [IOException] on purpose. "Nothing to connect to" is a connectivity failure of exactly
 * the kind every [ApiService] caller already has to survive, and the callers that cannot
 * report it to a user — the singletons on the application scope, where an uncaught exception
 * takes the whole process down — already catch [IOException] around every call. It used to be
 * a bare [IllegalStateException], which no such caller expected: a relay reconnect or
 * incident doorbell landing after logout crashed the app (#2743). Typing it as an I/O failure
 * closes that for every present and future call path, rather than one catch list at a time.
 *
 * Thrown before any socket is opened, so a write is never queued for offline replay.
 */
class HubNotConfiguredException : IOException("Hub URL not configured")

/**
 * A hub-owned resource was requested with no hub active, and the server has said which
 * hubs the user belongs to: there is nothing to browse. See [ApiService.activeHubPath].
 */
class NoActiveHubException : IllegalStateException("No active hub")

/**
 * A hub-owned resource was requested with no hub active because the hub list has not been
 * read yet this session. Not "no hub": the screen is waiting, and reloads when the list
 * settles ([org.llamenos.hotline.hub.launchOnBrowsingChange]).
 */
class HubMembershipPendingException : IllegalStateException("Hub membership not loaded yet")

/**
 * A hub-owned resource was requested with no hub active because the hub list could not be
 * read (#2565). Not "no hub" and never an empty list: nobody knows what the user belongs
 * to, and a screen must report that. Carries the load's own failure.
 */
class HubMembershipUnavailableException(cause: Exception) :
    IllegalStateException(cause.message ?: "Hub membership unavailable", cause)

/**
 * Request tag for public endpoints that prove identity in their body or not at all
 * (invite validation and redemption). [AuthInterceptor] sends these without a signature,
 * so they work before any device key exists, and they are never queued for offline replay.
 */
object UnsignedRequest

/**
 * REST API client for the llamenos Worker backend.
 *
 * Uses OkHttp with [AuthInterceptor] for automatic Schnorr authentication.
 * All requests are executed on [Dispatchers.IO] to avoid blocking the main thread.
 *
 * Serialization uses kotlinx.serialization with lenient JSON parsing
 * (unknown keys are ignored for forward compatibility).
 */
@Singleton
class ApiService @Inject constructor(
    authInterceptor: AuthInterceptor,
    retryInterceptor: RetryInterceptor,
    @PublishedApi internal val keystoreService: KeyValueStore,
    private val activeHubState: ActiveHubState,
) {

    /**
     * Dispatcher used for all HTTP I/O. Defaults to [Dispatchers.IO] in production.
     * Tests may override this to [kotlinx.coroutines.test.UnconfinedTestDispatcher] so that
     * the inline [request] function executes synchronously within the test scheduler instead
     * of dispatching to a real thread pool (which races with [advanceUntilIdle]).
     */
    @PublishedApi
    internal var ioDispatcher: CoroutineContext = Dispatchers.IO

    @PublishedApi
    internal var client: OkHttpClient = OkHttpClient.Builder()
        .addInterceptor(retryInterceptor)
        .addInterceptor(authInterceptor)
        .certificatePinner(certificatePinner)
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    companion object {
        /** Initial no-op pinner — replaced when the hub URL is configured. */
        val certificatePinner: CertificatePinner = CertificatePinner.DEFAULT
    }

    /**
     * Offline write queue. Set by [LlamenosApp] after initialization.
     * When a write request fails with a network error, the operation is
     * automatically enqueued for replay when connectivity is restored.
     */
    var offlineQueue: OfflineQueue? = null

    /**
     * Rebuild the OkHttpClient with certificate pinning for the given hub hostname.
     * Called when the hub URL is configured (e.g. during onboarding or hub switch).
     *
     * Skips pinning for localhost / 127.0.0.1 (local development).
     *
     * The pin set and the localhost exemption are decided by [CertificatePins]; this only
     * applies the result. There is deliberately no pin-hash parameter here.
     *
     * @param hostname The hub server hostname (e.g. "app.example.org")
     */
    fun configurePinning(hostname: String) {
        client = client.newBuilder()
            .certificatePinner(CertificatePins.pinnerFor(hostname))
            .build()
    }

    @PublishedApi
    internal val json: Json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
        isLenient = true
    }

    /**
     * Execute an HTTP request and deserialize the response body.
     *
     * @param T The expected response type (must be @Serializable)
     * @param method HTTP method (GET, POST, PUT, DELETE, PATCH)
     * @param path API path (e.g., "/api/v1/identity")
     * @param body Optional request body (will be JSON-serialized)
     * @param signed false for public endpoints; see [UnsignedRequest]
     * @return Deserialized response of type T
     * @throws ApiException on non-2xx responses
     * @throws IOException on network errors, and [HubNotConfiguredException] (an [IOException])
     *   when there is no hub URL
     */
    suspend inline fun <reified T> request(
        method: String,
        path: String,
        body: Any? = null,
        signed: Boolean = true,
    ): T = withContext(ioDispatcher) {
        val baseUrl = getBaseUrl()
        val url = "$baseUrl$path"

        val mediaType = "application/json; charset=utf-8".toMediaType()
        val requestBody = body?.let { bodyValue ->
            val serializer = serializer(bodyValue::class.java)
            @Suppress("UNCHECKED_CAST")
            json.encodeToString(serializer as kotlinx.serialization.SerializationStrategy<Any>, bodyValue)
                .toRequestBody(mediaType)
        }

        val httpMethod = method.uppercase()
        val request = Request.Builder()
            .url(url)
            .method(
                httpMethod,
                when {
                    requestBody != null -> requestBody
                    httpMethod in listOf("POST", "PUT", "PATCH") -> "".toRequestBody(mediaType)
                    else -> null
                }
            )
            .apply { if (!signed) tag(UnsignedRequest::class.java, UnsignedRequest) }
            .build()

        // Who this request is made as, read before it goes: it is queued for that identity only,
        // however long it takes to fail (#3695).
        val signedBy = offlineQueue?.currentIdentity()
        val response = try {
            client.newCall(request).execute()
        } catch (e: IOException) {
            // On network error for write operations, enqueue for offline replay — never an
            // identity-class write, which fails and is retried from the server's state (#4083).
            if (signed && OfflineQueue.isQueueable(path, httpMethod)) {
                val bodyString = body?.let { bodyValue ->
                    val serializer = serializer(bodyValue::class.java)
                    @Suppress("UNCHECKED_CAST")
                    json.encodeToString(serializer as kotlinx.serialization.SerializationStrategy<Any>, bodyValue)
                }
                offlineQueue?.enqueue(path, httpMethod, bodyString, signedBy)
            }
            throw e
        }

        val responseBody = response.use {
            throwUnlessSuccessful(it)
            it.body.string()
        }

        json.decodeFromString<T>(responseBody)
    }

    /**
     * Execute a request that returns no meaningful body (e.g., DELETE).
     */
    suspend fun requestNoContent(
        method: String,
        path: String,
        body: Any? = null,
        signed: Boolean = true,
    ): Unit = withContext(ioDispatcher) {
        val baseUrl = getBaseUrl()
        val url = "$baseUrl$path"

        val mediaType = "application/json; charset=utf-8".toMediaType()
        val requestBody = body?.let { bodyValue ->
            val serializer = serializer(bodyValue::class.java)
            @Suppress("UNCHECKED_CAST")
            json.encodeToString(serializer as kotlinx.serialization.SerializationStrategy<Any>, bodyValue)
                .toRequestBody(mediaType)
        }

        val httpMethod = method.uppercase()
        val request = Request.Builder()
            .url(url)
            .method(
                httpMethod,
                when {
                    requestBody != null -> requestBody
                    httpMethod in listOf("POST", "PUT", "PATCH") -> "".toRequestBody(mediaType)
                    else -> null
                }
            )
            .apply { if (!signed) tag(UnsignedRequest::class.java, UnsignedRequest) }
            .build()

        // Who this request is made as, read before it goes: it is queued for that identity only,
        // however long it takes to fail (#3695).
        val signedBy = offlineQueue?.currentIdentity()
        val response = try {
            client.newCall(request).execute()
        } catch (e: IOException) {
            // On network error for write operations, enqueue for offline replay — never an
            // identity-class write, which fails and is retried from the server's state (#4083).
            if (signed && OfflineQueue.isQueueable(path, httpMethod)) {
                val bodyString = body?.let { bodyValue ->
                    val serializer = serializer(bodyValue::class.java)
                    @Suppress("UNCHECKED_CAST")
                    json.encodeToString(serializer as kotlinx.serialization.SerializationStrategy<Any>, bodyValue)
                }
                offlineQueue?.enqueue(path, httpMethod, bodyString, signedBy)
            }
            throw e
        }

        response.use { throwUnlessSuccessful(it) }
    }

    /**
     * Execute a request with a pre-serialized JSON string body.
     *
     * Used by [OfflineQueue] during replay — the body was already serialized
     * when the operation was originally enqueued, so we send it as-is.
     *
     * @param method HTTP method
     * @param path API path
     * @param rawJsonBody Pre-serialized JSON string, or null
     */
    suspend fun requestRawNoContent(
        method: String,
        path: String,
        rawJsonBody: String? = null,
    ): Unit = withContext(ioDispatcher) {
        val baseUrl = getBaseUrl()
        val url = "$baseUrl$path"

        val mediaType = "application/json; charset=utf-8".toMediaType()
        val httpMethod = method.uppercase()
        val requestBody = rawJsonBody?.toRequestBody(mediaType)

        val request = Request.Builder()
            .url(url)
            .method(
                httpMethod,
                when {
                    requestBody != null -> requestBody
                    httpMethod in listOf("POST", "PUT", "PATCH") -> "".toRequestBody(mediaType)
                    else -> null
                }
            )
            .build()

        val response = client.newCall(request).execute()

        response.use { throwUnlessSuccessful(it) }
    }

    /**
     * Execute a request whose response is binary — call-recording audio — and return the
     * body bytes. Signed exactly like [request]: the [AuthInterceptor] sits on [client], which
     * is why audio is fetched here rather than handed to a media player as a bare URL.
     */
    suspend fun requestBytes(
        method: String,
        path: String,
    ): ByteArray = withContext(ioDispatcher) {
        val request = Request.Builder()
            .url("${getBaseUrl()}$path")
            .method(method.uppercase(), null)
            .build()

        client.newCall(request).execute().use { response ->
            throwUnlessSuccessful(response)
            response.body.bytes()
        }
    }

    /**
     * Throw [ApiException] for a non-2xx [response]. The caller closes it — every helper here
     * wraps the response in `use`: a success response whose body is never read still holds its
     * connection until closed, and before this each no-content call leaked one.
     */
    @PublishedApi
    internal fun throwUnlessSuccessful(response: Response) {
        if (!response.isSuccessful) {
            throw ApiException(response.code, response.body.string())
        }
    }

    /**
     * The currently active hub ID, or null when none is selected. For request
     * bodies on non-hub-scoped routes (e.g. POST /api/invites) that still name
     * a hub — paths use [hp] instead.
     */
    fun activeHubIdOrNull(): String? = activeHubState.activeHubId.value

    /**
     * Returns the path prefixed with /hubs/{activeHubId}.
     * Falls back to the bare path if no hub is currently active.
     */
    fun hp(path: String): String = hubPath(activeHubState.activeHubId.value, path)

    /**
     * Returns the path prefixed with /hubs/{activeHubId}, for a resource that
     * belongs to a hub and has NO unscoped route: notes, reports, contacts and
     * the audit log (#2395). Unlike [hp] it never falls back to the bare path —
     * the server refuses that path, and a request with no hub in it would be a
     * request for every hub's rows.
     *
     * With no hub active, WHY decides what is thrown, and the three are deliberately not
     * related: a caller that settles on an empty list for [NoActiveHubException] cannot
     * catch the others by accident (#2565).
     *
     * @throws NoActiveHubException when the user belongs to no hub — nothing to browse.
     * @throws HubMembershipPendingException when the hub list has not been read yet.
     * @throws HubMembershipUnavailableException when the hub list could not be read.
     */
    fun activeHubPath(path: String): String = hubPath(activeHubIdOrThrow(), path)

    /** The hub being browsed, or the error that says why there is none. */
    fun activeHubIdOrThrow(): String =
        activeHubState.activeHubId.value
            ?: throw when (val membership = activeHubState.membership.value) {
                HubMembership.Loaded -> NoActiveHubException()
                HubMembership.Unknown -> HubMembershipPendingException()
                is HubMembership.Failed -> HubMembershipUnavailableException(membership.cause)
            }

    /**
     * Returns the path prefixed with /hubs/{hubId} — for acting on a call or
     * conversation that belongs to a specific hub, which need not be the one being
     * browsed. Falls back to the bare path when [hubId] is null.
     */
    fun hubPath(hubId: String?, path: String): String {
        require(path.startsWith("/")) { "hubPath() path must start with '/': $path" }
        if (hubId == null) return path
        return if (path.startsWith("/api/")) {
            "/api/hubs/$hubId${path.removePrefix("/api")}"
        } else {
            "/hubs/$hubId$path"
        }
    }

    // ---- Device registration API ----

    /**
     * Register or update this device on the backend: its identity keys
     * (the server seals records to [RegisterDeviceRequest.x25519Pubkey]), its
     * UnifiedPush endpoint ([RegisterDeviceRequest.pushToken], the full ntfy
     * endpoint URL), or both. The server merges by `ed25519Pubkey`, so the two
     * halves can arrive in separate calls. Idempotent.
     */
    suspend fun registerDevice(body: RegisterDeviceRequest): Unit =
        requestNoContent("POST", "/api/devices/register", body)

    /** The user's sigchain, as the server stores it (`GET /api/users/:pubkey/sigchain`). */
    suspend fun getSigchain(userPubkey: String): SigchainResponse =
        request("GET", "/api/users/$userPubkey/sigchain")

    /**
     * Append a signed link to the caller's own sigchain. The server verifies
     * continuity, the canonical hash and the signature, and — for a genesis
     * or device_add — the whole chain through packages/crypto (#2496).
     */
    suspend fun appendSigchainLink(userPubkey: String, body: AppendSigchainLinkBody): SigchainLinkRecord =
        request("POST", "/api/users/$userPubkey/sigchain", body)

    /** Store PUK seed envelopes for devices the caller's sigchain authorises. */
    suspend fun distributePukEnvelopes(body: DistributePukEnvelopesBody): DistributePukEnvelopesResponse =
        request("POST", "/api/puk/envelopes", body)

    /** The newest PUK envelope the server stores for [deviceId], a sigchain device ID of the caller's. */
    suspend fun getPukEnvelope(deviceId: String): PukEnvelopeResponse =
        request("GET", "/api/puk/envelopes/${java.net.URLEncoder.encode(deviceId, "UTF-8").replace("+", "%20")}")

    /**
     * Remove this device's push endpoint from the backend.
     * Called when the UnifiedPush distributor unregisters this device,
     * so the backend stops attempting delivery to the stale endpoint.
     */
    suspend fun clearPushEndpoint(pushToken: String): Unit =
        requestNoContent("DELETE", "/api/devices/push-token", ClearPushTokenRequest(pushToken))

    /**
     * Register this device's VoIP call-wake token on the backend.
     * On Android the token is the same UnifiedPush endpoint URL sent as
     * [RegisterDeviceRequest.pushToken] — the incoming-call ring path reads
     * only `voipToken`, so an endpoint registered solely via
     * [registerDevice] can never ring the phone (#955).
     */
    suspend fun registerVoipToken(body: VoipTokenRequest): Unit =
        requestNoContent("POST", "/api/devices/voip-token", body)

    /**
     * Hubs visible to the current user: the hubs they are a member of (a super admin sees
     * every active hub). This is the member-hub list for multi-hub routing.
     */
    suspend fun getHubs(): HubsListResponse = request("GET", "/api/hubs")

    /**
     * The open incidents in [hubId] the caller is responsible for (B-INCIDENTS). The
     * server filters by the caller's permissions in that hub; the client renders what
     * comes back and never decides reach itself.
     */
    suspend fun getOpenIncidents(hubId: String): HubIncidentListResponse =
        request("GET", hubPath(hubId, "/api/incidents?open=true"))

    /**
     * The account-wide relay event keys (current and previous UTC-day epoch) from
     * `GET /api/auth/me`, plus the admin decryption pubkey.
     */
    suspend fun getAuthMe(): AuthMeEventKeysResponse = request("GET", "/api/auth/me")

    /**
     * The member directory of the hub being browsed (GET /api/hubs/{hubId}/identity/members).
     *
     * Hub-scoped on purpose: the unscoped route needs the global `users:read`, which a hub admin
     * does not hold, and it resolves admin-vs-volunteer globally rather than in this hub's
     * context. Throws [IllegalStateException] when no hub is active — it never falls back to
     * the unscoped path, which would turn a missing hub into a 403.
     */
    suspend fun getMemberDirectory(): MemberDirectory {
        val hubId = checkNotNull(activeHubIdOrNull()) {
            "The member directory is hub-scoped, but no hub is active"
        }
        return request("GET", "/api/hubs/$hubId/identity/members")
    }

    // ---- Telephony API ----

    /**
     * SIP credentials for in-app calling (Linphone). Not hub-scoped: the server derives them
     * from the platform telephony provider. Responds 400 when the user's call preference is
     * phone-only or the provider has no SIP endpoint, and 404 when no provider is configured.
     */
    suspend fun getSipConnectionParams(): SipConnectionParams = request("GET", "/api/telephony/sip-token")

    // ---- Recovery Group API ----

    suspend fun enrollRecoveryGroup(body: RecoveryEnrollRequest): OkResponse =
        request("POST", "/api/recovery-group/enroll", body)

    suspend fun getRecoveryGroup(hubId: String): RecoveryGroupInfo =
        request("GET", "/api/recovery-group/$hubId")

    suspend fun initiateRecovery(body: RecoveryInitiateRequest): RecoveryInitiateResponse =
        request("POST", "/api/recovery-group/initiate", body)

    suspend fun verifyRecoveryCode(body: RecoveryVerifyRequest): RecoveryVerifyResponse =
        request("POST", "/api/recovery-group/initiate/verify", body)

    suspend fun getRecoverySession(sessionId: String): RecoverySessionStatus =
        request("GET", "/api/recovery-group/session/$sessionId")

    suspend fun contributeRecoveryShare(
        sessionId: String,
        body: RecoveryContributeRequest,
    ): RecoveryContributeResponse =
        request("POST", "/api/recovery-group/session/$sessionId/contribute", body)

    suspend fun cancelRecoverySession(sessionId: String): OkResponse =
        request("POST", "/api/recovery-group/session/$sessionId/cancel")

    suspend fun storeUserRecoveryEnvelope(body: RecoveryEnvelopeRequest): OkResponse =
        request("POST", "/api/recovery-group/user-envelope", body)

    suspend fun submitShareLivenessProof(body: RecoveryLivenessRequest): OkResponse =
        request("POST", "/api/recovery-group/shares/liveness", body)

    /** Tracks the hostname the pinner was last configured for. */
    @PublishedApi
    internal var pinnedHostname: String? = null

    /**
     * Get the configured hub URL from secure storage.
     * Lazily configures certificate pinning on first call or when the hub URL changes.
     *
     * @throws HubNotConfiguredException when no hub URL is stored
     */
    @PublishedApi
    internal fun getBaseUrl(): String {
        val url = keystoreService.retrieve(KeystoreService.KEY_HUB_URL)
            ?: throw HubNotConfiguredException()

        // Extract hostname and configure pinning if needed
        val hostname = CertificatePins.hostOf(url)
        if (hostname != pinnedHostname) {
            configurePinning(hostname)
            pinnedHostname = hostname
        }

        return url
    }
}
