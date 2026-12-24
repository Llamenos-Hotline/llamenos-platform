package org.llamenos.hotline.api

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.model.InviteCodeParser
import org.llamenos.hotline.model.RedeemInviteRequest
import org.llamenos.protocol.ErrorEnum
import org.llamenos.protocol.InviteAnchor
import org.llamenos.protocol.InviteValidationResponse
import org.llamenos.protocol.RedeemInviteResponse
import java.io.IOException
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Enrollment via invite-code redemption (#1345).
 *
 * Wraps the public invite routes in apps/worker/routes/invites.ts:
 * - POST /api/invites/redeem — registers this device's identity against an
 *   invite code. The request body carries its own Ed25519 token signed over
 *   the nonce-less device-auth message (see [CryptoService.createAuthTokenWithoutNonce]);
 *   after a successful redemption the identity is a hub member and every
 *   subsequent request authenticates through [AuthInterceptor] as usual.
 *
 * The redeem endpoint is NOT hub-scoped: the server resolves the invite's hub
 * (`services.identity.redeemInvite`) and writes the hub membership, so the
 * client must not prefix the path with `/api/hubs/<hub>`.
 */
@Singleton
class InviteRepository @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val hubChain: HubChainService,
) {

    companion object {
        const val REDEEM_PATH = "/api/invites/redeem"
    }

    /** `GET /api/invites/validate/:code` — whether the code can still be redeemed, and into which hub. */
    suspend fun validate(code: String): InviteValidationResponse =
        apiService.request("GET", "/api/invites/validate/$code", signed = false)

    /**
     * Validate [input] (a bare code or an invite link) and redeem it — for a caller that
     * holds the raw input rather than an invite it already validated. A link whose anchor
     * is malformed is refused, as is an invite the hub says cannot be redeemed.
     *
     * @return [Result.failure] with [ApiException] (`400` for an unparseable input or a
     *   malformed anchor, `410` for an expired or used invite, `404` for an unknown one),
     *   or whatever [redeemInvite] fails with.
     */
    suspend fun validateAndRedeem(input: String): Result<Unit> {
        val validated = runCatching {
            val code = InviteCodeParser.extract(input) ?: throw ApiException(400, "No invite code found in input")
            val anchor = when (val linkAnchor = InviteCodeParser.extractAnchor(input)) {
                InviteCodeParser.LinkAnchor.None -> null
                is InviteCodeParser.LinkAnchor.Given -> linkAnchor.anchor
                InviteCodeParser.LinkAnchor.Malformed -> throw ApiException(400, "The invite link's anchor is malformed")
            }
            val result = withContext(Dispatchers.IO) { validate(code) }
            if (!result.valid) {
                throw ApiException(if (result.error == ErrorEnum.NotFound) 404 else 410, "The invite cannot be redeemed")
            }
            ValidatedInvite(code = code, hubId = result.hubID, anchor = anchor)
        }
        return validated.fold(onSuccess = { redeemInvite(it) }, onFailure = { Result.failure(it) })
    }

    /**
     * Redeem an invite the server validated, for the current device identity.
     *
     * The redeemer is a pending member now (#3133), and the link's anchor — the inviter's
     * verified chain head, carried by the link and never by the server — becomes this
     * device's trusted anchor for the hub before the redemption is sent (wire spec §5.7).
     * The device's keys exist by now and the user can enter the app after any answer, a
     * refusal or none included, so the answer never decides whether that hub is left to
     * first use. A bare code has no anchor and verifies on first use.
     *
     * The anchor is pinned only when it names the hub the validation named; otherwise
     * nothing is pinned and nothing is sent (#3975). A link pairing a valid code with
     * another hub's anchor would pin a wrong anchor for that other hub on a fresh device,
     * which would then see that hub as forked until it is wiped.
     *
     * An admission to another hub than the anchor names is refused, and the anchor is
     * pinned for that hub too: the inviter vouched for one chain only, and the other hub's
     * chain cannot contain that link, so it stays a fork after the refusal is off the
     * screen, never taken on first use.
     *
     * @return [Result.success] once the server has registered the identity as
     *   a pending member; [Result.failure] with [ApiException] (HTTP status in
     *   [ApiException.code]), [IOException], [InviteHubMismatchException], or
     *   [HubChainService.AnchorForkException].
     */
    suspend fun redeemInvite(invite: ValidatedInvite): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val anchor = invite.anchor
            if (anchor != null && anchor.hub != invite.hubId) throw InviteHubMismatchException()

            val token = cryptoService.createAuthTokenWithoutNonce("POST", REDEEM_PATH)

            if (anchor != null) hubChain.trustInviteAnchor(anchor)
            val redeemed = apiService.request<RedeemInviteResponse>(
                "POST",
                REDEEM_PATH,
                RedeemInviteRequest(
                    code = invite.code,
                    pubkey = token.pubkey,
                    timestamp = token.timestamp,
                    token = token.token,
                ),
            )
            if (anchor != null && anchor.hub != redeemed.hubID) {
                hubChain.trustInviteAnchor(InviteAnchor(hash = anchor.hash, hub = redeemed.hubID, seq = anchor.seq))
                throw HubChainService.AnchorForkException("the invite's anchor names another hub")
            }
        }
    }
}

/**
 * An invite the server validated as redeemable (#3975): its canonical [code], the hub
 * [hubId] the validation named (null on a hubless legacy invite, which redemption refuses),
 * and the [anchor] its link carried (null for a bare code).
 */
data class ValidatedInvite(val code: String, val hubId: String?, val anchor: InviteAnchor?)

/** The invite link's anchor names another hub than the one the code's validation named. */
class InviteHubMismatchException : IllegalStateException("the invite link's anchor names another hub than its code")
