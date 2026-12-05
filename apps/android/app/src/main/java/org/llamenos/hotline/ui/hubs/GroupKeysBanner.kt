package org.llamenos.hotline.ui.hubs

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.GroupKeysService
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.model.LlamenosEvent
import javax.inject.Inject

/** What the group-keys banner shows for one hub (#2961). */
sealed interface GroupKeysNotice {
    /** Grants this device refused, by their closed codes (A2): never skipped silently. */
    data class GrantRefused(val count: Int, val codes: List<String>) : GroupKeysNotice

    /** The keyring has loaded the hub and holds no epoch in it (Model 5, #1105). */
    data object WaitingForAdmin : GroupKeysNotice

    companion object {
        /**
         * The notice for [hubId], or null when there is nothing to say. A refused grant
         * comes first. "Waiting" needs the hub to have been loaded: a hub the keyring has
         * not seen yet is not a hub without keys.
         */
        fun of(
            hubId: String,
            alerts: Map<String, List<GroupKeysService.KeyAlert>>,
            held: Map<String, List<GroupKeysService.HeldEpoch>>,
        ): GroupKeysNotice? {
            val refused = alerts[hubId].orEmpty()
            if (refused.isNotEmpty()) return GrantRefused(refused.size, refused.map { it.code }.distinct())
            val epochs = held[hubId] ?: return null
            return if (epochs.isEmpty()) WaitingForAdmin else null
        }
    }
}

/**
 * The active hub and every hub's keyring state, for [GroupKeysBanner] — and the
 * hub-keys doorbell that keeps that keyring current mid-session (#2961, #2831).
 *
 * `KIND_HUB_KEYS` rings when a hub's chain gains a link (a rotation, a new group, a
 * member leaving) or grants are stored for it. Each ring re-verifies THAT hub's chain;
 * the verification re-adopts this device's grants ([GroupKeysService.sync]), so a new
 * epoch is held on the event, never at the next unlock. Every member hub's ring is
 * handled, whichever hub is on screen (multi-hub routing axiom).
 */
@HiltViewModel
class GroupKeysViewModel @Inject constructor(
    groupKeys: GroupKeysService,
    activeHubState: ActiveHubState,
    webSocketService: WebSocketService,
    hubChain: HubChainService,
) : ViewModel() {
    val activeHubId: StateFlow<String?> = activeHubState.activeHubId
    val keyAlerts: StateFlow<Map<String, List<GroupKeysService.KeyAlert>>> = groupKeys.keyAlerts
    val heldEpochs: StateFlow<Map<String, List<GroupKeysService.HeldEpoch>>> = groupKeys.heldEpochs

    init {
        viewModelScope.launch {
            webSocketService.typedEvents.collect { attributed ->
                if (attributed.event !is LlamenosEvent.HubKeysChanged) return@collect
                launch {
                    try {
                        hubChain.reload(attributed.hubId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        // "Could not check" is not a verdict: the next ring or the sealing
                        // gate verifies again.
                        Log.w("GroupKeysViewModel", "hub ${attributed.hubId}: could not re-verify after a key change: ${e.message}")
                    }
                }
            }
        }
    }
}

/**
 * The active hub's format-2 keyring, as its user needs to see it (#2961). It shows a
 * **refused grant** (A2): a grant this device was handed failed one of the crate's four
 * checks, so it is shown by its closed code. It also shows **waiting for an admin to
 * finish setup** (Model 5, #1105): this device holds no epoch in the hub yet, so nothing
 * sealed there opens here.
 *
 * Browsing context only. The keyring itself follows every member hub's chain
 * ([GroupKeysService]), whatever hub is on screen. An admin's outstanding key work
 * (unreachable members, pending rotations and re-wraps) comes from the admin-client jobs,
 * which run on desktop. Desktop's banner shows it.
 */
@Composable
fun GroupKeysBanner(viewModel: GroupKeysViewModel) {
    val hubId by viewModel.activeHubId.collectAsState()
    val alerts by viewModel.keyAlerts.collectAsState()
    val held by viewModel.heldEpochs.collectAsState()
    when (val notice = hubId?.let { GroupKeysNotice.of(it, alerts, held) }) {
        is GroupKeysNotice.GrantRefused -> Notice(
            tag = "grant-refused",
            background = MaterialTheme.colorScheme.errorContainer,
            foreground = MaterialTheme.colorScheme.onErrorContainer,
            title = stringResource(R.string.group_keys_alert_grant_refused_title, notice.count.toString()),
            body = stringResource(R.string.group_keys_alert_grant_refused_body, notice.codes.joinToString(", ")),
        )
        GroupKeysNotice.WaitingForAdmin -> Notice(
            tag = "waiting-for-admin",
            background = MaterialTheme.colorScheme.tertiaryContainer,
            foreground = MaterialTheme.colorScheme.onTertiaryContainer,
            title = stringResource(R.string.group_keys_waiting_title),
            body = stringResource(R.string.group_keys_waiting_body),
        )
        null -> Unit
    }
}

@Composable
private fun Notice(tag: String, background: Color, foreground: Color, title: String, body: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(background)
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag("group-keys-alert-$tag"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(text = title, color = foreground, style = MaterialTheme.typography.titleSmall)
        Text(text = body, color = foreground, style = MaterialTheme.typography.bodySmall)
    }
}
