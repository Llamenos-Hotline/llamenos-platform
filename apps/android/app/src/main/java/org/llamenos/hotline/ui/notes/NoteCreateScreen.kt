package org.llamenos.hotline.ui.notes

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Save
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenu
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ExposedDropdownMenuAnchorType
import org.llamenos.hotline.ui.components.PrivateOutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.telephony.CallRef
import org.llamenos.hotline.model.CustomFieldDef
import org.llamenos.hotline.model.CustomFieldDefinitionType
import org.llamenos.hotline.service.TranscriptionService
import org.llamenos.hotline.ui.components.LoadingOverlay
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * Note creation screen with text input and dynamic custom fields.
 *
 * Custom fields are defined by admins and fetched from the settings API.
 * The screen renders appropriate input widgets based on each field's type:
 * text, number, select (dropdown), checkbox (switch), textarea.
 *
 * On save, the note payload is encrypted client-side with per-note forward
 * secrecy before being sent to the API.
 *
 * A note is about a call or a conversation — the server refuses a note about nothing — so
 * unless the note is about a conversation, the editor offers the calls the volunteer may
 * file it against and keeps Save disabled until one is chosen and there is text.
 *
 * @param viewModel Shared NotesViewModel handling encryption and API calls
 * @param choicesViewModel The calls the picker offers
 * @param conversationId The conversation the note is about, if any
 * @param callId The call the note is about, if any; preselected in the picker
 * @param hubId The hub [callId] belongs to; null means the active hub
 * @param onNavigateBack Callback after successful save or user cancellation
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NoteCreateScreen(
    viewModel: NotesViewModel,
    onNavigateBack: () -> Unit,
    conversationId: String? = null,
    callId: String? = null,
    hubId: String? = null,
    transcriptionService: TranscriptionService? = null,
    modifier: Modifier = Modifier,
    choicesViewModel: NoteCallChoicesViewModel = hiltViewModel(),
) {
    val uiState by viewModel.uiState.collectAsState()
    val choicesState by choicesViewModel.uiState.collectAsState()
    var selectedCallId by remember(callId) { mutableStateOf(callId) }
    // The call the note is filed against: a choice the volunteer may file against, never a
    // bare id, so the note always goes to that call's own hub.
    val selectedCall = choicesState.choices.firstOrNull { it.id == selectedCallId }
    val needsCall = conversationId == null
    LaunchedEffect(callId, hubId, needsCall) {
        if (needsCall) {
            choicesViewModel.load(callId?.let { CallRef(it, hubId.orEmpty()) })
        }
    }
    LaunchedEffect(Unit) { viewModel.loadCustomFields() }
    var noteText by remember { mutableStateOf("") }
    val fieldValues = remember { mutableStateMapOf<String, String>() }
    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var attachedTranscript by remember { mutableStateOf<String?>(null) }

    // Navigate back on successful save
    LaunchedEffect(uiState.saveSuccess) {
        if (uiState.saveSuccess) {
            viewModel.clearSaveSuccess()
            onNavigateBack()
        }
    }

    // Show error in snackbar
    LaunchedEffect(uiState.saveError) {
        uiState.saveError?.let { error ->
            scope.launch {
                snackbarHostState.showSnackbar(error)
                viewModel.clearSaveError()
            }
        }
    }

    Box(modifier = modifier) {
        Scaffold(
            topBar = {
                TopAppBar(
                    title = {
                        Text(
                            text = stringResource(R.string.notes_create),
                            modifier = Modifier.testTag("note-create-title"),
                        )
                    },
                    navigationIcon = {
                        IconButton(
                            onClick = onNavigateBack,
                            modifier = Modifier.testTag("note-create-back"),
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                                contentDescription = stringResource(R.string.nav_notes),
                            )
                        }
                    },
                    actions = {
                        IconButton(
                            onClick = {
                                if (noteText.isNotBlank() && (conversationId != null || selectedCall != null)) {
                                    viewModel.createNote(
                                        noteText.trim(),
                                        fieldValues.toMap(),
                                        conversationId,
                                        selectedCall?.id,
                                        attachedTranscript,
                                        selectedCall?.hubId,
                                    )
                                }
                            },
                            enabled = noteText.isNotBlank() && !uiState.isSaving && (conversationId != null || selectedCall != null),
                            modifier = Modifier.testTag("note-save-button"),
                        ) {
                            Icon(
                                imageVector = Icons.Filled.Save,
                                contentDescription = stringResource(R.string.notes_save),
                            )
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.surface,
                    ),
                )
            },
            snackbarHost = { SnackbarHost(snackbarHostState) },
        ) { paddingValues ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(paddingValues)
                    .verticalScroll(rememberScrollState())
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // Main note text input
                PrivateOutlinedTextField(
                    value = noteText,
                    onValueChange = { noteText = it },
                    label = { Text(stringResource(R.string.notes_text_hint)) },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(200.dp)
                        .testTag("note-text-input"),
                    maxLines = 10,
                    singleLine = false,
                )

                if (needsCall) {
                    CallPicker(
                        state = choicesState,
                        selectedCallId = selectedCall?.id,
                        onSelect = { selectedCallId = it },
                    )
                }

                // Transcript attachment section
                if (transcriptionService != null) {
                    val finalTranscript by transcriptionService.finalTranscript.collectAsState()
                    val liveTranscript by transcriptionService.liveTranscript.collectAsState()
                    val availableTranscript = finalTranscript.ifEmpty { liveTranscript }

                    if (availableTranscript.isNotEmpty()) {
                        if (attachedTranscript != null) {
                            // Show attached transcript
                            Surface(
                                shape = RoundedCornerShape(8.dp),
                                tonalElevation = 1.dp,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("attached-transcript"),
                            ) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Filled.GraphicEq,
                                                contentDescription = null,
                                                tint = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(20.dp),
                                            )
                                            Text(
                                                text = stringResource(R.string.transcription_transcript_label),
                                                style = MaterialTheme.typography.titleSmall,
                                            )
                                        }
                                        IconButton(
                                            onClick = { attachedTranscript = null },
                                            modifier = Modifier
                                                .size(24.dp)
                                                .testTag("remove-transcript"),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Filled.Close,
                                                contentDescription = stringResource(R.string.a11y_remove_item),
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }
                                    }
                                    Text(
                                        text = attachedTranscript ?: "",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 5,
                                        modifier = Modifier.padding(top = 4.dp),
                                    )
                                }
                            }
                        } else {
                            // Attach transcript button
                            OutlinedButton(
                                onClick = { attachedTranscript = availableTranscript },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("attach-transcript"),
                            ) {
                                Icon(
                                    imageVector = Icons.Filled.GraphicEq,
                                    contentDescription = null,
                                    modifier = Modifier
                                        .size(18.dp)
                                        .padding(end = 4.dp),
                                )
                                Text(stringResource(R.string.transcription_attach_to_note))
                            }
                        }
                    }
                }

                // Dynamic custom fields
                uiState.customFields.forEach { field ->
                    if (field.editableByUsers) {
                        CustomFieldInput(
                            definition = field,
                            value = fieldValues[field.name] ?: "",
                            onValueChange = { fieldValues[field.name] = it },
                        )
                    }
                }
            }
        }

        // Loading overlay during save
        LoadingOverlay(
            isLoading = uiState.isSaving,
            message = stringResource(R.string.notes_saving),
        )
    }
}

/**
 * The calls a note can be filed against. A call is named by its state and time, never by
 * the caller's number.
 */
@Composable
private fun CallPicker(
    state: NoteCallChoicesUiState,
    selectedCallId: String?,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .testTag("note-call-picker"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = stringResource(R.string.note_create_call_id_label),
            style = MaterialTheme.typography.titleSmall,
        )
        state.choices.forEach { choice ->
            val selected = choice.id == selectedCallId
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .selectable(selected = selected, role = Role.RadioButton, onClick = { onSelect(choice.id) })
                    .padding(vertical = 4.dp)
                    .testTag("note-call-choice-${choice.id}"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                RadioButton(selected = selected, onClick = null)
                Text(
                    text = callChoiceLabel(choice),
                    style = MaterialTheme.typography.bodyLarge,
                )
            }
        }
        if (state.isLoading) {
            CircularProgressIndicator(
                modifier = Modifier
                    .size(20.dp)
                    .testTag("note-call-choices-loading"),
                strokeWidth = 2.dp,
            )
        } else if (state.choices.isEmpty()) {
            Text(
                text = stringResource(R.string.note_create_call_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.testTag("note-call-choices-empty"),
            )
        }
        if (state.loadFailed) {
            Text(
                text = stringResource(R.string.note_create_call_load_failed),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.testTag("note-call-choices-error"),
            )
        }
    }
}

private val callTimeFormat: DateTimeFormatter =
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)

/** "Call Ended · Dec 5, 2026, 10:14 AM": the call's state and time, never its caller. */
@Composable
private fun callChoiceLabel(choice: NoteCallChoice): String {
    val state = stringResource(
        when (choice.phase) {
            NoteCallPhase.Ringing -> R.string.calls_incoming
            NoteCallPhase.InProgress -> R.string.calls_active
            NoteCallPhase.Ended -> R.string.calls_ended
            NoteCallPhase.Answered -> R.string.call_status_answered
            NoteCallPhase.Missed -> R.string.call_status_missed
            NoteCallPhase.Unspecified -> R.string.note_detail_call
        },
    )
    val time = choice.startedAt?.let { callTimeFormat.withZone(ZoneId.systemDefault()).format(it) }
    return if (time == null) state else "$state · $time"
}

/**
 * Renders the appropriate input widget for a custom field definition.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CustomFieldInput(
    definition: CustomFieldDef,
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    when (definition.type) {
        CustomFieldDefinitionType.Text -> {
            PrivateOutlinedTextField(
                value = value,
                onValueChange = onValueChange,
                label = { Text(definition.label) },
                singleLine = true,
                isError = definition.required && value.isBlank(),
                modifier = modifier
                    .fillMaxWidth()
                    .testTag("field-${definition.name}"),
            )
        }

        CustomFieldDefinitionType.Number -> {
            PrivateOutlinedTextField(
                value = value,
                onValueChange = { newValue ->
                    // Only allow numeric input
                    if (newValue.isEmpty() || newValue.all { it.isDigit() || it == '-' || it == '.' }) {
                        onValueChange(newValue)
                    }
                },
                label = { Text(definition.label) },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                isError = definition.required && value.isBlank(),
                modifier = modifier
                    .fillMaxWidth()
                    .testTag("field-${definition.name}"),
            )
        }

        CustomFieldDefinitionType.Select -> {
            var expanded by remember { mutableStateOf(false) }

            ExposedDropdownMenuBox(
                expanded = expanded,
                onExpandedChange = { expanded = it },
                modifier = modifier
                    .fillMaxWidth()
                    .testTag("field-${definition.name}"),
            ) {
                PrivateOutlinedTextField(
                    value = value,
                    onValueChange = {},
                    readOnly = true,
                    label = { Text(definition.label) },
                    trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expanded) },
                    isError = definition.required && value.isBlank(),
                    modifier = Modifier
                        .menuAnchor(ExposedDropdownMenuAnchorType.PrimaryNotEditable)
                        .fillMaxWidth(),
                )
                ExposedDropdownMenu(
                    expanded = expanded,
                    onDismissRequest = { expanded = false },
                ) {
                    definition.options?.forEach { option ->
                        DropdownMenuItem(
                            text = { Text(option) },
                            onClick = {
                                onValueChange(option)
                                expanded = false
                            },
                            modifier = Modifier.testTag("field-option-${definition.name}-$option"),
                        )
                    }
                }
            }
        }

        CustomFieldDefinitionType.Checkbox -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .testTag("field-${definition.name}"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = definition.label,
                    style = MaterialTheme.typography.bodyLarge,
                )
                Switch(
                    checked = value.toBooleanStrictOrNull() ?: false,
                    onCheckedChange = { onValueChange(it.toString()) },
                    modifier = Modifier.testTag("field-switch-${definition.name}"),
                )
            }
        }

        CustomFieldDefinitionType.Textarea -> {
            PrivateOutlinedTextField(
                value = value,
                onValueChange = onValueChange,
                label = { Text(definition.label) },
                modifier = modifier
                    .fillMaxWidth()
                    .height(120.dp)
                    .testTag("field-${definition.name}"),
                maxLines = 5,
                singleLine = false,
                isError = definition.required && value.isBlank(),
            )
        }

        else -> {
            // Fallback for unknown field types — render as plain text input
            PrivateOutlinedTextField(
                value = value,
                onValueChange = onValueChange,
                label = { Text(definition.label) },
                singleLine = true,
                modifier = modifier
                    .fillMaxWidth()
                    .testTag("field-${definition.name}"),
            )
        }
    }
}
