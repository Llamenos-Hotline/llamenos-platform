package org.llamenos.hotline.ui.dashboard

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import org.llamenos.hotline.R

/**
 * Shown after a caller was banned and hung up WITHOUT the reason the volunteer typed, because it
 * could not be sealed to the hub's admins (#3697). It says so, keeps what they wrote where they
 * can read and copy it, and says the reason can be added to the ban later. Nothing about the
 * caller is shown.
 *
 * @param reason The text the volunteer typed, exactly as they typed it
 * @param onDismiss Drops the notice and the held text
 */
@Composable
fun BanReasonUnsavedCard(
    reason: String,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Card(
        modifier = modifier
            .fillMaxWidth()
            .testTag("ban-reason-unsaved-card"),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            horizontalAlignment = Alignment.Start,
        ) {
            Text(
                text = stringResource(R.string.call_actions_ban_reason_not_saved),
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.testTag("ban-reason-unsaved-notice"),
            )
            SelectionContainer {
                Text(
                    text = reason,
                    style = MaterialTheme.typography.bodyLarge,
                    modifier = Modifier.testTag("ban-reason-unsaved-text"),
                )
            }
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.testTag("ban-reason-unsaved-dismiss"),
            ) {
                Text(stringResource(R.string.dismiss))
            }
        }
    }
}
