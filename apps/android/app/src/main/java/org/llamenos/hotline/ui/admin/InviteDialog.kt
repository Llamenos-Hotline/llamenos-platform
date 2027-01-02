package org.llamenos.hotline.ui.admin

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import org.llamenos.hotline.ui.components.PrivateOutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import org.llamenos.hotline.ui.components.fabListContentPadding
import org.llamenos.hotline.ui.components.rememberSensitiveCopy
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.model.Invite
import org.llamenos.hotline.model.claimedBy
import org.llamenos.hotline.model.id
import org.llamenos.hotline.model.role
import org.llamenos.hotline.util.DateFormatUtils

/**
 * Invites management tab in the admin panel.
 *
 * Displays all invite codes with their status (unclaimed/claimed/expired).
 * A FAB allows creating new invite codes, which are shown in a dialog
 * for sharing.
 */
@Composable
fun InvitesTab(
    viewModel: AdminViewModel,
    modifier: Modifier = Modifier,
) {
    val uiState by viewModel.uiState.collectAsState()
    val sensitiveCopy = rememberSensitiveCopy()
    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val inviteLinkCopiedMsg = stringResource(R.string.setup_invite_copied)
    val context = LocalContext.current

    // Create invite dialog
    if (uiState.showCreateInviteDialog) {
        CreateInviteDialog(
            createdCode = uiState.createdInviteCode,
            createdLink = uiState.createdInviteLink,
            onShare = { link -> shareText(context, link) },
            onDismiss = { viewModel.dismissCreateInviteDialog() },
            onCreateVolunteer = { name, phone ->
                viewModel.createInvite(name, phone, listOf("role-volunteer"))
            },
            onCreateAdmin = { name, phone ->
                viewModel.createInvite(name, phone, listOf("role-hub-admin"))
            },
            onCopyCode = { code ->
                val announcement = sensitiveCopy.copy(code, inviteLinkCopiedMsg)
                scope.launch {
                    snackbarHostState.showSnackbar(announcement)
                }
            },
        )
    }

    Scaffold(
        floatingActionButton = {
            FloatingActionButton(
                onClick = { viewModel.showCreateInviteDialog() },
                modifier = Modifier.testTag("create-invite-fab"),
            ) {
                Icon(
                    imageVector = Icons.Filled.Add,
                    contentDescription = stringResource(R.string.invite_create),
                )
            }
        },
        snackbarHost = { SnackbarHost(snackbarHostState) },
        modifier = modifier,
    ) { paddingValues ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(paddingValues),
        ) {
            // Members the admin job will not sign in on its own (#3142).
            PendingMembersSection()
            when {
                uiState.isLoadingInvites -> {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .testTag("invites-loading"),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator()
                    }
                }

                uiState.invites.isEmpty() && !uiState.isLoadingInvites -> {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(32.dp)
                            .testTag("invites-empty"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Icon(
                                imageVector = Icons.Filled.Link,
                                contentDescription = null,
                                modifier = Modifier.size(48.dp),
                                tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f),
                            )
                            Spacer(Modifier.height(12.dp))
                            Text(
                                text = stringResource(R.string.invites_empty),
                                style = MaterialTheme.typography.bodyLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                else -> {
                    LazyColumn(
                        contentPadding = fabListContentPadding(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier
                            .fillMaxSize()
                            .testTag("invites-list"),
                    ) {
                        items(
                            items = uiState.invites,
                            key = { it.id },
                        ) { invite ->
                            InviteCard(
                                invite = invite,
                                link = uiState.inviteLinks[invite.code],
                                onShare = { link -> shareText(context, link) },
                                onCopyCode = { code ->
                                    val announcement = sensitiveCopy.copy(code, inviteLinkCopiedMsg)
                                    scope.launch {
                                        snackbarHostState.showSnackbar(announcement)
                                    }
                                },
                                onRevoke = { viewModel.revokeInvite(invite.code) },
                            )
                        }
                    }
                }
            }

            // Error
            if (uiState.invitesError != null) {
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp)
                        .testTag("invites-error"),
                    colors = CardDefaults.cardColors(
                        containerColor = MaterialTheme.colorScheme.errorContainer,
                    ),
                ) {
                    Text(
                        text = uiState.invitesError ?: "",
                        modifier = Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onErrorContainer,
                    )
                }
            }
        }
    }
}

/**
 * Card displaying a single invite code with its status and copy action.
 */
@Composable
private fun InviteCard(
    invite: Invite,
    link: String?,
    onShare: (String) -> Unit,
    onCopyCode: (String) -> Unit,
    onRevoke: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val isClaimed = invite.claimedBy != null
    val isExpired = try {
        val expiresAt = invite.expiresAt.replace("Z", "").replace("T", " ")
        val now = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US).apply {
            timeZone = java.util.TimeZone.getTimeZone("UTC")
        }
        val expiryTime = now.parse(expiresAt)
        expiryTime != null && expiryTime.before(java.util.Date())
    } catch (_: Exception) {
        false
    }

    Card(
        modifier = modifier
            .fillMaxWidth()
            .testTag("invite-card-${invite.id}"),
        colors = CardDefaults.cardColors(
            containerColor = if (isClaimed) {
                MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f)
            } else {
                MaterialTheme.colorScheme.surfaceVariant
            },
        ),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(
                modifier = Modifier.weight(1f),
            ) {
                // Invitee name — the pending list is meaningless without it
                Text(
                    text = invite.name,
                    style = MaterialTheme.typography.titleSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("invite-name-${invite.id}"),
                )

                Spacer(Modifier.height(2.dp))

                // Invite code
                Text(
                    text = invite.code,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontFamily = FontFamily.Monospace,
                    ),
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("invite-code-${invite.id}"),
                )

                Spacer(Modifier.height(4.dp))

                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    // Role badge
                    AssistChip(
                        onClick = {},
                        label = {
                            Text(
                                text = invite.role.replaceFirstChar { it.uppercase() },
                                style = MaterialTheme.typography.labelSmall,
                            )
                        },
                        modifier = Modifier
                            .height(24.dp)
                            .testTag("invite-role-${invite.id}"),
                    )

                    // Status
                    Text(
                        text = when {
                            isClaimed -> stringResource(R.string.invite_status_claimed)
                            isExpired -> stringResource(R.string.invite_status_expired)
                            else -> stringResource(R.string.invite_status_active)
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = when {
                            isClaimed -> MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f)
                            isExpired -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.primary
                        },
                        modifier = Modifier.testTag("invite-status-${invite.id}"),
                    )
                }

                Spacer(Modifier.height(2.dp))
                Text(
                    text = DateFormatUtils.formatDate(invite.createdAt),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
                )
            }

            // Copy + revoke actions (only for unclaimed invites)
            if (!isClaimed) {
                // Without a verified head there is no link, and the bare code is not offered
                // in its place: it would have the invitee trust whatever chain it is served.
                if (link != null) {
                    IconButton(
                        onClick = { onShare(link) },
                        modifier = Modifier.testTag("share-invite-${invite.id}"),
                    ) {
                        Icon(
                            imageVector = Icons.Filled.Share,
                            contentDescription = stringResource(R.string.admin_invite_share),
                            modifier = Modifier.size(20.dp),
                        )
                    }
                    IconButton(
                        onClick = { onCopyCode(link) },
                        modifier = Modifier.testTag("copy-invite-${invite.id}"),
                    ) {
                        Icon(
                            imageVector = Icons.Filled.ContentCopy,
                            contentDescription = stringResource(R.string.admin_invite_copy_link),
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
                IconButton(
                    onClick = onRevoke,
                    modifier = Modifier.testTag("revoke-invite-${invite.id}"),
                ) {
                    Icon(
                        imageVector = Icons.Filled.Delete,
                        contentDescription = stringResource(R.string.users_revoke_invite),
                        tint = MaterialTheme.colorScheme.error,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        }
    }
}

/**
 * Dialog for creating a new invite code.
 *
 * Shows role selection buttons, then the generated code with a copy button.
 */
@Composable
private fun CreateInviteDialog(
    createdCode: String?,
    createdLink: String?,
    onShare: (String) -> Unit,
    onDismiss: () -> Unit,
    onCreateVolunteer: (name: String, phone: String) -> Unit,
    onCreateAdmin: (name: String, phone: String) -> Unit,
    onCopyCode: (String) -> Unit,
) {
    var inviteName by remember { mutableStateOf("") }
    var invitePhone by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.invite_create)) },
        text = {
            Column {
                if (createdCode != null) {
                    // Show the created invite code
                    Text(
                        text = stringResource(R.string.invite_code),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(8.dp))
                    Card(
                        colors = CardDefaults.cardColors(
                            containerColor = MaterialTheme.colorScheme.primaryContainer,
                        ),
                        modifier = Modifier.testTag("created-invite-code"),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = createdCode,
                                style = MaterialTheme.typography.bodyLarge.copy(
                                    fontFamily = FontFamily.Monospace,
                                ),
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.weight(1f),
                            )
                            if (createdLink != null) {
                                IconButton(
                                    onClick = { onShare(createdLink) },
                                    modifier = Modifier.testTag("share-created-invite"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Filled.Share,
                                        contentDescription = stringResource(R.string.admin_invite_share),
                                        modifier = Modifier.size(20.dp),
                                    )
                                }
                                IconButton(
                                    onClick = { onCopyCode(createdLink) },
                                    modifier = Modifier.testTag("copy-created-invite"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Filled.ContentCopy,
                                        contentDescription = stringResource(R.string.admin_invite_copy_link),
                                        modifier = Modifier.size(20.dp),
                                    )
                                }
                            }
                        }
                    }
                } else {
                    PrivateOutlinedTextField(
                        value = inviteName,
                        onValueChange = { inviteName = it },
                        label = { Text(stringResource(R.string.invite_name_label)) },
                        singleLine = true,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("invite-name-input"),
                    )
                    Spacer(Modifier.height(8.dp))
                    PrivateOutlinedTextField(
                        value = invitePhone,
                        onValueChange = { invitePhone = it },
                        label = { Text(stringResource(R.string.invite_phone_label)) },
                        singleLine = true,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("invite-phone-input"),
                    )
                    Spacer(Modifier.height(16.dp))
                    Text(
                        text = stringResource(R.string.invite_select_role),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Spacer(Modifier.height(16.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TextButton(
                            onClick = { onCreateVolunteer(inviteName.trim(), invitePhone.trim()) },
                            enabled = inviteName.isNotBlank(),
                            modifier = Modifier
                                .weight(1f)
                                .testTag("create-volunteer-invite"),
                        ) {
                            Text(stringResource(R.string.role_volunteer))
                        }
                        TextButton(
                            onClick = { onCreateAdmin(inviteName.trim(), invitePhone.trim()) },
                            enabled = inviteName.isNotBlank(),
                            modifier = Modifier
                                .weight(1f)
                                .testTag("create-admin-invite"),
                        ) {
                            Text(stringResource(R.string.role_admin))
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.testTag("close-invite-dialog"),
            ) {
                Text(if (createdCode != null) stringResource(R.string.action_done) else stringResource(android.R.string.cancel))
            }
        },
        modifier = Modifier.testTag("create-invite-dialog"),
    )
}

/** The system share sheet, for an invite link (#4312). */
private fun shareText(context: Context, text: String) {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
    context.startActivity(Intent.createChooser(send, null))
}
