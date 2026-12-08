package org.llamenos.hotline.ui.admin

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import org.llamenos.hotline.R
import org.llamenos.hotline.model.Member
import org.llamenos.hotline.ui.components.ErrorCard
import org.llamenos.hotline.ui.components.InfoBadge

/**
 * The fallback ring group: the volunteers called when no shift is scheduled.
 *
 * Shown once the server has answered. [pubkeys] being null with no [error] means there is
 * nothing to show — not loaded yet, or this user may not manage the group.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FallbackGroupSection(
    pubkeys: List<String>?,
    candidates: List<Member>,
    error: String?,
    isSaving: Boolean,
    onEdit: () -> Unit,
    onRetry: () -> Unit,
    onDismissError: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (error != null) {
        ErrorCard(
            error = error,
            onDismiss = onDismissError,
            onRetry = onRetry,
            testTag = "fallback-group-error",
        )
    }
    if (pubkeys == null) return

    Card(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag("fallback-group-section"),
    ) {
        Column(modifier = Modifier.padding(start = 16.dp, end = 4.dp, bottom = 12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = stringResource(R.string.shifts_fallback_group),
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.weight(1f),
                )
                IconButton(
                    onClick = onEdit,
                    // Nobody to choose from and nobody to remove: there is nothing to edit.
                    enabled = !isSaving && (candidates.isNotEmpty() || pubkeys.isNotEmpty()),
                    modifier = Modifier.testTag("edit-fallback-group"),
                ) {
                    Icon(Icons.Filled.Edit, contentDescription = stringResource(R.string.common_edit))
                }
            }
            Text(
                text = stringResource(R.string.shifts_fallback_description),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            // Bounded, so a large group never pushes the schedule off the screen.
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .padding(top = 8.dp)
                    .heightIn(max = 72.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                if (pubkeys.isEmpty()) {
                    Text(
                        text = stringResource(R.string.common_none),
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.testTag("fallback-group-empty"),
                    )
                }
                pubkeys.forEach { pubkey ->
                    InfoBadge(
                        text = memberLabel(pubkey, candidates),
                        textTag = "fallback-member-$pubkey",
                    )
                }
            }
        }
    }
}

/**
 * Choose who is in the fallback group. Someone already in it who is no longer in the member
 * list stays listed, so saving never drops them without the admin unticking them.
 */
@Composable
fun FallbackGroupDialog(
    saved: List<String>,
    candidates: List<Member>,
    onDismiss: () -> Unit,
    onSave: (List<String>) -> Unit,
) {
    val choices = remember(saved, candidates) { (candidates.map { it.pubkey } + saved).distinct() }
    var selected by remember(saved) { mutableStateOf(saved.toSet()) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.shifts_fallback_group)) },
        text = {
            LazyColumn(
                modifier = Modifier
                    .heightIn(max = 320.dp)
                    .testTag("fallback-group-choices"),
            ) {
                items(choices, key = { it }) { pubkey ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .toggleable(
                                value = pubkey in selected,
                                role = Role.Checkbox,
                                onValueChange = { on ->
                                    selected = if (on) selected + pubkey else selected - pubkey
                                },
                            )
                            .padding(vertical = 8.dp)
                            .testTag("fallback-volunteer-$pubkey"),
                    ) {
                        Checkbox(checked = pubkey in selected, onCheckedChange = null)
                        Spacer(Modifier.width(12.dp))
                        Text(memberLabel(pubkey, candidates))
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onSave(choices.filter { it in selected }) },
                modifier = Modifier.testTag("confirm-fallback-save"),
            ) {
                Text(stringResource(R.string.action_save))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, modifier = Modifier.testTag("cancel-fallback-button")) {
                Text(stringResource(android.R.string.cancel))
            }
        },
        modifier = Modifier.testTag("fallback-group-dialog"),
    )
}

/** A member's name, or enough of their key to tell them apart when no name is known. */
@Composable
private fun memberLabel(pubkey: String, candidates: List<Member>): String =
    candidates.firstOrNull { it.pubkey == pubkey }?.displayName?.takeIf { it.isNotBlank() }
        ?: (pubkey.take(8) + "..." + pubkey.takeLast(8))
