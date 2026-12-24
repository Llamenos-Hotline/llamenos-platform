package org.llamenos.hotline.hub

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeyValueStore
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.protocol.AppendSigchainLinkBody

/**
 * This device's own user chain, as it last verified it, held beside the verified head
 * (#3729). A server restored from a backup serves a STRICT prefix of it: that server is
 * behind, not rolled back, and the links it lost are re-submitted — each exactly as this
 * device verified it, before any hub link that pins them — instead of the restore being
 * read as a rollback ([org.llamenos.hotline.service.DeviceRegistrationManager]) or this
 * device signing on the server's older head ([HubChainService]).
 */
class OwnUserChain(
    private val keyValueStore: KeyValueStore,
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
) {
    private val json = Json { ignoreUnknownKeys = true }

    /** The held chain and its user, or null when none was recorded. An unreadable record throws. */
    fun held(): Pair<String, List<JsonElement>>? {
        val raw = keyValueStore.retrieve(KEY_OWN_USER_CHAIN) ?: return null
        val obj = json.parseToJsonElement(raw).jsonObject
        val user = obj["user"]?.jsonPrimitive?.contentOrNull ?: throw IllegalStateException("The held own user chain cannot be read")
        val links = obj["links"]?.jsonArray ?: throw IllegalStateException("The held own user chain cannot be read")
        return user to links
    }

    /**
     * Hold [links] — [user]'s chain, just verified to its last link — when it extends the
     * chain held for that user: the record never moves backwards or sideways.
     */
    fun store(user: String, links: List<JsonElement>) {
        val current = held()
        if (current != null && current.first.equals(user, ignoreCase = true) && !isPrefix(current.second, links)) return
        val obj = buildJsonObject {
            put("user", user)
            put("links", JsonArray(links))
        }
        keyValueStore.store(KEY_OWN_USER_CHAIN, obj.toString())
    }

    /** The server's chain does not extend the one this device verified: a rollback or a rewrite, never signed over. */
    class NotExtendedException : IllegalStateException("The server's sigchain does not extend the chain this device verified")

    /**
     * Throw unless [served] extends the chain held for [user] — or, where no chain is held
     * for them, the head this device recorded ([KeystoreService.KEY_SIGCHAIN_HEAD]).
     */
    fun assertExtends(user: String, served: List<JsonElement>) {
        val current = held()
        if (current != null && current.first.equals(user, ignoreCase = true)) {
            if (!isPrefix(current.second, served)) throw NotExtendedException()
            return
        }
        val head = keyValueStore.retrieve(KeystoreService.KEY_SIGCHAIN_HEAD)?.split(':') ?: return
        if (head.size != 3 || !head[0].equals(user, ignoreCase = true)) return
        val seq = head[1].toIntOrNull() ?: throw NotExtendedException()
        if (seq < 1 || linkHash(served.getOrNull(seq - 1) ?: throw NotExtendedException()) != head[2]) throw NotExtendedException()
    }

    /**
     * The links of [user]'s chain the server lost: [served] is a strict prefix of the held
     * chain. Empty when the server is not behind — it reaches the held head, or it is
     * something else entirely (a rewrite), which the caller's own guard refuses.
     */
    fun lost(user: String, served: List<JsonElement>): List<JsonElement> {
        val current = held() ?: return emptyList()
        if (!current.first.equals(user, ignoreCase = true)) return emptyList()
        if (served.size >= current.second.size || !isPrefix(served, current.second)) return emptyList()
        return current.second.subList(served.size, current.second.size)
    }

    /**
     * Re-submit, in order, the links of [user]'s chain the server lost. The server
     * re-checks each one exactly as it checks a new link. Returns whether any were.
     */
    suspend fun resubmitLost(user: String, served: List<JsonElement>): Boolean {
        val lost = lost(user, served)
        for (link in lost) apiService.appendSigchainLink(user, resubmission(link))
        return lost.isNotEmpty()
    }

    /**
     * Replay the links of ANY member's chain the server lost (#3729), up to [upTo]:
     * [held] is the chain this device verified the hub with, [served] the server's
     * copy. Only a strict prefix is replayed — a server that reaches [upTo] is not
     * behind, and one that differs is rewriting, which the hub verification refuses.
     * Each link goes up as a replay (`replay: true`), exactly as this device verified
     * it: the server accepts it from a member whose hub names [user], and re-checks it
     * as it checks any link. A member's device may be gone after a restore, and a hub
     * link that pins its lost head would otherwise wait on it for good. Returns how
     * many links were replayed.
     */
    suspend fun replayLost(user: String, held: List<JsonElement>, upTo: Int, served: List<JsonElement>): Int {
        val want = minOf(upTo, held.size)
        if (served.size >= want || !isPrefix(served, held)) return 0
        for (link in held.subList(served.size, want)) apiService.appendSigchainLink(user, resubmission(link).copy(replay = true))
        return want - served.size
    }

    /**
     * The append body that re-submits a held link, as the crate makes it
     * (`sigchainAppendBody`): every signed field exactly as this device verified it.
     * This device never reads or assembles a signed field (#3133). A link that does not
     * carry its own hash and signature, or one the append route cannot take, is refused
     * by the crate and throws — it is never re-built or re-signed.
     */
    private suspend fun resubmission(link: JsonElement): AppendSigchainLinkBody {
        val request = buildJsonObject {
            put("op", "sigchainAppendBody")
            put("link", link)
        }
        val answer = json.parseToJsonElement(cryptoService.hubChainCall(request.toString())).jsonObject
        val body = answer["body"] ?: throw IllegalStateException("The crate made no append body for a held link")
        return json.decodeFromJsonElement(AppendSigchainLinkBody.serializer(), body)
    }

    companion object {
        internal const val KEY_OWN_USER_CHAIN = "own-user-chain"

        /**
         * A user-chain link's entry hash, read as the crate reads a server record: one
         * carrying `seqNo` by its `hash`. Every user chain this device holds or is served
         * is the server's records (`GET /users/:pubkey/sigchain`), so anything else has
         * no hash here, and is never a prefix of anything.
         */
        fun linkHash(link: JsonElement): String? {
            val obj = link as? JsonObject ?: return null
            if (obj["seqNo"] == null) return null
            return (obj["hash"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        }

        /** Whether [short] is a prefix of [long]: the same links by entry hash, as far as [short] reaches. */
        fun isPrefix(short: List<JsonElement>, long: List<JsonElement>): Boolean =
            short.size <= long.size && short.indices.all { i -> linkHash(short[i]).let { it != null && it == linkHash(long[i]) } }
    }
}
