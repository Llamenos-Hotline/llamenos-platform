package org.llamenos.hotline.hub

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.encodeToString
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.llamenos.protocol.HubKeptChannels
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.logging.AppLog
import org.llamenos.protocol.ChainHead
import org.llamenos.protocol.HubChainState
import org.llamenos.protocol.HubChainVerified
import org.llamenos.protocol.InviteAnchor
import org.llamenos.protocol.HubFoundingBundle
import org.llamenos.protocol.HubFoundingResponse
import org.llamenos.protocol.ShippedRoles
import org.llamenos.protocol.InviterSignature
import org.llamenos.protocol.SignedHubInvite
import javax.inject.Inject
import javax.inject.Singleton

/**
 * The hub authority chain on Android (#2963; wire spec §5, #2974 items 3–5).
 *
 * - **Load:** fetch the hub's chain and verify it in Rust (`hub_chain::call`
 *   `verify`, through [CryptoService.hubChainCall]) with the user chains of its
 *   signers, against the trusted anchor this device holds. Links stay raw JSON
 *   from the response into the crate — no Kotlin type decodes them, so no signed
 *   field can be dropped.
 * - **Anchor:** `{hub, seq, hash}` comes from this device only (its own genesis,
 *   its own previous verification), never from the server. A chain that does not
 *   contain it is a fork.
 * - **Alerts:** fork, refused (unauthorised or otherwise invalid link) and the
 *   advisory stale-signer finding (D13). **Only a verified chain seals**
 *   ([assertSealable]); a fork, a refused or missing chain, or a failed fetch all
 *   stop sealing in that hub.
 *
 * Nothing here canonicalises, hashes or checks a link — every such step is the crate's.
 */
/**
 * What creating an invite takes beyond its name, phone and roles (#3133, #3142):
 * the anchor, the code this device chose (its hash is what is signed) and the
 * inviter's signature over the record.
 */
class SignedInviteFields(val anchor: InviteAnchor, val code: String, val signature: InviterSignature)

/**
 * Signs an invite (#3133, wire spec §5.7; #3142). The narrow seam the invite
 * screen needs, so it is testable without the native crate.
 */
fun interface InviteSigner {
    suspend fun signInvite(hubId: String, bundleIds: List<String>): SignedInviteFields

    /**
     * This device's own verified head of [hubId], which an invite link carries; null when it
     * has verified none, and then no link is shared.
     */
    fun verifiedAnchor(hubId: String): InviteAnchor? = null
}

/**
 * Makes a user hold exactly a set of bundles in a hub, as links this device
 * signs. The narrow seam the admin screens need, so they are testable without
 * the native crate.
 */
fun interface MemberBundlesWriter {
    /**
     * `emptyList()` removes [user] from [hubId]. A revoke re-keys in the same
     * action; the result is how many groups its re-key did not finish: still
     * rotation pending, or rotated with the new epoch's grants not yet stored.
     */
    suspend fun setMemberBundles(hubId: String, user: String, bundleIds: List<String>): Int
}

@Singleton
class HubChainService @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val keyValueStore: KeyValueStore,
    /** The format-2 keyring, which follows every verification of every member hub (#2961). */
    val groupKeys: GroupKeysService,
) : InviteSigner, MemberBundlesWriter {
    sealed interface Status {
        data class Verified(
            val seq: Int,
            val hash: String,
            val staleSigners: Int,
            val at: Long = System.currentTimeMillis(),
        ) : Status
        /** The server serves no chain for the hub. */
        data object None : Status
        data class Fork(val detail: String) : Status
        data class Refused(val code: String, val detail: String) : Status
        /**
         * The served chain is a strict prefix of the chain this device verified:
         * the server was restored from a backup and lost [resubmit] (wire spec
         * §5.7 "Server behind", #3717). Not a fork, and not verified: sealing
         * waits until the server holds the links again — [resubmitHeldLinks],
         * here or on another member's device.
         */
        data class Behind(val servedSeq: Int, val resubmit: List<JsonElement>) : Status
    }

    open class SealingStoppedException(val hubId: String) :
        IllegalStateException("Sealing is stopped in hub $hubId: its authority chain is not verified")

    /**
     * Sealing waits because the hub's server is BEHIND this device — restored from a
     * backup, missing links this device verified (#3729). A reply a carrier transmits
     * falls back to the server's seal then ([ThreadKeysService.serverSeals]).
     */
    class ServerBehindException(hubId: String) : SealingStoppedException(hubId)

    /**
     * The server accepted this device's re-submitted links [APPEND_ATTEMPTS] times and
     * still serves a chain behind it: it is not keeping the links it accepts. The message
     * is the desktop's (`HubChainResubmitStalledError`) and names who can act.
     */
    class ResubmitStalledException(val hubId: String, val servedSeq: Int, val heldSeq: Int) : IllegalStateException(
        "The server for hub $hubId accepted this device's re-submitted authority-chain links $APPEND_ATTEMPTS times " +
            "but still serves a chain ending at seq $servedSeq, behind this device's seq $heldSeq. " +
            "It is not keeping the links it accepts: ask the server operator to check the server and its database.",
    )

    private val json = Json { ignoreUnknownKeys = true }

    // This is a process-wide singleton, so no lock here may be owned by a coroutine
    // that depends on its CALLER's dispatcher to release it: a dispatcher that stops
    // running would hold it for good, and every later save with it (#3653). The two
    // monitors guard sections that never suspend; the per-hub queue, which does
    // suspend, runs on this service's own dispatcher ([serialised]).
    private val anchorLock = Any()
    private val _statuses = MutableStateFlow<Map<String, Status>>(emptyMap())
    private val _verified = MutableStateFlow<Map<String, HubChainVerified>>(emptyMap())

    /** Every hub's latest verdict (the alert banner observes the active hub's). */
    val statuses: StateFlow<Map<String, Status>> = _statuses.asStateFlow()

    /** The crate's verified answer per hub, from this device's last successful verification. */
    val verified: StateFlow<Map<String, HubChainVerified>> = _verified.asStateFlow()

    private fun record(hubId: String, status: Status): Status {
        // Atomic: hubs verify in parallel (the queue serialises one hub only), and a plain
        // read-modify-write here can restore another hub's stale entry over a fresh one.
        _statuses.update { it + (hubId to status) }
        return status
    }

    // ── Anchors ──

    /** Fails closed: an unreadable stored value throws — it is never "no anchors". */
    private fun anchors(): Map<String, ChainHead> {
        val raw = keyValueStore.retrieve(KEY_ANCHORS) ?: return emptyMap()
        return json.decodeFromString<Map<String, ChainHead>>(raw)
    }

    private fun anchor(hubId: String): ChainHead? = synchronized(anchorLock) { anchors()[hubId] }

    /** A head that would move the anchor backwards or sideways (wire spec §5.7). */
    class AnchorForkException(message: String) : IllegalStateException(message)

    /**
     * Advance the anchor for [hubId] under the wire spec §5.7 rule: strictly
     * forward. A lower seq is refused and an equal seq with a different hash is a
     * fork — both throw [AnchorForkException]. The caller holds the hub's queue.
     */
    fun advanceAnchor(hubId: String, head: ChainHead): Unit = synchronized(anchorLock) {
        val all = anchors()
        if (advances(all[hubId], head)) keyValueStore.store(KEY_ANCHORS, json.encodeToString(all + (hubId to head)))
    }

    /** Throws [AnchorForkException] for a head below [known] or beside it; whether [head] moves the anchor forward. */
    private fun advances(known: ChainHead?, head: ChainHead): Boolean {
        if (known == null) return true
        if (head.seq < known.seq) {
            throw AnchorForkException("the verified head seq ${head.seq} is below the anchor at seq ${known.seq}")
        }
        if (head.seq == known.seq) {
            if (head.hash != known.hash) throw AnchorForkException("a different link at the anchored seq ${known.seq}")
            return false
        }
        return true
    }

    // ── The held chain (wire spec §5.7 "Server behind", #3717) ──

    /**
     * The links of a hub's chain as this device last verified them, from genesis,
     * and the head they end at — as the crate named it (a verification's head, or
     * the head of a link this device signed), so whether a link extends them is
     * decided without reading a link field.
     */
    @Serializable
    private data class Held(
        val head: ChainHead,
        val links: List<JsonElement>,
        /**
         * The user chains [links] were verified with, each only as far as it was verified
         * (#3729): a `behind` verdict is proved from these, never from a fresh fetch — a
         * restored server serves only the users its own shorter chain names. A record
         * written before they were held has none, and proves no restore with them.
         */
        val userChains: List<JsonElement> = emptyList(),
    )

    /**
     * [hubId]'s held chain — this device's own record, kept beside the anchor,
     * so a server restored from a backup can be proved merely behind. Fails
     * closed like the anchors: an unreadable value throws.
     */
    private fun held(hubId: String): Held? =
        keyValueStore.retrieve(KEY_HELD_PREFIX + hubId)?.let { json.decodeFromString<Held>(it) }

    /**
     * Remember [links], just verified against the anchor, as the chain this
     * device holds, and advance the anchor to [head]. The anchor rule is checked
     * BEFORE the links are written (a refused head never replaces them), and
     * they are written before the anchor, so the held chain always reaches it.
     */
    private suspend fun rememberVerified(hubId: String, links: List<JsonElement>, head: ChainHead, userChains: List<JsonElement>) {
        val verified = verifiedPrefixes(links, userChains)
        val own = heldOwnUserChain()
        rememberVerifiedLocked(hubId, links, head, verified, own)
    }

    private fun rememberVerifiedLocked(hubId: String, links: List<JsonElement>, head: ChainHead, verified: List<JsonElement>, own: List<JsonElement>): Unit = synchronized(anchorLock) {
        val all = anchors()
        val forward = advances(all[hubId], head)
        // Each user chain is kept as far as it was verified; where a served one diverges
        // from a held one the HELD one is kept, and this device's own chain over both.
        val before = held(hubId)?.userChains ?: emptyList()
        val merged = mergeUserChains(mergeUserChains(verified, before).chains, own).chains
        keyValueStore.store(KEY_HELD_PREFIX + hubId, json.encodeToString(Held(head, links, merged)))
        if (forward) keyValueStore.store(KEY_ANCHORS, json.encodeToString(all + (hubId to head)))
    }

    /**
     * Extend the held chain by [link] — this device's own, signed by the crate on
     * [prev] and just accepted by the server — and advance the anchor to [head].
     * The link extends the held chain when [prev] is the held head; both heads
     * are the crate's, so no link field is read. Otherwise it is not added, and
     * the next verification re-records the chain.
     */
    private fun rememberAppended(hubId: String, link: JsonElement, prev: ChainHead, head: ChainHead) {
        val held = held(hubId)
        if (held != null && held.head == prev) {
            // This device signed [link] on its own user chain's verified head: that chain is
            // held with it, so a restore that loses both is proved behind (#3729).
            val userChains = mergeUserChains(held.userChains, heldOwnUserChain()).chains
            keyValueStore.store(KEY_HELD_PREFIX + hubId, json.encodeToString(Held(head, held.links + link, userChains)))
        }
        advanceAnchor(hubId, head)
    }

    // ── One entry point per hub (wire spec §5.7) ──

    /**
     * The one lock over [queues] and [inFlight]: every read and every write of either
     * takes this monitor with `synchronized`, and nothing else guards them. Never
     * `Mutex`-guard them instead — a `withLock` and a `synchronized` are different locks.
     */
    private val queuesLock = Any()
    private val queues = mutableMapOf<String, Mutex>()
    private val inFlight = mutableMapOf<String, Deferred<Status>>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** Run [step] alone for [hubId]: a verification and every append that moves the anchor are one critical section. */
    private suspend fun <T> serialised(hubId: String, step: suspend () -> T): T {
        val mutex = synchronized(queuesLock) { queues.getOrPut(hubId) { Mutex() } }
        return withContext(Dispatchers.Default) { mutex.withLock { step() } }
    }

    // ── Load ──

    /**
     * The member hubs whose last chain read reported a restore hold (#3729 rule 7). While a hub
     * is held the server takes its links only as replays, so this device signs no job in it
     * ([restoreHeld]; [AdminJobRunner]). The server leaves the field out once the hold is lifted
     * or lapses, so its presence is the verdict: no device clock decides it.
     */
    private val restoreHolds = MutableStateFlow<Set<String>>(emptySet())

    /** Whether [hubId]'s last chain read reported a restore hold. */
    fun restoreHeld(hubId: String): Boolean = hubId in restoreHolds.value

    private fun recordRestoreHold(hubId: String, page: JsonObject) {
        val held = page["restoreHoldUntil"].let { it != null && it !is JsonNull }
        restoreHolds.update { if (held) it + hubId else it - hubId }
    }

    /** Every link, as the server's raw JSON. Pages are contiguous from seq 1. */
    private suspend fun fetchLinks(hubId: String): List<JsonElement> {
        val links = mutableListOf<JsonElement>()
        while (true) {
            val page = apiService.request<JsonObject>("GET", apiService.hubPath(hubId, "/api/chain?from=${links.size + 1}"))
            recordRestoreHold(hubId, page)
            val pageLinks = page["links"]?.jsonArray ?: JsonArray(emptyList())
            links.addAll(pageLinks)
            val hasMore = page["hasMore"]?.jsonPrimitive?.content == "true"
            if (!hasMore || pageLinks.isEmpty()) return links
        }
    }

    private suspend fun crate(request: JsonObject): String = cryptoService.hubChainCall(request.toString())

    @Serializable
    private data class UsersNamed(val users: List<String>)

    /** Each user chain the crate says a verifier of [links] needs, as the server serves it. */
    private suspend fun userChains(links: List<JsonElement>): JsonArray {
        val named = json.decodeFromString<UsersNamed>(crate(buildJsonObject { put("op", "usersNamed"); put("links", JsonArray(links)) }))
        return buildJsonArray {
            for (u in named.users) {
                val served = apiService.request<JsonObject>("GET", "/api/users/$u/sigchain")["links"]?.jsonArray
                if (served != null && served.isNotEmpty()) add(served)
            }
        }
    }

    // ── Held user chains (#3729) ──

    private class Merged(val chains: List<JsonElement>, val diverged: List<String>)

    private fun chainUser(chain: JsonElement): String? =
        ((chain as? JsonArray)?.firstOrNull() as? JsonObject)?.get("signerPubkey")?.jsonPrimitive?.content?.lowercase()

    /**
     * One user chain per user from [held] and [served]. Where one is a prefix of the other
     * the longer is kept: a restored server serves a prefix of a chain this device
     * verified, a user who linked a device since serves a longer one. Where they DIFFER
     * the served one is kept and the user is named in `diverged` — a rewritten user chain,
     * never a restore.
     */
    private fun mergeUserChains(held: List<JsonElement>, served: List<JsonElement>): Merged {
        val byUser = LinkedHashMap<String, JsonArray>()
        val diverged = mutableListOf<String>()
        for (chain in held) { val user = chainUser(chain) ?: continue; byUser[user] = chain.jsonArray }
        for (chain in served) {
            val user = chainUser(chain) ?: continue
            val kept = byUser[user]
            if (kept == null) { byUser[user] = chain.jsonArray; continue }
            val served = chain.jsonArray
            val (short, long) = if (kept.size <= served.size) kept to served else served to kept
            when {
                !OwnUserChain.isPrefix(short, long) -> { diverged += user; byUser[user] = served }
                // The held links for the overlap, and only the served links past them.
                served.size > kept.size -> byUser[user] = JsonArray(kept + served.subList(kept.size, served.size))
                else -> byUser[user] = kept
            }
        }
        return Merged(byUser.values.toList(), diverged)
    }

    @Serializable
    private data class ChainState(val userPubkey: String, val headSeq: Int, val headHash: String)

    /**
     * Each of [userChains] cut to the part that is verified: the whole chain when the
     * crate verifies it alone (`verifySigchain`), so a device removal past every pinned
     * head is kept as evidence; otherwise up to the highest head any of [links] pins for
     * that user, which the verification of [links] matched by hash. A tail neither check
     * covers is never held — a server can append anything there.
     */
    private suspend fun verifiedPrefixes(links: List<JsonElement>, userChains: List<JsonElement>): List<JsonElement> {
        val pinned = mutableMapOf<String, Int>()
        for (link in links) {
            val obj = link as? JsonObject ?: continue
            val user = obj["signerUser"]?.jsonPrimitive?.content?.lowercase() ?: continue
            val seq = (obj["signerUserHead"] as? JsonObject)?.get("seq")?.jsonPrimitive?.content?.toIntOrNull() ?: continue
            pinned[user] = maxOf(pinned[user] ?: 0, seq)
        }
        return userChains.mapNotNull { element ->
            val chain = element as? JsonArray ?: return@mapNotNull null
            val user = chainUser(chain) ?: return@mapNotNull null
            val whole = try {
                json.decodeFromString<ChainState>(crate(buildJsonObject { put("op", "verifySigchain"); put("links", chain) }))
            } catch (e: CryptoException) {
                null
            } catch (e: kotlinx.serialization.SerializationException) {
                null
            }
            if (whole != null && whole.userPubkey.lowercase() == user && whole.headSeq == chain.size && whole.headHash == OwnUserChain.linkHash(chain.last())) {
                chain
            } else {
                val upTo = pinned[user]
                if (upTo != null && upTo > 0 && chain.size >= upTo) JsonArray(chain.subList(0, upTo)) else null
            }
        }
    }

    /**
     * The user chains to verify [hubId]'s served chain with: the served ones, each
     * extended by the one this device holds for that user (beside the held chain, or its
     * own) where the served one is a prefix of it. A truncated user chain — one that
     * leaves out a device removal this device has seen, or that a restore lost — is not
     * believed over what this device verified. `diverged` names each user whose served
     * chain rewrites a held one: user chains are append-only, so the hub is refused.
     */
    private fun knownUserChains(hubId: String, served: List<JsonElement>): Merged {
        val held = mergeUserChains(held(hubId)?.userChains ?: emptyList(), heldOwnUserChain())
        val merged = mergeUserChains(held.chains, served)
        return Merged(merged.chains, (held.diverged + merged.diverged).distinct().sorted())
    }

    private fun divergedDetail(users: List<String>): String =
        "the server's user chain for ${users.joinToString(", ")} differs from the one this device verified"

    // ── This device's own user chain (#3729) ──

    private val ownChain by lazy { OwnUserChain(keyValueStore, apiService, cryptoService) }

    /** This device's own user chain as it last verified it — only while it is this identity's. */
    private fun heldOwnUserChain(): List<JsonElement> {
        val own = ownChain.held() ?: return emptyList()
        if (!own.first.equals(cryptoService.signingPubkeyHex, ignoreCase = true) || own.second.isEmpty()) return emptyList()
        return listOf(JsonArray(own.second))
    }

    private suspend fun servedUserChain(user: String): List<JsonElement> =
        apiService.request<JsonObject>("GET", "/api/users/$user/sigchain")["links"]?.jsonArray ?: JsonArray(emptyList())

    /** Re-submit this device's own lost user-chain links, if the server is behind on them. */
    private suspend fun resubmitLostOwnLinks() {
        val own = ownChain.held() ?: return
        if (!own.first.equals(cryptoService.signingPubkeyHex, ignoreCase = true)) return
        ownChain.resubmitLost(own.first, servedUserChain(own.first))
    }

    /**
     * Fetch and verify [hubId]'s chain against this device's anchor; advance it.
     * The one entry point (wire spec §5.7): every caller shares a verification
     * already in flight for the hub.
     */
    suspend fun load(hubId: String): Status {
        val pending = synchronized(queuesLock) {
            inFlight[hubId] ?: scope.async {
                try {
                    serialised(hubId) { loadNow(hubId) }
                } finally {
                    synchronized(queuesLock) { inFlight.remove(hubId) }
                }
            }.also { inFlight[hubId] = it }
        }
        return pending.await()
    }

    /**
     * Verify [hubId]'s chain afresh after something changed it (the hub-keys doorbell).
     * Unlike [load], never answers with a verification already in flight: that one may
     * have read the chain before the change, and its grants before they were stored.
     *
     * [inFlight] is read under [queuesLock], the monitor its writers take; the wait is
     * outside it, as nothing may suspend inside a monitor. That cannot read a stale
     * chain: an entry is only replaced once the one awaited here has left, so whatever
     * [load] then joins was started after this call.
     *
     * A cancelled caller stops here and starts no verification. The awaited one's own
     * failure — its cancellation included — is not this caller's: it starts afresh.
     */
    suspend fun reload(hubId: String): Status {
        val running = synchronized(queuesLock) { inFlight[hubId] }
        if (running != null) {
            try {
                running.await()
            } catch (e: CancellationException) {
                // Rethrown when it is this caller's; otherwise it was the awaited one's.
                currentCoroutineContext().ensureActive()
            } catch (e: Exception) {
                // That verification's failure is its own; this one starts afresh below.
            }
        }
        return load(hubId)
    }

    /** [load], inside the hub's queue. [served]: grants read before this chain read, to judge against it ([GroupKeysService.sync]). */
    private suspend fun loadNow(hubId: String, served: GroupKeysService.ServedGrants? = null): Status {
        val links = fetchLinks(hubId)
        val anchor = anchor(hubId)
        if (links.isEmpty()) {
            return record(hubId, if (anchor != null) Status.Fork("the server serves no chain, but this device verified one") else Status.None)
        }
        val servedUserChains = userChains(links)
        val known = knownUserChains(hubId, servedUserChains)
        val chain = buildJsonObject {
            put("links", JsonArray(links))
            put("userChains", JsonArray(known.chains))
            if (anchor != null) put("anchor", json.encodeToJsonElement(ChainHead.serializer(), anchor))
        }
        val request = JsonObject(chain + ("op" to JsonPrimitive("verify")))
        var unjudged: GroupKeysService.ServedGrants? = null
        val status = try {
            val verified = json.decodeFromString<HubChainVerified>(crate(request))
            // A valid chain of ANOTHER hub, served for this one, is refused.
            if (verified.hub != hubId) return record(hubId, Status.Refused("chain_hub_mismatch", "the served chain is hub ${verified.hub}'s"))
            // A valid chain served with a user chain that rewrites one this device verified
            // is refused: nothing is stored, the anchor does not move (#3729).
            if (known.diverged.isNotEmpty()) return record(hubId, Status.Refused("chain_user_diverged", divergedDetail(known.diverged)))
            rememberVerified(hubId, links, verified.head, known.chains)
            _verified.update { it + (hubId to verified) }
            // The keyring follows every verification: a new epoch is adopted on the chain
            // event, not at the next unlock (#2831). A key failure is logged and retried on
            // the next verification. It never turns a verified chain into a refused one.
            unjudged = try {
                groupKeys.sync(hubId, chain, verified.state, served)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                AppLog.w("HubChainService", "the keyring did not load this verification", detail = "hub=$hubId", cause = e)
                null
            }
            if (unjudged == null) replayTruncatedUserChains(hubId, servedUserChains, known.chains)
            if (unjudged == null) record(hubId, Status.Verified(verified.head.seq, verified.head.hash, verified.alerts.size)) else null
        } catch (e: AnchorForkException) {
            record(hubId, Status.Fork(e.message ?: "chain_fork"))
        } catch (e: kotlinx.serialization.SerializationException) {
            record(hubId, Status.Refused("invalid_input", "unreadable crate answer"))
        } catch (e: CryptoException) {
            val code = rejectionCode(e)
            when {
                code == "chain_fork" -> forkOrBehind(hubId, links, anchor, e.message ?: code, known.chains, known.diverged)
                known.diverged.isNotEmpty() -> record(hubId, Status.Refused("chain_user_diverged", "${e.message ?: code} (${divergedDetail(known.diverged)})"))
                // A signer's user chain neither the server nor this device holds far enough
                // (`chain_user_head`, `chain_user_unknown`) is refused, never a fork (#3729).
                else -> record(hubId, Status.Refused(code, e.message ?: code))
            }
        }
        // A grant this chain does not vouch for may be ahead of it: a rotation can commit
        // between the two reads. The chain is read and verified once more, now after the
        // grants, and the refusal — if it stands — is that chain's.
        return status ?: loadNow(hubId, unjudged)
    }

    @Serializable
    private data class BehindAnswer(val servedHead: ChainHead, val resubmit: List<JsonElement>, val verified: HubChainVerified)

    /**
     * A served chain without this device's anchor: a fork, unless the crate finds it a
     * strict prefix of the held chain — a server restored from a backup (wire spec §5.7
     * "Server behind", #3717). The crate decides (`verifyBehind`) and verifies the held
     * chain from genesis while it does; a different link at any seq, a held chain that
     * does not reach the anchor or verify, or a served user chain that rewrites a held one
     * ([diverged]), stays a fork. [userChains] are the held ones extended by the served
     * ones ([knownUserChains]) — never a fresh fetch of the held links' signers, which a
     * restored server refuses for a signer its shorter chain does not name (#3729). A held
     * link whose signer's user chain is still not far enough is refused, never a fork: no
     * link is in dispute.
     */
    private suspend fun forkOrBehind(
        hubId: String,
        links: List<JsonElement>,
        anchor: ChainHead?,
        forkDetail: String,
        userChains: List<JsonElement>,
        diverged: List<String>,
    ): Status {
        val held = if (anchor != null) held(hubId)?.links else null
        if (anchor == null || held.isNullOrEmpty()) return record(hubId, Status.Fork(forkDetail))
        if (diverged.isNotEmpty()) return record(hubId, Status.Fork("$forkDetail (not a restore: ${divergedDetail(diverged)})"))
        val request = buildJsonObject {
            put("op", "verifyBehind")
            put("links", JsonArray(links))
            put("held", JsonArray(held))
            put("userChains", JsonArray(userChains))
            put("anchor", json.encodeToJsonElement(ChainHead.serializer(), anchor))
        }
        return try {
            val behind = json.decodeFromString<BehindAnswer>(crate(request))
            if (behind.verified.hub != hubId) return record(hubId, Status.Refused("chain_hub_mismatch", "the held chain is hub ${behind.verified.hub}'s"))
            record(hubId, Status.Behind(behind.servedHead.seq, behind.resubmit))
        } catch (e: kotlinx.serialization.SerializationException) {
            record(hubId, Status.Refused("invalid_input", "unreadable crate answer"))
        } catch (e: CryptoException) {
            val code = rejectionCode(e)
            if (code in USER_CHAIN_CODES) {
                record(hubId, Status.Refused(code, "$forkDetail (a restore could not be proved: ${e.message ?: code})"))
            } else {
                // Not a strict prefix of a chain this device verified: the fork stands.
                record(hubId, Status.Fork("$forkDetail (not a restore: ${e.message ?: code})"))
            }
        }
    }

    /**
     * Re-submit the links a server restored from a backup lost (wire spec §5.7
     * "Server behind", #3717): the crate's `resubmit`, in order, each through the
     * ordinary append. The server stores one only if it extends its head and
     * verifies, so nothing here can replace a link it holds. Another device
     * landing the links first moves the head — progress, so the chain is re-read.
     * Returns the verdict after: [Status.Verified] once the server holds this
     * device's chain again, [Status.Fork] if it took a different link meanwhile.
     * Throws [ResubmitStalledException] when the server is still behind after
     * [APPEND_ATTEMPTS] rounds: it answers the appends without keeping them.
     */
    suspend fun resubmitHeldLinks(hubId: String): Status = serialised(hubId) {
        var status: Status = Status.None
        for (attempt in 1..APPEND_ATTEMPTS) {
            status = loadNow(hubId)
            val behind = status as? Status.Behind ?: return@serialised status
            // This user's own lost user-chain links go in first: the hub links re-submitted
            // next may pin them (#3729).
            resubmitLostOwnLinks()
            val heldUsers = held(hubId)?.userChains ?: emptyList()
            // Every replay names the head this device holds (the held chain past the served
            // head), so a restore hold neither lapses nor lifts until the server has all of
            // it (#3729 rule 7).
            val heldSeq = behind.servedSeq + behind.resubmit.size
            try {
                for (link in behind.resubmit) {
                    // Then, link by link, the signer's lost user-chain links up to the head
                    // this link pins — another member's too, whose own device may be gone
                    // (#3729) — so no hub link waits on a user chain for good. Every hub
                    // link goes up as a replay: the server accepts one from any member.
                    replayPinnedUserLinks(link, heldUsers)
                    apiService.request<JsonObject>(
                        "POST",
                        apiService.hubPath(hubId, "/api/chain"),
                        buildJsonObject { put("link", link); put("replay", true); put("heldSeq", heldSeq) },
                    )
                }
            } catch (e: ApiException) {
                if (e.isChainHeadMoved && attempt < APPEND_ATTEMPTS) continue
                throw e
            }
        }
        val after = loadNow(hubId)
        if (after !is Status.Behind) return@serialised after
        // The crate's `resubmit` is the held chain past the served head.
        val stalled = ResubmitStalledException(hubId, after.servedSeq, after.servedSeq + after.resubmit.size)
        AppLog.e("HubChainService", "the server is not keeping re-submitted chain links", detail = stalled.message)
        throw stalled
    }

    /** The lost links of [link]'s signer's user chain, up to the head it pins, replayed from [heldUsers]. */
    private suspend fun replayPinnedUserLinks(link: JsonElement, heldUsers: List<JsonElement>) {
        val obj = link.jsonObject
        val signer = obj["signerUser"]?.jsonPrimitive?.content?.lowercase() ?: return
        val upTo = obj["signerUserHead"]?.jsonObject?.get("seq")?.jsonPrimitive?.intOrNull ?: return
        val held = heldUsers.firstOrNull { chainUser(it) == signer }?.jsonArray ?: return
        val served = try {
            servedUserChain(signer)
        } catch (e: ApiException) {
            // A server that will not show this user's chain to this member: nothing to replay from here.
            if (e.code == 403) return
            throw e
        }
        ownChain.replayLost(signer, held, upTo, served)
    }

    /**
     * Every user chain this device verified [hubId] with that the server serves a strict
     * prefix of, replayed in full (#3729): a lost link past every pinned head — a device
     * removal above all — goes back too, or the server and every device that never held it
     * would treat a removed device as active again. Run on every verification, so it never
     * waits on the banner's re-submit, which is gone once the hub links are back. A refused
     * or failed replay is logged and tried again on the next verification; it never turns a
     * verified chain — which this device checked against the held user chain — into a
     * refused one. Desktop's `replayTruncatedUserChains`.
     */
    private suspend fun replayTruncatedUserChains(hubId: String, served: List<JsonElement>, known: List<JsonElement>) {
        val servedByUser = served.mapNotNull { c -> chainUser(c)?.let { it to c.jsonArray } }.toMap()
        for (chain in known) {
            val user = chainUser(chain) ?: continue
            val have = servedByUser[user] ?: continue
            val links = chain.jsonArray
            if (have.size >= links.size) continue
            try {
                ownChain.replayLost(user, links, links.size, have)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                AppLog.w("HubChainService", "the lost links of a user chain could not be put back", detail = "hub=$hubId user=$user", cause = e)
            }
        }
    }

    /**
     * Refuse to seal in [hubId] unless this device has VERIFIED its chain. With no
     * verdict (or only "no chain", which a server could claim for any hub) the
     * chain is loaded first; a fetch failure throws — "could not check" is not "checked".
     */
    suspend fun assertSealable(hubId: String) {
        var status = _statuses.value[hubId]
        // A verification is good for VERIFIED_TTL_MS: after that, sealing re-checks
        // the chain (a fork served since is caught), and a failed re-check refuses.
        val fresh = status is Status.Verified && System.currentTimeMillis() - status.at < VERIFIED_TTL_MS
        // A hub that was behind is re-checked too: another member's device may
        // have re-submitted the lost links since, and then this one seals again.
        if (!fresh && status !is Status.Fork && status !is Status.Refused) status = load(hubId)
        if (status is Status.Behind) throw ServerBehindException(hubId)
        if (status !is Status.Verified) throw SealingStoppedException(hubId)
    }

    // ── Writing: every link is built from intent in the crate (#3133) ──

    @Serializable
    private data class VerifiedHead(val activeDevicePubkeys: List<String>, val headSeq: Int, val headHash: String)

    /**
     * This device's user-chain head, verified in Rust, with this device active in it. A
     * server restored from a backup — its copy of this user's chain a strict prefix of the
     * one this device verified — is given the lost links back first (#3729), so this device
     * signs on its real head; the verified chain is then held for the next restore.
     */
    private suspend fun ownHead(user: String): ChainHead {
        var served = servedUserChain(user)
        if (ownChain.resubmitLost(user, served)) served = servedUserChain(user)
        // Never sign on a chain that does not extend the one this device verified.
        ownChain.assertExtends(user, served)
        val state = json.decodeFromString<VerifiedHead>(crate(buildJsonObject { put("op", "verifySigchain"); put("links", JsonArray(served)) }))
        val device = cryptoService.signingPubkeyHex ?: error("Device is locked")
        check(device in state.activeDevicePubkeys) { "This device is not active in its user chain" }
        if (served.isNotEmpty() && state.headSeq == served.size && state.headHash == OwnUserChain.linkHash(served.last())) {
            ownChain.store(user, served)
        }
        return ChainHead(hash = state.headHash, seq = state.headSeq)
    }

    /** A link the crate signed — passed on to the server as is, never read — and the head it makes. */
    private class Signed(val link: JsonElement, val head: ChainHead)

    private suspend fun sign(hubId: String, prev: ChainHead?, signer: String, signerHead: ChainHead, intent: JsonObject): Signed {
        val request = buildJsonObject {
            put("hub", hubId)
            put("prev", prev?.let { json.encodeToJsonElement(ChainHead.serializer(), it) } ?: JsonNull)
            put("signerUser", signer)
            put("signerUserHead", json.encodeToJsonElement(ChainHead.serializer(), signerHead))
            put("intent", intent)
        }
        val answer = json.parseToJsonElement(cryptoService.signHubIntent(request.toString())).jsonObject
        return Signed(answer.getValue("link"), json.decodeFromJsonElement(ChainHead.serializer(), answer.getValue("head")))
    }

    private suspend fun append(hubId: String, signed: Signed) {
        apiService.request<JsonObject>("POST", apiService.hubPath(hubId, "/api/chain"), buildJsonObject { put("link", signed.link) })
    }

    /** The chain write was refused before signing: this device has not verified the hub's chain. */
    class WriteRefusedException(val hubId: String, val status: Status) :
        IllegalStateException("This device cannot write to hub $hubId's authority chain ($status)")

    /**
     * Sign and append the links [intents] names, as this user, on the head this
     * device has just verified (§5.1): verify, decide against the verified state,
     * sign each through the crate, append. A lost race (`chain_head_moved`)
     * re-reads, re-verifies, re-decides and re-signs; every other refusal, the
     * other 409s included (`chain_last_admin`), is thrown to the caller at once
     * as the [ApiException] that names it (#3661). Every role write takes this
     * path; the server has no unsigned role write (#3133).
     */
    suspend fun appendIntents(hubId: String, intents: suspend (HubChainVerified) -> List<JsonObject>): HubChainVerified {
        val signer = cryptoService.signingPubkeyHex ?: error("Device is locked")
        return serialised(hubId) { appendIntentsNow(hubId, signer, intents) }
    }

    /** [appendIntents], for a caller already holding the hub's queue. */
    private suspend fun appendIntentsNow(hubId: String, signer: String, intents: suspend (HubChainVerified) -> List<JsonObject>): HubChainVerified {
        var result: HubChainVerified? = null
        for (attempt in 1..APPEND_ATTEMPTS) {
            val status = loadNow(hubId)
            val verified = _verified.value[hubId]
            if (status !is Status.Verified || verified == null) throw WriteRefusedException(hubId, status)
            val wanted = intents(verified)
            if (wanted.isEmpty()) { result = verified; break }
            val signerHead = ownHead(signer)
            var prev = verified.head
            try {
                for (intent in wanted) {
                    val signed = sign(hubId, prev, signer, signerHead, intent)
                    append(hubId, signed)
                    rememberAppended(hubId, signed.link, prev, signed.head)
                    prev = signed.head
                }
            } catch (e: ApiException) {
                if (e.isChainHeadMoved && attempt < APPEND_ATTEMPTS) continue
                throw e
            }
            val after = loadNow(hubId)
            result = _verified.value[hubId]
            if (after !is Status.Verified || result == null) throw WriteRefusedException(hubId, after)
            break
        }
        return result ?: throw WriteRefusedException(hubId, Status.None)
    }

    /**
     * Append the rotations [next] returns, one at a time, until it returns null
     * (#2961). The crate's keyring builds and signs each `group_epoch` link
     * (`rotateGroup`) and keeps the fresh secret, so no host assembles a signed field.
     * Each decision is made on the head this device has just verified. Each link is
     * POSTed WITH its epoch's grants, which the server stores in the same transaction
     * (#3247): from the 201 on — or a lost 201 — the epoch is not this process's to
     * lose, so a lock or a kill right after the append is recovered by the next
     * verification's adoption. A lost head race (`chain_head_moved`) re-verifies and
     * re-decides, as [appendIntents] does; every other refusal, the other 409s
     * included, is thrown (#3661).
     */
    suspend fun appendKeyringLinks(hubId: String, next: suspend (HubChainVerified, ChainHead) -> JsonElement?): HubChainVerified {
        val signer = cryptoService.signingPubkeyHex ?: error("Device is locked")
        return serialised(hubId) { appendKeyringLinksNow(hubId, signer, next) }
    }

    /** [appendKeyringLinks], for a caller already holding the hub's queue. */
    private suspend fun appendKeyringLinksNow(
        hubId: String,
        signer: String,
        next: suspend (HubChainVerified, ChainHead) -> JsonElement?,
    ): HubChainVerified {
        var lost = 0
        var appended = 0
        while (true) {
            val status = loadNow(hubId)
            val verified = _verified.value[hubId]
            if (status !is Status.Verified || verified == null) throw WriteRefusedException(hubId, status)
            val rotation = next(verified, ownHead(signer))?.jsonObject ?: return verified
            val link = rotation["link"] ?: error("hub $hubId: rotateGroup answered no link")
            // The crate orders this user's own grants and the escrow's first: a rotation
            // larger than one request keeps those with its link, and the pending-grant job
            // uploads the rest from the secret this device holds.
            val grants = (rotation["grants"] as? JsonArray).orEmpty().take(APPEND_GRANTS_MAX)
            // A decision that never converges must not grow the chain without bound.
            check(appended < KEYRING_LINKS_PER_RUN) { "hub $hubId: more than $KEYRING_LINKS_PER_RUN keyring links in one run" }
            try {
                apiService.request<JsonObject>(
                    "POST",
                    apiService.hubPath(hubId, "/api/chain"),
                    buildJsonObject {
                        put("link", link)
                        if (grants.isNotEmpty()) put("grants", JsonArray(grants))
                    },
                )
                appended++
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is ApiException && e.isChainHeadMoved && ++lost < APPEND_ATTEMPTS) continue
                // The keyring holds the secret of the link that never landed until it
                // next loads the chain, and refuses to grant while it does.
                runCatching { loadNow(hubId) }
                    .onFailure { AppLog.w("HubChainService", "could not re-verify after a refused append", detail = "hub=$hubId", cause = it) }
                // A caller cancelled during that re-verification gets its cancellation, not the refusal.
                currentCoroutineContext().ensureActive()
                throw e
            }
            // Who the landed epoch could not be granted to, and why, for the admin view:
            // stated, never dropped (invariant 4).
            groupKeys.noteUnreachable(hubId, groupKeys.unreachableOf(rotation))
        }
    }

    // ── Role writes (#3133): every one a signed link, built in the crate ──

    /** The permission ids the chain evaluates, from the crate — never restated here. */
    @Serializable
    data class Vocabulary(
        val roleManagement: String,
        val readerPurposes: Map<String, List<String>>,
        /** The newest catalogue version the crate knows: the one a genesis it builds pins. */
        val catalogVersion: Int,
    )

    /**
     * The newest vocabulary, or — given a chain's [catalogVersion] — the one that chain
     * has adopted: only its reader purposes may have a group in the hub (#3949).
     */
    suspend fun vocabulary(catalogVersion: Int? = null): Vocabulary = json.decodeFromString(
        crate(
            buildJsonObject {
                put("op", "vocabulary")
                catalogVersion?.let { put("catalogVersion", it) }
            },
        ),
    )

    suspend fun managesRoles(state: HubChainState, user: String): Boolean {
        val held = permissionsOf(user, state) ?: return false
        return "*" in held || vocabulary().roleManagement in held
    }

    class BundleNotGrantableException(bundle: String) : IllegalStateException("Bundle $bundle cannot be granted in this hub")
    class BeyondSignerException(bundle: String, permissions: List<String>) :
        IllegalStateException("Bundle $bundle would grant permissions this device does not hold: ${permissions.joinToString()}")
    class CatalogMismatchException(served: Int, expected: Int) :
        IllegalStateException("The server expanded these bundles at catalogue $served; this device signs them at catalogue $expected")
    class NotTheRolesOwnException(bundle: String) : IllegalStateException("The server's permissions for $bundle are not the role's own")

    /**
     * Policy intents defining whichever of [bundleIds] the chain lacks. The server
     * names each set but this device signs it, so no bundle may declare a
     * permission the signer does not hold, and each set must pass [assertSignable]
     * at the verified chain's catalogue version.
     */
    private suspend fun missingBundlePolicies(hubId: String, signer: String, state: HubChainState, bundleIds: List<String>): List<JsonObject> {
        val defined = state.bundles.map { it.bundle }.toSet()
        val missing = bundleIds.toSet().filter { it !in defined }.sorted()
        if (missing.isEmpty()) return emptyList()
        val catalog = apiService.request<HubFoundingResponse>("GET", apiService.hubPath(hubId, "/api/bundles"))
        val own = permissionsOf(signer, state)
        return missing.map { bundle ->
            val def = catalog.bundles.firstOrNull { it.bundle == bundle } ?: throw BundleNotGrantableException(bundle)
            assertSignable(listOf(def), catalog.catalogVersion, state.catalogVersion ?: 1)
            val beyond = when {
                own == null -> def.permissions
                "*" in own -> emptyList()
                else -> def.permissions.filter { it !in own }
            }
            if (beyond.isNotEmpty()) throw BeyondSignerException(bundle, beyond)
            buildJsonObject {
                put("type", "bundlePolicy")
                put("bundle", bundle)
                put("permissions", JsonArray(def.permissions.map(::JsonPrimitive)))
            }
        }
    }

    /**
     * Make [user] hold exactly [bundleIds] in [hubId]; `emptyList()` removes them.
     *
     * A revoke re-keys in the same action ([rotateAfterRemovalNow]): removing someone
     * IS the authorisation to rotate what they could hold. A grant rotates nothing —
     * a new member is granted the existing epochs, history included (#2961 Model 5) —
     * except a group whose current epoch is memberless: the grant that gives it its
     * first member makes it rotation pending, and this device, which signed that grant
     * and so is online now, rotates it in the same hold ([rotateForFirstMemberNow]).
     */
    override suspend fun setMemberBundles(hubId: String, user: String, bundleIds: List<String>): Int {
        val signer = cryptoService.signingPubkeyHex ?: error("Device is locked")
        return serialised(hubId) {
            var revoked = false
            var granted = false
            appendIntentsNow(hubId, signer) { verified ->
                val held = verified.state.members.firstOrNull { it.user == user }?.bundles?.toSet() ?: emptySet()
                val wanted = bundleIds.toSet()
                val grants = (wanted - held).sorted().map { b -> buildJsonObject { put("type", "roleGrant"); put("user", user); put("bundle", b) } }
                val revokes = (held - wanted).sorted().map { b -> buildJsonObject { put("type", "roleRevoke"); put("user", user); put("bundle", b) } }
                revoked = revoked || revokes.isNotEmpty()
                granted = granted || grants.isNotEmpty()
                missingBundlePolicies(hubId, signer, verified.state, bundleIds) + grants + revokes
            }
            when {
                revoked -> rotateAfterRemovalNow(hubId, signer, user)
                granted -> rotateForFirstMemberNow(hubId, signer, user)
                else -> 0
            }
        }
    }

    /**
     * Sign [member] into the hub: append the `role_grant`s [intents] decides
     * ([appendIntents]), then, in the same hold of the hub's queue, rotate every group
     * those grants gave its first member ([rotateForFirstMemberNow]). An admin's approval
     * of a pending member ([AdminJobRunner.approve]) signs through here, as [setMemberBundles] does for a role change. Throws only if the
     * grants do not land; the rotation stays pending for `maintain-groups` if it cannot.
     */
    suspend fun signMemberIn(hubId: String, member: String, intents: suspend (HubChainVerified) -> List<JsonObject>): HubChainVerified {
        val signer = cryptoService.signingPubkeyHex ?: error("Device is locked")
        return serialised(hubId) {
            var granted = false
            val signedIn = appendIntentsNow(hubId, signer) { current ->
                intents(current).also { wanted ->
                    granted = granted || wanted.any { it["type"]?.jsonPrimitive?.content == "roleGrant" && it["user"]?.jsonPrimitive?.content == member }
                }
            }
            if (granted) {
                try {
                    rotateForFirstMemberNow(hubId, signer, member)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // The grant stands; the group stays rotation pending for `maintain-groups`.
                    AppLog.w("HubChainService", "the grant stands; its first-member rotation stopped", detail = "hub=$hubId", cause = e)
                }
                _verified.value[hubId] ?: signedIn
            } else {
                signedIn
            }
        }
    }

    /**
     * The second half of a removal, inside the same hold of the hub's queue: a
     * `removal` epoch for every group [removed] could still hold, and for every
     * memberless group a grant in the same change made them the first member of
     * ([rotatePendingNow]).
     */
    private suspend fun rotateAfterRemovalNow(hubId: String, signer: String, removed: String): Int =
        rotatePendingNow(hubId, signer, "removal") { it.awaitsAdminAfterRemovalOf(removed) || it.awaitsAdminForFirstMember(removed) }

    /**
     * The second half of a grant, inside the same hold of the hub's queue: rotate every
     * group whose memberless epoch the grant gave [member] as its first member (#2961
     * ruling on empty groups). The rotation is what grants them: nothing was sealed to
     * the memberless epoch. The device that signed the grant is online at that moment,
     * so it runs the rotation now; `maintain-groups` is the backstop if it cannot.
     */
    private suspend fun rotateForFirstMemberNow(hubId: String, signer: String, member: String): Int =
        // `cause` names the log line; the link signs the reason the crate derived
        // (`first_member` here, unless the group is also due for a departure).
        rotatePendingNow(hubId, signer, "grant") { it.awaitsAdminForFirstMember(member) }

    /**
     * Inside the same hold of the hub's queue, an epoch for every rotation-pending group
     * [due] accepts, each appended with its grants (#3247), then whatever grants of them
     * one append could not carry.
     *
     * A refused rotation or grant upload does not undo the role change ([cause]). The
     * result counts every group whose re-key did not finish: still rotation pending, or
     * with grants awaiting upload (kept in [GroupKeysService]'s durable outbox). Every
     * admin device's `maintain-groups` job and every member device's
     * `grant-pending-epochs` job ([AdminJobRunner]) finish them.
     */
    private suspend fun rotatePendingNow(hubId: String, signer: String, cause: String, due: (GroupKeysService.RotationPending) -> Boolean): Int {
        try {
            appendKeyringLinksNow(hubId, signer) { verified, head ->
                if (managesRoles(verified.state, signer)) groupKeys.nextRemovalEpochLink(hubId, head, due) else null
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            AppLog.w("HubChainService", "the change stands; a key rotation is pending", detail = "hub=$hubId change=$cause", cause = e)
        }
        try {
            groupKeys.grantPendingEpochs(hubId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Not forgotten: the outbox keeps this user's own, the result below counts
            // their groups, and the grant-pending-epochs job retries them.
            AppLog.w("HubChainService", "some grants of the new epochs are not yet stored", detail = "hub=$hubId", cause = e)
        }
        val rotations = groupKeys.refreshRotationPending(hubId).filter(due).map { it.group }
        val ungranted = groupKeys.awaitingGrants.value[hubId].orEmpty()
        return (rotations + ungranted).toSet().size
    }

    /** The anchor an invite into [hubId] carries (§5.7): this device's verified head after defining its bundles. */
    private suspend fun inviteAnchor(hubId: String, bundleIds: List<String>): InviteAnchor {
        val signer = cryptoService.signingPubkeyHex ?: error("Device is locked")
        val verified = appendIntents(hubId) { v -> missingBundlePolicies(hubId, signer, v.state, bundleIds) }
        return InviteAnchor(hash = verified.head.hash, hub = hubId, seq = verified.head.seq)
    }

    override fun verifiedAnchor(hubId: String): InviteAnchor? =
        anchor(hubId)?.let { InviteAnchor(hash = it.hash, hub = hubId, seq = it.seq) }

    /**
     * Define [bundleIds] in the chain, take this device's verified head as the
     * invite's anchor, and sign the invite record with this device (#3142). The
     * crate builds the record from the intent and hashes the code; nothing is
     * assembled here.
     */
    override suspend fun signInvite(hubId: String, bundleIds: List<String>): SignedInviteFields {
        val signer = cryptoService.signingPubkeyHex ?: error("Device is locked")
        val anchor = inviteAnchor(hubId, bundleIds)
        val code = java.util.UUID.randomUUID().toString().lowercase()
        val head = ownHead(signer)
        val intent = buildJsonObject {
            put("hub", hubId)
            put("code", code)
            put("bundles", buildJsonArray { bundleIds.forEach { add(JsonPrimitive(it)) } })
            put("anchor", buildJsonObject { put("seq", anchor.seq); put("hash", anchor.hash) })
            put("inviter", signer)
            put("inviterUserHead", buildJsonObject { put("seq", head.seq); put("hash", head.hash) })
        }
        val signed = json.decodeFromString<SignedHubInvite>(cryptoService.signHubInvite(intent.toString()))
        return SignedInviteFields(
            anchor = anchor,
            code = code,
            signature = InviterSignature(inviterDevice = signed.inviterDevice, inviterUserHead = signed.inviterUserHead, sig = signed.sig),
        )
    }

    /** A verified invite record (`hub_chain::HubInviteVerified`): what the crate says it holds. */
    @Serializable
    data class InviteVerified(val hub: String, val inviter: String, val inviteCodeHash: String, val bundles: List<String>)

    /**
     * Verify inviter-signed invite records against [hubId]'s chain in the crate:
     * each record's signature, the inviter's authority at its anchor and now, and
     * this device's own trusted anchor. A record the crate refused is `null` at
     * its position. THROWS when the chain or a user chain could not be fetched:
     * that is "could not check", never a verdict on the record.
     */
    suspend fun verifyInviteRecords(hubId: String, invites: List<SignedHubInvite>): List<InviteVerified?> {
        if (invites.isEmpty()) return emptyList()
        val links = fetchLinks(hubId)
        val anchor = anchor(hubId)
        val chains = userChains(links).toMutableList()
        // An inviter need not have signed any hub link, so the chain's own signers
        // do not cover them: fetch each remaining inviter's user chain.
        val have = chains.mapNotNull { it.jsonArray.firstOrNull()?.jsonObject?.get("signerPubkey")?.jsonPrimitive?.content }.toSet()
        for (inviter in invites.map { it.inviter }.toSortedSet() - have) {
            val served = apiService.request<JsonObject>("GET", "/api/users/$inviter/sigchain")["links"]?.jsonArray
            if (served != null && served.isNotEmpty()) chains.add(served)
        }
        return invites.map { invite ->
            val request = buildJsonObject {
                put("op", "verifyInvite")
                put("invite", json.encodeToJsonElement(SignedHubInvite.serializer(), invite))
                put("links", JsonArray(links))
                put("userChains", JsonArray(chains))
                if (anchor != null) put("anchor", buildJsonObject { put("seq", anchor.seq); put("hash", anchor.hash) })
            }
            // The crate's only failure here is its verdict on the record — cancellation,
            // which `runCatching` also catches, is not one.
            runCatching { json.decodeFromString<InviteVerified>(crate(request)) }
                .also { currentCoroutineContext().ensureActive() }
                .getOrNull()
        }
    }

    /**
     * Take an invite link's anchor as this device's trusted anchor for its hub
     * (§5.7) — only for a hub this device holds no anchor for. It seeds trust; it
     * never moves an anchor this device already verified.
     */
    suspend fun trustInviteAnchor(anchor: InviteAnchor) {
        serialised(anchor.hub) {
            if (anchor(anchor.hub) == null) advanceAnchor(anchor.hub, ChainHead(hash = anchor.hash, seq = anchor.seq))
        }
    }

    // ── Founding (new-hub genesis, §5.6) ──

    /**
     * Found a hub and answer its id: this device signs its genesis (the founder alone,
     * holding the founder bundles the server's catalog names), the server stores it as
     * the chain's first link, then each bundle's permissions are committed in a
     * `policy {kind: bundle}` link — every link built in the crate from its intent.
     *
     * Answers once those are committed: the hub exists. Its reader groups, a dozen
     * keyring links, are the caller's next step ([createFoundingGroups]), so the
     * create screen does not wait on them (#4000). The answer also carries the
     * channels the hub that was alone kept on this creation, when the server tells
     * this caller (#3954).
     */
    suspend fun foundHub(fields: JsonObject): FoundedHub {
        val founder = cryptoService.signingPubkeyHex ?: error("Device is locked")
        val founding = apiService.request<HubFoundingResponse>("GET", "/api/hubs/founding")
        // The crate pins the newest catalogue it knows in the genesis it builds; the
        // founder bundles must be expanded at that same version (#3648, #3949).
        assertSignable(founding.bundles, founding.catalogVersion, vocabulary().catalogVersion)
        val head = ownHead(founder)
        val hubId = java.util.UUID.randomUUID().toString().lowercase()
        val genesis = sign(hubId, null, founder, head, buildJsonObject {
            put("type", "genesis")
            put("bundles", JsonArray(founding.bundles.map { JsonPrimitive(it.bundle) }))
        })
        val body = JsonObject(fields + mapOf("id" to JsonPrimitive(hubId), "genesis" to genesis.link))
        val created = apiService.request<JsonObject>("POST", "/api/hubs", body)
        // The channels the hub that was alone kept, so a second hub does not stop them (#3954);
        // the server says so only to an instance administrator.
        val kept = (created["assignments"] as? JsonObject)?.get("kept")
            ?.let { json.decodeFromJsonElement(HubKeptChannels.serializer(), it) }
        serialised(hubId) {
            // This device's own genesis is the first link it holds.
            rememberVerified(hubId, listOf(genesis.link), genesis.head, emptyList())
            var prev = genesis.head
            for (b in founding.bundles) {
                val link = sign(hubId, prev, founder, head, buildJsonObject {
                    put("type", "bundlePolicy")
                    put("bundle", b.bundle)
                    put("permissions", JsonArray(b.permissions.map(::JsonPrimitive)))
                })
                append(hubId, link)
                rememberAppended(hubId, link.link, prev, link.head)
                prev = link.head
            }
        }
        return FoundedHub(hubId, kept)
    }

    /**
     * The last step of founding: the founder's device creates each purpose group
     * (#2961), so it holds every group's first epoch as soon as the hub exists. Before
     * this the founder's own banner said "waiting for an admin to finish setup" about
     * the hub they had just created, and the server refused every inbound message to
     * it, until a later job run made the groups. Takes the hub's serialised section,
     * after [foundHub]'s.
     *
     * The hub exists by now, so a failure here does not fail the founding: the
     * founder's `maintain-groups` job ([AdminJobRunner]) creates what is still missing
     * on its next run, and until then the banner says the setup is unfinished, which is
     * true. While it runs, how far it has got is in [GroupKeysService.pendingWork]
     * (`foundingGroups`), cleared when it ends. A cancellation is passed on.
     */
    suspend fun createFoundingGroups(hubId: String) {
        // Never throws: it runs on the app's scope after the hub exists. Locked, there is
        // no key to sign with; `maintain-groups` makes the groups on the next unlock.
        val founder = cryptoService.signingPubkeyHex ?: run {
            AppLog.w("HubChainService", "founding's reader groups not created: the device locked", detail = "hub=$hubId")
            return
        }
        serialised(hubId) {
            try {
                appendKeyringLinksNow(hubId, founder) { verified, head ->
                    if (managesRoles(verified.state, founder)) {
                        // Only the purposes this chain has adopted (absent: version 1, #3949).
                        val readerPurposes = vocabulary(verified.state.catalogVersion ?: 1).readerPurposes.keys
                        groupKeys.noteFoundingGroups(hubId, verified.state, readerPurposes)
                        groupKeys.nextPurposeGroupLink(hubId, verified.state, head, readerPurposes)
                    } else {
                        null
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                AppLog.w("HubChainService", "founding could not create the reader groups; the admin jobs will retry", detail = "hub=$hubId", cause = e)
            } finally {
                groupKeys.noteFoundingGroups(hubId, null)
            }
        }
    }

    companion object {
        /** What the verified [state] grants [user]: `["*"]` for the founder in the bootstrap, null when unlisted. */
        fun permissionsOf(user: String, state: HubChainState): List<String>? {
            if (state.bootstrap == 1 && state.founder == user) return listOf("*")
            return state.members.firstOrNull { it.user == user }?.permissions
        }

        /**
         * Refuse to sign bundle sets the server named unless they were expanded at
         * [catalogVersion] — the version the crate pins in a genesis, or the one this
         * device VERIFIED the chain at, never the one the server says (#3648, #3949) —
         * and a shipped default role's set is exactly the one this client ships for it
         * at that version ([ShippedRoles]). Desktop's `assertShippedBundle` is the same.
         */
        fun assertSignable(bundles: List<HubFoundingBundle>, served: Int, catalogVersion: Int) {
            if (served != catalogVersion) throw CatalogMismatchException(served, catalogVersion)
            for (b in bundles) {
                if (!ShippedRoles.isShipped(b.bundle)) continue
                if (ShippedRoles.permissions(b.bundle, catalogVersion) != b.permissions.sorted()) throw NotTheRolesOwnException(b.bundle)
            }
        }

        internal const val KEY_ANCHORS = "hub-chain-anchors"
        internal const val KEY_HELD_PREFIX = "hub-chain-held:"

        /** The codes for a signer's user chain the verifier was not given far enough (#3729). */
        private val USER_CHAIN_CODES = setOf("chain_user_head", "chain_user_unknown")
        private const val VERIFIED_TTL_MS = 5 * 60 * 1000L
        private const val APPEND_ATTEMPTS = 3
        private const val KEYRING_LINKS_PER_RUN = 32

        /** The most grants one append may carry (the server's `appendHubChainLinkBodySchema`). */
        private const val APPEND_GRANTS_MAX = 500

        /** The crate's closed rejection code of an error (`chain_fork`, …). */
        fun rejectionCode(e: Throwable): String {
            val message = (e.cause?.message ?: "") + " " + (e.message ?: "")
            return Regex("""(?:hub chain|sigchain) rejected \(([a-z_]+)\)""").find(message)?.groupValues?.get(1)
                ?: "invalid_input"
        }
    }
}

/**
 * A hub [HubChainService.foundHub] founded: its id, and the channels the hub that was
 * alone kept on this creation, when the server told this caller (#3954).
 */
data class FoundedHub(val id: String, val kept: HubKeptChannels?)
