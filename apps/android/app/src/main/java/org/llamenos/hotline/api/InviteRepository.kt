package org.llamenos.hotline.api

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.model.InviteCodeParser
import org.llamenos.hotline.model.RedeemInviteRequest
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

    /** `GET /api/invites/validate/:code` — whether the code can still be redeemed. */
    suspend fun validate(code: String): InviteValidationResponse =
        apiService.request("GET", "/api/invites/validate/$code", signed = false)

    /**
     * Redeem an invite code for the current device identity.
     *
     * [code] may be a bare UUID or a full invite URL — it is normalized via
     * [InviteCodeParser] before sending.
     *
     * The redeemer is a pending member now (#3133), and [anchor] — the inviter's verified
     * chain head, carried by the link and never by the server — becomes this device's
     * trusted anchor for the hub before the redemption is sent (wire spec §5.7). The device's
     * keys exist by now and the user can enter the app after any answer, a refusal or none
     * included, so the answer never decides whether that hub is left to first use. A bare
     * code has no anchor and verifies on first use.
     *
     * An anchor naming another hub than the one the server admitted this device to is
     * refused, and pinned for that hub too: the inviter vouched for one chain only, and the
     * other hub's chain cannot contain that link, so it stays a fork after the refusal is
     * off the screen, never taken on first use.
     *
     * @return [Result.success] once the server has registered the identity as
     *   a pending member; [Result.failure] with [ApiException] (HTTP status in
     *   [ApiException.code]), [IOException], or [HubChainService.AnchorForkException].
     */
    suspend fun redeemInvite(
        code: String,
        anchor: InviteAnchor? = InviteCodeParser.extractAnchor(code),
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val normalized = InviteCodeParser.extract(code)
                ?: throw IllegalArgumentException("No invite code found in input")

            val token = cryptoService.createAuthTokenWithoutNonce("POST", REDEEM_PATH)

            if (anchor != null) hubChain.trustInviteAnchor(anchor)
            val redeemed = apiService.request<RedeemInviteResponse>(
                "POST",
                REDEEM_PATH,
                RedeemInviteRequest(
                    code = normalized,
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
