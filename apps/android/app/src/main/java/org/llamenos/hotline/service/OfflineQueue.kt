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
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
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
    /**
     * What the write is, for the banner's label. A type this build does not know (one a build
     * since retired, or a newer one) reads as [QueuedOperationType.GENERIC_WRITE]: the type
     * only labels the write, and an unknown one must not make the whole stored queue unreadable.
     */
    val type: QueuedOperationType = QueuedOperationType.GENERIC_WRITE,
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
    /**
     * The signing pubkey of the identity that queued the write (#3695). The replay signs with
     * whoever is signed in then, so a write is only ever sent, or shown, for the identity that
     * made it. An entry stored without one (an earlier build) belongs to nobody we can name.
     */
    val identity: String? = null,
)

/**
 * Persists write operations when the network is unavailable and replays them
 * in FIFO order on reconnect with exponential backoff.
 *
 * Operations are stored in [KeyValueStore] (EncryptedSharedPreferences) so they
 * are encrypted at rest. The queue observes [NetworkMonitor] for connectivity
 * changes and triggers automatic replay on reconnect.
 *
 * An operation leaves the queue when the server applied it, or when the user discards one the
 * server refused (#3661). The other ways out are about identity (#3695): logout and a remote
 * wipe [clear] the queue, and an operation queued by another identity than the one now signed in
 * is dropped, never replayed and never shown.
 *
 * A stored queue that cannot be read is kept as it is and reported ([unreadable]); nothing is queued
 * or written until the user discards it, so writes nobody has read are never written over.
 *
 * Injected as a singleton via Hilt. The offline banner observes [pendingCount], [refused] and
 * [unreadable].
 */
@Singleton
class OfflineQueue @Inject constructor(
    private val keystoreService: KeyValueStore,
    private val networkMonitor: NetworkMonitor,
    private val cryptoService: CryptoService,
) {

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        // An unknown operation type reads as the default (see QueuedOperation.type).
        coerceInputValues = true
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val queue: MutableList<QueuedOperation> = mutableListOf()

    /**
     * The identity [clear] last destroyed, until another sign-in. A request of that identity that
     * was in flight when it was destroyed fails afterwards and asks to be queued: refused, or it
     * would put a write back on the wiped disk (#3695).
     */
    private var destroyedIdentity: String? = null

    private val _pendingCount = MutableStateFlow(0)

    /** Number of operations waiting to be replayed. Observable by UI. */
    val pendingCount: StateFlow<Int> = _pendingCount.asStateFlow()

    private val _refused = MutableStateFlow<List<QueuedOperation>>(emptyList())

    /** Operations the server refused, oldest first. Observable by UI. */
    val refused: StateFlow<List<QueuedOperation>> = _refused.asStateFlow()

    private val _unreadable = MutableStateFlow(false)

    /** The stored queue could not be read. It is left as it is until [discardUnreadable]. Observable by UI. */
    val unreadable: StateFlow<Boolean> = _unreadable.asStateFlow()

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
        // A different identity signing in (or this one unlocking) drops whatever another
        // identity queued, before anything is replayed or shown for it (#3695).
        scope.launch {
            cryptoService.unlockedState.collect { unlocked ->
                // A sign-in is a new start for whoever signed in, the destroyed identity restored
                // from a backup included.
                if (unlocked) synchronized(queue) { destroyedIdentity = null }
                dropOtherIdentities()
            }
        }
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
     * @param signedBy the identity the request was made as ([currentIdentity] read before it was
     *   sent). A request that failed after another identity signed in is not that identity's to
     *   queue.
     * @return The queued operation ID, or null when the write is one no offline queue may
     *   hold (see [isNeverQueued]), one nobody is signed in to own, or the stored queue
     *   cannot be read ([unreadable])
     */
    fun enqueue(path: String, method: String, body: String?, signedBy: String? = currentIdentity()): String? {
        // The queue itself refuses, whoever the caller (#4083, #4247, #4297).
        if (isNeverQueued(path)) return null
        // Bound to the identity that signs it: replay signs with whoever is signed in then.
        val owner = signedBy ?: return null
        if (owner != currentIdentity()) return null
        val op = QueuedOperation(
            id = UUID.randomUUID().toString(),
            type = classifyOperation(path, method),
            path = path,
            method = method.uppercase(),
            body = body,
            queuedAt = java.time.Instant.now().toString(),
            identity = owner,
        )
        synchronized(queue) {
            if (owner == destroyedIdentity || _unreadable.value) return null
            change { it.add(op) }
        }
        return op.id
    }

    /**
     * Attempt to replay all pending operations in FIFO order.
     *
     * - Applied (2xx): removed.
     * - Refused (any other 4xx but 401/408/426/429): kept with its [Refusal], never resent.
     * - Anything that says nothing about the write (401, 408, 426, 429, 5xx, network): stays pending.
     */
    suspend fun replay() {
        val api = apiService ?: return
        // Before anything is counted or sent: another identity's writes are not this one's to replay.
        dropOtherIdentities()
        if (_isReplaying.value || _pendingCount.value == 0) return

        _isReplaying.value = true
        try {
            for (op in getQueue().filter { it.refusal == null }) {
                if (!networkMonitor.isOnline.value) break
                // The queue was cleared, or this entry dropped, since the snapshot was taken.
                if (getQueue().none { it.id == op.id }) continue
                // Signed with whoever is signed in now, so only ever for the identity that
                // queued it (#3695).
                if (isOtherIdentity(op)) {
                    remove(op.id)
                    continue
                }
                // A never-queued write stored by an earlier build is dropped, never sent: its
                // author was told it failed, and its moment has passed.
                if (isNeverQueued(op.path)) {
                    remove(op.id)
                    continue
                }

                try {
                    api.requestRawNoContent(op.method, op.path, op.body)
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

    private fun backoffMs(attempts: Int): Long =
        min(BASE_RETRY_DELAY_MS * 2.0.pow(attempts.toDouble()), MAX_RETRY_DELAY_MS.toDouble()).toLong()

    /**
     * Remove a single operation from the queue — applied, or a refusal the user discards.
     */
    fun remove(id: String) = change { queued -> queued.removeAll { it.id == id } }

    /**
     * Forget every queued operation, in memory and on disk (#3695). Called by logout and by a
     * remote wipe, before the store is wiped: a queue left standing would write itself back on
     * its next change, and replay under whoever signs in next.
     *
     * The stored copy is deleted rather than overwritten, so nothing of the prior identity
     * (not even an empty list under its key) is left behind. The delete happens inside the
     * lock every save takes, so no save lands after it.
     */
    fun clear() {
        synchronized(queue) {
            destroyedIdentity = cryptoService.signingPubkeyHex
            queue.clear()
            _unreadable.value = false
            publish()
            try {
                keystoreService.delete(STORAGE_KEY)
            } catch (_: Exception) {
                // The caller wipes the whole store next; the memory is already empty.
            }
        }
    }

    /**
     * Delete a stored queue that cannot be read, because the user chose to: writes can be queued
     * again afterwards. Unlike [clear] it ends nobody's session. If the delete fails, the queue
     * stays [unreadable].
     */
    fun discardUnreadable() {
        synchronized(queue) {
            if (!_unreadable.value) return
            try {
                keystoreService.delete(STORAGE_KEY)
                _unreadable.value = false
            } catch (_: Exception) {
                // Still there, and still reported.
            }
        }
    }

    /** The signing pubkey of the identity signed in now, or null while none is known. */
    fun currentIdentity(): String? = cryptoService.signingPubkeyHex

    /**
     * Drop every operation another identity queued: any change to the queue does (see
     * [change]), and this is that change with nothing else in it. Does nothing while no identity
     * is known (a locked app just started): the owner unlocking is then who it belongs to.
     */
    private fun dropOtherIdentities() = change { }

    /** Whether [op] was queued by an identity other than the one signed in now. */
    private fun isOtherIdentity(op: QueuedOperation): Boolean {
        val current = cryptoService.signingPubkeyHex ?: return false
        return op.identity != current
    }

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
            // Whatever another identity queued goes with any change, so it is never written
            // back to disk beside this identity's writes (#3695).
            queue.removeAll(::isOtherIdentity)
            publish()
            saveToDisk()
        }
    }

    /** Shows only what the signed-in identity queued (#3695); while none is known, everything. */
    private fun publish() {
        synchronized(queue) {
            val mine = queue.filterNot(::isOtherIdentity)
            _pendingCount.value = mine.count { it.refusal == null }
            _refused.value = mine.filter { it.refusal != null }
        }
    }

    // MARK: - Classification

    private fun classifyOperation(path: String, method: String): QueuedOperationType {
        val m = method.uppercase()
        return when {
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

    /** Called with [queue]'s lock held, so a save and a [clear] cannot interleave. */
    private fun saveToDisk() {
        // What is stored has not been read: it must not be written over.
        if (_unreadable.value) return
        try {
            keystoreService.store(STORAGE_KEY, json.encodeToString(queue.toList()))
        } catch (_: Exception) {
            // Persistence failure — operations may be lost on app termination
        }
    }

    private fun loadFromDisk() {
        try {
            val data = keystoreService.retrieve(STORAGE_KEY) ?: return
            queue.addAll(json.decodeFromString<List<QueuedOperation>>(data))
        } catch (_: Exception) {
            _unreadable.value = true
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
         * This list and the two below are mirrored, entry for entry, from desktop
         * (`src/client/lib/offline-queue.ts`) and iOS `OfflineQueue`;
         * `tests/offline-queue-identity-paths.test.ts` fails when the three clients drift.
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
         * Real-time actions, which mean something only at the moment they are made (#4297):
         * everything on a live call (answer, hang up, ban, report spam), clocking in and out, and
         * the heartbeat that says "still here, now" (#2886). Replayed after a reconnect, a
         * clock-in would ring a volunteer who has left, and a clock-out would end a shift started
         * since. Setup steps and file uploads are here too: each is a sequence that resumes from
         * the server's state.
         */
        val NEVER_QUEUED_REALTIME_PATHS: List<String> = listOf(
            "/calls",
            "/telephony",
            "/shifts/clock-in",
            "/shifts/clock-out",
            "/shifts/heartbeat",
            "/setup",
            "/uploads",
            "/files",
        )

        /**
         * Writes that cannot be taken back (#4247). Each was reported to its author as failed, so
         * they may have decided against it, or done it again, by the time a copy is replayed:
         * account erasure, its configuration and wiping a device (`/erasure`); account writes,
         * because deleting one runs the same erasure and an old edit would give back access taken
         * away since (`/users`, `/volunteers`); retention, because a late copy would put a shorter
         * window back and the next purge would delete what the hub was told it keeps (#3507);
         * merging records or contacts, and emptying a firehose buffer; anything that sends to
         * people outside the hub, who get it whenever it runs (every blast write, since creating
         * one with a date schedules it, Signal retries, notifying a record's contacts); roles,
         * team members, invites, pending members and who a record, report or conversation is
         * assigned to, where an old copy would give back access taken away since (the entry ending
         * in a dollar sign is the update that reassigns, releases, closes or reopens a thread; the
         * messages below it stay queueable); and setting up a provider or a hub's channels
         * (`/provider-setup`, `/onboard`), which buys phone numbers, registers with carriers and
         * Signal, and creates a sub-account each time it runs.
         */
        val NEVER_QUEUED_IRREVERSIBLE_PATHS: List<String> = listOf(
            "/erasure",
            "/users",
            "/volunteers",
            "/retention",
            "/records/merge",
            "/directory/merge",
            "/firehose/*/buffer",
            "/blasts",
            "/messaging/signal/queue/retry",
            "/records/*/notify-contacts",
            "/settings/roles",
            "/teams/*/members",
            "/invites",
            "/pending-members",
            "/records/*/assign",
            "/records/*/unassign",
            "/reports/*/assign",
            "/conversations/*$",
            "/provider-setup",
            "/onboard",
        )

        /**
         * Whether [path]'s route starts with one of [patterns]. Each entry is matched segment by
         * segment against the start of the route, with the query, `/api`
         * and a `/hubs/<id>` scope in front of a route below it removed; `*` matches any one
         * segment, and a trailing `$` holds back the route itself but nothing below it. So `/hubs`
         * holds back the hub writes themselves, and `/chain` is a hub's chain.
         */
        private fun matchesAny(path: String, patterns: List<String>): Boolean {
            var route = path.substringBefore('?')
            val api = "/api"
            if (route == api || route.startsWith("$api/")) route = route.removePrefix(api)
            var segments = route.split('/').filter { it.isNotEmpty() }
            if (segments.size >= 3 && segments[0] == "hubs") segments = segments.drop(2)
            return patterns.any { pattern ->
                val exact = pattern.endsWith('$')
                val want = pattern.removeSuffix("$").split('/').filter { it.isNotEmpty() }
                (if (exact) want.size == segments.size else want.size <= segments.size) && want.indices.all { i -> want[i] == "*" || want[i] == segments[i] }
            }
        }

        /** Whether [path] is an identity-class route ([NEVER_QUEUED_IDENTITY_PATHS]). */
        fun isIdentityPath(path: String): Boolean = matchesAny(path, NEVER_QUEUED_IDENTITY_PATHS)

        /** Whether [path] is on one of the three never-queue lists: a write to it fails at once. */
        fun isNeverQueued(path: String): Boolean =
            isIdentityPath(path) ||
                matchesAny(path, NEVER_QUEUED_REALTIME_PATHS) ||
                matchesAny(path, NEVER_QUEUED_IRREVERSIBLE_PATHS)

        /** Whether a write to [path] with [method] may be held for replay. */
        fun isQueueable(path: String, method: String): Boolean =
            isQueueableMethod(method) && !isNeverQueued(path)
    }
}

