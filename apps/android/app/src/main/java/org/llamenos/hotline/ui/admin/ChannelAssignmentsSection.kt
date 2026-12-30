package org.llamenos.hotline.ui.admin

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import org.llamenos.hotline.R
import org.llamenos.hotline.model.ChannelAssignment
import org.llamenos.hotline.model.ChannelAssignmentStatus
import org.llamenos.hotline.model.Hub
import org.llamenos.hotline.model.MessagingChannel
import org.llamenos.hotline.ui.components.PrivateOutlinedTextField
import org.llamenos.protocol.ChannelAssignmentsResponseNumber

/** The name of each channel, as every other screen writes it. */
internal fun MessagingChannel.labelRes(): Int = when (this) {
    MessagingChannel.SMS -> R.string.user_profile_channel_sms
    MessagingChannel.Whatsapp -> R.string.user_profile_channel_whatsapp
    MessagingChannel.Signal -> R.string.user_profile_channel_signal
    MessagingChannel.RCS -> R.string.user_profile_channel_rcs
    MessagingChannel.Telegram -> R.string.user_profile_channel_telegram
}

/**
 * The instance administrator's one place to give each messaging channel and receiving number to
 * its hub (#3954). A channel no hub has been given is shown as Unassigned with the consequence
 * spelled out: its messages are refused until a hub is assigned.
 */
@Composable
fun ChannelAssignmentsSection(
    modifier: Modifier = Modifier,
    viewModel: ChannelAssignmentsViewModel = hiltViewModel(),
) {
    val state by viewModel.uiState.collectAsState()

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(16.dp)
            .testTag("channel-assignments-section"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = stringResource(R.string.channel_assignments_description),
            style = MaterialTheme.typography.bodyMedium,
        )

        state.error?.let { reason ->
            Text(
                text = stringResource(R.string.channel_assignments_failed, reason),
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.testTag("channel-assignments-error"),
            )
        }

        if (state.isLoading) {
            CircularProgressIndicator(modifier = Modifier.testTag("channel-assignments-loading"))
        }

        Text(
            text = stringResource(R.string.channel_assignments_channels_heading),
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
        )
        if (state.channels.isEmpty() && !state.isLoading) {
            Text(stringResource(R.string.channel_assignments_no_channels))
        }
        state.channels.forEach { channel ->
            ChannelRow(
                channel = channel,
                hubs = state.hubs,
                hubName = state::hubName,
                enabled = !state.isSaving,
                onAssign = { hubId -> viewModel.assign(channel.channel, hubId) },
            )
        }

        Text(
            text = stringResource(R.string.channel_assignments_numbers_heading),
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
        )
        if (state.numbers.isEmpty() && !state.isLoading) {
            Text(stringResource(R.string.channel_assignments_no_numbers))
        }
        state.numbers.forEach { number ->
            NumberRow(
                number = number,
                hubs = state.hubs,
                hubName = state::hubName,
                enabled = !state.isSaving,
                onAssign = { hubId -> viewModel.assign(number.number, hubId) },
            )
        }

        PrivateOutlinedTextField(
            value = state.newNumber,
            onValueChange = viewModel::updateNewNumber,
            label = { Text(stringResource(R.string.channel_assignments_number_placeholder)) },
            singleLine = true,
            modifier = Modifier
                .fillMaxWidth()
                .testTag("number-assignment-input"),
        )
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            HubPicker(
                selected = state.newNumberHubId?.let(state::hubName),
                hubs = state.hubs,
                allowRelease = false,
                enabled = !state.isSaving,
                onPick = viewModel::updateNewNumberHub,
                testTag = "number-assignment-hub",
            )
            Button(
                onClick = viewModel::giveNewNumber,
                enabled = state.canGiveNewNumber,
                modifier = Modifier.testTag("number-assignment-add"),
            ) { Text(stringResource(R.string.channel_assignments_give_number)) }
        }
    }
}

@Composable
private fun ChannelRow(
    channel: ChannelAssignment,
    hubs: List<Hub>,
    hubName: (String) -> String,
    enabled: Boolean,
    onAssign: (String?) -> Unit,
) {
    val key = channel.channel.value
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("channel-assignment-row-$key"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(stringResource(channel.channel.labelRes()), fontWeight = FontWeight.Medium)
                channel.identity?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
            }
            HubPicker(
                selected = channel.hubID?.let(hubName),
                hubs = hubs,
                allowRelease = true,
                enabled = enabled,
                onPick = onAssign,
                testTag = "channel-assignment-select-$key",
            )
        }
        StatusLines(channel.status, "channel-assignment", key)
    }
}

/**
 * What a status means for deliveries. An assigned item's hub is the picker's own label, so
 * only the other states need a word; a refused one also says why, because the screen must
 * never look like it works while deliveries are refused (#3954).
 */
@Composable
private fun StatusLines(status: ChannelAssignmentStatus, prefix: String, key: String) {
    val label = when (status) {
        ChannelAssignmentStatus.Assigned -> null
        ChannelAssignmentStatus.OnlyHub -> R.string.channel_assignments_only_hub
        ChannelAssignmentStatus.ArchivedHub -> R.string.channel_assignments_archived_hub
        ChannelAssignmentStatus.Unassigned -> R.string.channel_assignments_unassigned
        ChannelAssignmentStatus.SwitchedOff -> R.string.channel_assignments_switched_off
        ChannelAssignmentStatus.HubAccount -> R.string.channel_assignments_hub_account
    }
    label?.let {
        Text(
            text = stringResource(it),
            style = MaterialTheme.typography.labelMedium,
            color = if (status.warned) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.testTag("$prefix-status-$key"),
        )
    }
    val warning = when (status) {
        ChannelAssignmentStatus.ArchivedHub -> R.string.channel_assignments_archived_hub_warning
        ChannelAssignmentStatus.Unassigned -> R.string.channel_assignments_unassigned_warning
        ChannelAssignmentStatus.SwitchedOff -> R.string.channel_assignments_switched_off_warning
        ChannelAssignmentStatus.HubAccount -> R.string.channel_assignments_hub_account_warning
        else -> null
    }
    warning?.let {
        Text(
            text = stringResource(it),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.testTag("$prefix-warning-$key"),
        )
    }
}

@Composable
private fun NumberRow(
    number: ChannelAssignmentsResponseNumber,
    hubs: List<Hub>,
    hubName: (String) -> String,
    enabled: Boolean,
    onAssign: (String?) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("number-assignment-row-${number.number}"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(number.number, modifier = Modifier.weight(1f))
            HubPicker(
                selected = number.hubID?.let(hubName),
                hubs = hubs,
                allowRelease = true,
                enabled = enabled,
                onPick = onAssign,
                testTag = "number-assignment-select-${number.number}",
            )
        }
        StatusLines(number.status, "number-assignment", number.number)
        // Giving it to the hub that holds it makes it the deployment's, and routed.
        if (number.status == ChannelAssignmentStatus.HubAccount) {
            OutlinedButton(
                onClick = { onAssign(number.hubID) },
                enabled = enabled,
                modifier = Modifier.testTag("number-assignment-confirm-${number.number}"),
            ) { Text(stringResource(R.string.channel_assignments_confirm_number)) }
        }
    }
}

/**
 * The hub a channel or number is given to. [allowRelease] adds the Unassigned choice, which
 * sends no hub id: that is how a release is written on the wire.
 */
@Composable
private fun HubPicker(
    selected: String?,
    hubs: List<Hub>,
    allowRelease: Boolean,
    enabled: Boolean,
    onPick: (String?) -> Unit,
    testTag: String,
) {
    var open by remember { mutableStateOf(false) }
    OutlinedButton(
        onClick = { open = true },
        enabled = enabled,
        modifier = Modifier.testTag(testTag),
    ) { Text(selected ?: stringResource(R.string.channel_assignments_unassigned)) }
    DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
        if (allowRelease) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.channel_assignments_unassigned)) },
                onClick = { open = false; onPick(null) },
            )
        }
        hubs.forEach { hub ->
            DropdownMenuItem(
                text = { Text(hub.name) },
                onClick = { open = false; onPick(hub.id) },
            )
        }
    }
}
