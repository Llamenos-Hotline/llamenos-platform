package org.llamenos.hotline.ui.messaging

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Campaign
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Badge
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import org.llamenos.hotline.ui.components.PrivateOutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import org.llamenos.hotline.R
import org.llamenos.protocol.BlastResponse
import org.llamenos.protocol.BlastStatus
import java.time.Instant
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.temporal.ChronoUnit

/**
 * Blasts screen: broadcast messages to the hub's opted-in subscribers.
 *
 * Lists the hub's blasts with status badges (drafts can be sent from their card)
 * and provides a FAB to compose a new blast for one or more channels.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BlastsScreen(
    onNavigateBack: () -> Unit,
    modifier: Modifier = Modifier,
    viewModel: BlastsViewModel = hiltViewModel(),
) {
    val uiState by viewModel.uiState.collectAsState()

    val failure = uiState.errorRes?.let { stringResource(it) } ?: uiState.error
    if (uiState.showCreateDialog) {
        CreateBlastDialog(
            isSaving = uiState.isSaving,
            failure = failure,
            onDismiss = { viewModel.dismissCreateDialog() },
            onCreate = { name, message, channels, sendNow, scheduledAt ->
                viewModel.createBlast(name, message, channels, sendNow, scheduledAt)
            },
        )
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = stringResource(R.string.blasts_title),
                        modifier = Modifier.testTag("blasts-title"),
                    )
                },
                navigationIcon = {
                    IconButton(
                        onClick = onNavigateBack,
                        modifier = Modifier.testTag("blasts-back"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                            contentDescription = stringResource(R.string.nav_dashboard),
                        )
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
        floatingActionButton = {
            FloatingActionButton(
                onClick = { viewModel.showCreateDialog() },
                modifier = Modifier.testTag("create-blast-fab"),
            ) {
                Icon(Icons.Filled.Add, contentDescription = stringResource(R.string.blasts_create))
            }
        },
        modifier = modifier,
    ) { paddingValues ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(paddingValues),
        ) {
            when {
                uiState.isLoading && uiState.blasts.isEmpty() -> {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .testTag("blasts-loading"),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator()
                    }
                }

                uiState.blasts.isEmpty() && !uiState.isLoading -> {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .padding(32.dp)
                            .testTag("blasts-empty"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Icon(
                                imageVector = Icons.Filled.Campaign,
                                contentDescription = null,
                                modifier = Modifier.size(48.dp),
                                tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f),
                            )
                            Spacer(Modifier.height(12.dp))
                            Text(
                                text = stringResource(R.string.blasts_empty),
                                style = MaterialTheme.typography.bodyLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                else -> {
                    LazyColumn(
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .testTag("blasts-list"),
                    ) {
                        items(
                            items = uiState.blasts,
                            key = { it.id },
                        ) { blast ->
                            BlastCard(
                                blast = blast,
                                sendEnabled = !uiState.isSaving,
                                onSend = { viewModel.sendBlast(blast.id) },
                            )
                        }
                    }
                }
            }

            if (failure != null) {
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp)
                        .testTag("blasts-error"),
                    colors = CardDefaults.cardColors(
                        containerColor = MaterialTheme.colorScheme.errorContainer,
                    ),
                ) {
                    Text(
                        text = failure,
                        modifier = Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onErrorContainer,
                    )
                }
            }
        }
    }
}

@Composable
private fun blastStatusLabel(status: BlastStatus): String = when (status) {
    BlastStatus.Draft -> stringResource(R.string.blasts_status_draft)
    BlastStatus.Scheduled -> stringResource(R.string.blasts_status_scheduled)
    BlastStatus.Sending -> stringResource(R.string.blasts_status_sending)
    BlastStatus.Sent -> stringResource(R.string.blasts_status_sent)
    BlastStatus.Cancelled -> stringResource(R.string.blasts_status_cancelled)
}

@Composable
private fun blastChannelLabel(channel: String): String = when (channel) {
    "sms" -> stringResource(R.string.blast_channel_sms)
    "whatsapp" -> stringResource(R.string.blast_channel_whatsapp)
    "signal" -> stringResource(R.string.blast_channel_signal)
    else -> channel
}

/** An ISO-8601 instant the server returned, in the device's zone and locale; the raw text if it is not one. */
private fun formatBlastInstant(iso: String): String = try {
    formatScheduleTime(LocalDateTime.ofInstant(Instant.parse(iso), ZoneId.systemDefault()))
} catch (_: java.time.format.DateTimeParseException) {
    iso
}

private fun formatScheduleTime(time: LocalDateTime): String =
    time.format(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT))

/** The default send time offered when scheduling is switched on: the next whole hour after one hour from now. */
private fun defaultScheduleTime(): LocalDateTime =
    LocalDateTime.now().plusHours(1).truncatedTo(ChronoUnit.HOURS).plusHours(1)

@Composable
private fun BlastCard(
    blast: BlastResponse,
    sendEnabled: Boolean,
    onSend: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Card(
        modifier = modifier
            .fillMaxWidth()
            .testTag("blast-card-${blast.id}"),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant,
        ),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = blast.name,
                    style = MaterialTheme.typography.titleSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("blast-name-${blast.id}"),
                )
                Text(
                    text = blast.messagePreview.ifEmpty { stringResource(R.string.blast_no_content) },
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("blast-message-${blast.id}"),
                )
                blast.scheduledAt?.let { scheduledAt ->
                    if (blast.status == BlastStatus.Scheduled) {
                        Text(
                            text = stringResource(R.string.blasts_scheduled_at, formatBlastInstant(scheduledAt)),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.testTag("blast-scheduled-at-${blast.id}"),
                        )
                    }
                }
                Spacer(Modifier.height(4.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Badge(
                        containerColor = when (blast.status) {
                            BlastStatus.Sent -> MaterialTheme.colorScheme.primary
                            BlastStatus.Scheduled -> MaterialTheme.colorScheme.tertiary
                            BlastStatus.Cancelled -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.outline
                        },
                        modifier = Modifier.testTag("blast-status-${blast.id}"),
                    ) {
                        Text(
                            text = blastStatusLabel(blast.status),
                            style = MaterialTheme.typography.labelSmall,
                        )
                    }
                    AssistChip(
                        onClick = {},
                        label = {
                            Text(
                                if (blast.recipientCount == 1) {
                                    stringResource(R.string.blasts_recipient_count_one)
                                } else {
                                    stringResource(R.string.blasts_recipient_count, blast.recipientCount)
                                },
                                style = MaterialTheme.typography.labelSmall,
                            )
                        },
                        modifier = Modifier.height(24.dp),
                    )
                }
            }

            when (blast.status) {
                BlastStatus.Draft -> IconButton(
                    onClick = onSend,
                    enabled = sendEnabled,
                    modifier = Modifier.testTag("blast-send-${blast.id}"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.Send,
                        contentDescription = stringResource(R.string.blasts_send_now),
                    )
                }
                BlastStatus.Sent -> Icon(
                    imageVector = Icons.Filled.CheckCircle,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier
                        .size(20.dp)
                        .testTag("blast-delivery-${blast.id}"),
                )
                BlastStatus.Scheduled -> Icon(
                    imageVector = Icons.Filled.Schedule,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.tertiary,
                    modifier = Modifier.size(20.dp),
                )
                BlastStatus.Sending, BlastStatus.Cancelled -> Unit
            }
        }
    }
}

/**
 * Compose a blast: a name, one message, and the channels it goes out on. Recipients are
 * the hub's opted-in subscribers on those channels — the server resolves them when the
 * blast is sent, so there is no per-person picker here.
 */
@Composable
private fun CreateBlastDialog(
    isSaving: Boolean,
    failure: String?,
    onDismiss: () -> Unit,
    onCreate: (name: String, message: String, channels: List<String>, sendNow: Boolean, scheduledAt: Instant?) -> Unit,
) {
    var name by remember { mutableStateOf("") }
    var message by remember { mutableStateOf("") }
    val selectedChannels = remember { mutableStateListOf<String>() }
    // null = send now / draft; set = the local time the blast is scheduled for.
    var scheduleTime by remember { mutableStateOf<LocalDateTime?>(null) }
    val scheduledAt = scheduleTime?.atZone(ZoneId.systemDefault())?.toInstant()?.truncatedTo(ChronoUnit.SECONDS)
    val canSubmit = !isSaving && name.isNotBlank() && message.isNotBlank() && selectedChannels.isNotEmpty()
    val canSchedule = canSubmit && scheduledAt != null && scheduledAt.isAfter(Instant.now())

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.blasts_create)) },
        text = {
            Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                PrivateOutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(stringResource(R.string.blasts_blast_name)) },
                    placeholder = { Text(stringResource(R.string.blasts_blast_name_placeholder)) },
                    singleLine = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("blast-name-input"),
                )

                Spacer(Modifier.height(8.dp))

                PrivateOutlinedTextField(
                    value = message,
                    onValueChange = { message = it },
                    label = { Text(stringResource(R.string.blasts_message_hint)) },
                    maxLines = 4,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("blast-message-input"),
                )

                Spacer(Modifier.height(12.dp))

                Text(
                    text = stringResource(R.string.blasts_channels),
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.testTag("blast-channels-label"),
                )

                Spacer(Modifier.height(4.dp))

                val allSelected = selectedChannels.size == BLAST_CHANNELS.size
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .toggleable(
                            value = allSelected,
                            role = Role.Checkbox,
                            onValueChange = { checked ->
                                selectedChannels.clear()
                                if (checked) selectedChannels.addAll(BLAST_CHANNELS)
                            },
                        )
                        .testTag("blast-select-all"),
                ) {
                    Checkbox(checked = allSelected, onCheckedChange = null)
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.blasts_select_all))
                }

                BLAST_CHANNELS.forEach { channel ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .toggleable(
                                value = channel in selectedChannels,
                                role = Role.Checkbox,
                                onValueChange = { checked ->
                                    if (checked) selectedChannels.add(channel)
                                    else selectedChannels.remove(channel)
                                },
                            )
                            .testTag("blast-channel-$channel"),
                    ) {
                        Checkbox(checked = channel in selectedChannels, onCheckedChange = null)
                        Spacer(Modifier.width(8.dp))
                        Text(blastChannelLabel(channel))
                    }
                }

                Spacer(Modifier.height(12.dp))

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .toggleable(
                            value = scheduleTime != null,
                            role = Role.Checkbox,
                            onValueChange = { checked ->
                                scheduleTime = if (checked) defaultScheduleTime() else null
                            },
                        )
                        .testTag("blast-schedule-toggle"),
                ) {
                    Checkbox(checked = scheduleTime != null, onCheckedChange = null)
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.blasts_schedule_later))
                }

                scheduleTime?.let { time ->
                    BlastSchedulePicker(time = time, onChange = { scheduleTime = it })
                }

                // The dialog covers the screen's own message.
                failure?.let {
                    Spacer(Modifier.height(12.dp))
                    Text(
                        text = it,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.testTag("blast-create-error"),
                    )
                }
            }
        },
        confirmButton = {
            if (scheduledAt != null) {
                TextButton(
                    onClick = { onCreate(name, message, selectedChannels.toList(), false, scheduledAt) },
                    enabled = canSchedule,
                    modifier = Modifier.testTag("confirm-blast-schedule"),
                ) {
                    Text(stringResource(R.string.blasts_schedule_send))
                }
            } else {
                TextButton(
                    onClick = { onCreate(name, message, selectedChannels.toList(), true, null) },
                    enabled = canSubmit,
                    modifier = Modifier.testTag("confirm-blast-send"),
                ) {
                    Text(stringResource(R.string.blasts_send_now))
                }
            }
        },
        dismissButton = {
            Row {
                TextButton(onClick = onDismiss) {
                    Text(stringResource(android.R.string.cancel))
                }
                if (scheduledAt == null) {
                    TextButton(
                        onClick = { onCreate(name, message, selectedChannels.toList(), false, null) },
                        enabled = canSubmit,
                        modifier = Modifier.testTag("confirm-blast-draft"),
                    ) {
                        Text(stringResource(R.string.blasts_save_draft))
                    }
                }
            }
        },
    )
}

/**
 * The send time of a scheduled blast: the chosen local date and time, with a date picker and a
 * time picker to change either. The server refuses a time that is not in the future, so the
 * dialog's Schedule Send stays disabled until it is.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun BlastSchedulePicker(
    time: LocalDateTime,
    onChange: (LocalDateTime) -> Unit,
) {
    var showDatePicker by remember { mutableStateOf(false) }
    var showTimePicker by remember { mutableStateOf(false) }

    Spacer(Modifier.height(4.dp))
    Text(
        text = stringResource(R.string.blasts_schedule_date),
        style = MaterialTheme.typography.labelMedium,
    )
    Text(
        text = formatScheduleTime(time),
        style = MaterialTheme.typography.bodyLarge,
        modifier = Modifier.testTag("blast-schedule-time"),
    )
    Row {
        TextButton(
            onClick = { showDatePicker = true },
            modifier = Modifier.testTag("blast-schedule-pick-date"),
        ) {
            Text(time.toLocalDate().format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)))
        }
        TextButton(
            onClick = { showTimePicker = true },
            modifier = Modifier.testTag("blast-schedule-pick-time"),
        ) {
            Text(time.toLocalTime().format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)))
        }
    }

    if (showDatePicker) {
        // The picker speaks UTC midnight for the picked day, whatever the device zone is.
        val state = rememberDatePickerState(
            initialSelectedDateMillis = time.toLocalDate().atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
        )
        DatePickerDialog(
            onDismissRequest = { showDatePicker = false },
            confirmButton = {
                TextButton(
                    onClick = {
                        state.selectedDateMillis?.let { millis ->
                            val date = Instant.ofEpochMilli(millis).atZone(ZoneOffset.UTC).toLocalDate()
                            onChange(LocalDateTime.of(date, time.toLocalTime()))
                        }
                        showDatePicker = false
                    },
                    modifier = Modifier.testTag("blast-schedule-date-confirm"),
                ) {
                    Text(stringResource(R.string.common_ok))
                }
            },
            dismissButton = {
                TextButton(onClick = { showDatePicker = false }) {
                    Text(stringResource(R.string.common_cancel))
                }
            },
        ) {
            DatePicker(state = state, modifier = Modifier.testTag("blast-schedule-date-picker"))
        }
    }

    if (showTimePicker) {
        val state = rememberTimePickerState(initialHour = time.hour, initialMinute = time.minute)
        AlertDialog(
            onDismissRequest = { showTimePicker = false },
            text = { TimePicker(state = state, modifier = Modifier.testTag("blast-schedule-time-picker")) },
            confirmButton = {
                TextButton(
                    onClick = {
                        onChange(LocalDateTime.of(time.toLocalDate(), LocalTime.of(state.hour, state.minute)))
                        showTimePicker = false
                    },
                    modifier = Modifier.testTag("blast-schedule-time-confirm"),
                ) {
                    Text(stringResource(R.string.common_ok))
                }
            },
            dismissButton = {
                TextButton(onClick = { showTimePicker = false }) {
                    Text(stringResource(R.string.common_cancel))
                }
            },
        )
    }
}
