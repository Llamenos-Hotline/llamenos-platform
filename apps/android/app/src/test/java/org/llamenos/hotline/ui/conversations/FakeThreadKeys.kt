package org.llamenos.hotline.ui.conversations

import kotlinx.coroutines.CompletableDeferred
import org.llamenos.hotline.hub.ConversationThreadKeys
import org.llamenos.hotline.hub.SealedReply
import org.llamenos.hotline.hub.ThreadOpenOutcome
import org.llamenos.protocol.ChainHead
import org.llamenos.protocol.Message
import org.llamenos.protocol.SealedHeader
import org.llamenos.protocol.SealedTier
import org.llamenos.protocol.SharedConversation

/**
 * The thread-key seam with the crate taken out (#2961): it opens every message as
 * [openedText] (or as [outcome], when that is set) and seals a reply to a fixed blob.
 * It records what it was asked to do. The real thread-key rules ([org.llamenos.hotline.hub.ThreadKeysService]'s
 * reader rule and freshness) are tested on their own.
 */
class FakeThreadKeys(
    var openedText: String = "we hear you",
    var outcome: ThreadOpenOutcome? = null,
) : ConversationThreadKeys {
    /** The conversation each reply was sealed for, in order. */
    val sealedFor = mutableListOf<SharedConversation>()

    /** The conversations brought current, in order. */
    val broughtCurrent = mutableListOf<SharedConversation>()

    /**
     * A conversation id named here does not finish being brought current until its gate
     * is completed — a thread whose new generation is slow to mint, held deterministically.
     */
    val bringCurrentGates = mutableMapOf<String, CompletableDeferred<Unit>>()

    /**
     * A conversation id named here does not finish opening its messages until its gate is
     * completed — a load suspended inside the open, after it has checked what is selected.
     */
    val openGates = mutableMapOf<String, CompletableDeferred<Unit>>()

    /**
     * When set, every reply is left to the server to seal ([SealedReply.sealed] `null`),
     * as [org.llamenos.hotline.hub.ThreadKeysService] does for a carrier-channel reply the
     * keyring refused while a reader group awaits a removal rotation (#3247).
     */
    var serverSeals = false

    /** When set, sealing a reply throws it: the keyring's refusal (`epoch_memberless`, …). */
    var sealRefusal: Throwable? = null

    /** When set, a message of conversation `id` opens as `openedTextFor(id)` instead of [openedText]. */
    var openedTextFor: ((conversationId: String) -> String)? = null

    override suspend fun bringCurrent(hubId: String, conversation: SharedConversation) {
        broughtCurrent += conversation
        bringCurrentGates[conversation.id]?.await()
    }

    override suspend fun open(hubId: String, conversationId: String, messages: List<Message>): Map<String, ThreadOpenOutcome> {
        openGates[conversationId]?.await()
        val text = openedTextFor?.invoke(conversationId) ?: openedText
        return messages.associate { it.id to (outcome ?: ThreadOpenOutcome.Opened(text)) }
    }

    override suspend fun seal(hubId: String, conversation: SharedConversation, text: String): SealedReply {
        sealedFor += conversation
        sealRefusal?.let { throw it }
        return SealedReply(id = REPLY_ID, sealed = if (serverSeals) null else SEALED)
    }

    companion object {
        const val REPLY_ID = "0b6f1c8e-2f7a-4c55-9a4f-1d2e3f405162"
        val SEALED = SealedTier(
            blob = "a1b2c3d4",
            headers = listOf(
                SealedHeader(ct = "ef01", enc = "cd".repeat(32), epoch = 2, head = ChainHead(hash = "aa".repeat(32), seq = 3), rid = "bb".repeat(16), hk = 2, tier = 4),
            ),
            tier = 4,
        )
    }
}
