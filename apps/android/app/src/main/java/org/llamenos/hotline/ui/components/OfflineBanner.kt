package org.llamenos.hotline.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import org.llamenos.hotline.R
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.service.QueuedOperation
import org.llamenos.hotline.service.QueuedOperationType
import org.llamenos.hotline.service.Refusal

/**
 * Animated banner that appears at the top of the screen when the device is offline,
 * there are queued operations waiting to sync, or the server refused one.
 *
 * Shows:
 * - "No internet connection" when offline
 * - "X operations waiting to sync" when the offline queue has pending items
 * - A spinning indicator during active replay
 * - Each refused operation, why, and a button that discards it — it stays until then (#3661)
 * - That the saved queue cannot be read, and a button that discards it: until then nothing is saved
 *
 * Automatically observes [NetworkMonitor.isOnline], [OfflineQueue.pendingCount],
 * [OfflineQueue.refused] and [OfflineQueue.unreadable].
 */
@Composable
fun OfflineBanner(
    networkMonitor: NetworkMonitor,
    offlineQueue: OfflineQueue? = null,
) {
    val isOnline by networkMonitor.isOnline.collectAsState()
    val pending = offlineQueue?.pendingCount?.collectAsState()?.value ?: 0
    val replaying = offlineQueue?.isReplaying?.collectAsState()?.value ?: false
    val refused = offlineQueue?.refused?.collectAsState()?.value.orEmpty()

    val unreadable = offlineQueue?.unreadable?.collectAsState()?.value ?: false

    val showBanner = !isOnline || pending > 0 || refused.isNotEmpty() || unreadable

    AnimatedVisibility(
        visible = showBanner,
        enter = expandVertically(),
        exit = shrinkVertically(),
        modifier = Modifier.testTag("offline-banner"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.error)
                .padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (!isOnline) {
                Text(
                    text = stringResource(R.string.no_internet),
                    color = MaterialTheme.colorScheme.onError,
                    style = MaterialTheme.typography.labelMedium,
                )
            }

            if (offlineQueue != null && unreadable) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("offline-queue-unreadable"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.offline_queue_unreadable),
                        color = MaterialTheme.colorScheme.onError,
                        style = MaterialTheme.typography.labelMedium,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        onClick = { offlineQueue.discardUnreadable() },
                        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onError),
                        modifier = Modifier.testTag("offline-queue-discard"),
                    ) {
                        Text(stringResource(R.string.offline_discard_queue))
                    }
                }
            }

            if (pending > 0) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (replaying) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            color = MaterialTheme.colorScheme.onError,
                            strokeWidth = 2.dp,
                        )
                        Spacer(Modifier.width(6.dp))
                    }

                    Text(
                        text = stringResource(
                            if (pending == 1) R.string.offline_pending_sync_message_one
                            else R.string.offline_pending_sync_message,
                            pending,
                        ),
                        color = MaterialTheme.colorScheme.onError,
                        style = MaterialTheme.typography.labelMedium,
                        modifier = Modifier.testTag("offline-pending-count"),
                    )
                }
            }

            if (offlineQueue != null && refused.isNotEmpty()) {
                // Bounded, so a long list scrolls instead of pushing the screen away.
                Column(
                    modifier = Modifier
                        .heightIn(max = 200.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    refused.forEach { operation ->
                        RefusedOperation(operation, onDismiss = { offlineQueue.remove(operation.id) })
                    }
                }
            }
        }
    }
}

@Composable
private fun RefusedOperation(operation: QueuedOperation, onDismiss: () -> Unit) {
    val refusal = operation.refusal ?: return
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("offline-refused"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            operation.type.labelRes()?.let {
                Text(
                    text = stringResource(it),
                    color = MaterialTheme.colorScheme.onError,
                    style = MaterialTheme.typography.labelLarge,
                )
            }
            Text(
                text = stringResource(R.string.offline_rejected),
                color = MaterialTheme.colorScheme.onError,
                style = MaterialTheme.typography.labelMedium,
            )
            Text(
                text = refusalReason(refusal),
                color = MaterialTheme.colorScheme.onError,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.testTag("offline-refused-reason"),
            )
        }
        TextButton(
            onClick = onDismiss,
            colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onError),
            modifier = Modifier.testTag("offline-refused-dismiss"),
        ) {
            Text(stringResource(R.string.offline_dismiss_refused))
        }
    }
}

/**
 * The reason, named by the server's error code (or the status, when it sent none). The server's
 * own message is English and is never shown.
 */
@Composable
private fun refusalReason(refusal: Refusal): String =
    stringResource(R.string.offline_refused_code, refusal.code ?: "HTTP ${refusal.status}")

private fun QueuedOperationType.labelRes(): Int? = when (this) {
    QueuedOperationType.NOTE_CREATE, QueuedOperationType.NOTE_UPDATE -> R.string.cases_timeline_filter_note
    QueuedOperationType.MESSAGE_SEND -> R.string.cases_timeline_filter_message
    QueuedOperationType.SHIFT_TOGGLE -> R.string.nav_shifts
    QueuedOperationType.REPORT_CREATE, QueuedOperationType.REPORT_MESSAGE -> R.string.events_tab_reports
    QueuedOperationType.BAN_ADD, QueuedOperationType.BAN_REMOVE -> R.string.nav_ban_list
    QueuedOperationType.GENERIC_WRITE -> null
}
