package org.llamenos.hotline.ui.hubs

import org.llamenos.hotline.service.DeviceRegistrationManager
import org.llamenos.hotline.ui.components.MemberFingerprint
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.llamenos.hotline.R
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.AdminJobRunner
import org.llamenos.protocol.MyPendingHubsResponse
import org.llamenos.protocol.PendingHub
import javax.inject.Inject

/**
 * The hubs this user waits to be signed into (#3133), and the admin-client job
 * runner over every hub they belong to — both re-checked whenever the main screen
 * is shown and every [RECHECK_MS] after that.
 *
 * Nothing tells a client that an admin signed it in: it finds out by looking again,
 * and only then can it create its own user group (#2961, wire §5.6). So the timer
 * belongs to this ViewModel, not to a composable. It keeps running while the user is
 * on a note or in call history, a chain write it started is not cancelled by
 * navigation, and it ends when locking clears the main screen's ViewModels.
 */
@HiltViewModel
class PendingAccessViewModel @Inject constructor(
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
    private val adminJobs: AdminJobRunner,
    private val deviceIdentity: DeviceRegistrationManager,
) : ViewModel() {
    private val _pending = MutableStateFlow<List<PendingHub>>(emptyList())
    val pending: StateFlow<List<PendingHub>> = _pending.asStateFlow()

    /**
     * This user's own key fingerprint (#3971), for the member to read to an admin approving
     * them or changing their roles — shown here while pending, and always in Settings. From the
     * identity key of the user sigchain this device verified
     * ([DeviceRegistrationManager.verifiedUserPubkey]), never the server's answer about who
     * this user is. Null until this device has verified its user's chain.
     */
    private val _ownFingerprint = MutableStateFlow<String?>(null)
    val ownFingerprint: StateFlow<String?> = _ownFingerprint.asStateFlow()

    /** Conflated: a screen shown during a pass asks for one more, never a queue of them. */
    private val shown = Channel<Unit>(Channel.CONFLATED)

    init {
        viewModelScope.launch {
            shown.receive()
            while (true) {
                refresh()
                // The next pass: after the interval, or at once when the main screen returns.
                withTimeoutOrNull(RECHECK_MS) { shown.receive() }
            }
        }
    }

    /** The main screen is showing: look again now. */
    fun onMainScreenShown() {
        shown.trySend(Unit)
    }

    private suspend fun refresh() {
        runCatching { apiService.request<MyPendingHubsResponse>("GET", "/api/hubs/pending") }
            .onSuccess { _pending.value = it.pending }
        if (_ownFingerprint.value == null) {
            deviceIdentity.verifiedUserPubkey()?.let { own ->
                _ownFingerprint.value = runCatching { cryptoService.memberKeyFingerprint(own) }.getOrNull()
            }
        }
        val signer = cryptoService.signingPubkeyHex ?: return
        val hubIds = runCatching { apiService.getHubs().hubs.map { it.id } }.getOrNull() ?: return
        adminJobs.run(hubIds, signer)
    }
}

/**
 * The pending member's view (#3133): "waiting for an admin to confirm your
 * access" for each hub no admin device has signed this user into yet — the
 * waiting state, not a stripped UI. Drawing it asks for nothing: the main screen calls
 * [PendingAccessViewModel.onMainScreenShown] once. The banner is drawn in different places
 * on different tabs, and a tab switch is not the main screen being shown again (#4025).
 */
@Composable
fun PendingAccessBanner(viewModel: PendingAccessViewModel) {
    val pending by viewModel.pending.collectAsState()
    val ownFingerprint by viewModel.ownFingerprint.collectAsState()
    for (hub in pending) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.surfaceVariant)
                .padding(horizontal = 16.dp, vertical = 8.dp)
                .testTag("pending-access-hub"),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = stringResource(R.string.hub_chain_pending_title),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.titleSmall,
            )
            Text(
                text = stringResource(R.string.hub_chain_pending_body, hub.hubName),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
            ownFingerprint?.let { MemberFingerprint(it, hint = stringResource(R.string.hub_chain_fingerprint_own)) }
        }
    }
}

internal const val RECHECK_MS = 30_000L
