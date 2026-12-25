package org.llamenos.hotline.service

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.protocol.HubChainConflictResponse
import java.io.IOException
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.math.min
import kotlin.math.pow

/**
 * Types of write operations that can be queued for offline replay.
 */
@Serializable
enum class QueuedOperationType {
    NOTE_CREATE,
    NOTE_UPDATE,
    MESSAGE_SEND,
    SHIFT_TOGGLE,
    REPORT_CREATE,
    REPORT_MESSAGE,
    BAN_ADD,
    BAN_REMOVE,
    GENERIC_WRITE,
    ROLE_CHANGE,
}

/**
 * The server's answer to a queued write it will not accept. Only the status and the error code
 * are kept: the body's message is English prose, never shown to a user.
 */
@Serializable
data class Refusal(
    val status: Int,
    val code: String? = null,
)

/**
 * A write operation persisted for later replay when the network is available.
 */
@Serializable
data class QueuedOperation(
    val id: String,
    val type: QueuedOperationType,
    /** API path (e.g., "/api/notes") */
    val path: String,
    /** HTTP method (POST, PUT, PATCH, DELETE) */
    val method: String,
    /** JSON-serialized request body, or null for bodyless requests */
    val body: String?,
    /** ISO 8601 timestamp when the operation was queued */
    val queuedAt: String,
    /** Number of replay attempts so far */
    val attempts: Int = 0,
    /** Last error message from a failed replay attempt */
    val lastError: String? = null,
    /** Set once the server refuses the write: it is then kept, never resent, until the user discards it */
    val refusal: Refusal? = null,
)

/** The part of a queued chain append, and of a served chain link, that identifies the link. */
@Serializable
private data class LinkId(val hub: String, val seq: Int, val entryHash: String)

@Serializable
private data class QueuedAppend(val link: LinkId)

@Serializable
private data class ServedChain(val links: List<LinkId>)

/**
 * Persists write operations when the network is unavailable and replays them
 * in FIFO order on reconnect with exponential backoff.
 *
 * Operations are stored in [KeyValueStore] (EncryptedSharedPreferences) so they
 * are encrypted at rest. The queue observes [NetworkMonitor] for connectivity
 * changes and triggers automatic replay on reconnect.
 *
 * An operation leaves the queue when the server applied it, or when the user discards one the
 * server refused. Nothing else removes it (#3661).
 *
 * Injected as a singleton via Hilt. The offline banner observes [pendingCount] and [refused].
 */
@Singleton
class OfflineQueue @Inject constructor(
    private val keystoreService: KeyValueStore,
    private val networkMonitor: NetworkMonitor,
) {

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val queue: MutableList<QueuedOperation> = mutableListOf()

    private val _pendingCount = MutableStateFlow(0)

    /** Number of operations waiting to be replayed. Observable by UI. */
    val pendingCount: StateFlow<Int> = _pendingCount.asStateFlow()

    private val _refused = MutableStateFlow<List<QueuedOperation>>(emptyList())

    /** Operations the server refused, oldest first. Observable by UI. */
    val refused: StateFlow<List<QueuedOperation>> = _refused.asStateFlow()

    private val _isReplaying = MutableStateFlow(false)

    /** Whether the queue is currently replaying operations. */
    val isReplaying: StateFlow<Boolean> = _isReplaying.asStateFlow()

    /**
     * Late-initialized reference to ApiService. Set by AppModule or MainScreen
     * after Hilt wires everything. Avoids circular dependency (ApiService -> OfflineQueue -> ApiService).
     */
    var apiService: ApiService? = null

    init {
        loadFromDisk()
        publish()
    }

    /**
     * Start observing network connectivity. When connectivity is restored,
     * replay is triggered automatically.
     */
    fun startMonitoring() {
        scope.launch {
            var wasOnline = networkMonitor.isOnline.value
            networkMonitor.isOnline.collect { isOnline ->
                if (isOnline && !wasOnline) {
                    replay()
                }
                wasOnline = isOnline
            }
        }
    }

    /**
     * Add a write operation to the queue for later replay.
     *
     * @param path API path (e.g., "/api/notes")
     * @param method HTTP method (POST, PUT, PATCH, DELETE)
     * @param body JSON-serialized request body, or null
     * @return The queued operation ID, or null when the operation is a liveness signal that
     *   must not be replayed (see [isLivenessSignal]) or an identity-class write no offline
     *   queue may hold (see [isIdentityPath])
     */
    fun enqueue(path: String, method: String, body: String?): String? {
        // A heartbeat says "still here, now". Replayed after a reconnect it would say it about a
        // moment that has passed, and against a clock-in that has since gone stale it can only be
        // refused (#2886). The sender simply beats again on its next tick.
        if (isLivenessSignal(path)) return null
        // The queue itself refuses, whoever the caller: an identity-class write is never held
        // for a later replay (#4083).
        if (isIdentityPath(path)) return null
        val op = QueuedOperation(
            id = UUID.randomUUID().toString(),
            type = classifyOperation(path, method),
            path = path,
            method = method.uppercase(),
            body = body,
            queuedAt = java.time.Instant.now().toString(),
        )
        change { it.add(op) }
        return op.id
    }

    /**
     * Attempt to replay all pending operations in FIFO order.
     *
     * - Applied (2xx, or a chain append the chain already holds): removed.
     * - Refused (any other 4xx but 401/408/426/429): kept with its [Refusal], never resent.
     * - Anything that says nothing about the write (401, 408, 426, 429, 5xx, network): stays pending.
     */
    suspend fun replay() {
        val api = apiService ?: return
        if (_isReplaying.value || _pendingCount.value == 0) return

        _isReplaying.value = true
        try {
            for (op in getQueue().filter { it.refusal == null }) {
                if (!networkMonitor.isOnline.value) break
                // An identity-class write stored by an earlier build is dropped, never sent:
                // replayed now it would run out of order with the protocol steps since (#4083).
                if (isIdentityPath(op.path)) {
                    remove(op.id)
                    continue
                }

                try {
                    send(api, op)
                    remove(op.id)
                } catch (e: ApiException) {
                    val refused = e.code in 400..499 && e.code !in RETRYABLE_CLIENT_ERRORS
                    update(op.id) {
                        it.copy(
                            attempts = it.attempts + 1,
                            lastError = "HTTP ${e.code}",
                            refusal = if (refused) Refusal(e.code, e.errorCode) else null,
                        )
                    }
                    if (!refused) delay(backoffMs(op.attempts))
                } catch (_: IOException) {
                    // Network error — stop processing
                    update(op.id) { it.copy(attempts = it.attempts + 1, lastError = "Network error") }
                    break
                } catch (_: Exception) {
                    // Unexpected error — skip and continue
                    update(op.id) { it.copy(attempts = it.attempts + 1, lastError = "Unexpected error") }
                }
            }
        } finally {
            _isReplaying.value = false
        }
    }

    /**
     * Send [op]; returning means the server holds the write.
     *
     * A chain append is the one write whose conflict can prove that: its signed link carries its
     * own hash. Any other head-moved answer is rethrown — the queue holds signed bytes it cannot
     * re-sign, and another link has their seq, so sending them again could never succeed.
     */
    private suspend fun send(api: ApiService, op: QueuedOperation) {
        try {
            api.requestRawNoContent(op.method, op.path, op.body)
        } catch (e: ApiException) {
            if (!e.isChainHeadMoved || !chainHolds(api, op, e)) throw e
        }
    }

    /**
     * Whether the hub chain holds exactly the link [op] queued: the [conflict]'s head is that
     * link, or the chain has moved past its seq and serves that link there. A failed chain read
     * throws, and [replay] treats its answer like the write's own: never as applied.
     */
    private suspend fun chainHolds(api: ApiService, op: QueuedOperation, conflict: ApiException): Boolean {
        val link = op.body
            ?.let { runCatching { json.decodeFromString<QueuedAppend>(it).link }.getOrNull() }
            ?: return false
        val head = runCatching { json.decodeFromString<HubChainConflictResponse>(conflict.message).head }.getOrNull()
        if (head != null && head.seq <= link.seq) return head.seq == link.seq && head.hash == link.entryHash
        val served = api.request<ServedChain>("GET", api.hubPath(link.hub, "/api/chain?from=${link.seq}"))
        return served.links.firstOrNull() == link
    }

    private fun backoffMs(attempts: Int): Long =
        min(BASE_RETRY_DELAY_MS * 2.0.pow(attempts.toDouble()), MAX_RETRY_DELAY_MS.toDouble()).toLong()

    /**
     * Remove a single operation from the queue — applied, or a refusal the user discards.
     */
    fun remove(id: String) = change { queued -> queued.removeAll { it.id == id } }

    /**
     * Clear all queued operations.
     */
    fun clear() = change { it.clear() }

    /**
     * Current queue snapshot, refused operations included.
     */
    fun getQueue(): List<QueuedOperation> = synchronized(queue) { queue.toList() }

    private fun update(id: String, transform: (QueuedOperation) -> QueuedOperation) = change { queued ->
        val index = queued.indexOfFirst { it.id == id }
        if (index >= 0) queued[index] = transform(queued[index])
    }

    private fun change(mutation: (MutableList<QueuedOperation>) -> Unit) {
        synchronized(queue) {
            mutation(queue)
            publish()
        }
        saveToDisk()
    }

    private fun publish() {
        synchronized(queue) {
            _pendingCount.value = queue.count { it.refusal == null }
            _refused.value = queue.filter { it.refusal != null }
        }
    }

    // MARK: - Classification

    private fun classifyOperation(path: String, method: String): QueuedOperationType {
        val m = method.uppercase()
        return when {
            path.endsWith("/chain") && m == "POST" -> QueuedOperationType.ROLE_CHANGE
            path.contains("/notes") && m == "POST" -> QueuedOperationType.NOTE_CREATE
            path.contains("/notes/") && m == "PATCH" -> QueuedOperationType.NOTE_UPDATE
            path.contains("/messages") && m == "POST" -> QueuedOperationType.MESSAGE_SEND
            path.contains("/shifts/my-status") || path.contains("/shifts/clock") -> QueuedOperationType.SHIFT_TOGGLE
            path.contains("/reports") && m == "POST" && !path.contains("/messages") -> QueuedOperationType.REPORT_CREATE
            path.contains("/reports/") && path.contains("/messages") && m == "POST" -> QueuedOperationType.REPORT_MESSAGE
            path.contains("/bans") && m == "POST" -> QueuedOperationType.BAN_ADD
            path.contains("/bans/") && m == "DELETE" -> QueuedOperationType.BAN_REMOVE
            else -> QueuedOperationType.GENERIC_WRITE
        }
    }

    // MARK: - Persistence

    private fun saveToDisk() {
        try {
            val data = synchronized(queue) { json.encodeToString(queue.toList()) }
            keystoreService.store(STORAGE_KEY, data)
        } catch (_: Exception) {
            // Persistence failure — operations may be lost on app termination
        }
    }

    private fun loadFromDisk() {
        try {
            val data = keystoreService.retrieve(STORAGE_KEY) ?: return
            queue.addAll(json.decodeFromString<List<QueuedOperation>>(data))
        } catch (_: Exception) {
            // Unreadable stored queue — start empty
        }
    }

    companion object {
        private const val STORAGE_KEY = "offline-queue"
        private const val BASE_RETRY_DELAY_MS = 1000L
        private const val MAX_RETRY_DELAY_MS = 60_000L

        /** 4xx answers that are not about the write: sign in again, upgrade the app, or wait; then resend. */
        private val RETRYABLE_CLIENT_ERRORS = setOf(401, 408, 426, 429)

        /** Write methods eligible for offline queueing. */
        private val QUEUEABLE_METHODS = setOf("POST", "PUT", "PATCH", "DELETE")

        /** Whether [path] is a shift heartbeat (`POST /api/hubs/{hubId}/shifts/heartbeat`), which is never queued. */
        fun isLivenessSignal(path: String): Boolean = path.endsWith("/shifts/heartbeat")

        /** Whether an HTTP method is a write operation eligible for queueing. */
        fun isQueueableMethod(method: String): Boolean =
            method.uppercase() in QUEUEABLE_METHODS

        /**
         * Routes no offline queue may ever hold (#4083): identity, sigchain, PUK, device,
         * session, provisioning, recovery and lockdown writes, and every write of key material —
         * hub keys (grants, re-wraps), the hub chain (and a hub's creation, which carries its
         * genesis), conversation thread keys (minted, rekeyed, re-wrapped by a claim), report
         * assignee envelopes, file shares and MLS messages. Each is a step
         * of a protocol whose next step reads the server's state right after it — a sigchain link
         * is signed over the head it extends, a PUK envelope is stored before the chain claims
         * its seed — so a copy replayed later runs out of order with the steps after it. Such a
         * request fails instead, and the step that sent it is retried from the server's state.
         *
         * Mirrored, entry for entry, from desktop `NEVER_QUEUED_IDENTITY_PATHS`
         * (`src/client/lib/offline-queue.ts`) and iOS `OfflineQueue.neverQueuedIdentityPaths`;
         * `tests/offline-queue-identity-paths.test.ts` fails when the three drift.
         */
        val NEVER_QUEUED_IDENTITY_PATHS: List<String> = listOf(
            "/auth",
            "/webauthn",
            "/invites/redeem",
            "/provision",
            "/users/*/sigchain",
            "/puk",
            "/devices",
            "/admin/devices",
            "/sessions",
            "/recovery-group",
            "/keys",
            "/hubs",
            "/chain",
            "/conversations/*/thread-keys",
            "/conversations/*/claim",
            "/reports/*/assignee-envelopes",
            "/files/*/share",
            "/mls",
            "/account/lockdown",
        )

        /**
         * Whether [path] is an identity-class route ([NEVER_QUEUED_IDENTITY_PATHS]). Each entry
         * is matched segment by segment against the start of the route, with the query, `/api`
         * and a `/hubs/<id>` scope in front of a route below it removed; `*` matches any one
         * segment. So `/hubs` holds back the hub writes themselves, and `/chain` is a hub's chain.
         */
        fun isIdentityPath(path: String): Boolean {
            var route = path.substringBefore('?')
            if (route == "/api" || route.startsWith("/api/")) route = route.removePrefix("/api")
            var segments = route.split('/').filter { it.isNotEmpty() }
            if (segments.size >= 3 && segments[0] == "hubs") segments = segments.drop(2)
            return NEVER_QUEUED_IDENTITY_PATHS.any { pattern ->
                val want = pattern.split('/').filter { it.isNotEmpty() }
                want.size <= segments.size && want.indices.all { i -> want[i] == "*" || want[i] == segments[i] }
            }
        }

        /** Whether a write to [path] with [method] may be held for replay. */
        fun isQueueable(path: String, method: String): Boolean =
            isQueueableMethod(method) && !isIdentityPath(path)
    }
}

