package org.llamenos.hotline.hub

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoException
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.logging.AppLog
import org.llamenos.protocol.HubChainGroup
import org.llamenos.protocol.Message
import org.llamenos.protocol.PostThreadGenerationBody
import org.llamenos.protocol.SealedConstants
import org.llamenos.protocol.SealedTier
import org.llamenos.protocol.SharedConversation
import org.llamenos.protocol.SharedGeneration
import org.llamenos.protocol.SharedGenerationRecord
import org.llamenos.protocol.ThreadGenerationsResponse
import javax.inject.Inject
import javax.inject.Singleton

/** What opening one conversation message came to. */
sealed interface ThreadOpenOutcome {
    data class Opened(val text: String) : ThreadOpenOutcome

    /**
     * This device holds no secret for any of the message's readers. Either the message
     * was sealed before this device was granted, or it was sealed to readers this device
     * is not among (the responders' generation, for a later assignee's device).
     */
    data object NoKeyForThisDevice : ThreadOpenOutcome

    /** A secret this device holds did not open it. */
    data class Failed(val code: String) : ThreadOpenOutcome
}

/**
 * A reply as the `message` tier of a fresh message id. [sealed] is `null` when the
 * server is to seal it ([ThreadKeysService.serverSeals], #3247): it goes out with only
 * the plaintext the carrier transmits, and the server seals it as it seals inbound.
 */
data class SealedReply(val id: String, val sealed: SealedTier?)

/**
 * Conversation thread keys (#2961; wire spec §2.7), as a seam the conversations
 * screen is tested through. The implementation is [ThreadKeysService].
 */
interface ConversationThreadKeys {
    /** Bring the thread's key generation current, minting the next one if it is stale. */
    suspend fun bringCurrent(hubId: String, conversation: SharedConversation)

    /** Open each message with this device's generation or epoch secrets, by message id. */
    suspend fun open(hubId: String, conversationId: String, messages: List<Message>): Map<String, ThreadOpenOutcome>

    /**
     * Seal a reply as the `message` tier of a fresh message id, to the thread's fresh
     * generation, or leave it to the server to seal ([SealedReply.sealed] `null`) when
     * [ThreadKeysService.serverSeals] says so.
     */
    suspend fun seal(hubId: String, conversation: SharedConversation, text: String): SealedReply
}

/**
 * Conversation thread keys on Android (#2961; wire spec §2.7). This is the same model as
 * desktop's `src/client/lib/thread-keys.ts` and iOS's `ThreadKeysService`.
 *
 * Every message of a conversation is the `message` tier of its own document. It is
 * sealed to the thread's current key generation, or, while that generation is stale,
 * straight to the thread's reader groups (the server does this for what it writes).
 * Generation secrets live in the Rust keyring with the epoch secrets. Kotlin sees only
 * public records and plaintext.
 *
 * The thread's readers are a rule, never a list this client picks ([threadReaders]):
 * the channel's responders and `admins` while the conversation waits, and the
 * assignee's own user group and `admins` once it is claimed or transferred. Whichever
 * client next touches a thread whose current generation no longer matches that rule
 * mints the next generation. That covers generation 1 (server-minted, which no client
 * seals to), a claim, a transfer and a rotation of a reader group. The server refuses
 * any other reader set. A lost race (409) re-reads and adopts the winner's generation.
 *
 * A generation's signature covers its record and its reader set (`readers`, #4035), not
 * its headers: the crate refuses, on adoption, a header to a group outside the signed
 * set, but which epochs the headers name is metadata the server serves. So a reply is
 * SEALED only to a fresh
 * generation this device minted itself this session, the one reader set it chose, and
 * otherwise this device mints its own. If served headers alone decided, a server could
 * present an old generation, whose secret a removed member still holds, as sealed to
 * today's epochs.
 */
@Singleton
class ThreadKeysService @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val hubChain: HubChainService,
) : ConversationThreadKeys {

    /** A reader group of a thread, as the hub chain names it. */
    data class Reader(val kind: String, val subject: String)

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    /**
     * Per `hub:thread`, the last generation this device minted and the server stored,
     * this session. This is the record AND the headers this device produced, so its
     * readers are known without trusting anything served.
     */
    private val mintedHere = mutableMapOf<String, SharedGeneration>()
    private val mintedLock = Mutex()

    init {
        // Locking zeroizes the keyring's thread secrets in Rust. What this device minted
        // is forgotten with them.
        cryptoService.unlockedState
            .filter { !it }
            .onEach { reset() }
            .launchIn(CoroutineScope(SupervisorJob() + Dispatchers.Default))
    }

    /** Forget what this device minted. Called on lock, wipe and logout. */
    suspend fun reset() = mintedLock.withLock { mintedHere.clear() }

    private fun threadKeysPath(hubId: String, conversationId: String) =
        apiService.hubPath(hubId, "/api/conversations/$conversationId/thread-keys")

    /**
     * Adopt every generation of the thread that this device's groups open. A generation
     * sealed to groups this device is not in is `no_held_epoch`, which means "not
     * yours", not a fault. Any other refusal is logged by its code.
     */
    private suspend fun adopt(hubId: String, conversationId: String): List<SharedGeneration> {
        val generations = apiService.request<ThreadGenerationsResponse>("GET", threadKeysPath(hubId, conversationId)).generations
        for (generation in generations) {
            val doc = buildJsonObject {
                put("doc", conversationId)
                put("schemaVersion", generation.record.gen)
            }
            try {
                cryptoService.v2Call(
                    buildJsonObject {
                        put("op", "adoptThread")
                        put("hub", hubId)
                        put("generation", json.encodeToJsonElement(generation))
                    }.toString(),
                )
                hubChain.groupKeys.noteHeaderKey(hubId, doc, SealedConstants.TIER_THREAD_KEY_NAME, null)
            } catch (e: CryptoException) {
                hubChain.groupKeys.noteHeaderKey(hubId, doc, SealedConstants.TIER_THREAD_KEY_NAME, e)
                val code = rejectionCode(e)
                if (code != "no_held_epoch") AppLog.w(TAG, "a thread key generation was refused", detail = "conversation=$conversationId gen=${generation.record.gen} code=$code")
            }
        }
        return generations
    }

    /** The thread's fresh generation, minting the next one first when the current one is stale. */
    private suspend fun freshGeneration(hubId: String, conversation: SharedConversation, mine: Boolean): SharedGenerationRecord {
        val readers = threadReaders(conversation.channelType, conversation.assignedTo)
        val key = "$hubId:${conversation.id}"
        repeat(MINT_ATTEMPTS) {
            hubChain.load(hubId)
            hubChain.assertSealable(hubId)
            val state = hubChain.verified.value[hubId]?.state ?: throw HubChainService.SealingStoppedException(hubId)
            val current = adopt(hubId, conversation.id).lastOrNull()
            if (mine) {
                // Seal to the generation this device minted, with its own record and
                // headers. It must still be the thread's latest (same generation, same
                // key) and still be sealed to the rule's groups at their current epochs.
                val own = mintedLock.withLock { mintedHere[key] }
                if (own != null && current != null && own.record.gen == current.record.gen &&
                    own.record.pk == current.record.pk && servesReaders(own, readers, state.groups, signerCurrent(hubId))
                ) {
                    return own.record
                }
            } else if (current != null && servesReaders(current, readers, state.groups, signerCurrent(hubId))) {
                return current.record
            }
            val minted = json.decodeFromString<SharedGeneration>(
                cryptoService.v2Call(
                    buildJsonObject {
                        put("op", "mintThread")
                        put("hub", hubId)
                        put("thread", conversation.id)
                        put("gen", (current?.record?.gen ?: 0) + 1)
                        put("readers", buildJsonArray {
                            for (r in readers) add(buildJsonObject { put("kind", r.kind); put("subject", r.subject) })
                        })
                    }.toString(),
                ),
            )
            try {
                apiService.requestNoContent("POST", threadKeysPath(hubId, conversation.id), PostThreadGenerationBody(minted))
            } catch (e: ApiException) {
                // Another client minted this generation first: re-read and adopt theirs. Any
                // other 409 (a shredded hub, no chain yet) is a refusal a re-mint cannot change.
                if (e.code == 409 && e.errorCode == GENERATION_CONFLICT) return@repeat
                throw e
            }
            mintedLock.withLock { mintedHere[key] = minted }
            return minted.record
        }
        throw ApiException(409, "the thread's generation kept moving")
    }

    @Serializable
    private data class SignerCurrent(val current: Boolean)

    /**
     * The crate's `threadSignerCurrent`: whether a generation's signing device is still
     * active and its signer still holds a hub permission. The same rule the server's
     * freshness check reads, so the two never disagree about a generation (#3247).
     */
    private fun signerCurrent(hubId: String): suspend (SharedGenerationRecord) -> Boolean = { record ->
        json.decodeFromString<SignerCurrent>(
            cryptoService.v2Call(
                buildJsonObject {
                    put("op", "threadSignerCurrent")
                    put("hub", hubId)
                    put("record", json.encodeToJsonElement(record))
                }.toString(),
            ),
        ).current
    }

    override suspend fun bringCurrent(hubId: String, conversation: SharedConversation) {
        freshGeneration(hubId, conversation, mine = false)
    }

    private suspend fun openWithVerifiedHead(hubId: String, request: JsonObject, requiredSeq: Int): ByteArray {
        try {
            return cryptoService.v2OpenTier(request.toString())
        } catch (e: CryptoException) {
            if (rejectionCode(e) != "head_ahead") throw e
            hubChain.load(hubId)
            val verified = hubChain.verified.value[hubId]?.state
            if (verified == null || verified.head.seq < requiredSeq) throw e
            return cryptoService.v2OpenTier(request.toString())
        }
    }

    override suspend fun open(hubId: String, conversationId: String, messages: List<Message>): Map<String, ThreadOpenOutcome> {
        try {
            adopt(hubId, conversationId)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            // Messages sealed straight to the reader groups still open without the generations.
            AppLog.w(TAG, "thread key generations could not be loaded", detail = "conversation=$conversationId", cause = e)
        }
        return messages.associate { message ->
            val doc = messageDoc(hubId, conversationId, message.id)
            message.id to try {
                val opened = openWithVerifiedHead(
                    hubId,
                    buildJsonObject {
                        put("format", message.cryptoFormat)
                        put("doc", doc)
                        put("tier", SealedConstants.TIER_MESSAGE_NAME)
                        put("blob", message.encryptedContent)
                        put("headers", json.encodeToJsonElement(message.headers))
                    },
                    message.headers.maxOfOrNull { it.head.seq } ?: 0,
                )
                hubChain.groupKeys.noteHeaderKey(hubId, doc, SealedConstants.TIER_MESSAGE_NAME, null)
                ThreadOpenOutcome.Opened(String(opened, Charsets.UTF_8))
            } catch (e: CryptoException) {
                hubChain.groupKeys.noteHeaderKey(hubId, doc, SealedConstants.TIER_MESSAGE_NAME, e)
                val code = rejectionCode(e)
                if (code == "no_held_epoch") ThreadOpenOutcome.NoKeyForThisDevice else ThreadOpenOutcome.Failed(code)
            } catch (e: IllegalArgumentException) {
                ThreadOpenOutcome.Failed("invalid_plaintext")
            }
        }
    }

    override suspend fun seal(hubId: String, conversation: SharedConversation, text: String): SealedReply {
        val id = java.util.UUID.randomUUID().toString()
        val sealed = try {
            val record = freshGeneration(hubId, conversation, mine = true)
            json.decodeFromString<SealedTier>(
                cryptoService.v2SealTier(
                    buildJsonObject {
                        put("doc", messageDoc(hubId, conversation.id, id))
                        put("tier", SealedConstants.TIER_MESSAGE_NAME)
                        put("threads", buildJsonArray { add(json.encodeToJsonElement(record)) })
                    }.toString(),
                    text.toByteArray(Charsets.UTF_8),
                ),
            )
        } catch (e: CryptoException) {
            // A hub with no admin seals nothing (#3725): the banner says so, and the reply's
            // failure names it (GroupKeysService.isAdminMemberlessRefusal).
            if (GroupKeysService.isAdminMemberlessRefusal(e)) hubChain.groupKeys.noteAdminMemberless(hubId)
            if (!serverSeals(conversation.channelType, e)) throw e
            null
        } catch (e: HubChainService.ServerBehindException) {
            if (!serverSeals(conversation.channelType, e)) throw e
            null
        }
        return SealedReply(id, sealed)
    }

    companion object {
        private const val TAG = "ThreadKeysService"
        private const val MINT_ATTEMPTS = 3

        /** The 409 code of a lost generation race (`GroupKeysService.putGeneration` on the server). */
        private const val GENERATION_CONFLICT = "thread_generation_conflict"

        /**
         * The thread is bound in the content AAD: a message opens under its own conversation
         * only. The type and definition version are the generated [SealedConstants].
         */
        fun messageDoc(hubId: String, conversationId: String, messageId: String): JsonObject = buildJsonObject {
            put("hub", hubId)
            put("typeRef", SealedConstants.MESSAGE_DOC_TYPE)
            put("doc", messageId)
            put("schemaVersion", SealedConstants.MESSAGE_SCHEMA_VERSION)
            put("thread", conversationId)
        }

        /**
         * Who a conversation's thread key is sealed to: the generated
         * [SealedConstants.threadReaders], which codegen proves is `threadReadersFor`
         * (packages/protocol/schemas/sealed.ts) for every channel. No host restates the rule.
         */
        fun threadReaders(channelType: String, assignedTo: String?): List<Reader> =
            SealedConstants.threadReaders(channelType, assignedTo).map { (kind, subject) -> Reader(kind, subject) }

        /**
         * Whether [generation] serves the thread's readers now. It must be signed
         * (generation 1 is the server's, and clients seal nothing to it), its SIGNED
         * reader set (`record.readers`, #4035) must be exactly the rule's groups, and it
         * must be sealed to each of them at its current epoch per this device's
         * verified chain.
         */
        fun isFresh(generation: SharedGeneration, readers: List<Reader>, groups: List<HubChainGroup>): Boolean {
            if (generation.record.signer == null) return false
            val wanted = readers.map { r -> groups.firstOrNull { it.kind.value == r.kind && it.subject == r.subject } ?: return false }
            if ((generation.record.readers ?: emptyList()) != wanted.map { it.group }.distinct().sorted()) return false
            val headers = generation.sealed.headers
            return headers.size == wanted.size && wanted.all { group ->
                headers.any { it.hk == 1 && it.rid == group.group && it.epoch == group.epoch.toLong() }
            }
        }

        /**
         * Whether [generation] serves the thread's readers now: [isFresh], and its signer
         * may still have something new sealed to it ([signerCurrent], asked only of a
         * generation fresh by its headers). A generation whose signing device was removed,
         * or whose signer's role was revoked, is stale, so this device mints the next.
         */
        suspend fun servesReaders(
            generation: SharedGeneration,
            readers: List<Reader>,
            groups: List<HubChainGroup>,
            signerCurrent: suspend (SharedGenerationRecord) -> Boolean,
        ): Boolean = isFresh(generation, readers, groups) && signerCurrent(generation.record)

        /**
         * Whether a reply the keyring refused is the server's to seal (#3247): the
         * keyring refuses every mint and seal for a reader group awaiting a removal
         * rotation (`rotation_pending`), but a reply on a channel a carrier transmits is
         * read by that carrier in clear. Refusing it would buy no confidentiality and
         * cost the caller their reply, so it goes out with only its plaintext and the
         * server seals it to the current epoch, as it seals the caller's inbound message.
         * The same holds while the hub's server is BEHIND this device after a restore from
         * a backup and sealing waits for the lost links
         * ([HubChainService.ServerBehindException], #3729). On a thread no carrier
         * transmits, the refusal stands.
         */
        fun serverSeals(channelType: String, refusal: Throwable): Boolean =
            SealedConstants.carrierTransmits(channelType) &&
                (refusal is HubChainService.ServerBehindException || rejectionCode(refusal) == ROTATION_PENDING)

        private const val ROTATION_PENDING = "rotation_pending"

        /** The crate's closed rejection code of a keyring refusal (`no_held_epoch`, …). */
        fun rejectionCode(e: Throwable): String {
            val message = (e.cause?.message ?: "") + " " + (e.message ?: "")
            return Regex("""v2 rejected \(([a-z_0-9]+)\)""").find(message)?.groupValues?.get(1)
                ?: HubChainService.rejectionCode(e)
        }
    }
}
