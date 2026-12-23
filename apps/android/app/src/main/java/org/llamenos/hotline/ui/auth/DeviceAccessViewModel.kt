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
import org.llamenos.hotline.api.WebSocketService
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
 * Once access has ended the relay is closed, so it stops reconnecting with a key
 * the server refuses. The user is then asked to sign in again. That step destroys
 * the identity, so it goes through the [IdentityDestruction.LOGOUT] confirmation
 * like every other way of doing so (#2123); nothing here destroys keys itself.
 */
@HiltViewModel
class DeviceAccessViewModel @Inject constructor(
    private val monitor: DeviceAccessMonitor,
    private val apiService: ApiService,
    private val webSocketService: WebSocketService,
    private val cryptoService: CryptoService,
) : ViewModel() {

    private val _accessEnded = MutableStateFlow(false)
    val accessEnded: StateFlow<Boolean> = _accessEnded.asStateFlow()

    /** One confirmation at a time: a burst of 401s from parallel requests asks once. */
    private val checking = Mutex()

    init {
        viewModelScope.launch {
            monitor.refusals.collect {
                if (!_accessEnded.value) confirm()
            }
        }
    }

    /** The user asked to try again: re-check, and resume if the server accepts the device. */
    fun reconnect() {
        viewModelScope.launch { confirm() }
    }

    private suspend fun confirm() {
        if (checking.isLocked) return
        checking.withLock {
            when (serverAcceptsDevice()) {
                false -> {
                    _accessEnded.value = true
                    webSocketService.disconnect()
                }
                true -> if (_accessEnded.value) {
                    _accessEnded.value = false
                    webSocketService.connect()
                }
                null -> Unit
            }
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
