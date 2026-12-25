package org.llamenos.hotline.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.ViewModel
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.StateFlow
import org.llamenos.hotline.R
import org.llamenos.hotline.service.DeviceRegistrationManager
import javax.inject.Inject

/** Exposes where this device's identity setup stands, and its retry, to [IdentitySetupBanner]. */
@HiltViewModel
class IdentitySetupViewModel @Inject constructor(
    private val deviceRegistrationManager: DeviceRegistrationManager,
) : ViewModel() {
    val setupState: StateFlow<DeviceRegistrationManager.SetupState?> = deviceRegistrationManager.setupState

    fun retry() = deviceRegistrationManager.retryIdentity()
}

/**
 * Says so when this device's identity setup has not finished (#4083): the user's chain holds
 * a genesis but no PUK, and finishing it failed. Setup is retried on its own
 * ([DeviceRegistrationManager.ensureRegistered]); this offers a retry now. It never shows for a
 * finished chain, and the retry only runs [DeviceRegistrationManager.ensureIdentity], which
 * resumes from the server's head.
 */
@Composable
fun IdentitySetupBanner(viewModel: IdentitySetupViewModel = hiltViewModel()) {
    val state by viewModel.setupState.collectAsState()
    if (state != DeviceRegistrationManager.SetupState.UNFINISHED) return
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.errorContainer)
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag("identity-setup-alert"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = stringResource(R.string.identity_setup_unfinished_title),
            color = MaterialTheme.colorScheme.onErrorContainer,
            style = MaterialTheme.typography.titleSmall,
        )
        Text(
            text = stringResource(R.string.identity_setup_unfinished_body),
            color = MaterialTheme.colorScheme.onErrorContainer,
            style = MaterialTheme.typography.bodySmall,
        )
        TextButton(onClick = viewModel::retry, modifier = Modifier.testTag("identity-setup-retry")) {
            Text(stringResource(R.string.common_retry))
        }
    }
}
