package org.llamenos.hotline.ui.auth

import android.net.Uri
import androidx.annotation.StringRes
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.InviteHubMismatchException
import org.llamenos.hotline.api.InviteRepository
import org.llamenos.hotline.api.ValidatedInvite
import org.llamenos.hotline.model.InviteCodeParser
import org.llamenos.hotline.service.DeviceRegistrationManager
import org.llamenos.protocol.ErrorEnum
import org.llamenos.protocol.InviteAnchor
import java.io.IOException
import java.util.UUID
import javax.inject.Inject

/** Where an invite is in the enrollment flow: Login → PIN set → redeem → dashboard. */
enum class InviteStage { NONE, VALIDATING, VALID, REDEEMING, REDEEMED }

data class InviteUiState(
    /** What the user typed or pasted: a bare invite code or a whole invite link. */
    val input: String = "",
    /** The invite code parsed out of [input], once it has been validated. */
    val code: String? = null,
    /** The anchor the validated invite's link carried; null for a bare code (wire spec §5.7). */
    val anchor: InviteAnchor? = null,
    /** The hub the server's validation says the code admits into (#3975); the anchor is pinned only for it. */
    val hubId: String? = null,
    val stage: InviteStage = InviteStage.NONE,
    @StringRes val errorRes: Int? = null,
)

/**
 * Enrollment by invite (#1345).
 *
 * Scoped to the auth NavHost so the invite survives Login → PIN set → redeem. The
 * invite is validated before the user chooses a PIN, and redeemed once the new device
 * keys exist (redemption signs with them). Redemption registers the identity with the
 * server AND writes the hub membership the invite names (#1474), so this request carries
 * no hub of its own — the hub lives on the invite record. The app picks that membership
 * up by itself on its next hub load. The device keys are registered right after, so the
 * server can seal records to this device from the first message on.
 */
@HiltViewModel
class InviteViewModel @Inject constructor(
    private val inviteRepository: InviteRepository,
    private val deviceRegistrationManager: DeviceRegistrationManager,
) : ViewModel() {

    private val _uiState = MutableStateFlow(InviteUiState())
    val uiState: StateFlow<InviteUiState> = _uiState.asStateFlow()

    fun updateInput(input: String) {
        _uiState.value = InviteUiState(input = input)
    }

    /** Forget the invite (logout, wipe): the next identity on this device starts clean. */
    fun reset() {
        _uiState.value = InviteUiState()
    }

    /**
     * Validate the entered invite against the configured hub. On success the stage
     * becomes [InviteStage.VALID], which is the signal to continue to PIN set.
     */
    fun validate() {
        val invite = parseInvite(_uiState.value.input)
        if (invite == null) {
            _uiState.update { it.copy(stage = InviteStage.NONE, errorRes = R.string.onboarding_invalid_code) }
            return
        }
        _uiState.update { it.copy(stage = InviteStage.VALIDATING, errorRes = null) }
        viewModelScope.launch {
            var hubId: String? = null
            val errorRes = try {
                val result = inviteRepository.validate(invite.code)
                hubId = result.hubID
                when {
                    // A link pairing this code with another hub's anchor is refused before
                    // anything is pinned (#3975, wire spec §5.7); so is one whose validation
                    // names no hub, which cannot confirm the anchor.
                    result.valid && invite.anchor != null && invite.anchor.hub != result.hubID ->
                        R.string.onboarding_invite_hub_mismatch
                    result.valid -> null
                    result.error == ErrorEnum.Expired -> R.string.onboarding_expired
                    result.error == ErrorEnum.AlreadyUsed -> R.string.onboarding_already_used
                    else -> R.string.onboarding_invalid_code
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                e.inviteErrorRes(R.string.onboarding_invalid_code)
            }
            _uiState.update {
                if (errorRes == null) it.copy(code = invite.code, anchor = invite.anchor, hubId = hubId, stage = InviteStage.VALID)
                else it.copy(stage = InviteStage.NONE, errorRes = errorRes)
            }
        }
    }

    /** Redeem the validated invite with the device keys created at PIN set. */
    fun redeem() {
        val code = _uiState.value.code ?: return
        val invite = ValidatedInvite(code = code, hubId = _uiState.value.hubId, anchor = _uiState.value.anchor)
        if (_uiState.value.stage == InviteStage.REDEEMING || _uiState.value.stage == InviteStage.REDEEMED) return
        _uiState.update { it.copy(stage = InviteStage.REDEEMING, errorRes = null) }
        viewModelScope.launch {
            val errorRes = try {
                inviteRepository.redeemInvite(invite).exceptionOrNull()
                    ?.inviteErrorRes(R.string.onboarding_redeem_failed)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                e.inviteErrorRes(R.string.onboarding_redeem_failed)
            }
            // Redemption is what makes this pubkey known to the server, so it is the first
            // moment the device keys can be registered (#2119). That registration cannot
            // undo a redemption (the invite is spent), so a failure does not block entry:
            // DeviceRegistrationManager logs it and every unlock retries.
            if (errorRes == null) {
                deviceRegistrationManager.register()
                // The user now exists server-side: create its sigchain genesis (naming
                // this device's X-Wing key) and first PUK (#2496). Logged and retried
                // on every unlock if it fails.
                deviceRegistrationManager.ensureIdentity()
            }
            _uiState.update {
                if (errorRes == null) it.copy(stage = InviteStage.REDEEMED)
                else it.copy(stage = InviteStage.VALID, errorRes = errorRes)
            }
        }
    }

    /**
     * The message for a failed invite call, given what [fallback] would say about the
     * invite itself.
     *
     * A transport or status failure is a different thing from a bad invite code, and the
     * difference is load-bearing here. `GET /api/invites/validate/:code` is capped at 5
     * requests per minute per client IP (apps/worker/routes/invites.ts) — reachable by a
     * volunteer who retypes a code, or by several volunteers enrolling from one office or
     * carrier NAT. Answering that 429 with "Invalid invite code" blames a code the server
     * never looked at, and the obvious response to it — type the code again — spends
     * another request against the same bucket and keeps the lockout alive.
     *
     * [org.llamenos.hotline.api.InviteRepository] exists to surface the status for exactly
     * this classification; see its test.
     */
    @StringRes
    private fun Throwable.inviteErrorRes(@StringRes fallback: Int): Int = when {
        this is InviteHubMismatchException -> R.string.onboarding_invite_hub_mismatch
        this is IOException -> R.string.connection_failed
        this is ApiException && code == 429 -> R.string.enroll_error_rate_limited
        // 5xx is the hub being unwell, not a judgement on the invite.
        this is ApiException && code >= 500 -> R.string.connection_failed
        else -> fallback
    }

    data class ParsedInvite(val code: String, val hubUrl: String?, val anchor: InviteAnchor? = null)

    companion object {
        /**
         * Accept either a bare invite code or an invite link carrying it as `?code=`
         * (`?token=` on a `llamenos://hub-invite` link).
         * A link also names the hub it came from (its http(s) origin) and carries the
         * inviter's anchor for that hub's chain. A link whose `anchor` is present but empty,
         * repeated or malformed is not an invite: it is refused, never redeemed as a bare
         * code (#3975).
         *
         * This runs on every keystroke of the invite field (#2120), so it must never
         * throw: a half-typed link (`http:`, `abc:`, `tel:123`) is an *opaque* URI, and
         * [Uri.getQueryParameter] throws `UnsupportedOperationException` on one.
         */
        fun parseInvite(input: String): ParsedInvite? {
            val trimmed = input.trim()
            if (trimmed.isEmpty()) return null
            asInviteCode(trimmed)?.let { return ParsedInvite(it, hubUrl = null) }
            return runCatching { parseInviteLink(trimmed) }.getOrNull()
        }

        private fun parseInviteLink(input: String): ParsedInvite? {
            val uri = Uri.parse(input)
            if (!uri.isHierarchical) return null
            // `token` is the name the older `llamenos://hub-invite` links carried; iOS and desktop
            // accept both.
            val code = (uri.getQueryParameter("code") ?: uri.getQueryParameter("token"))
                ?.let(::asInviteCode) ?: return null
            val hubUrl = if (uri.scheme == "https" || uri.scheme == "http") {
                uri.authority?.let { "${uri.scheme}://$it" }
            } else {
                null
            }
            val given = uri.getQueryParameters("anchor")
            val anchor = when (given.size) {
                0 -> null
                1 -> InviteCodeParser.parseAnchor(given[0]) ?: return null
                else -> return null
            }
            return ParsedInvite(code, hubUrl, anchor)
        }

        private fun asInviteCode(value: String): String? =
            runCatching { UUID.fromString(value) }.getOrNull()
                ?.toString()
                ?.takeIf { it.equals(value, ignoreCase = true) }
    }
}
