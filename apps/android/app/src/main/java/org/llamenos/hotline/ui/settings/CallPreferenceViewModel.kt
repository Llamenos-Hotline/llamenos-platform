package org.llamenos.hotline.ui.settings

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.model.MeResponse
import org.llamenos.protocol.ProfileUpdateBody
import org.llamenos.protocol.SharedCallPreference
import org.llamenos.protocol.TelephonyStatusResponse
import javax.inject.Inject

/**
 * Owns the volunteer's own call routing: how they are rung (`users.call_preference`) and the
 * number the organisation holds for them, both read from and written to the server.
 *
 * The Profile section used to keep these in the local keystore only, so a volunteer enrolled by
 * invite saw empty fields while the server dialled the number an admin had typed, and nothing
 * they entered ever reached it (#2193). Nothing here is cached locally: a stale local copy of
 * "what you are rung on" is exactly the failure this view model replaces.
 */
@HiltViewModel
class CallPreferenceViewModel @Inject constructor(
    private val apiService: ApiService,
) : ViewModel() {

    private val _state = MutableStateFlow(CallPreferenceState())
    val state: StateFlow<CallPreferenceState> = _state.asStateFlow()

    init {
        load()
    }

    fun onEvent(event: CallPreferenceEvent) {
        when (event) {
            is CallPreferenceEvent.SelectPreference -> save(
                ProfileUpdateBody(callPreference = event.preference),
            ) { it.copy(callPreference = event.preference) }

            is CallPreferenceEvent.SaveProfile -> {
                val phone = event.phone.trim()
                save(ProfileUpdateBody(name = event.name.trim(), phone = phone)) {
                    it.copy(name = event.name.trim(), phone = phone)
                }
            }

            CallPreferenceEvent.ClearPhone -> save(ProfileUpdateBody(phone = "")) { it.copy(phone = "") }
            CallPreferenceEvent.Retry -> load()
        }
    }

    fun load() {
        _state.update { it.copy(loading = true, loadFailed = false) }
        viewModelScope.launch {
            try {
                val me = apiService.request<MeResponse>("GET", "/api/auth/me")
                // In-app availability is a separate answer; failing to get it must not hide the
                // number or the current choice. Unknown is treated as unavailable: the in-app
                // options stay disabled rather than offering a call the app cannot take.
                val inApp = try {
                    apiService.request<TelephonyStatusResponse>("GET", "/api/telephony/sip-status").available
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    false
                }
                _state.update {
                    it.copy(
                        loading = false,
                        loadFailed = false,
                        name = me.name,
                        phone = me.phone,
                        callPreference = me.callPreference,
                        inAppAvailable = inApp,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _state.update { it.copy(loading = false, loadFailed = true) }
            }
        }
    }

    /** PATCH the profile; the local state moves only once the server has accepted the change. */
    private fun save(body: ProfileUpdateBody, apply: (CallPreferenceState) -> CallPreferenceState) {
        if (_state.value.saving) return
        _state.update { it.copy(saving = true, saveFailed = false) }
        viewModelScope.launch {
            try {
                apiService.requestNoContent("PATCH", "/api/auth/me/profile", body)
                _state.update { apply(it).copy(saving = false) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _state.update { it.copy(saving = false, saveFailed = true) }
            }
        }
    }
}
