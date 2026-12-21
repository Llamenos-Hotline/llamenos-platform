package org.llamenos.hotline.api

import androidx.annotation.VisibleForTesting
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.hub.HubActivityService
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.LlamenosEvent
import org.llamenos.hotline.service.AttributedHubEvent
import org.llamenos.protocol.CryptoLabels
import org.llamenos.protocol.HubIncidentRelayEvent
import org.llamenos.protocol.HubKeysRelayEvent
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

/**
 * WebSocket client for the Llamenos relay protocol
 * (`packages/protocol/schemas/ws-messages.ts`):
 *
 *   connect → `{type:"challenge"}` → Ed25519 `{type:"auth"}`
 *           → `{type:"authenticated", hubs}` → `{type:"subscribe", hubId, kinds}`
 *             per member hub → `{type:"event", hubId, kind, payload, epoch, ts, sig}`
 *
 * The endpoint is the one the server advertises as `wsRelayUrl` in
 * `GET /api/config` (currently `/ws`), resolved against the configured hub URL.
 *
 * Multi-hub routing axiom: every hub the server lists in `authenticated` is
 * subscribed, and each event is attributed by the `hubId` in its envelope —
 * the active hub is never consulted for routing, and no event is dropped or
 * relabelled because of it.
 *
 * Implements automatic reconnection with exponential backoff.
 */
@Singleton
class WebSocketService @Inject constructor(
    private val cryptoService: CryptoService,
    private val keystoreService: KeyValueStore,
    private val hubActivityService: HubActivityService,
    private val apiService: ApiService,
) {

    enum class ConnectionState {
        DISCONNECTED,
        CONNECTING,
        CONNECTED,
        RECONNECTING,
    }

    companion object {
        /** `KIND_HUB_INCIDENT` (packages/shared/event-kinds.ts): the incident doorbell. */
        const val KIND_HUB_INCIDENT = 1050

        /** `KIND_HUB_KEYS` (packages/shared/event-kinds.ts): a hub's chain or grants changed (#2961). */
        const val KIND_HUB_KEYS = 1060

        /**
         * Relay event kinds subscribed on every member hub: call ring/update/voicemail,
         * new message, conversation assigned, hub incident, hub keys, presence. Mirrors desktop and iOS.
         */
        val RELAY_EVENT_KINDS = listOf(1000, 1001, 1002, 1010, 1011, KIND_HUB_INCIDENT, KIND_HUB_KEYS, 20000)

        /** Strict: an incident doorbell carrying anything beyond `{incidentId, state}` is dropped. */
        private val strictJson = Json { ignoreUnknownKeys = false }

        /**
         * Defensive filter for the server's pseudo-hub. The current server never
         * lists one (`lookupUserHubs` returns real memberships only), but iOS guards
         * the same way so all mobile clients behave identically if one appears.
         */
        const val GLOBAL_PSEUDO_HUB_ID = "global"

        private const val KEY_REFRESH_MIN_INTERVAL_MS = 30_000L

        /**
         * Map the server-advertised relay endpoint (`wsRelayUrl`, e.g. `/ws`) onto a
         * WebSocket URL against the configured hub URL.
         *
         * TLS is mandatory: `https` maps to `wss`. Cleartext `http`/`ws` resolves
         * only in debug builds (local development and CI emulators) — in release
         * builds a cleartext relay would expose all communications (H33), so the
         * result is null and no connection is attempted.
         */
        @VisibleForTesting
        internal fun relayWebSocketUrl(hubUrl: String, advertised: String?, isDebug: Boolean): String? {
            val trimmed = advertised?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val base = hubUrl.trimEnd('/')
            val resolved = if (trimmed.startsWith("/")) base + trimmed else trimmed
            return when {
                resolved.startsWith("https://") -> "wss://" + resolved.removePrefix("https://")
                resolved.startsWith("wss://") -> resolved
                (resolved.startsWith("http://") || resolved.startsWith("ws://")) && isDebug ->
                    "ws://" + resolved.removePrefix("http://").removePrefix("ws://")
                else -> null
            }
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val json = Json { ignoreUnknownKeys = true }

    private var webSocket: WebSocket? = null
    private var reconnectJob: Job? = null
    private var reconnectAttempt = 0

    /** Bumped per socket so a closing socket's late callbacks cannot clobber its successor's state. */
    @Volatile
    private var socketGeneration = 0

    /** The hubs the relay listed when this socket authenticated — the ones subscribed. */
    @Volatile
    private var subscribedHubs: Set<String> = emptySet()

    /**
     * The hubs this socket subscribed to when it last authenticated: the hubs it hears
     * from once [connectionState] is CONNECTED. An event any of them published before that
     * never arrives, so a screen that follows events re-reads these hubs on CONNECTED.
     */
    val subscribedHubIds: Set<String> get() = subscribedHubs

    /** Hubs a membership re-authentication was already spent on, so one the relay will not list cannot loop. */
    private var membershipReauthAttempted: Set<String> = emptySet()

    private val keyRefreshMutex = Mutex()
    private var lastKeyRefreshMs = 0L

    @Volatile
    private var authenticated = false

    @Volatile
    private var intentionalDisconnect = false

    private val _connectionState = MutableStateFlow(ConnectionState.DISCONNECTED)
    val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

    private val _typedEvents = MutableSharedFlow<AttributedHubEvent<LlamenosEvent>>(extraBufferCapacity = 64)

    /**
     * Typed application events parsed from relay messages.
     *
     * Each event is wrapped in [AttributedHubEvent] carrying the `hubId` from the
     * server envelope — the authoritative origin of the event, independent of which
     * hub is active in the UI. Subscribers must not discard events from non-active
     * hubs; the active hub controls browsing context only.
     */
    val typedEvents: SharedFlow<AttributedHubEvent<LlamenosEvent>> = _typedEvents.asSharedFlow()

    /**
     * The server's Ed25519 key from `GET /api/config`, refreshed on every connect.
     * Wipe frames are verified against it; without it no wipe is accepted.
     */
    @Volatile
    private var serverPubkey: String? = null

    /** The signing pubkey this socket authenticated with — the server's routing key for it. */
    @Volatile
    private var authenticatedPubkey: String? = null

    // Replay 1: a verified wipe must reach the wipe handler even if it subscribes
    // after the frame arrived (activity recreation). Re-running a wipe is harmless.
    private val _deviceWipes = MutableSharedFlow<DeviceWipeCommand>(replay = 1)

    /**
     * Remote wipe commands aimed at this device. Only frames that pass
     * [DeviceWipeVerifier] — server signature, target and freshness — are emitted;
     * a wipe is never derived from an ordinary hub event.
     */
    val deviceWipes: SharedFlow<DeviceWipeCommand> = _deviceWipes.asSharedFlow()

    /**
     * Store server event keys in Rust memory after authentication.
     * Keys never touch JVM memory.
     */
    fun setServerEventKeys(keys: List<org.llamenos.core.ServerEventKey>) {
        cryptoService.setServerEventKeys(keys)
    }

    private val client = OkHttpClient.Builder()
        .readTimeout(0, TimeUnit.MILLISECONDS) // No read timeout for WebSocket
        .pingInterval(30, TimeUnit.SECONDS)
        .build()

    /**
     * Connect to the relay endpoint advertised by the server.
     * Authenticates via the challenge-response handshake, then subscribes to
     * every hub the server reports this device user as a member of.
     */
    fun connect() {
        if (_connectionState.value == ConnectionState.CONNECTED ||
            _connectionState.value == ConnectionState.CONNECTING
        ) {
            return
        }

        scope.launch {
            intentionalDisconnect = false
            val relayUrl = resolveRelayUrl()
            // disconnect() ran while the relay address was being resolved.
            if (intentionalDisconnect) return@launch
            if (relayUrl == null) {
                _connectionState.value = ConnectionState.DISCONNECTED
                scheduleReconnect()
                return@launch
            }
            openSocket(relayUrl)
        }
    }

    /**
     * Resolve the relay WebSocket URL from the server-advertised `wsRelayUrl`
     * (`GET /api/config`) against the configured hub URL. Returns null when the
     * server advertises no relay, the config fetch fails, or the endpoint fails
     * the TLS transport rule — the caller then retries via reconnect backoff.
     */
    internal suspend fun resolveRelayUrl(): String? {
        val hubUrl = keystoreService.retrieve(KeystoreService.KEY_HUB_URL) ?: return null
        val config = try {
            apiService.request<AppConfigResponse>("GET", "/api/config")
        } catch (e: Exception) {
            AppLog.w("WebSocketService", "Relay config fetch failed", cause = e)
            null
        }
        serverPubkey = config?.serverPubkey
        val advertised = config?.wsRelayUrl
        val url = relayWebSocketUrl(hubUrl, advertised, org.llamenos.hotline.BuildConfig.DEBUG)
        if (url == null && advertised != null) {
            AppLog.e("WebSocketService", "Refusing relay connection: endpoint is not TLS-protected")
        }
        return url
    }

    private fun openSocket(relayUrl: String) {
        _connectionState.value = ConnectionState.CONNECTING
        authenticated = false
        authenticatedPubkey = null
        val generation = ++socketGeneration

        // Apply the same app-level certificate pinning as ApiService for the relay
        // host, so operator-customised deployments are pinned on the WS leg too.
        // Loopback stays unpinned for local development.
        val host = runCatching { java.net.URI(relayUrl).host }.getOrNull()
        val wsClient = if (host == null || host == "localhost" || host == "127.0.0.1") {
            client
        } else {
            client.newBuilder().certificatePinner(CertificatePins.buildPinner(host)).build()
        }

        val request = Request.Builder()
            .url(relayUrl)
            .build()

        webSocket = wsClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                reconnectAttempt = 0
                // Stay CONNECTING until the auth handshake completes — CONNECTED
                // means the relay is usable (authenticated + subscribed).
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleSocketMessage(generation, text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                if (generation != socketGeneration) return
                authenticated = false
                _connectionState.value = ConnectionState.DISCONNECTED
                // Server-initiated closes (e.g. 4001 auth timeout) must reconnect —
                // only an explicit disconnect() stays down.
                if (!intentionalDisconnect) scheduleReconnect()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (generation != socketGeneration) return
                authenticated = false
                _connectionState.value = ConnectionState.DISCONNECTED
                scheduleReconnect()
            }
        })
    }

    /**
     * Disconnect from the relay and cancel any pending reconnection.
     *
     * Synchronous on purpose: identity destruction (logout, panic wipe, remote wipe) calls
     * this before it clears storage, so by the time the hub URL and keys are gone the socket
     * is retired — its late frames are dropped ([socketGeneration]) and no reconnect can
     * start a new handshake for the destroyed identity.
     */
    fun disconnect() {
        intentionalDisconnect = true
        reconnectJob?.cancel()
        reconnectJob = null
        socketGeneration++
        webSocket?.close(1000, "Client disconnect")
        webSocket = null
        authenticated = false
        subscribedHubs = emptySet()
        membershipReauthAttempted = emptySet()
        _connectionState.value = ConnectionState.DISCONNECTED
        reconnectAttempt = 0
    }

    /** The generation of the socket opened last; a frame from any other is stale. */
    @VisibleForTesting
    internal val currentSocketGeneration: Int get() = socketGeneration

    /**
     * A frame from the socket opened as [generation].
     *
     * A socket this service already closed keeps delivering whatever the server sent before
     * its close frame — including an `authenticated` reply to a handshake that was in flight
     * at logout. Acting on it would announce CONNECTED, and so re-read every hub, for an
     * identity that no longer exists (#2527), so a superseded socket's frames are dropped.
     */
    @VisibleForTesting
    internal fun handleSocketMessage(generation: Int, text: String) {
        if (generation != socketGeneration) return
        handleServerMessage(text)
    }

    @VisibleForTesting
    internal fun handleServerMessage(text: String) {
        val obj = try {
            json.parseToJsonElement(text).jsonObject
        } catch (_: Exception) {
            return
        }
        when (obj["type"]?.jsonPrimitive?.content) {
            "challenge" -> {
                val nonce = obj["nonce"]?.jsonPrimitive?.content ?: return
                handleChallenge(nonce)
            }
            "authenticated" -> {
                val hubs = obj["hubs"]?.jsonArray?.mapNotNull {
                    runCatching { it.jsonPrimitive.content }.getOrNull()
                } ?: emptyList()
                handleAuthenticated(hubs)
            }
            "event" -> handleEventMessage(obj)
            "device:wipe" -> handleDeviceWipe(obj)
            "subscribed", "unsubscribed", "pong" -> {
                // Confirmations and keepalives need no action.
            }
            "error" -> {
                val code = obj["code"]?.jsonPrimitive?.content
                if (code == "auth_failed") {
                    authenticated = false
                    AppLog.e(
                        "WebSocketService",
                        "Relay auth failed",
                        detail = obj["message"]?.jsonPrimitive?.content,
                    )
                }
            }
        }
    }

    /**
     * Answer the server's auth challenge: sign
     * `LABEL_WS_CHALLENGE:{pubkey}:{nonce}:{ts}` with the device Ed25519 key
     * (via Rust — the private key never crosses JNI) and send `{type:"auth"}`.
     */
    private fun handleChallenge(nonce: String) {
        val pubkey = cryptoService.signingPubkeyHex ?: return
        val ts = System.currentTimeMillis()
        val signedMessage = "${CryptoLabels.LABEL_WS_CHALLENGE}:$pubkey:$nonce:$ts"
        val messageHex = signedMessage.toByteArray(Charsets.UTF_8)
            .joinToString("") { "%02x".format(it) }
        val sig = cryptoService.ed25519Sign(messageHex) ?: return
        authenticatedPubkey = pubkey

        val authMessage = buildJsonObject {
            put("type", "auth")
            put("pubkey", pubkey)
            put("nonce", nonce)
            put("ts", ts)
            put("sig", sig)
        }
        webSocket?.send(authMessage.toString())
    }

    /**
     * A remote wipe frame. Emitted only once [DeviceWipeVerifier] accepts it; anything
     * else is logged and dropped — a forged or misdirected wipe must not destroy keys.
     */
    private fun handleDeviceWipe(obj: kotlinx.serialization.json.JsonObject) {
        val command = DeviceWipeVerifier.verify(
            frame = obj,
            devicePubkey = authenticatedPubkey,
            serverPubkey = serverPubkey,
            nowMs = System.currentTimeMillis(),
            verifySignature = cryptoService::ed25519Verify,
        )
        if (command == null) {
            AppLog.e("WebSocketService", "Rejected unverifiable device:wipe frame")
            return
        }
        scope.launch { _deviceWipes.emit(command) }
    }

    /**
     * Auth succeeded: subscribe to every member hub from the server's
     * authoritative list, never only the active hub (multi-hub routing axiom).
     */
    private fun handleAuthenticated(hubs: List<String>) {
        authenticated = true
        subscribedHubs = hubs.filter { it != GLOBAL_PSEUDO_HUB_ID }.toSet()
        for (hubId in subscribedHubs) {
            sendSubscribe(hubId, RELAY_EVENT_KINDS)
        }
        // Announced last: a screen re-reads [subscribedHubIds] on CONNECTED, so they must be
        // this socket's, and its subscriptions already on the wire ahead of that read.
        _connectionState.value = ConnectionState.CONNECTED
    }

    /**
     * Pick up hub memberships gained since this socket authenticated.
     *
     * The relay lists a user's hubs once, in its `authenticated` reply, and never announces
     * a later membership; a subscription is admitted only for hubs the user belonged to at
     * authentication (or at the relay's periodic revalidation, which is also silent). A
     * volunteer added to a second hub while the app is open would otherwise never hear from
     * it until the socket happened to drop. So when the authoritative member-hub list
     * ([memberHubIds], from `GET /api/hubs`) names a hub this socket is not subscribed to,
     * re-authenticate: the new handshake lists the current membership.
     *
     * A hub the relay still will not list after one re-authentication (a super admin sees
     * every hub in the list but is a member of few) does not trigger another.
     *
     * @return whether a re-authentication was started.
     */
    @Synchronized
    fun syncMemberHubs(memberHubIds: Collection<String>): Boolean {
        if (!authenticated) return false // the next authentication lists the current membership
        val missing = memberHubIds.filter { it != GLOBAL_PSEUDO_HUB_ID && it !in subscribedHubs }.toSet()
        if (missing.isEmpty() || (missing - membershipReauthAttempted).isEmpty()) return false
        membershipReauthAttempted = membershipReauthAttempted + missing
        AppLog.i(
            "WebSocketService",
            "Re-authenticating to subscribe to newly joined hubs",
            detail = "${missing.size} newly joined hub(s)",
        )
        val stale = webSocket
        webSocket = null
        socketGeneration++
        authenticated = false
        _connectionState.value = ConnectionState.RECONNECTING
        stale?.close(1000, "Hub membership changed")
        scheduleReconnect()
        return true
    }

    private fun sendSubscribe(hubId: String, kinds: List<Int>) {
        val message = buildJsonObject {
            put("type", "subscribe")
            put("hubId", hubId)
            putJsonArray("kinds") { kinds.forEach { add(it) } }
        }
        webSocket?.send(message.toString())
    }

    /**
     * Handle a relay event envelope. The envelope's `hubId` is the source of
     * truth for attribution, and the active hub is never used as a fallback.
     *
     * The frame is sealed under its hub's key for its epoch, with an AAD that
     * binds hub, kind and epoch (#2999): a frame presented under another hub or
     * kind does not open.
     */
    private fun handleEventMessage(obj: kotlinx.serialization.json.JsonObject) {
        val hubId = obj["hubId"]?.jsonPrimitive?.content ?: return
        val payload = obj["payload"]?.jsonPrimitive?.content ?: return
        val epoch = obj["epoch"]?.jsonPrimitive?.longOrNull ?: return
        val kind = obj["kind"]?.jsonPrimitive?.intOrNull ?: return

        val plaintext = cryptoService.openServerEvent(hubId, kind, epoch, payload)
        if (plaintext != null) {
            dispatchEvent(hubId, kind, plaintext)
            return
        }
        // The stored keys cover the current and previous UTC day as of the last
        // `/auth/me`; a socket that outlives UTC midnight meets a newer epoch.
        scope.launch {
            if (refreshServerEventKeys()) {
                cryptoService.openServerEvent(hubId, kind, epoch, payload)?.let {
                    dispatchEvent(hubId, kind, it)
                    return@launch
                }
            }
            AppLog.w("WebSocketService", "Dropped an undecryptable relay event", detail = "hub=$hubId epoch=$epoch")
        }
    }

    private fun dispatchEvent(hubId: String, kind: Int, plaintext: String) {
        val event = parseTypedEvent(plaintext, kind) ?: return
        val attributed = AttributedHubEvent(hubId = hubId, event = event)

        // In-memory per-hub activity tracking is cheap and synchronous so tests
        // and badges see it immediately; flow emission is async for subscribers.
        hubActivityService.handle(attributed)
        scope.launch {
            _typedEvents.emit(attributed)
        }
    }

    /**
     * Re-read the event keys from `/auth/me` and store them in Rust. Returns
     * whether keys were stored. Rate-limited: a stream of frames that no key
     * opens must not become a stream of `/auth/me` requests.
     */
    private suspend fun refreshServerEventKeys(): Boolean = keyRefreshMutex.withLock {
        val now = System.currentTimeMillis()
        if (now - lastKeyRefreshMs < KEY_REFRESH_MIN_INTERVAL_MS) return@withLock false
        lastKeyRefreshMs = now
        try {
            val me = apiService.getAuthMe()
            if (me.serverEventKeys.isEmpty()) return@withLock false
            cryptoService.setServerEventKeys(me.toFfiKeys())
            true
        } catch (e: Exception) {
            AppLog.w("WebSocketService", "Event key refresh failed", cause = e)
            false
        }
    }

    /**
     * Parse the decrypted event content JSON into a typed [LlamenosEvent].
     * Returns null for unparseable content (graceful forward compatibility).
     *
     * The incident doorbell is discriminated by its envelope [kind], not a `type`
     * field — its payload is exactly `{incidentId, state}` — and is decoded strictly.
     */
    private fun parseTypedEvent(content: String, kind: Int): LlamenosEvent? {
        if (kind == KIND_HUB_INCIDENT) {
            return try {
                val doorbell = strictJson.decodeFromString<HubIncidentRelayEvent>(content)
                LlamenosEvent.HubIncidentChanged(doorbell.incidentID, doorbell.state.value)
            } catch (_: Exception) {
                AppLog.w("WebSocketService", "Dropped a hub incident event that does not match its schema")
                null
            }
        }
        // The hub-keys doorbell likewise: exactly `{change}`, discriminated by kind.
        if (kind == KIND_HUB_KEYS) {
            return try {
                val doorbell = strictJson.decodeFromString<HubKeysRelayEvent>(content)
                LlamenosEvent.HubKeysChanged(doorbell.change.value)
            } catch (_: Exception) {
                android.util.Log.w("WebSocketService", "Dropped a hub keys event that does not match its schema")
                null
            }
        }
        return try {
            val obj = json.parseToJsonElement(content).jsonObject
            val type = obj["type"]?.jsonPrimitive?.content ?: return null

            when (type) {
                "call:ring" -> LlamenosEvent.CallRing(
                    obj["callId"]?.jsonPrimitive?.content ?: return null
                )
                "call:update" -> {
                    val callId = obj["callId"]?.jsonPrimitive?.content ?: return null
                    val status = obj["status"]?.jsonPrimitive?.content ?: return null
                    if (status == "completed") LlamenosEvent.CallEnded(callId)
                    else LlamenosEvent.CallUpdate(callId, status)
                }
                "voicemail:new" -> LlamenosEvent.VoicemailNew(
                    obj["callId"]?.jsonPrimitive?.content ?: return null
                )
                "presence:summary" -> LlamenosEvent.PresenceSummary(
                    obj["hasAvailable"]?.jsonPrimitive?.content?.toBoolean() ?: false
                )
                "message:new" -> LlamenosEvent.MessageNew(
                    obj["conversationId"]?.jsonPrimitive?.content ?: return null
                )
                "conversation:assigned" -> LlamenosEvent.ConversationAssigned(
                    obj["conversationId"]?.jsonPrimitive?.content ?: return null,
                    obj["assignedTo"]?.jsonPrimitive?.content
                )
                "conversation:closed" -> LlamenosEvent.ConversationClosed(
                    obj["conversationId"]?.jsonPrimitive?.content ?: return null
                )
                "conversation:thread-key" -> LlamenosEvent.ConversationThreadKey(
                    obj["conversationId"]?.jsonPrimitive?.content ?: return null
                )
                else -> LlamenosEvent.Unknown(type)
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun scheduleReconnect() {
        if (reconnectJob?.isActive == true) return
        reconnectJob = scope.launch {
            _connectionState.value = ConnectionState.RECONNECTING
            reconnectAttempt++

            // Exponential backoff: 1s, 2s, 4s, 8s, 16s, 30s max
            val delayMs = minOf(1000L * (1L shl minOf(reconnectAttempt - 1, 4)), 30_000L)
            delay(delayMs)

            connect()
        }
    }
}
