package org.llamenos.hotline.ui.admin

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.AdminJobRunner
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.ui.components.MemberFingerprint
import javax.inject.Inject

/**
 * The people who redeemed an invite and wait for an admin (#3142, #3247). No device signs
 * one in on its own: a hub member reads the content sealed to its members, and which key
 * redeemed an invite is the server's answer. One whose invite an inviter signed can be
 * approved — this device then signs the grants — and one with no valid inviter signature
 * can only be rejected. Decided from inviter signatures this device verified in the crate.
 */
@HiltViewModel
class PendingMembersViewModel @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val hubChain: HubChainService,
) : ViewModel() {
    data class UiState(
        val reviews: List<AdminJobRunner.Companion.Review> = emptyList(),
        /** Each listed key's fingerprint (#3971); `null` for a key the crate refuses. */
        val fingerprints: Map<String, String?> = emptyMap(),
        val busy: String? = null,
        val failed: Boolean = false,
    )

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    suspend fun refresh() {
        val signer = cryptoService.signingPubkeyHex ?: return
        val hubId = apiService.activeHubIdOrNull() ?: return
        val status = runCatching { hubChain.load(hubId) }.getOrNull()
        val verified = hubChain.verified.value[hubId]
        if (status !is HubChainService.Status.Verified || verified == null || !hubChain.managesRoles(verified.state, signer)) {
            _state.value = _state.value.copy(reviews = emptyList())
            return
        }
        // Could not ask or check: keep what was shown.
        val all = runCatching { AdminJobRunner.review(hubChain, apiService, hubId) }.getOrNull() ?: return
        val fingerprints = all.associate { review ->
            review.member.pubkey to runCatching { cryptoService.memberKeyFingerprint(review.member.pubkey) }.getOrNull()
        }
        _state.value = _state.value.copy(reviews = all, fingerprints = fingerprints)
    }

    /** Approve a pending member: sign exactly the bundles the admin looked at. */
    fun approve(review: AdminJobRunner.Companion.Review) {
        val decision = review.decision as? AdminJobRunner.Companion.Decision.Approval ?: return
        // Approving signs grants for this key: never for one with no fingerprint to compare.
        if (_state.value.fingerprints[review.member.pubkey] == null) return
        act(review.member.pubkey) { hubId, signer ->
            AdminJobRunner.approve(hubChain, apiService, hubId, signer, review.member.pubkey, decision.bundles)
        }
    }

    /** Reject a pending member: their invite is void and no admin device will sign them in. */
    fun reject(review: AdminJobRunner.Companion.Review) {
        act(review.member.pubkey) { hubId, _ ->
            apiService.requestNoContent("DELETE", apiService.hubPath(hubId, "/api/pending-members/${review.member.pubkey}"))
        }
    }

    private fun act(pubkey: String, run: suspend (hubId: String, signer: String) -> Unit) {
        viewModelScope.launch {
            val signer = cryptoService.signingPubkeyHex ?: return@launch
            val hubId = apiService.activeHubIdOrNull() ?: return@launch
            _state.value = _state.value.copy(busy = pubkey, failed = false)
            val ok = runCatching { run(hubId, signer) }.isSuccess
            _state.value = _state.value.copy(busy = null, failed = !ok)
            refresh()
        }
    }
}

private fun short(pubkey: String) = "${pubkey.take(8)}…${pubkey.takeLast(4)}"

/** The pending-members list, shown above the invites; nothing when no member waits for a decision. */
@Composable
fun PendingMembersSection(
    modifier: Modifier = Modifier,
    viewModel: PendingMembersViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsState()
    LaunchedEffect(Unit) {
        while (true) {
            viewModel.refresh()
            delay(30_000)
        }
    }
    if (state.reviews.isEmpty()) return
    Column(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).testTag("pending-members-review"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(stringResource(R.string.hub_chain_pending_members_title), style = MaterialTheme.typography.titleSmall)
        Text(
            stringResource(R.string.hub_chain_pending_members_description),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        for (review in state.reviews) {
            val approval = review.decision as? AdminJobRunner.Companion.Decision.Approval
            Card(modifier = Modifier.fillMaxWidth().testTag("pending-member-row")) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(short(review.member.pubkey), fontFamily = FontFamily.Monospace)
                    MemberFingerprint(
                        fingerprint = state.fingerprints[review.member.pubkey],
                        hint = if (approval != null) stringResource(R.string.hub_chain_fingerprint_compare) else null,
                    )
                    if (approval != null) {
                        Text(stringResource(R.string.hub_chain_pending_members_roles, approval.bundles.joinToString(", ")), style = MaterialTheme.typography.bodySmall)
                        Text(
                            stringResource(R.string.hub_chain_pending_members_invited_by, review.inviters.joinToString(", ") { short(it) }),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(
                            stringResource(R.string.hub_chain_pending_members_needs_approval),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    } else {
                        Text(
                            stringResource(R.string.hub_chain_pending_members_unverified),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        val busy = state.busy == review.member.pubkey
                        if (approval != null) {
                            Button(
                                onClick = { viewModel.approve(review) },
                                // Only once the fingerprint is on screen to compare, never for a
                                // key the crate refuses (#3971).
                                enabled = !busy && state.fingerprints[review.member.pubkey] != null,
                                modifier = Modifier.testTag("pending-member-approve")) {
                                Text(stringResource(R.string.hub_chain_pending_members_approve))
                            }
                        }
                        OutlinedButton(onClick = { viewModel.reject(review) }, enabled = !busy, modifier = Modifier.testTag("pending-member-reject")) {
                            Text(stringResource(R.string.hub_chain_pending_members_reject))
                        }
                    }
                }
            }
        }
        if (state.failed) {
            Text(stringResource(R.string.hub_chain_pending_members_failed), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
    }
}
