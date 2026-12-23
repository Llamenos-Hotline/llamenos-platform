package org.llamenos.hotline.ui.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.DeviceAccessMonitor
import org.llamenos.hotline.crypto.CryptoService
import javax.inject.Inject

/**
 * Whether the server has stopped accepting this device (#3945). Revoking a device,
 * or deactivating or removing its account, makes the server refuse every request
 * the device signs. Without this the app kept retrying and showed "device not
 * registered" on every screen, with no way back to sign in.
 *
 * [DeviceAccessMonitor] reports a 401 to a key the server had accepted before.
 * One such 401 can be a replayed token, so it is confirmed with a fresh signed
 * `GET /api/auth/me`. Only a 401 there ends access. Anything else (a 2xx, a 5xx,
 * no network) leaves it alone, because it says nothing against the device.
 *
 * The verdict names the signing key it was reached for, and holds only while that
 * key is the one this app signs with. This ViewModel outlives a logout, so a new
 * identity must never inherit the old key's refusal.
 *
 * The relay is left alone. The server already closed a revoked device's sockets.
 * A signed remote wipe sent before an account is removed must still be able to
 * arrive, so it must not be cut off here.
 *
 * The way back is signing in again. That destroys the identity, so it goes
 * through the [IdentityDestruction.LOGOUT] confirmation like every other way of
 * doing so (#2123). Nothing here destroys keys itself.
 */
@HiltViewModel
class DeviceAccessViewModel @Inject constructor(
    private val monitor: DeviceAccessMonitor,
    private val apiService: ApiService,
    private val cryptoService: CryptoService,
) : ViewModel() {

    /** The signing key the server refused on a confirmed check, or null. */
    private val _refusedSigner = MutableStateFlow<String?>(null)
    val refusedSigner: StateFlow<String?> = _refusedSigner.asStateFlow()

    /** One confirmation at a time: a burst of 401s from parallel requests asks once. */
    private val checking = Mutex()

    init {
        viewModelScope.launch {
            monitor.refusals.collect {
                if (!accessEnded()) confirm()
            }
        }
    }

    /** Whether the key this app signs with now is the one the server refused. */
    fun accessEnded(): Boolean {
        val refused = _refusedSigner.value ?: return false
        return refused == cryptoService.signingPubkeyHex
    }

    /** The user asked to try again: re-check, and resume if the server accepts the device. */
    fun reconnect() {
        viewModelScope.launch { confirm() }
    }

    private suspend fun confirm() {
        if (checking.isLocked) return
        checking.withLock {
            val signer = cryptoService.signingPubkeyHex ?: return
            val accepted = serverAcceptsDevice() ?: return
            // The identity changed while the check was in flight: its answer is about another key.
            if (cryptoService.signingPubkeyHex != signer) return
            _refusedSigner.value = if (accepted) null else signer
        }
    }

    /**
     * True for a 2xx, false for the server's 401, null when the answer says neither.
     *
     * A locked app cannot sign, and the interceptor answers its requests with a
     * synthetic 401 that never reached the server. So the check runs only while
     * unlocked, and a 401 counts only if the app is still unlocked when it lands.
     */
    private suspend fun serverAcceptsDevice(): Boolean? {
        if (!cryptoService.isUnlocked) return null
        return try {
            apiService.getAuthMe()
            true
        } catch (_: CancellationException) {
            // Rethrow only this coroutine's own cancellation.
            currentCoroutineContext().ensureActive()
            null
        } catch (e: ApiException) {
            if (e.code == 401 && cryptoService.isUnlocked) false else null
        } catch (_: Exception) {
            null
        }
    }
}
