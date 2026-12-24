package org.llamenos.hotline.ui.hubs

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.logging.AppLog
import javax.inject.Inject

/** The active hub and every hub's chain verdict, for [HubChainBanner] (#2963). */
@HiltViewModel
class HubChainViewModel @Inject constructor(
    private val hubChain: HubChainService,
    activeHubState: ActiveHubState,
) : ViewModel() {
    val activeHubId: StateFlow<String?> = activeHubState.activeHubId
    val statuses: StateFlow<Map<String, HubChainService.Status>> = hubChain.statuses

    /** Verify the hub's chain in Rust when none is known yet; a fetch failure keeps the last verdict. */
    suspend fun ensureLoaded(hubId: String) {
        if (statuses.value[hubId] == null) runCatching { hubChain.load(hubId) }
    }

    /** How a re-submission ended — never a verdict on the chain. */
    enum class ResubmitOutcome { DONE, FAILED, STALLED }

    /**
     * Re-submit the links a restored server lost (#3717): [ResubmitOutcome.FAILED] when
     * the append or the re-check failed, [ResubmitOutcome.STALLED] when the server kept
     * none of the links it accepted ([HubChainService.ResubmitStalledException]).
     */
    suspend fun resubmit(hubId: String): ResubmitOutcome =
        try {
            hubChain.resubmitHeldLinks(hubId)
            ResubmitOutcome.DONE
        } catch (e: CancellationException) {
            throw e
        } catch (e: HubChainService.ResubmitStalledException) {
            ResubmitOutcome.STALLED
        } catch (e: Exception) {
            AppLog.e("HubChainBanner", "re-submitting the held links failed", cause = e)
            ResubmitOutcome.FAILED
        }
}

/**
 * Verify the active hub's chain whenever the active hub changes. The main screen runs
 * this once, whichever tab is shown: [HubChainBanner] is composed in different places on
 * different tabs (#4025), and a re-entry must not ask for another verification.
 */
@Composable
fun HubChainLoader(viewModel: HubChainViewModel) {
    val hubId by viewModel.activeHubId.collectAsState()
    LaunchedEffect(hubId) { hubId?.let { viewModel.ensureLoaded(it) } }
}

/**
 * The active hub's authority-chain alerts (#2963): a fork or a refused
 * (unauthorised or invalid) chain — sealing in the hub has stopped — a server
 * that is behind this device after a restore from a backup (#3717), with the
 * offer to re-submit the links it lost — and the
 * advisory stale-signer finding (D13). The verdict itself gates sealing for every
 * hub, active or not ([HubChainService.assertSealable]).
 */
@Composable
fun HubChainBanner(viewModel: HubChainViewModel) {
    val hubId by viewModel.activeHubId.collectAsState()
    val statuses by viewModel.statuses.collectAsState()
    val scope = rememberCoroutineScope()
    var running by remember(hubId) { mutableStateOf(false) }
    var outcome by remember(hubId) { mutableStateOf(HubChainViewModel.ResubmitOutcome.DONE) }
    val active = hubId ?: return
    val status = statuses[active] ?: return
    when (status) {
        is HubChainService.Status.Behind -> Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.tertiaryContainer)
                .padding(horizontal = 16.dp, vertical = 8.dp)
                .testTag("hub-chain-alert-behind"),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = stringResource(R.string.hub_chain_alert_behind_title),
                color = MaterialTheme.colorScheme.onTertiaryContainer,
                style = MaterialTheme.typography.titleSmall,
            )
            Text(
                text = stringResource(R.string.hub_chain_alert_behind_body, status.resubmit.size.toString()),
                color = MaterialTheme.colorScheme.onTertiaryContainer,
                style = MaterialTheme.typography.bodySmall,
            )
            if (outcome == HubChainViewModel.ResubmitOutcome.STALLED) {
                Text(
                    text = stringResource(R.string.hub_chain_alert_behind_resubmit_stalled),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.testTag("hub-chain-resubmit-stalled"),
                )
            } else if (outcome == HubChainViewModel.ResubmitOutcome.FAILED) {
                Text(
                    text = stringResource(R.string.hub_chain_alert_behind_resubmit_failed),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            OutlinedButton(
                enabled = !running,
                onClick = {
                    running = true
                    scope.launch {
                        outcome = viewModel.resubmit(active)
                        running = false
                    }
                },
                modifier = Modifier.testTag("hub-chain-resubmit"),
            ) {
                Text(
                    stringResource(
                        if (running) R.string.hub_chain_alert_behind_resubmitting else R.string.hub_chain_alert_behind_resubmit,
                    ),
                )
            }
        }
        is HubChainService.Status.Fork -> StoppedBanner(R.string.hub_chain_alert_fork_title, "fork")
        is HubChainService.Status.Refused -> StoppedBanner(
            R.string.hub_chain_alert_refused_title,
            if (status.code == "chain_unauthorised_signer") "unauthorised" else "invalid",
        )
        is HubChainService.Status.Verified -> if (status.staleSigners > 0) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(MaterialTheme.colorScheme.tertiaryContainer)
                    .padding(horizontal = 16.dp, vertical = 8.dp)
                    .testTag("hub-chain-alert-stale_signer"),
            ) {
                Text(
                    text = stringResource(R.string.hub_chain_alert_stale_signer, status.staleSigners.toString()),
                    color = MaterialTheme.colorScheme.onTertiaryContainer,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
        HubChainService.Status.None -> Unit
    }
}

@Composable
private fun StoppedBanner(titleRes: Int, kind: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.errorContainer)
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag("hub-chain-alert-$kind"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = stringResource(titleRes),
            color = MaterialTheme.colorScheme.onErrorContainer,
            style = MaterialTheme.typography.titleSmall,
        )
        Text(
            text = stringResource(R.string.hub_chain_alert_sealing_stopped),
            color = MaterialTheme.colorScheme.onErrorContainer,
            style = MaterialTheme.typography.bodySmall,
        )
    }
}
