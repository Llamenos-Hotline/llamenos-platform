package org.llamenos.hotline.ui.conversations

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

    override suspend fun bringCurrent(hubId: String, conversation: SharedConversation) {
        broughtCurrent += conversation
    }

    override suspend fun open(hubId: String, conversationId: String, messages: List<Message>): Map<String, ThreadOpenOutcome> =
        messages.associate { it.id to (outcome ?: ThreadOpenOutcome.Opened(openedText)) }

    override suspend fun seal(hubId: String, conversation: SharedConversation, text: String): SealedReply {
        sealedFor += conversation
        return SealedReply(id = REPLY_ID, sealed = SEALED)
    }

    companion object {
        const val REPLY_ID = "0b6f1c8e-2f7a-4c55-9a4f-1d2e3f405162"
        val SEALED = SealedTier(
            blob = "a1b2c3d4",
            headers = listOf(
                SealedHeader(ct = "ef01", enc = "cd".repeat(32), epoch = 2, head = ChainHead(hash = "aa".repeat(32), seq = 3), rid = "bb".repeat(16), rk = 2, tier = 4),
            ),
            tier = 4,
        )
    }
}
