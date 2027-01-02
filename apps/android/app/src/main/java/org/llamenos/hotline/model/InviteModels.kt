package org.llamenos.hotline.model

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URLEncoder
import kotlinx.serialization.Serializable
import org.llamenos.protocol.InviteAnchor

/**
 * Request body for `POST /api/invites/redeem`.
 *
 * Mirrors `redeemInviteBodySchema` in packages/protocol/schemas/invites.ts.
 * The server verifies [token] as an Ed25519 signature over the nonce-less
 * device-auth message (`llamenos:device-auth-no-nonce:v1`) for
 * `POST:/api/invites/redeem` — there is deliberately no nonce field, which is
 * what makes this token useless against every other endpoint.
 */
@Serializable
data class RedeemInviteRequest(
    val code: String,
    val pubkey: String,
    val timestamp: Long,
    val token: String,
)

/**
 * Parses an invite code, and the anchor its link carries, out of free-form user input.
 *
 * Accepts a bare UUID (`3f6f...-...`) or any text containing one, so a
 * volunteer can paste the full invite link the admin copied from the desktop
 * app (`https://<hub>/onboarding?code=<uuid>`) instead of transcribing the
 * code by hand.
 */
object InviteCodeParser {

    private val INVITE_CODE_REGEX =
        Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

    /** Returns the normalized (lowercase) invite code, or null if none was found. */
    fun extract(input: String): String? =
        INVITE_CODE_REGEX.find(input.trim())?.value?.lowercase()

    private val ANCHOR_PARAM_REGEX = Regex("[?&]anchor(?:=([^&#\\s]*))?(?=[&#\\s]|$)")
    private val ANCHOR_REGEX = Regex("([0-9a-z][0-9a-z-]{0,63})\\.([1-9][0-9]{0,15})\\.([0-9a-f]{64})")

    /** What an invite link's `anchor` parameter holds. */
    sealed interface LinkAnchor {
        /** No `anchor` parameter: a bare code, which verifies on first use. */
        data object None : LinkAnchor
        data class Given(val anchor: InviteAnchor) : LinkAnchor
        /** Present but empty, repeated or not the shape: the link is refused (#3975). */
        data object Malformed : LinkAnchor
    }

    /**
     * The anchor an invite link in [input] carries. A malformed one is reported, never
     * dropped: falling back to the bare code would quietly turn a link the inviter
     * anchored into trust on first use (#3975).
     */
    fun extractAnchor(input: String): LinkAnchor {
        val given = ANCHOR_PARAM_REGEX.findAll(input).toList()
        return when {
            given.isEmpty() -> LinkAnchor.None
            given.size > 1 -> LinkAnchor.Malformed
            else -> parseAnchor(given[0].groupValues[1])?.let(LinkAnchor::Given) ?: LinkAnchor.Malformed
        }
    }

    /**
     * The invite link all three clients write and share (#4312): the hub's own address, the
     * code, and the inviter's anchor. Null for a hub address that is not a URL.
     */
    fun link(code: String, hubUrl: String, anchor: InviteAnchor): String? =
        hubUrl.toHttpUrlOrNull()
            // The code comes from a listing, so it is encoded; the anchor is this device's own.
            ?.resolve("/onboarding?code=${URLEncoder.encode(code, "UTF-8")}&anchor=${anchor.hub}.${anchor.seq}.${anchor.hash}")
            ?.toString()

    /**
     * `<hub>.<seq>.<hash>`, the inviter's verified hub-chain head (wire spec §5.7): the shape
     * all three clients write and read. Anything else is no anchor.
     */
    fun parseAnchor(raw: String): InviteAnchor? {
        val (hub, seq, hash) = ANCHOR_REGEX.matchEntire(raw)?.destructured ?: return null
        return seq.toIntOrNull()?.let { InviteAnchor(hash = hash, hub = hub, seq = it) }
    }
}
