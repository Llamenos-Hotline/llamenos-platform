package org.llamenos.hotline.ui.dashboard

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import androidx.annotation.StringRes
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.api.AnalyticsRepository
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.NoActiveHubException
import org.llamenos.hotline.api.ShiftClockRepository
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.api.failureMessage
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubRepository
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.ActiveCall
import org.llamenos.hotline.model.ActiveCallsResponse
import org.llamenos.hotline.api.SessionState
import kotlinx.coroutines.CancellationException
import org.llamenos.hotline.crypto.BanReason
import org.llamenos.hotline.model.BanRequest
import org.llamenos.hotline.model.LlamenosEvent
import org.llamenos.hotline.model.MeResponse
import org.llamenos.hotline.service.PushRegistrationManager
import org.llamenos.hotline.service.AttributedHubEvent
import org.llamenos.hotline.telephony.CallRef
import org.llamenos.hotline.telephony.EndedCallHold
import org.llamenos.hotline.telephony.SipRegistrar
import org.llamenos.protocol.AvailabilityBody
import org.llamenos.protocol.BanCallResponse
import org.llamenos.protocol.MyStatusResponse
import javax.inject.Inject

data class DashboardUiState(
    val signingPubkey: String = "",
    val isOnShift: Boolean = false,
    val isOnBreak: Boolean = false,
    val shiftStartedAt: String? = null,
    val activeCallCount: Int = 0,
    val callsToday: Int = 0,
    val answerRate: Float? = null,
    val avgDurationSeconds: Int? = null,
    val currentCall: ActiveCall? = null,
    /**
     * This volunteer's own call that just ended and has not been written up: the
     * dashboard shows "Call Ended / Add Note" for it. Held in memory only
     * ([EndedCallHold]); it carries the call's own hub, never the browsed one.
     */
    val endedCall: CallRef? = null,
    val isHangingUp: Boolean = false,
    val isReportingSpam: Boolean = false,
    val isBanning: Boolean = false,
    /**
     * The reason the volunteer typed for a ban that went through WITHOUT it, because it could not
     * be sealed to the hub's admins (#3697). Held in memory so the text is not lost with the call
     * card; the dashboard shows it beside the notice until dismissed.
     */
    val unsavedBanReason: String? = null,
    val connectionState: WebSocketService.ConnectionState = WebSocketService.ConnectionState.DISCONNECTED,
    val isRefreshing: Boolean = false,
    val isClockingInOut: Boolean = false,
    val isTogglingBreak: Boolean = false,
    /** No UnifiedPush distributor installed — calls can never wake this device. */
    val pushDistributorMissing: Boolean = false,
    @StringRes val errorRes: Int? = null,
    /** Why [errorRes] happened, when the server said ("HTTP 502: ..."). */
    val errorDetail: String? = null,
) {
    /** The notice says the call has ended, so it waits while a call card is up. */
    val unsavedBanReasonNotice: String? get() = unsavedBanReason.takeIf { currentCall == null }
}

/**
 * ViewModel for the dashboard screen.
 *
 * Manages shift status display, active call count, WebSocket connection state,
 * and real-time event processing. Subscribes to the WebSocket event flow to
 * react to incoming calls, shift updates, and note creation in real time.
 */
@HiltViewModel
class DashboardViewModel @Inject constructor(
    private val cryptoService: CryptoService,
    private val webSocketService: WebSocketService,
    private val apiService: ApiService,
    private val activeHubState: ActiveHubState,
    private val analyticsRepository: AnalyticsRepository,
    private val shiftClockRepository: ShiftClockRepository,
    private val sipRegistrar: SipRegistrar,
    private val hubRepository: HubRepository,
    private val pushRegistrationManager: PushRegistrationManager,
    private val endedCallHold: EndedCallHold,
    private val sessionState: SessionState,
) : ViewModel() {

    private val _uiState = MutableStateFlow(DashboardUiState())
    val uiState: StateFlow<DashboardUiState> = _uiState.asStateFlow()

    // Reads of a hub's active calls overlap (ring, answer, refresh, reconnect) and can answer
    // out of order, and one sent before a call ended still lists it. A response older than the
    // last one applied for its hub is dropped (a newer read that fails supersedes nothing), and
    // a call known to have ended never comes back.
    private val sentCallReads = mutableMapOf<String, Int>()
    private val appliedCallReads = mutableMapOf<String, Int>()
    private val endedCallIds = mutableSetOf<String>()

    /** Calls whose "Call Ended" prompt has been raised: a late read never raises it again. */
    private val promptedCallIds = mutableSetOf<String>()

    init {
        val signingPubkey = cryptoService.signingPubkeyHex ?: ""
        _uiState.value = DashboardUiState(signingPubkey = signingPubkey)

        // Select an initial active hub if none is persisted (first hub in the list).
        // Runs before fetchServerEventKey so the event key is chosen for the hub that
        // will actually be active. This is the single call site that covers both the
        // post-login path and the session-restore (PIN unlock) path — both navigate
        // here. No-op when a hub is already selected (see HubRepository.ensureInitialHub).
        viewModelScope.launch {
            hubRepository.ensureInitialHub()
            fetchServerEventKey()
            webSocketService.connect()
        }

        // Subscribe to connection state changes
        viewModelScope.launch {
            webSocketService.connectionState.collect { state ->
                _uiState.update { it.copy(connectionState = state) }
            }
        }

        // The call card follows relay events, and an event the relay published while this
        // socket was not subscribed never arrives: during a reconnect after a drop, or the
        // re-authentication that subscribes to a hub just joined (`syncMemberHubs` — a
        // volunteer an admin's device has just signed in, #3133, can be rung at once). So
        // each time the socket is connected again, this volunteer's call is re-read on every
        // hub it now hears from, not only the one being browsed (multi-hub routing axiom).
        webSocketService.connectionState
            .filter { it == WebSocketService.ConnectionState.CONNECTED }
            .onEach { webSocketService.subscribedHubIds.forEach { hubId -> fetchActiveCall(hubId) } }
            .launchIn(viewModelScope)

        // Subscribe to typed (decrypted + parsed) events from the relay.
        // Each event carries the hub ID from the server envelope. Events from
        // EVERY member hub are handled — never gated on the active hub
        // (multi-hub routing axiom): a ring on hub B must reach the volunteer
        // while they are browsing hub A.
        viewModelScope.launch {
            webSocketService.typedEvents.collect { attributed ->
                handleEvent(attributed)
            }
        }

        // Reload hub-scoped data when the active hub changes
        activeHubState.activeHubId
            .filterNotNull()
            .onEach { refresh() }
            .launchIn(viewModelScope)

        // Also refresh when explicitly signaled (e.g., after a test simulates a call).
        // This avoids the StateFlow conflation problem where re-setting the same hub ID
        // doesn't trigger a new emission.
        activeHubState.refreshTrigger
            .onEach { refresh() }
            .launchIn(viewModelScope)

        // Clock state for the hub being viewed; other member hubs keep their own.
        combine(shiftClockRepository.clockedIn, activeHubState.activeHubId) { clockedIn, hubId ->
            hubId?.let { clockedIn[it] }
        }
            .onEach { startedAt ->
                _uiState.update { it.copy(isOnShift = startedAt != null, shiftStartedAt = startedAt) }
            }
            .launchIn(viewModelScope)

        endedCallHold.held
            .onEach { held -> _uiState.update { it.copy(endedCall = held) } }
            .launchIn(viewModelScope)

        pushRegistrationManager.distributorState
            .onEach { state ->
                _uiState.update {
                    it.copy(
                        pushDistributorMissing =
                            state == PushRegistrationManager.DistributorState.NO_DISTRIBUTOR,
                    )
                }
            }
            .launchIn(viewModelScope)
    }

    /**
     * React to typed application events by updating dashboard state.
     *
     * Call-related API reads are scoped to the hub the event arrived from
     * ([AttributedHubEvent.hubId]), not the hub being browsed.
     */
    private fun handleEvent(attributed: AttributedHubEvent<LlamenosEvent>) {
        val hubId = attributed.hubId
        when (val event = attributed.event) {
            is LlamenosEvent.CallRing -> {
                _uiState.update { it.copy(activeCallCount = it.activeCallCount + 1) }
                viewModelScope.launch { fetchActiveCall(hubId) }
            }
            is LlamenosEvent.CallEnded -> {
                endedCallIds += event.callId
                val ended = _uiState.value.currentCall?.takeIf { it.id == event.callId }
                _uiState.update {
                    it.copy(
                        activeCallCount = maxOf(0, it.activeCallCount - 1),
                        currentCall = if (it.currentCall?.id == event.callId) null else it.currentCall,
                    )
                }
                holdIfOwn(ended)
            }
            is LlamenosEvent.CallUpdate -> {
                viewModelScope.launch { fetchActiveCall(hubId) }
            }
            is LlamenosEvent.ShiftUpdate -> {
                // Schedule changes do not change this device's clock-in state.
            }
            is LlamenosEvent.NoteCreated -> {
                // Notes list will refresh via its own ViewModel
            }
            is LlamenosEvent.MessageNew -> {
                // Conversations list will refresh via its own ViewModel
            }
            is LlamenosEvent.ConversationAssigned,
            is LlamenosEvent.ConversationClosed,
            is LlamenosEvent.ConversationThreadKey -> {
                // Conversations list will refresh via its own ViewModel
            }
            is LlamenosEvent.VoicemailNew -> {
                // Voicemail notifications handled by call UI
            }
            is LlamenosEvent.PresenceSummary -> {
                // Presence updates could refresh availability indicators
            }
            is LlamenosEvent.CallAnswered -> {
                viewModelScope.launch { fetchActiveCall(hubId) }
            }
            is LlamenosEvent.PresenceDetail -> {
                // Admin-only detailed presence — dashboard could show counts
            }
            is LlamenosEvent.MessageStatus -> {
                // Message delivery status — handled by ConversationsViewModel
            }
            is LlamenosEvent.ConversationNew -> {
                // New conversation — handled by ConversationsViewModel
            }
            is LlamenosEvent.HubIncidentChanged -> {
                // Incident doorbell — handled by IncidentRepository
            }
            is LlamenosEvent.HubKeysChanged -> {
                // Hub-keys doorbell — handled by GroupKeysViewModel (re-verifies the hub's chain)
            }
            is LlamenosEvent.Unknown -> {
                // Forward compatibility — ignore unknown events
            }
        }
    }

    /**
     * Fetch the server event encryption keys from GET /api/auth/me.
     * Stores them in Rust memory via CryptoService — keys never touch JVM memory.
     *
     * The server returns one key per (hub, epoch) for every hub this user
     * belongs to (#2999) — all of them, not only the active hub's: relay events
     * from every member hub are handled whichever hub the UI shows.
     */
    private suspend fun fetchServerEventKey() {
        try {
            val me = apiService.getAuthMe()
            if (me.serverEventKeys.isEmpty()) return
            webSocketService.setServerEventKeys(me.toFfiKeys())
        } catch (_: Exception) {
            // Non-fatal — WebSocket will still connect but events won't decrypt.
            // The key will be retried on next refresh.
        }
    }

    /**
     * Refresh health check against the active hub. `my-status` needs no permission
     * beyond authentication, so it cannot fail for a role that lacks call access.
     */
    private suspend fun checkHubReachable(): Boolean {
        return try {
            apiService.request<MyStatusResponse>("GET", apiService.activeHubPath("/api/shifts/my-status"))
            true
        } catch (_: NoActiveHubException) {
            // With no hub selected there is no hub to check and nothing to refresh, so a
            // refresh has not failed. Shift status belongs to a hub (#2461): the bare path
            // is not served, so it cannot stand in for "the hub".
            true
        } catch (e: Exception) {
            AppLog.w("DashboardViewModel", "my-status check failed", cause = e)
            false
        }
    }

    /**
     * Quick clock in to the active hub from the dashboard.
     *
     * [microphoneGranted] is the outcome of the runtime `RECORD_AUDIO` request the screen makes
     * first. Refused, the clock-in still succeeds (phone calls keep reaching the volunteer) but
     * this device is deliberately NOT registered for in-app calls: ringing a device that cannot
     * capture audio only takes the call away from a volunteer who could have answered it.
     */
    fun clockIn(microphoneGranted: Boolean = true) {
        clockAction(R.string.dashboard_error_clock_in) { hubId ->
            shiftClockRepository.clockIn(hubId)
            if (microphoneGranted) {
                reportCallSetup(sipRegistrar.registerMemberHubs())
            } else {
                _uiState.update { it.copy(errorRes = R.string.incoming_call_microphone_required, errorDetail = null) }
            }
        }
    }

    /**
     * Quick clock out of the active hub from the dashboard.
     */
    fun clockOut() {
        clockAction(R.string.dashboard_error_clock_out) { hubId ->
            shiftClockRepository.clockOut(hubId)
            reportCallSetup(sipRegistrar.syncWithShift(shiftClockRepository.clockedIn.value.isNotEmpty()))
        }
    }

    private fun clockAction(@StringRes failure: Int, action: suspend (hubId: String) -> Unit) {
        // Explicit user action in the hub being browsed — the only place the active hub decides.
        val hubId = activeHubState.activeHubId.value
        if (hubId == null) {
            _uiState.update { it.copy(errorRes = failure, errorDetail = null) }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isClockingInOut = true, errorRes = null, errorDetail = null) }
            try {
                action(hubId)
            } catch (_: Exception) {
                _uiState.update { it.copy(errorRes = failure, errorDetail = null) }
            }
            _uiState.update { it.copy(isClockingInOut = false) }
        }
    }

    private fun reportCallSetup(result: SipRegistrar.Result?) {
        if (result is SipRegistrar.Result.Failed) {
            _uiState.update { it.copy(errorRes = R.string.dashboard_error_in_app_calls_unavailable, errorDetail = null) }
        }
    }

    /**
     * Toggle break status.
     */
    fun toggleBreak() {
        viewModelScope.launch {
            _uiState.update { it.copy(isTogglingBreak = true, errorRes = null, errorDetail = null) }
            val newBreakState = !_uiState.value.isOnBreak
            try {
                apiService.requestNoContent(
                    "PATCH",
                    "/api/auth/me/availability",
                    AvailabilityBody(onBreak = newBreakState),
                )
                _uiState.update {
                    it.copy(isOnBreak = newBreakState, isTogglingBreak = false)
                }
            } catch (_: Exception) {
                _uiState.update {
                    it.copy(
                        isTogglingBreak = false,
                        errorRes = R.string.dashboard_error_break, errorDetail = null,
                    )
                }
            }
        }
    }

    // MARK: - Call Actions

    /**
     * Hang up the current active call.
     */
    fun hangupCall() {
        val call = _uiState.value.currentCall ?: return
        viewModelScope.launch {
            _uiState.update { it.copy(isHangingUp = true, errorRes = null, errorDetail = null) }
            try {
                apiService.requestNoContent("POST", callPath(call, "hangup"))
                _uiState.update { it.copy(currentCall = null, isHangingUp = false) }
                endOwnCall(call)
            } catch (e: Exception) {
                // The caller may still be connected: say so, with the server's reason.
                _uiState.update {
                    it.copy(
                        isHangingUp = false,
                        errorRes = R.string.calls_hangup_failed,
                        errorDetail = e.failureMessage(e::class.java.simpleName),
                    )
                }
            }
        }
    }

    /**
     * Report the current active call as spam.
     */
    fun reportSpam() {
        val call = _uiState.value.currentCall ?: return
        viewModelScope.launch {
            _uiState.update { it.copy(isReportingSpam = true, errorRes = null, errorDetail = null) }
            try {
                apiService.requestNoContent("POST", callPath(call, "spam"))
                _uiState.update { it.copy(isReportingSpam = false) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(isReportingSpam = false, errorRes = R.string.call_actions_ban_failed, errorDetail = e.failureMessage(e::class.java.simpleName))
                }
            }
        }
    }

    /**
     * Ban the caller and hang up the call.
     *
     * The server answers 200 with what it did. `hungUp = false`: the provider could not
     * disconnect the caller, so the call is still live and its card stays. `banned = false`:
     * the number is not on the ban list. Each is said; a failed hang-up first.
     *
     * Banning and hanging up never wait on the reason (#3697). It is sealed to the call's own
     * hub's admins before it leaves the phone (#2191); when that cannot be done (the hub has no
     * admin reader, its chain is unverified, the reader list does not load) the ban goes without
     * it, and the typed text is kept in [DashboardUiState.unsavedBanReason] with a notice. The
     * server still refuses a reason no admin can read, so none is ever sent that was not sealed.
     */
    fun banAndHangup(reason: String?) {
        val call = _uiState.value.currentCall ?: return
        viewModelScope.launch {
            _uiState.update { it.copy(isBanning = true, errorRes = null, errorDetail = null, unsavedBanReason = null) }
            val typed = reason?.trim().orEmpty()
            val sealed = try {
                BanReason.seal(typed, cryptoService) {
                    sessionState.adminReaders(apiService, call.hubId)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            val reasonDropped = typed.isNotEmpty() && sealed == null
            try {
                val outcome = apiService.request<BanCallResponse>("POST", callPath(call, "ban"), BanRequest(encryptedReason = sealed))
                val failure = when {
                    !outcome.hungUp -> R.string.calls_hangup_failed
                    !outcome.banned -> R.string.call_actions_ban_failed
                    else -> null
                }
                _uiState.update {
                    it.copy(
                        currentCall = if (outcome.hungUp) null else it.currentCall,
                        isBanning = false,
                        unsavedBanReason = typed.takeIf { reasonDropped && outcome.banned },
                        errorRes = failure ?: it.errorRes,
                        errorDetail = if (failure == null) it.errorDetail else null,
                    )
                }
                if (outcome.hungUp) endOwnCall(call)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(isBanning = false, errorRes = R.string.call_actions_ban_failed, errorDetail = e.failureMessage(e::class.java.simpleName))
                }
            }
        }
    }

    /** The volunteer dismissed the "reason not saved" notice. */
    fun dismissUnsavedBanReason() {
        _uiState.update { it.copy(unsavedBanReason = null) }
    }

    /** A call action goes to the call's own hub, which need not be the one being browsed. */
    private fun callPath(call: ActiveCall, action: String): String =
        apiService.hubPath(call.hubId, "/api/calls/${call.id}/$action")

    // MARK: - Call Ended prompt

    /** The server has confirmed [call] is disconnected: no read may bring its card back. */
    private fun endOwnCall(call: ActiveCall) {
        endedCallIds += call.id
        holdIfOwn(call)
    }

    /**
     * A call has just left [DashboardUiState.currentCall]. When it was this volunteer's
     * (`answeredBy` is this device's signing key — never inferred from being the first
     * call in the list) the card becomes "Call Ended / Add Note". The call is held by
     * its own hub id, so a call that ended on a hub other than the browsed one still
     * files its note to the right hub.
     */
    private fun holdIfOwn(call: ActiveCall?) {
        val signingPubkey = _uiState.value.signingPubkey
        if (call == null || signingPubkey.isEmpty() || call.answeredBy != signingPubkey) return
        promptedCallIds += call.id
        endedCallHold.hold(CallRef(id = call.id, hubId = call.hubId, startedAt = call.startedAt))
    }

    /** The volunteer dismissed the "Call Ended" prompt without writing a note. */
    fun dismissEndedCall() {
        endedCallHold.clear()
    }

    /**
     * The call a note started from the Notes tab should be about: the volunteer's own
     * call in progress, else the one that just ended. Null when there is neither — the
     * editor then opens with no call.
     */
    fun noteTargetCall(): CallRef? {
        val state = _uiState.value
        val current = state.currentCall
        val ownCurrent = current?.takeIf { it.answeredBy == state.signingPubkey && state.signingPubkey.isNotEmpty() }
        return if (ownCurrent != null) CallRef(ownCurrent.id, ownCurrent.hubId, ownCurrent.startedAt) else state.endedCall
    }

    /**
     * Fetch the volunteer's active call from the API.
     *
     * [hubId] scopes the request to the hub an event arrived from; when null
     * (pull-to-refresh and other UI-triggered reads) the active hub is used.
     */
    private suspend fun fetchActiveCall(hubId: String? = null) {
        try {
            // A call belongs to a hub (#2461): with neither an event's hub nor an active
            // hub there is no hub to ask, so there is nothing to read — never the bare path.
            val fetchedFrom = hubId?.takeUnless { it.isEmpty() } ?: apiService.activeHubIdOrNull() ?: return
            val read = (sentCallReads[fetchedFrom] ?: 0) + 1
            sentCallReads[fetchedFrom] = read
            val response = apiService.request<ActiveCallsResponse>("GET", apiService.hubPath(fetchedFrom, "/api/calls/active"))
            // My call can end before any read of it has answered, so there was no card to turn
            // into the prompt. A read listing it raises the prompt, however old that read is.
            response.calls
                .filter { it.id in endedCallIds && it.id !in promptedCallIds }
                .forEach { holdIfOwn(it.inHub(fetchedFrom)) }
            if (read < (appliedCallReads[fetchedFrom] ?: 0)) return
            appliedCallReads[fetchedFrom] = read
            // The hub lists every live call: ringing ones, and ones other volunteers are on.
            // The in-call card is for the call THIS volunteer answered — never "whichever the
            // hub lists first", which put Hang Up / Ban on a call still ringing for the whole
            // shift, or on a colleague's call (the server refuses those actions with a 403).
            // A ring is the call counter's to show. Same rule as iOS's DashboardViewModel.
            val signingPubkey = _uiState.value.signingPubkey
            val call = response.calls
                .firstOrNull { signingPubkey.isNotEmpty() && it.answeredBy == signingPubkey && it.status == org.llamenos.protocol.CallRecordStatus.InProgress.value && it.id !in endedCallIds }
                ?.inHub(fetchedFrom)
            if (call != null) {
                AppLog.d("DashboardViewModel", "fetchActiveCall: found call", detail = "id=${call.id} status=${call.status}")
            }
            val previous = _uiState.value.currentCall
            // A read of one hub says nothing about a call on another: hub B having no
            // active call must not clear (or "end") the call this volunteer is on in hub A.
            if (previous != null && previous.hubId != fetchedFrom) return
            _uiState.update { it.copy(currentCall = call) }
            if (previous != null && call?.id != previous.id) holdIfOwn(previous)
        } catch (e: Exception) {
            // Non-fatal — active call will be updated on next event.
            // Log for CI diagnostics — silent 401s from replay detection or
            // missing user registration are invisible without this.
            AppLog.w("DashboardViewModel", "fetchActiveCall failed", cause = e)
        }
    }

    /**
     * Load analytics stats (answer rate, avg duration) for the dashboard stat cards.
     * Non-fatal — stat cards stay hidden if the fetch fails.
     */
    private suspend fun loadAnalyticsStats() {
        try {
            val callMetrics = analyticsRepository.getCallMetrics()
            val personalStats = analyticsRepository.getPersonalStats()
            _uiState.update {
                it.copy(
                    answerRate = callMetrics.answerRate.toFloat(),
                    avgDurationSeconds = personalStats.avgDurationSeconds.toInt(),
                    callsToday = personalStats.callsToday.toInt().coerceAtLeast(it.callsToday),
                )
            }
        } catch (_: Exception) {
            // Non-fatal: stat cards simply won't show until next refresh
        }
    }

    /**
     * Pull-to-refresh on the dashboard.
     */
    fun refresh() {
        // Refreshes overlap: a hub switch lands while the load before it is still on the wire.
        // Only the latest one reports, so a slow answer to an earlier question (the identity was
        // not yet registered when it was asked) never overwrites what the newer one found.
        val mine = ++refreshSequence
        viewModelScope.launch {
            AppLog.d("DashboardViewModel", "refresh() started")
            _uiState.update { it.copy(isRefreshing = true) }
            // Re-read /auth/me: the identity may have been registered, or given a hub,
            // since the dashboard first loaded — and the event key follows the active hub.
            fetchServerEventKey()
            val reachable = checkHubReachable()
            // The error of the previous load stays until this one has an answer: a card that
            // disappears while the question is still being asked reads as "all clear".
            if (mine == refreshSequence) {
                _uiState.update {
                    it.copy(
                        errorRes = if (reachable) null else R.string.dashboard_error_refresh,
                        errorDetail = null,
                    )
                }
            }
            fetchActiveCall()
            loadAnalyticsStats()
            if (mine == refreshSequence) _uiState.update { it.copy(isRefreshing = false) }
        }
    }

    /** Counts [refresh] calls so that an overlapped, superseded one can tell it is not the latest. */
    private var refreshSequence = 0

    /**
     * Dismiss the error message.
     */
    fun dismissError() {
        _uiState.update { it.copy(errorRes = null, errorDetail = null) }
    }

    /** Retry distributor selection after the user installs a distributor (ntfy). */
    fun retryPushRegistration() {
        pushRegistrationManager.ensureRegistered()
    }

    override fun onCleared() {
        super.onCleared()
        // Lock, logout and panic wipe all pop the unlocked screens, which ends up here:
        // nothing about the volunteer's last call outlives the session.
        endedCallHold.clear()
        webSocketService.disconnect()
    }
}
