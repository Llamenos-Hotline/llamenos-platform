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
import androidx.lifecycle.ViewModel
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.StateFlow
import org.llamenos.hotline.R
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.GroupKeysService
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

/** The active hub and every hub's keyring state, for [GroupKeysBanner]. */
@HiltViewModel
class GroupKeysViewModel @Inject constructor(
    groupKeys: GroupKeysService,
    activeHubState: ActiveHubState,
) : ViewModel() {
    val activeHubId: StateFlow<String?> = activeHubState.activeHubId
    val keyAlerts: StateFlow<Map<String, List<GroupKeysService.KeyAlert>>> = groupKeys.keyAlerts
    val heldEpochs: StateFlow<Map<String, List<GroupKeysService.HeldEpoch>>> = groupKeys.heldEpochs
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
