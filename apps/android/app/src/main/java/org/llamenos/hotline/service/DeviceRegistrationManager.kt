package org.llamenos.hotline.service


import android.os.Build
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.di.ApplicationScope
import org.llamenos.hotline.hub.OwnUserChain
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.RegisterDeviceRequest
import org.llamenos.protocol.AppendSigchainLinkBody
import org.llamenos.protocol.DistributePukEnvelopesBody
import org.llamenos.protocol.DistributePukEnvelopesBodyEnvelope
import org.llamenos.protocol.SharedAuthorEnvelope
import org.llamenos.protocol.SigchainLinkType
import org.llamenos.protocol.SigchainResponseLink
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Registers this device's identity keys with the server.
 *
 * The server seals records (inbound messages, call metadata) to the
 * `devices.x25519_pubkey` it holds for a user, so a device that never reached
 * `POST /api/devices/register` is invisible to it: nothing is sealed to the
 * phone however the rest of the pipeline behaves. Identity registration is
 * therefore part of enrolment and unlock, and independent of push — a phone
 * with no UnifiedPush distributor installed (the default) still has keys to
 * register. [PushRegistrationManager] attaches the push endpoint to the same
 * server-side device later, when a distributor assigns one.
 *
 * It also brings the device's sigchain identity up to date ([ensureIdentity]):
 * the user's genesis and first PUK until the chain holds a `puk_epoch`
 * (PROTOCOL.md §2.11), resuming one an earlier attempt left part-way — the genesis naming this device's X-Wing key with its possession
 * signature (spec 2026-11-25-v2-device-linking-and-recovery §5 as revised
 * 2026-11-26, #2496) — then verification that the chain authorises this device
 * under the X-Wing key it holds. The key is fixed for the device's life: a chain
 * naming another key for it is reported, never re-keyed (re-keying is
 * remove-and-relink, L6).
 *
 * Multi-hub axiom: registration is per-device, not per-hub; nothing here
 * reads or depends on the active hub.
 */
@Singleton
class DeviceRegistrationManager @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val keyValueStore: KeyValueStore,
    @ApplicationScope private val scope: CoroutineScope,
) {

    private val mutex = Mutex()

    /** The keys last accepted by the server in this process; the server may have been reset since, so never persisted. */
    private var registeredKeys: Pair<String, String>? = null

    /**
     * Fire-and-forget form for the login/unlock paths. A failure leaves the
     * device unregistered and is retried by the next call (every unlock).
     */
    fun ensureRegistered() {
        scope.launch {
            register()
            // A setup that does not finish (the network dropped under one of its requests) is
            // tried again a few times, each after a longer pause, resuming from the server's
            // head; after that the banner's retry and the next unlock are left (#4083).
            for (attempt in 1..IDENTITY_BACKGROUND_ATTEMPTS) {
                if (ensureIdentity().isSuccess) break
                if (_setupState.value != SetupState.UNFINISHED || attempt == IDENTITY_BACKGROUND_ATTEMPTS) break
                delay(IDENTITY_RETRY_BASE_MS * attempt)
            }
        }
    }

    /** Where this device's identity setup stands after the last attempt (#4083). */
    enum class SetupState {
        /** The user's chain holds a `puk_epoch`. */
        COMPLETE,

        /**
         * The chain holds none, and the last attempt to finish it failed: it is retried, and
         * the identity setup banner offers the user a retry.
         */
        UNFINISHED,
    }

    private val _setupState = MutableStateFlow<SetupState?>(null)

    /**
     * Null until an attempt has read the chain and either finished or failed to finish it. A
     * failure verifying a finished chain is not a setup state: it is logged where it is found.
     */
    val setupState: StateFlow<SetupState?> = _setupState.asStateFlow()

    /** Retry identity setup now — the banner's action. */
    fun retryIdentity() {
        scope.launch { ensureIdentity() }
    }

    /**
     * Register the device keys unless this process already did for these
     * exact keys. Fails when the keys are locked or the server refuses or
     * cannot be reached — the caller decides how loudly to surface that.
     */
    suspend fun register(): Result<Unit> = mutex.withLock {
        val ed25519 = cryptoService.signingPubkeyHex
        val x25519 = cryptoService.encryptionPubkeyHex
        if (ed25519 == null || x25519 == null) {
            return@withLock Result.failure(IllegalStateException("Device keys are locked"))
        }
        if (registeredKeys == (ed25519 to x25519)) return@withLock Result.success(Unit)
        try {
            apiService.registerDevice(
                RegisterDeviceRequest(
                    ed25519Pubkey = ed25519,
                    x25519Pubkey = x25519,
                    deviceModel = Build.MODEL,
                    osVersion = Build.VERSION.RELEASE,
                ),
            )
            registeredKeys = ed25519 to x25519
            Result.success(Unit)
        } catch (e: Exception) {
            AppLog.w(TAG, "Device identity registration failed", cause = e)
            Result.failure(e)
        }
    }

    private val identityMutex = Mutex()

    /** The X-Wing key the server's chain was last verified to name for this device, this process. */
    private var verifiedKemKey: String? = null

    /**
     * Bring this device's sigchain identity up to date: genesis + PUK generation 1
     * + puk_epoch, resumed from wherever the user's chain stopped, until it holds a
     * puk_epoch and this is the user's identity device, then verification that the chain authorises this device under the
     * X-Wing key it holds. Idempotent. A failure is logged loudly and retried by
     * the next unlock — never skipped silently.
     */
    suspend fun ensureIdentity(): Result<Unit> = identityMutex.withLock {
        val user = cryptoService.signingPubkeyHex
        val kem = cryptoService.kemPubkeyHex
        if (user == null || kem == null) {
            return@withLock Result.failure(IllegalStateException("Device keys are locked or have no X-Wing key"))
        }
        if (verifiedKemKey == kem) return@withLock Result.success(Unit)
        try {
            var links = apiService.getSigchain(user).links
            // A server restored from a backup — its chain a strict prefix of the one this
            // device verified — is behind, not rolled back: it gets the lost links back,
            // exactly as this device verified them, before anything is judged (#3729).
            val own = OwnUserChain(keyValueStore, apiService, cryptoService)
            if (own.resubmitLost(user, rawLinks(links))) links = apiService.getSigchain(user).links
            // Never take a server's word that the chain shrank: a chain that does
            // not extend the head this device verified is a rollback or a fork, and
            // re-initialising it would sign a second genesis.
            assertExtendsVerifiedHead(user, links)
            // Initialised means a puk_epoch: an empty chain, or a genesis-only one
            // an earlier attempt left when the envelope POST or the epoch append
            // failed, is finished here rather than verified as if it were done.
            if (!holdsPukEpoch(links)) {
                links = try {
                    initialiseIdentity(user, kem, links)
                } catch (e: Exception) {
                    _setupState.value = SetupState.UNFINISHED
                    throw e
                }
            }
            val verified = verifyAuthorises(user, links)
            recordHead(user, verified, links)
            if (verified.headSeq.toInt() == links.size) own.store(user, rawLinks(links))
            assertNamesHeldKemKey(verified, user, kem)
            // Rust reads the claim from the signed payloads and owes nothing before one, so
            // the check runs on every verification, holding nothing between runs (#4086).
            checkServedPukEnvelope(user, links)
            verifiedKemKey = kem
            if (holdsPukEpoch(links)) _setupState.value = SetupState.COMPLETE
            Result.success(Unit)
        } catch (e: Exception) {
            AppLog.e(TAG, "Device identity verification failed", cause = e)
            Result.failure(e)
        }
    }

    /**
     * The (seq, hash) of [user]'s chain head this device last verified, or null
     * only when none was ever recorded. Fails closed: a malformed value or another
     * user's head throws, never reads as "no head" — "no head" is what lets a
     * shrunken chain be initialised again. Storing another identity's keys clears
     * it (`KeyValueStore.storeDeviceKeys`, the one write a new or restored identity
     * goes through).
     */
    private fun verifiedHead(user: String): Pair<Int, String>? {
        val stored = keyValueStore.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD) ?: return null
        val parts = stored.split(':')
        val seq = parts.getOrNull(1)?.toIntOrNull()
        if (parts.size != 3 || parts[0] != user || seq == null) {
            throw IllegalStateException("The sigchain head this device recorded cannot be read")
        }
        return seq to parts[2]
    }

    /** The server's links as the JSON records it served — the shape [OwnUserChain] holds and re-submits. */
    private fun rawLinks(links: List<SigchainResponseLink>) = links.map { linkJson.encodeToJsonElement(SigchainResponseLink.serializer(), it) }

    private val linkJson = Json { explicitNulls = false }

    /**
     * The identity key of the user sigchain this device last verified as authorising it
     * (#3971): the key an admin's grants seal under, so the key whose fingerprint the member
     * reads out. Read from the head this device recorded after its own verification, never
     * from the server. Today it equals this device's signing key; once a linked device (K-E)
     * holds a key of its own, it is still the user's identity key. Null before any
     * verification, and for an unreadable record.
     */
    fun verifiedUserPubkey(): String? {
        val parts = keyValueStore.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD)?.split(':') ?: return null
        return if (parts.size == 3 && parts[1].toIntOrNull() != null) parts[0] else null
    }

    /**
     * Refuse [links] unless they carry the head this device verified for [user] at
     * its seq — the held head itself or a strict extension of it (#2496, #3729).
     * With no head held there is nothing to extend. An unreadable or another
     * user's head throws ([verifiedHead]).
     */
    private fun assertExtendsVerifiedHead(user: String, links: List<SigchainResponseLink>) {
        val (seq, hash) = verifiedHead(user) ?: return
        val at = links.getOrNull(seq - 1)
        if (at == null || at.seqNo != seq || at.hash != hash) {
            throw IllegalStateException("The server's sigchain does not extend the head this device verified")
        }
    }

    /**
     * Record [verified], the state of [links] just verified in Rust, as the head
     * this device holds for [user]. Monotonic (#4047): [links] must extend the
     * head already held ([assertExtendsVerifiedHead]), or nothing is recorded and
     * it throws — every chain recorded here, including one re-fetched after this
     * device's own append, is checked, so a server cannot move the held head to a
     * fork or back below it between two fetches.
     */
    private fun recordHead(
        user: String,
        verified: org.llamenos.core.SigchainVerifiedState,
        links: List<SigchainResponseLink>,
    ) {
        assertExtendsVerifiedHead(user, links)
        keyValueStore.store(KeystoreService.KEY_SIGCHAIN_HEAD, "$user:${verified.headSeq}:${verified.headHash}")
    }

    /** [links] verified in Rust as [user]'s chain, with this device among its active devices. */
    private suspend fun verifyAuthorises(
        user: String,
        links: List<SigchainResponseLink>,
    ): org.llamenos.core.SigchainVerifiedState {
        val verified = cryptoService.verifySigchain(cryptoLinksJson(links))
        if (verified.userPubkey != user || !verified.activeDevicePubkeys.contains(user)) {
            throw IllegalStateException("Verified sigchain does not authorise this device")
        }
        return verified
    }

    private fun assertNamesHeldKemKey(verified: org.llamenos.core.SigchainVerifiedState, user: String, kem: String) {
        if (verified.activeDeviceKeys.none { it.devicePubkey == user && it.encryptionPubkey == kem }) {
            throw IllegalStateException(
                "The verified sigchain names a different X-Wing key for this device than the one it holds",
            )
        }
    }

    /**
     * Genesis + PUK generation 1 + puk_epoch, in the order PROTOCOL.md §2.11 fixes,
     * resumed from [links]: genesis only when the chain is empty. The PUK is claimed
     * by a link signed over the served head, so that prefix is verified first — it
     * must be this device's own genesis, authorising it under the X-Wing key it
     * holds — or nothing is created and nothing signed.
     *
     * The genesis is this device's by its KEYS ([verifyAuthorises]: the user's key
     * is this device's signing key), never by its local device ID: a device
     * restored from a backup holds the same keys under a new local ID (#4036).
     * The envelope is sealed and addressed to the ID the chain names for those
     * keys, which Rust reads from the verified chain.
     */
    private suspend fun initialiseIdentity(
        user: String,
        kem: String,
        links: List<SigchainResponseLink>,
    ): List<SigchainResponseLink> {
        var chain = links
        if (chain.isEmpty()) {
            // Built in Rust: the device's keys, its X-Wing key and the pop over it.
            val genesis = Json.parseToJsonElement(cryptoService.userInitPayload()).jsonObject
            appendSigned(user, SigchainLinkType.Genesis, genesis, null)
            chain = apiService.getSigchain(user).links
        }
        val verified = verifyAuthorises(user, chain)
        assertNamesHeldKemKey(verified, user, kem)
        // The PUK is bound to the head this device holds (#4042): the chain just
        // verified is recorded first — only if it extends any head held, which
        // recordHead checks again, since `chain` may be a re-fetch — and Rust
        // refuses to create over a served chain that does not extend it.
        recordHead(user, verified, chain)
        if (verified.headSeq.toInt() == chain.size) {
            OwnUserChain(keyValueStore, apiService, cryptoService).store(user, rawLinks(chain))
        }
        // The envelope is stored BEFORE the chain claims the PUK, so a chain never
        // names a PUK whose seed was lost. The seed stays in Rust (#4041).
        val puk = Json.parseToJsonElement(cryptoService.createInitialPuk(pukChainRequestJson(user, chain))).jsonObject
        val pukState = puk.getValue("pukState").jsonObject
        val envelope = puk.getValue("envelope").jsonObject
        val generation = pukState.getValue("generation").jsonPrimitive.int
        val deviceId = puk.getValue("deviceId").jsonPrimitive.content
        apiService.distributePukEnvelopes(
            DistributePukEnvelopesBody(
                listOf(
                    // It names the seed it seals by the key the claim below names (#4083): the
                    // server supersedes an abandoned attempt's envelope with it, and refuses the
                    // claim while a stray one is stored.
                    DistributePukEnvelopesBodyEnvelope(
                        deviceID = deviceId,
                        dhPubkey = pukState.getValue("dhPubkeyHex").jsonPrimitive.content,
                        envelope = SharedAuthorEnvelope(
                            ct = envelope.getValue("ct").jsonPrimitive.content,
                            enc = envelope.getValue("enc").jsonPrimitive.content,
                        ),
                        generation = generation,
                    ),
                ),
            ),
        )
        val epoch = buildJsonObject {
            put("type", "puk_epoch")
            put("generation", generation)
            put("signPubkey", pukState.getValue("signPubkeyHex").jsonPrimitive.content)
            put("dhPubkey", pukState.getValue("dhPubkeyHex").jsonPrimitive.content)
        }
        appendSigned(user, SigchainLinkType.PukEpoch, epoch, chain.last())
        // The claim this device just appended must be in the chain the server serves
        // back: one served without it is never verified as if nothing were owed.
        val claimed = apiService.getSigchain(user).links
        assertExtendsVerifiedHead(user, claimed)
        if (!holdsPukEpoch(claimed)) {
            throw IllegalStateException("The server's sigchain does not hold the puk_epoch this device appended")
        }
        return claimed
    }

    /**
     * Initialised means a puk_epoch, read from the signed payload's type, never the
     * record's unsigned `linkType`.
     */
    private fun holdsPukEpoch(links: List<SigchainResponseLink>): Boolean =
        links.any { ((it.payload as? JsonObject)?.get("type") as? JsonPrimitive)?.content == "puk_epoch" }

    /**
     * This device's own check of the PUK envelope it is served, against [links] (its
     * user's chain, just verified and recorded as the held head): Rust says which
     * envelope the chain's current claim owes this device and checks that the one served
     * opens, with the device key, to the claimed keys (#4086). It holds nothing between
     * runs, so a restart between the claim and the check, or a device restored from a
     * backup, runs it as the device that sealed the envelope does. The seed stays in
     * Rust (#4041).
     */
    private suspend fun checkServedPukEnvelope(user: String, links: List<SigchainResponseLink>) {
        val chain = pukChainRequestJson(user, links)
        val owed = cryptoService.owedPukEnvelope(chain) ?: return
        val served = try {
            apiService.getPukEnvelope(owed.deviceId)
        } catch (e: ApiException) {
            if (e.code != 404) throw e
            null
        }
        try {
            cryptoService.checkPukEnvelope(served, chain)
        } catch (e: CryptoException) {
            val detail = e.message.orEmpty()
            if (!detail.contains("puk_envelope_mismatch")) throw e
            throw PukEnvelopeMismatchException(owed.deviceId, owed.generation.toInt(), detail)
        }
    }

    /** Sign [payload] in Rust as the link after [head] and append it to the user's chain. */
    private suspend fun appendSigned(
        user: String,
        type: SigchainLinkType,
        payload: JsonObject,
        head: SigchainResponseLink?,
    ) {
        val seq = (head?.seqNo ?: 0) + 1
        val timestamp = java.time.Instant.now().toString()
        val link = cryptoService.createSigchainLink(
            id = java.util.UUID.randomUUID().toString(),
            seq = seq.toLong(),
            prevHash = head?.hash,
            timestamp = timestamp,
            payloadJson = payload.toString(),
        )
        apiService.appendSigchainLink(
            user,
            AppendSigchainLinkBody(
                hash = link.entryHash,
                linkType = type,
                payload = payload,
                seqNo = seq,
                signature = link.signature,
                signerDeviceID = link.signerDeviceId,
                signerPubkey = link.signerPubkey,
                timestamp = timestamp,
                prevHash = head?.hash,
            ),
        )
    }

    /**
     * The server's links as JSON for the crate, which reads the server's record
     * shape itself — no signed field is renamed or re-encoded here (#3133).
     */
    private fun cryptoLinksJson(links: List<SigchainResponseLink>): String =
        Json.encodeToString(ListSerializer(SigchainResponseLink.serializer()), links)

    /**
     * The crate's PUK chain request for [links], [user]'s chain as the server serves
     * it: `{links, heldHead}`, where `heldHead` is the head this device recorded for
     * [user] ([KeystoreService.KEY_SIGCHAIN_HEAD]). Every PUK operation (create,
     * unwrap, rotate, `pukAddresses`) takes it, and Rust refuses a served chain that
     * is not that head or a strict extension of it (`puk_head_not_extended`, #4042),
     * so a chain cut short before a `device_remove` never re-admits the removed
     * device. With no head held for [user] there is nothing to bind to: it throws.
     */
    fun pukChainRequestJson(user: String, links: List<SigchainResponseLink>): String {
        val (seq, hash) = verifiedHead(user)
            ?: throw IllegalStateException("No verified sigchain head is held for this user: a PUK operation needs one")
        val held = buildJsonObject {
            put("userPubkey", user)
            put("seq", seq)
            put("hash", hash)
        }
        return "{\"links\":${cryptoLinksJson(links)},\"heldHead\":$held}"
    }

    private companion object {
        const val TAG = "DeviceRegistration"

        /** Attempts [ensureRegistered] makes while identity setup stays unfinished. */
        const val IDENTITY_BACKGROUND_ATTEMPTS = 5

        /** The pause before the first retry of an unfinished setup; each later one is this much longer. */
        const val IDENTITY_RETRY_BASE_MS = 2_000L
    }
}

/**
 * The PUK envelope the server serves this device does not open, with this device's key, to the
 * keys its chain's current `puk_epoch` claims, or none is served though the claim was sealed to
 * this device (#4086). Rust decides it (`puk_envelope_mismatch`); [detail] is its account.
 */
class PukEnvelopeMismatchException(val deviceId: String, val generation: Int, val detail: String) :
    IllegalStateException(
        "The PUK envelope served for device $deviceId at generation $generation does not open to the keys the chain claims: $detail",
    )
