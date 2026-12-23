package org.llamenos.hotline.ui.auth

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import org.llamenos.hotline.R

/**
 * Shown when the server no longer accepts this device (#3945): it was revoked, or its
 * account deactivated or removed. It covers the app because nothing behind it can
 * reach the server any more.
 *
 * Reconnect re-checks with the server, in case the refusal was not what it seemed.
 * Log out is the way back to sign-in. It destroys the identity, so it asks first,
 * through the same [IdentityDestruction.LOGOUT] confirmation Settings uses (#2123).
 */
@Composable
fun DeviceAccessEndedScreen(
    onReconnect: () -> Unit,
    onLogout: (DestructionConfirmed) -> Unit,
    modifier: Modifier = Modifier,
) {
    var confirmingLogout by remember { mutableStateOf(false) }

    Surface(modifier = modifier.fillMaxSize()) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(32.dp)
                .testTag("device-access-ended"),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Icon(
                imageVector = Icons.Default.Lock,
                contentDescription = null,
                modifier = Modifier.size(64.dp),
                tint = MaterialTheme.colorScheme.error,
            )
            Spacer(modifier = Modifier.height(24.dp))
            Text(
                text = stringResource(R.string.session_expired),
                style = MaterialTheme.typography.headlineMedium,
                textAlign = TextAlign.Center,
            )
            Spacer(modifier = Modifier.height(16.dp))
            Text(
                text = stringResource(R.string.session_expired_description),
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
            Spacer(modifier = Modifier.height(32.dp))
            Button(
                onClick = { confirmingLogout = true },
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("device-access-ended-logout"),
            ) {
                Text(stringResource(R.string.common_logout))
            }
            Spacer(modifier = Modifier.height(8.dp))
            OutlinedButton(
                onClick = onReconnect,
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("device-access-ended-reconnect"),
            ) {
                Text(stringResource(R.string.session_reconnect))
            }
        }
    }

    if (confirmingLogout) {
        DestructionConfirmed.Dialog(
            action = IdentityDestruction.LOGOUT,
            onConfirmed = {
                confirmingLogout = false
                onLogout(it)
            },
            onDismiss = { confirmingLogout = false },
        )
    }
}
