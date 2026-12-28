package org.llamenos.hotline.hub

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.update
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.encodeToString
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.logging.AppLog
import org.llamenos.protocol.ChainHead
import org.llamenos.protocol.HubChainState
import org.llamenos.protocol.SealedConstants
import org.llamenos.protocol.SharedKind
import kotlin.coroutines.cancellation.CancellationException
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Format-2 group keys on Android (#2961; wire spec §2.7–§2.9). This is the same model
 * as desktop's `src/client/lib/group-keys.ts` and iOS's `GroupKeysService`.
 *
 * The keyring lives in Rust ([CryptoService.v2Call]). Epoch and thread-key secrets
 * never enter the JVM. This service keeps the keyring in step with the hub chain:
 *
 * - Every verification of a hub's chain ([HubChainService.load], the one entry point)
 *   loads that chain into the keyring and adopts the grants addressed to this device.
 *   That happens in EVERY member hub, not only the one on screen (multi-hub axiom). A new
 *   epoch is adopted on the chain event, never at the next unlock (#2831).
 * - Each grant passes all four checks in the crate. A refused one is a visible alert
 *   ([keyAlerts], shown by `GroupKeysBanner`), never a silent skip (#2961 A2).
 * - [CryptoService.lock] zeroizes the Rust keyring, and the state kept here goes with it.
 * - A fresh epoch is never held by this process's keyring alone: the crate's
 *   `rotateGroup` answers the signed link WITH the epoch's grants, signed against the
 *   chain the link extends, and [HubChainService.appendKeyringLinks] appends both in one
 *   request that the server stores in one transaction (#3247). A lock, a kill or a lost
 *   response after the append loses nothing: every holder re-adopts the epoch from the
 *   server.
 * - Grants the pending-grant job makes later (a member's new device) keep this user's
 *   own in a durable outbox ([keyValueStore]) until the server's index lists them,
 *   re-adopted on every verification and retried by every run ([awaitingGrants]).
 */
@Singleton
class GroupKeysService @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val keyValueStore: KeyValueStore,
) {
    /** A grant the crate refused, by its closed code (#2961 A2). */
    @Serializable
    data class KeyAlert(val hub: String, val group: String, val epoch: Int, val code: String, val detail: String)

    /** One `(group, epoch)` this device holds. */
    @Serializable
    data class HeldEpoch(val group: String, val epoch: Int)

    @Serializable
    private data class Adopted(val alerts: List<KeyAlert>)

    @Serializable
    private data class Held(val held: List<HeldEpoch>)

    /**
     * A group whose current epoch someone who could hold it is no longer entitled
     * to (the crate's `rotationPending`). [departed] names them by user key.
     * [firstMembers] names the members a memberless epoch has since been given:
     * the rotation is what grants them (#2961 ruling on empty groups).
     */
    @Serializable
    data class RotationPending(
        val group: String,
        val kind: String,
        val subject: String = "",
        val departed: List<String>,
        val firstMembers: List<String> = emptyList(),
        val device: Boolean = false,
        /**
         * The reason its rotation signs: the cause the crate derived (`device`,
         * `removal` or `first_member`, #3725), or `restore` for an epoch no current
         * member's device holds and the chain derives no cause for (#3729). The verifier
         * refuses any other, so this app never chooses one itself.
         */
        val reason: String,
        /**
         * A purpose group due a `removal` rotation: the seq of the hub-chain link at which
         * someone who could hold its epoch left it (#3609). The rotation a member signs
         * cites it; the crate adds it, never this app.
         */
        val trigger: Long? = null,
        /**
         * This rotation is the signed-in user's to sign as a MEMBER of the group (#3609): a
         * removal no role manager's client rotated for. Set by the crate for the user it was
         * asked about, never for a role manager.
         */
        val memberSignable: Boolean = false,
    ) {
        /** An admin's to rotate: any group but a user group, which only its subject signs. */
        val awaitsAdmin: Boolean get() = kind != SealedConstants.USER_KIND

        /** An admin's to rotate because [user] was removed. */
        fun awaitsAdminAfterRemovalOf(user: String): Boolean = awaitsAdmin && user in departed

        /** An admin's to rotate because a grant made [user] its first member. */
        fun awaitsAdminForFirstMember(user: String): Boolean = awaitsAdmin && user in firstMembers
    }

    @Serializable
    private data class Pending(val pending: List<RotationPending>)

    /**
     * One recipient the crate could not grant an epoch to, and why (`unreachable` in the
     * crate's `pendingGrants` and `rotateGroup` answers, #1105). [user] is empty for the
     * escrow key. `no_device_key`: the member has no device that supports the current
     * encryption; `escrow_rotated`: the epoch predates the current escrow key; any other
     * reason is a closed refusal code.
     */
    @Serializable
    data class Unreachable(val group: String, val epoch: Int, val user: String = "", val reason: String) {
        internal val key: String get() = "$group:$epoch:$user"
    }

    /**
     * What the key jobs on this device could not finish in a hub, as the last run left it
     * (invariant 4: a stall is stated, never silent). Desktop's `GroupKeysPendingWork`.
     */
    data class PendingWork(
        /** What the pending-grant job (or a rotation) could not grant, each with its reason. */
        val unreachable: List<Unreachable> = emptyList(),
        /** Groups awaiting a rotation an admin signs, per the crate's `rotationPending`. */
        val rotationPending: List<RotationPending> = emptyList(),
        /** Headers still below their group's current epoch after the last re-wrap run. */
        val rewrapPending: Int = 0,
        /**
         * While this device creates the reader groups of a hub it has just founded
         * (#4000): how many of the purpose groups the founding creates the verified chain
         * carries, of how many. Read from the chain before each group's link and cleared
         * when the step ends — landed, or stopped and left to `maintain-groups` — so it is
         * never a stale flag. Desktop's `foundingGroups`.
         */
        val foundingGroups: FoundingGroupsProgress? = null,
    )

    /** [PendingWork.foundingGroups]: [created] of the [total] purpose groups a founding creates. */
    data class FoundingGroupsProgress(val created: Int, val total: Int)

    private val json = Json { ignoreUnknownKeys = true }
    private val _alerts = MutableStateFlow<Map<String, List<KeyAlert>>>(emptyMap())
    private val _held = MutableStateFlow<Map<String, List<HeldEpoch>>>(emptyMap())
    private val _required = MutableStateFlow<Map<String, List<HeldEpoch>>>(emptyMap())
    private val _awaitingGrants = MutableStateFlow<Map<String, Set<String>>>(emptyMap())
    private val _pendingWork = MutableStateFlow<Map<String, PendingWork>>(emptyMap())
    private val _erasureRevoked = MutableStateFlow(storedErasureNotices())
    private val erasureNoticeLock = Any()
    private val outboxLock = Mutex()

    /** Per hub, the seq of the chain head the keyring last loaded. */
    private val heads = MutableStateFlow<Map<String, Long>>(emptyMap())
    private val memberlessAt = MutableStateFlow<Map<String, Long>>(emptyMap())

    /**
     * The hubs a write was refused in with `epoch_memberless` (wire spec §5.6, #3725) and
     * whose chain has not moved since: still without an admin as far as this device knows.
     * A link (the `first_member` rotation) moves the head, so this is never a flag that
     * outlives the fault.
     */
    val adminMemberless: StateFlow<Set<String>> = combine(memberlessAt, heads) { at, head ->
        at.filter { (hub, seq) -> (head[hub] ?: NO_HEAD) == seq }.keys
    }.stateIn(CoroutineScope(SupervisorJob() + Dispatchers.Unconfined), SharingStarted.Eagerly, emptySet())

    /** The keyring has loaded [hubId]'s chain up to [seq]. */
    internal fun noteChainHead(hubId: String, seq: Long) {
        heads.update { it + (hubId to seq) }
    }

    /** A write in [hubId] was refused with `epoch_memberless`: record it at the chain head held now. */
    fun noteAdminMemberless(hubId: String) {
        memberlessAt.update { it + (hubId to (heads.value[hubId] ?: NO_HEAD)) }
    }

    /** The refused grants of each hub's last adoption. */
    val keyAlerts: StateFlow<Map<String, List<KeyAlert>>> = _alerts.asStateFlow()

    /**
     * The epochs this device holds, per hub the keyring has loaded. A loaded hub with
     * none means "waiting for an admin to finish setup" (#2961 Model 5, #1105). A hub
     * that is absent has not been loaded on this device yet.
     */
    val heldEpochs: StateFlow<Map<String, List<HeldEpoch>>> = _held.asStateFlow()
    val requiredEpochs: StateFlow<Map<String, List<HeldEpoch>>> = _required.asStateFlow()

    /**
     * Per hub, the groups an epoch of which this device made but whose grants the
     * server has not stored yet: the rotation is not finished. Read from the durable
     * outbox, so it survives a lock and a restart, and the pending-grant job retries it.
     */
    val awaitingGrants: StateFlow<Map<String, Set<String>>> = _awaitingGrants.asStateFlow()

    /**
     * Per hub, the key work this device's jobs left unfinished: members it could not
     * grant (and why), groups awaiting a rotation, headers awaiting a re-wrap. A hub
     * absent from the map has had no job run on this device yet.
     */
    val pendingWork: StateFlow<Map<String, PendingWork>> = _pendingWork.asStateFlow()

    private fun notePending(hubId: String, change: (PendingWork) -> PendingWork) {
        _pendingWork.update { all -> all + (hubId to change(all[hubId] ?: PendingWork())) }
    }

    /**
     * Record how far this device's founding of [hubId] has got with its reader groups, as
     * the verified [state] shows it against the purpose groups of [readerPurposes], or
     * clear it ([state] null) when the step has ended (#4000).
     */
    fun noteFoundingGroups(hubId: String, state: HubChainState?, readerPurposes: Collection<String> = emptyList()) {
        if (state == null) {
            if (_pendingWork.value[hubId]?.foundingGroups != null) notePending(hubId) { it.copy(foundingGroups = null) }
            return
        }
        val wanted = hubPurposeSubjects(readerPurposes)
        val created = wanted.count { subject -> state.groups.any { it.kind == SharedKind.Purpose && it.subject == subject } }
        notePending(hubId) { it.copy(foundingGroups = FoundingGroupsProgress(created, wanted.size)) }
    }

    /**
     * Record what a rotation could not grant ([HubChainService.appendKeyringLinks]). Added
     * to what is already known: the pending-grant job that follows every rotation
     * replaces the list with the crate's whole answer.
     */
    fun noteUnreachable(hubId: String, unreachable: List<Unreachable>) {
        if (unreachable.isEmpty()) return
        notePending(hubId) { work ->
            val known = work.unreachable.map { it.key }.toSet()
            work.copy(unreachable = work.unreachable + unreachable.filter { it.key !in known })
        }
    }

    /** The `unreachable` list of a crate answer (`pendingGrants`, `rotateGroup`). */
    fun unreachableOf(answer: JsonElement): List<Unreachable> =
        (answer as? JsonObject)?.get("unreachable")?.let { json.decodeFromJsonElement(ListSerializer(Unreachable.serializer()), it) }.orEmpty()

    /**
     * Per hub, the members this device signed out because the server reported them
     * erased ([AdminJobRunner.REVOKE_ERASED_MEMBERS], #2961 Model 3). Who is erased is
     * the server's word: a lying one could have this device revoke a real member. The
     * server's audit entry for the removal is the server's to write — or not — so the
     * admin whose device signed it is told here, on the device. The job runs unattended,
     * so the notice is kept in the device's store — through a lock and a restart — until
     * an admin dismisses it ([dismissErasureRevoked], #3247).
     */
    val erasureRevoked: StateFlow<Map<String, List<String>>> = _erasureRevoked.asStateFlow()

    /** Record that this device signed [user] out of [hubId] on the server's report of their erasure. */
    fun noteErasureRevoked(hubId: String, user: String) = changeErasureNotices { all ->
        val prev = all[hubId].orEmpty()
        if (user in prev) all else all + (hubId to prev + user)
    }

    /** The admin has read [hubId]'s erasure-revoke notice: forget it. */
    fun dismissErasureRevoked(hubId: String) = changeErasureNotices { it - hubId }

    private fun changeErasureNotices(change: (Map<String, List<String>>) -> Map<String, List<String>>) {
        synchronized(erasureNoticeLock) {
            // From the store, never the flow: a wipe or a logout empties the store, and
            // a stale copy must not write what it removed back.
            val stored = storedErasureNotices()
            val next = change(stored)
            if (next != stored) {
                if (next.isEmpty()) keyValueStore.delete(KEY_ERASURE_REVOKED) else keyValueStore.store(KEY_ERASURE_REVOKED, json.encodeToString(next))
            }
            _erasureRevoked.value = next
        }
    }

    /** The notices no admin has dismissed yet. An unreadable stored value is reported and shows none. */
    private fun storedErasureNotices(): Map<String, List<String>> {
        val raw = keyValueStore.retrieve(KEY_ERASURE_REVOKED) ?: return emptyMap()
        return try {
            json.decodeFromString<Map<String, List<String>>>(raw)
        } catch (e: kotlinx.serialization.SerializationException) {
            AppLog.e(TAG, "the stored erasure-revoke notices are unreadable", cause = e)
            emptyMap()
        }
    }

    init {
        // Locking zeroizes the keyring in Rust, so what this service remembers of it
        // goes too. Without that, a re-unlocked device would show the old hubs as loaded
        // before they are.
        cryptoService.unlockedState
            .filter { !it }
            .onEach { reset() }
            .launchIn(CoroutineScope(SupervisorJob() + Dispatchers.Default))
    }

    /**
     * Forget every hub's alerts and held epochs. Called on lock, wipe and logout. The
     * erasure-revoke notices are not memory: they stay in the store until an admin
     * dismisses them, and are re-read from it here, so a wipe or a logout, which empty
     * the store, leave none shown.
     */
    fun reset() {
        _alerts.value = emptyMap()
        _held.value = emptyMap()
        _required.value = emptyMap()
        heads.value = emptyMap()
        memberlessAt.value = emptyMap()
        _pendingWork.value = emptyMap()
        synchronized(erasureNoticeLock) { _erasureRevoked.value = storedErasureNotices() }
    }

    /** The grants one request served, and the user it served them to. */
    class ServedGrants(val owner: String?, val grants: JsonArray)

    /**
     * Load a just-verified chain into the keyring and adopt this device's grants.
     * [chain] is exactly the input the crate verified (`links`, `userChains`,
     * `anchor`). Called by [HubChainService] inside the hub's serialised section.
     *
     * The chain and the grants are two requests, and the server commits a rotation's
     * link with its grants: one landing between the two serves a grant the chain just
     * read cannot vouch for yet. So a refusal is no verdict until the chain has been
     * read AFTER the grants were. Such a sync records nothing and answers the grants it
     * was served; the caller verifies the chain again and passes them back as [served].
     * That chain holds the link of every grant the server had stored, so whatever the
     * crate refuses then is refused: an alert. Answers `null` when the sync is complete.
     * The crate makes every decision: a grant is adopted only for an epoch on the chain
     * it has verified.
     */
    suspend fun sync(hubId: String, chain: JsonObject, state: HubChainState? = null, served: ServedGrants? = null): ServedGrants? {
        if (!cryptoService.isUnlocked) return null
        val me = cryptoService.signingPubkeyHex
        state?.let { noteChainHead(hubId, it.head.seq.toLong()) }
        _required.value = _required.value + (hubId to state?.groups.orEmpty().filter { me in it.members }.map { HeldEpoch(it.group, it.epoch) })
        cryptoService.v2Call(buildJsonObject { put("op", "loadHub"); put("chain", chain) }.toString())
        // Another user's list says nothing about this one's grants: theirs are read afresh.
        val readBeforeChain = served?.takeIf { it.owner == me }
        val mine = readBeforeChain?.grants
            ?: apiService.request<JsonObject>("GET", apiService.hubPath(hubId, "/api/keys/grants"))["grants"]?.jsonArray
            ?: JsonArray(emptyList())
        // The outbox first: an epoch this device made before a lock or a restart, whose
        // grants never reached the server, is held again from its own grant.
        val grants = JsonArray(outbox(hubId) + mine)
        val adopted = json.decodeFromString<Adopted>(
            cryptoService.v2Call(buildJsonObject { put("op", "adoptGrants"); put("hub", hubId); put("grants", grants) }.toString()),
        )
        if (adopted.alerts.isNotEmpty() && readBeforeChain == null) return ServedGrants(me, mine)
        if (adopted.alerts.isNotEmpty()) {
            AppLog.w(TAG, "key grants refused", detail = "hub=$hubId codes=${adopted.alerts.map { it.code }}")
        }
        val held = json.decodeFromString<Held>(
            cryptoService.v2Call(buildJsonObject { put("op", "heldEpochs"); put("hub", hubId) }.toString()),
        )
        _alerts.value = _alerts.value + (hubId to adopted.alerts)
        _held.value = _held.value + (hubId to held.held)
        // An outbox grant of an epoch this device does not hold now opens nothing here: the
        // chain never signed it, or it no longer verifies. Every other one stays until stored.
        val heldKeys = held.held.map { it.group to it.epoch }.toSet()
        updateOutbox(hubId) { entries -> entries.filter { (it.group to it.epoch) in heldKeys } }
        return null
    }

    // ── The grant outbox ──

    private val JsonElement.group: String get() = jsonObject["group"]?.jsonPrimitive?.content.orEmpty()
    private val JsonElement.epoch: Int get() = jsonObject["epoch"]?.jsonPrimitive?.intOrNull ?: -1
    private val JsonElement.rkeyId: String get() = jsonObject["rkeyId"]?.jsonPrimitive?.content.orEmpty()
    private val JsonElement.owner: String get() = jsonObject["ownerUser"]?.jsonPrimitive?.content.orEmpty()
    private val JsonElement.key: Triple<String, Int, String> get() = Triple(group, epoch, rkeyId)

    /** Every hub's outbox. Fails closed: an unreadable stored value throws, never "empty". */
    private fun outboxes(): Map<String, List<JsonElement>> {
        val raw = keyValueStore.retrieve(KEY_OUTBOX) ?: return emptyMap()
        return json.decodeFromString<Map<String, JsonArray>>(raw).mapValues { it.value.toList() }
    }

    /** This user's grants in [hubId] that the server has not confirmed storing. */
    suspend fun outbox(hubId: String): List<JsonElement> = outboxLock.withLock { outboxes()[hubId].orEmpty() }

    private suspend fun updateOutbox(hubId: String, change: (List<JsonElement>) -> List<JsonElement>) {
        outboxLock.withLock {
            val all = outboxes()
            val next = change(all[hubId].orEmpty()).distinctBy { it.key }
            val stored = if (next.isEmpty()) all - hubId else all + (hubId to JsonArray(next))
            if (stored.isEmpty()) keyValueStore.delete(KEY_OUTBOX) else keyValueStore.store(KEY_OUTBOX, json.encodeToString(stored.mapValues { JsonArray(it.value) }))
            _awaitingGrants.value = _awaitingGrants.value + (hubId to next.map { it.group }.toSet())
        }
    }

    /**
     * The next `group_epoch` link of THIS user's own user group: its creation, or its
     * rotation when the crate says it is due (an escrow key since replaced or removed,
     * or this user having left the hub and come back), or null. A user group's epochs
     * are signed by its subject's own device (§5.6), so every member's client runs
     * this, not an admin's. A claim or a transfer seals a thread to the assignee's user
     * group. Until it exists, the server refuses one to this user
     * (`assignee_has_no_user_group`). Desktop's `nextOwnUserGroupLink` is the same rule.
     */
    suspend fun nextOwnUserGroupLink(hubId: String, state: HubChainState, signerUserHead: ChainHead): JsonElement? {
        val me = cryptoService.signingPubkeyHex ?: return null
        if (state.groups.none { it.kind == SharedKind.User && it.subject == me }) {
            return rotate(hubId, signerUserHead, buildJsonObject { put("kind", SealedConstants.USER_KIND); put("subject", me) }, "create")
        }
        val own = rotationPending(hubId).firstOrNull { it.kind == SealedConstants.USER_KIND && it.subject == me } ?: return null
        return rotate(hubId, signerUserHead, buildJsonObject { put("group", own.group) }, own.reason)
    }

    /**
     * The crate's keyring builds, signs and keeps the secret of a `group_epoch` for
     * [target]. The answer is the rotation: `{link, grants, unreachable}`, the link to
     * append WITH its grants ([HubChainService.appendKeyringLinks]).
     */
    private suspend fun rotate(hubId: String, signerUserHead: ChainHead, target: JsonObject, reason: String): JsonElement =
        json.parseToJsonElement(
            cryptoService.v2Call(
                buildJsonObject {
                    put("op", "rotateGroup")
                    put("hub", hubId)
                    put("signerUserHead", json.encodeToJsonElement(ChainHead.serializer(), signerUserHead))
                    put("target", target)
                    put("reason", reason)
                }.toString(),
            ),
        )

    /**
     * The groups due a rotation in [hubId]: the reason the chain derives (#3725), or
     * `restore` for a group none of whose current members' devices holds its current
     * epoch any more — a restore from backup lost the grants (#3729). The crate judges
     * that from the grant index, which only names what the server holds: a server
     * hiding a grant can make a rotation due, never stop one.
     */
    suspend fun rotationPending(hubId: String): List<RotationPending> {
        val index = apiService.request<JsonObject>("GET", apiService.hubPath(hubId, "/api/keys/grants/index"))
        val existing = index["existing"] as? JsonArray ?: JsonArray(emptyList())
        return json.decodeFromString<Pending>(
            cryptoService.v2Call(
                buildJsonObject {
                    put("op", "rotationPending")
                    put("hub", hubId)
                    put("existing", existing)
                }.toString(),
            ),
        ).pending
    }

    /**
     * [rotationPending], kept for the admin view ([pendingWork]): run on the admin paths
     * (the `maintain-groups` job and a removal's re-key), so a group awaiting an admin is
     * shown to one. Desktop's `refreshRotationPending`.
     */
    suspend fun refreshRotationPending(hubId: String): List<RotationPending> =
        rotationPending(hubId).also { pending -> notePending(hubId) { it.copy(rotationPending = pending) } }

    /**
     * The next rotation this device signs among the pending groups [due] accepts, or
     * null once none is left (#2961). A user group is left to its subject. It signs the
     * reason the crate derived ([RotationPending.reason]: `device`, `removal` or
     * `first_member`, #3725), so a join is recorded as a join. Desktop's
     * `nextRemovalEpochLink`.
     */
    suspend fun nextRemovalEpochLink(
        hubId: String,
        signerUserHead: ChainHead,
        due: (RotationPending) -> Boolean = { true },
    ): JsonElement? {
        val first = refreshRotationPending(hubId).firstOrNull { it.awaitsAdmin && due(it) } ?: return null
        return rotate(hubId, signerUserHead, buildJsonObject { put("group", first.group) }, first.reason)
    }

    /**
     * The next removal rotation this device signs as a MEMBER of the group, or null (#3609).
     * After a removal any member of the group may sign the rotation when the removing admin's
     * client did not: the crate lists the ones that are this user's to sign
     * ([RotationPending.memberSignable], never for a role manager, who signs them in
     * [nextRemovalEpochLink]) and adds the trigger it cites. Desktop's
     * `nextMemberRemovalEpochLink`.
     */
    suspend fun nextMemberRemovalEpochLink(hubId: String, signerUserHead: ChainHead): JsonElement? {
        val first = refreshRotationPending(hubId).firstOrNull { it.memberSignable } ?: return null
        return rotate(hubId, signerUserHead, buildJsonObject { put("group", first.group) }, first.reason)
    }

    /**
     * The next `grant_report` link this device appends, or null (#3609 ruling). When this
     * device's grant of a group's current epoch — an epoch a mere member of the group signed —
     * does not open, the crate treats that epoch as unheld here and builds a report the chain
     * verifies, so a role manager's device learns the epoch is unheld and rotates it, in the
     * group or not. The crate decides when one is due; it carries no grants. Desktop's
     * `nextGrantReportLink`.
     */
    suspend fun nextGrantReportLink(hubId: String, signerUserHead: ChainHead): JsonElement? =
        json.parseToJsonElement(
            cryptoService.v2Call(
                buildJsonObject {
                    put("op", "grantReport")
                    put("hub", hubId)
                    put("signerUserHead", json.encodeToJsonElement(ChainHead.serializer(), signerUserHead))
                }.toString(),
            ),
        ).takeUnless { it is JsonNull }

    /**
     * Every purpose group an admin's app keeps in a hub: each reader purpose the crate's
     * vocabulary names for the hub chain's catalogue version ([readerPurposes]), sorted, then each channel's responders, which a
     * waiting conversation's thread key is sealed to (#2961 decision 1, §2.7). Desktop's
     * `hubPurposeGroups` is the same list; the channels and the responders subject come
     * from the generated [SealedConstants].
     */
    fun hubPurposeSubjects(readerPurposes: Collection<String>): List<String> =
        readerPurposes.sorted() + SealedConstants.THREAD_CHANNELS.map { SealedConstants.respondersSubject(it) }

    /**
     * The `create` epoch of the first purpose group the hub's chain lacks, or null once
     * every purpose group exists: the first step of [nextGroupEpochLink], and all that
     * founding a hub signs after its bundle policies ([HubChainService.foundHub]), so a
     * hub's founder holds every purpose group's first epoch from the moment the hub
     * exists. Desktop's `nextPurposeGroupLink`.
     */
    suspend fun nextPurposeGroupLink(
        hubId: String,
        state: HubChainState,
        signerUserHead: ChainHead,
        readerPurposes: Collection<String>,
    ): JsonElement? {
        val missing = hubPurposeSubjects(readerPurposes).firstOrNull { subject ->
            state.groups.none { it.kind == SharedKind.Purpose && it.subject == subject }
        } ?: return null
        return rotate(hubId, signerUserHead, buildJsonObject { put("kind", SealedConstants.PURPOSE_KIND); put("subject", missing) }, "create")
    }

    /**
     * The next `group_epoch` link this device should sign in a hub whose chain it has
     * just verified, or null — desktop's `nextGroupEpochLink`, in the same order: first a
     * missing purpose group (reason `create`), then a group a departed member, a replaced
     * escrow key or a first member makes pending ([nextRemovalEpochLink]), then a group
     * whose declared rotation period has passed (reason `schedule`, decision 4). A user
     * group is left to its subject's device ([nextOwnUserGroupLink]).
     *
     * Without the first step a hub whose admins use only mobile never gets its `admin`
     * or responders groups, and the server refuses every inbound message to it.
     */
    suspend fun nextGroupEpochLink(
        hubId: String,
        state: HubChainState,
        signerUserHead: ChainHead,
        readerPurposes: Collection<String>,
        now: Long = System.currentTimeMillis(),
    ): JsonElement? {
        nextPurposeGroupLink(hubId, state, signerUserHead, readerPurposes)?.let { return it }
        nextRemovalEpochLink(hubId, signerUserHead)?.let { return it }
        val scheduled = scheduledRotationDue(hubId, state, now) ?: return null
        return rotate(hubId, signerUserHead, buildJsonObject { put("group", scheduled) }, "schedule")
    }

    /**
     * The first purpose group whose declared rotation period (a `policy {kind: rotation}`
     * link, decision 4) has passed since THIS device first saw its current epoch, or null.
     * Chain links carry no signed time, so the period is measured on the device's own
     * clock, recorded in [keyValueStore] — never on a time the server serves. Desktop's
     * `scheduledRotationDue` is the same rule.
     */
    fun scheduledRotationDue(hubId: String, state: HubChainState, now: Long): String? {
        for (policy in state.rotations) {
            val group = state.groups.firstOrNull { it.group == policy.group && it.kind == SharedKind.Purpose } ?: continue
            if (policy.periodDays <= 0) continue
            val key = "$KEY_EPOCH_FIRST_SEEN:$hubId:${group.group}:${group.epoch}"
            val seen = keyValueStore.retrieve(key)?.toLongOrNull()
            if (seen == null || seen <= 0) {
                keyValueStore.store(key, now.toString())
                continue
            }
            if (now - seen >= policy.periodDays * DAY_MS) return group.group
        }
        return null
    }

    /**
     * The rotation policies decision 4 declares ([SealedConstants.SCHEDULED_ROTATION_SUBJECTS],
     * every [SealedConstants.SCHEDULED_ROTATION_PERIOD_DAYS] days), as chain intents, for the
     * scheduled groups that have none yet. Desktop's `missingRotationPolicies`.
     */
    fun missingRotationPolicies(state: HubChainState): List<JsonObject> =
        state.groups
            .filter { it.kind == SharedKind.Purpose && it.subject in SealedConstants.SCHEDULED_ROTATION_SUBJECTS }
            .filter { g -> state.rotations.none { it.group == g.group } }
            .map { g ->
                buildJsonObject {
                    put("type", "rotationPolicy")
                    put("group", g.group)
                    put("periodDays", SealedConstants.SCHEDULED_ROTATION_PERIOD_DAYS)
                }
            }

    /**
     * The A4 header re-wrap (#2961): move each header below its group's current epoch to
     * that epoch, keeping the DEK and the blob. The crate builds each new header for the
     * SAME group (`to = {group: header.rid}`), so no reader is ever added. Each replacement
     * is a compare-and-set on the old epoch, so a lost race is skipped and the next run
     * picks up what is still stale. A header this device holds no secret for stays pending
     * for a device that does. Returns how many headers were replaced. Desktop's
     * `rewrapStaleHeaders`.
     */
    suspend fun rewrapStaleHeaders(hubId: String): Int {
        val response = apiService.request<JsonObject>("GET", apiService.hubPath(hubId, "/api/keys/stale-headers"))
        val stale = response["stale"]?.jsonArray ?: return 0
        var replaced = 0
        try {
            replaced = rewrapEach(hubId, stale)
        } finally {
            // What is still stale is stated (invariant 4), whatever stopped this run.
            notePending(hubId) { it.copy(rewrapPending = stale.size - replaced) }
        }
        return replaced
    }

    private suspend fun rewrapEach(hubId: String, stale: JsonArray): Int {
        var replaced = 0
        for (entry in stale) {
            val doc = entry.jsonObject["doc"]?.jsonObject ?: continue
            val header = entry.jsonObject["header"]?.jsonObject ?: continue
            val tierNumber = header["tier"]?.jsonPrimitive?.intOrNull ?: continue
            val tier = SealedConstants.TIER_NAMES[tierNumber] ?: continue
            if (header["hk"]?.jsonPrimitive?.intOrNull != 1) continue
            val rid = header["rid"]?.jsonPrimitive?.content ?: continue
            val to = try {
                json.parseToJsonElement(
                    cryptoService.v2Call(
                        buildJsonObject {
                            put("op", "rewrap")
                            put("format", SealedConstants.CRYPTO_FORMAT_V2)
                            put("doc", doc)
                            put("tier", tier)
                            put("header", header)
                            put("to", buildJsonObject { put("group", rid) })
                        }.toString(),
                    ),
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: CryptoException) {
                // No secret for this header on this device, or the crate refused it: it
                // stays pending for a device that can, and the next run tries again.
                AppLog.w(TAG, "a stale header was not re-wrapped", detail = "hub=$hubId", cause = e)
                continue
            }
            val body = buildJsonObject {
                put("doc", doc)
                put(
                    "from",
                    buildJsonObject {
                        put("tier", tierNumber)
                        put("hk", 1)
                        put("rid", rid)
                        header["epoch"]?.let { put("epoch", it) }
                    },
                )
                put("to", to)
            }
            val answer = apiService.request<JsonObject>("POST", apiService.hubPath(hubId, "/api/keys/headers/rewrap"), body)
            if ((answer["replaced"] as? JsonPrimitive)?.content == "true") replaced++
        }
        return replaced
    }

    /**
     * This hub's grants still to upload, with this user's own written to the outbox
     * first. An outbox grant the server's index lists is stored, and leaves it.
     */
    private suspend fun prepareGrants(hubId: String): List<JsonElement> {
        val me = cryptoService.signingPubkeyHex ?: error("Device is locked")
        val index = apiService.request<JsonObject>("GET", apiService.hubPath(hubId, "/api/keys/grants/index"))
        val existing = index["existing"] as? JsonArray ?: JsonArray(emptyList())
        val stored = existing.map { it.key }.toSet()
        val answer = json.parseToJsonElement(
            cryptoService.v2Call(
                buildJsonObject {
                    put("op", "pendingGrants")
                    put("hub", hubId)
                    put("existing", existing)
                }.toString(),
            ),
        ) as JsonObject
        val grants = answer["grants"]?.jsonArray ?: JsonArray(emptyList())
        // Who this run cannot grant, and why: the whole answer, so a member reached since drops off.
        val unreachable = unreachableOf(answer)
        notePending(hubId) { it.copy(unreachable = unreachable) }
        val own = grants.filter { it.owner == me }
        val ownKeys = own.map { it.key }.toSet()
        updateOutbox(hubId) { entries -> entries.filter { it.key !in stored && it.key !in ownKeys } + own }
        return grants
    }

    /**
     * The pending-grant job (#2961 Model 5): grant every epoch this device holds and
     * may grant to every member device (and the escrow key) that has none. An admin
     * grants the purpose groups, and every member grants its own user group. The
     * crate decides which epochs this signer may grant. Returns how many the server
     * stored.
     *
     * A failed upload THROWS and leaves the outbox as it is: the rotation stays
     * [awaitingGrants], the outbox keeps its secret through a lock or a restart, and
     * the next run retries. It is never logged and forgotten.
     */
    suspend fun grantPendingEpochs(hubId: String): Int {
        val grants = prepareGrants(hubId)
        var count = 0
        // The route takes at most GRANT_BATCH grants a request.
        for (batch in grants.chunked(GRANT_BATCH)) {
            val response = apiService.request<JsonObject>(
                "POST",
                apiService.hubPath(hubId, "/api/keys/grants"),
                buildJsonObject { put("grants", JsonArray(batch)) },
            )
            count += (response["stored"] as? JsonPrimitive)?.content?.toIntOrNull() ?: 0
            val sent = batch.map { it.key }.toSet()
            updateOutbox(hubId) { entries -> entries.filter { it.key !in sent } }
        }
        return count
    }

    companion object {
        private const val TAG = "GroupKeysService"
        private const val GRANT_BATCH = 500
        private const val KEY_OUTBOX = "group-key-grant-outbox"
        private const val KEY_ERASURE_REVOKED = "group-key-erasure-revoked"
        private const val KEY_EPOCH_FIRST_SEEN = "group-key-epoch-first-seen"
        private const val DAY_MS = 24L * 60 * 60 * 1000

        /** The head recorded for a hub whose chain the keyring has not loaded. */
        private const val NO_HEAD = -1L

        /**
         * The closed code of a write refused while the hub's `admin` group has a
         * memberless current epoch (wire spec §5.6, #3725).
         */
        const val EPOCH_MEMBERLESS = "epoch_memberless"

        /**
         * Whether [e] is a write refused with [EPOCH_MEMBERLESS]: the crate's refusal on
         * this device (`v2 rejected (epoch_memberless)`), or the server's answer (its
         * `code`). Every tier names `admin`, so in a client's write the code means that group.
         */
        fun isAdminMemberlessRefusal(e: Throwable): Boolean =
            ThreadKeysService.rejectionCode(e) == EPOCH_MEMBERLESS || (e as? ApiException)?.errorCode == EPOCH_MEMBERLESS
    }
}
