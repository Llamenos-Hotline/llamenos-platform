package org.llamenos.hotline.ui.notes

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
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.model.ActiveCallsResponse
import org.llamenos.hotline.model.CallHistoryResponse
import org.llamenos.hotline.model.MeResponse
import org.llamenos.hotline.telephony.CallRef
import org.llamenos.hotline.telephony.EndedCallHold
import org.llamenos.hotline.ui.admin.permissionGranted
import org.llamenos.protocol.CallRecordStatus
import java.time.Instant
import javax.inject.Inject

/** Where a call is in its life, for naming it in the note editor's picker. */
enum class NoteCallPhase {
    Ringing,
    InProgress,

    /** The volunteer's own call, just ended. */
    Ended,

    /** A recorded call that was picked up. */
    Answered,

    /** A recorded call nobody picked up. */
    Missed,

    /** A call the app was handed by id only, whose state it has not been told. */
    Unspecified,
}

/**
 * A call a note can be filed against: its id and the hub it belongs to, plus when it started
 * and its phase. A note is posted to the call's own hub — the server refuses a call id that
 * is not that hub's (#2125) — which need not be the hub being browsed. A call is named by
 * its state and time, never by the caller's number, which this type does not carry.
 */
data class NoteCallChoice(
    val id: String,
    val hubId: String,
    val startedAt: Instant?,
    val phase: NoteCallPhase,
)

data class NoteCallChoicesUiState(
    /** The calls to offer: the ones the app already holds first, then the hub's, newest first. */
    val choices: List<NoteCallChoice> = emptyList(),
    val isLoading: Boolean = false,
    /** The hub's calls (or the permissions that decide which to list) could not be read. */
    val loadFailed: Boolean = false,
)

/**
 * The calls the signed-in user may file a note against, for the note editor's picker.
 * Mirrors iOS `NoteCallChoicesViewModel`.
 *
 * The server accepts a note on any call of the hub, so the client decides what to offer: the
 * calls it already holds (the one the editor was opened on, the one that just ended), plus —
 * by permission — the hub's active calls and call history. A user without
 * `calls:read-history` is offered only the active calls they answered themselves, never
 * someone else's. Gated on the permissions `GET /api/auth/me` reports, never on a role.
 * Calls of a hub the user is not a member of are never offered.
 */
@HiltViewModel
class NoteCallChoicesViewModel @Inject constructor(
    private val apiService: ApiService,
    private val endedCallHold: EndedCallHold,
    private val cryptoService: CryptoService,
) : ViewModel() {

    private val _uiState = MutableStateFlow(NoteCallChoicesUiState())
    val uiState: StateFlow<NoteCallChoicesUiState> = _uiState.asStateFlow()

    private var loadedFor: CallRef? = null
    private var loadedOnce = false

    /**
     * Load the choices. [preselected] is the call the editor was opened on, if any; it is
     * offered first. Loading again with the same call does nothing.
     */
    fun load(preselected: CallRef?) {
        if (loadedOnce && loadedFor == preselected) return
        loadedOnce = true
        loadedFor = preselected

        val known = listOfNotNull(
            preselected?.let { it.copy(hubId = it.hubId.ifEmpty { apiService.activeHubIdOrNull().orEmpty() }) },
            endedCallHold.held.value,
        ).filter { it.hubId.isNotEmpty() }
        val heldId = endedCallHold.held.value?.id
        val knownChoices = known.map { ref ->
            NoteCallChoice(
                id = ref.id,
                hubId = ref.hubId,
                startedAt = ref.startedAt?.let(::parseInstant),
                phase = if (ref.id == heldId) NoteCallPhase.Ended else NoteCallPhase.Unspecified,
            )
        }.distinctBy { it.id }
        _uiState.value = NoteCallChoicesUiState(choices = knownChoices, isLoading = true)

        viewModelScope.launch {
            val result = try {
                fetch(knownChoices, listingHub = preselected?.hubId?.takeUnless { it.isEmpty() })
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                Fetched(knownChoices, failed = true)
            }
            _uiState.update {
                it.copy(choices = result.choices, isLoading = false, loadFailed = result.failed)
            }
        }
    }

    private class Fetched(val choices: List<NoteCallChoice>, val failed: Boolean)

    private suspend fun fetch(known: List<NoteCallChoice>, listingHub: String?): Fetched {
        var failed = false

        // The hubs the user belongs to. A list that cannot be read excludes nothing here:
        // the server still refuses a note on a call that is not the user's to file against.
        val memberHubs: Set<String>? = try {
            apiService.getHubs().hubs.map { it.id }.toSet()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed = true
            null
        }
        fun accessible(hubId: String) = memberHubs == null || hubId in memberHubs

        val heldChoices = known.filter { accessible(it.hubId) }

        val hubId = listingHub ?: apiService.activeHubIdOrNull()
        if (hubId == null || !accessible(hubId)) return Fetched(heldChoices, failed)

        val permissions: List<String>? = try {
            apiService.request<MeResponse>("GET", "/api/auth/me").permissions
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed = true
            null
        }
        if (permissions == null) return Fetched(heldChoices, failed = true)

        val canReadActive = permissionGranted(permissions, "calls:read-active")
        val canReadHistory = permissionGranted(permissions, "calls:read-history")
        val myPubkey = cryptoService.signingPubkeyHex.orEmpty()

        val fetched = mutableListOf<NoteCallChoice>()

        if (canReadActive) {
            try {
                val response = apiService.request<ActiveCallsResponse>(
                    "GET",
                    apiService.hubPath(hubId, "/api/calls/active"),
                )
                response.calls
                    .filter { canReadHistory || (myPubkey.isNotEmpty() && it.answeredBy == myPubkey) }
                    .mapNotNullTo(fetched) { call ->
                        val phase = when (call.status) {
                            CallRecordStatus.Ringing.value -> NoteCallPhase.Ringing
                            CallRecordStatus.InProgress.value -> NoteCallPhase.InProgress
                            else -> null
                        } ?: return@mapNotNullTo null
                        NoteCallChoice(call.id, hubId, parseInstant(call.startedAt), phase)
                    }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                failed = true
            }
        }

        if (canReadHistory) {
            try {
                val response = apiService.request<CallHistoryResponse>(
                    "GET",
                    apiService.hubPath(hubId, "/api/calls/history?limit=$HISTORY_LIMIT"),
                )
                response.calls.mapTo(fetched) { call ->
                    val phase = when (call.status) {
                        CallRecordStatus.Ringing -> NoteCallPhase.Ringing
                        CallRecordStatus.InProgress -> NoteCallPhase.InProgress
                        CallRecordStatus.Completed -> NoteCallPhase.Answered
                        else -> NoteCallPhase.Missed
                    }
                    NoteCallChoice(call.id, hubId, parseInstant(call.startedAt), phase)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                failed = true
            }
        }

        // The ones the app holds come first. A fetched copy only fills in what the held one
        // lacked: its start time, and its phase when the app was handed the call by id only.
        val byId = fetched.associateBy { it.id }
        val merged = heldChoices.map { held ->
            val listed = byId[held.id]
            held.copy(
                startedAt = held.startedAt ?: listed?.startedAt,
                phase = if (held.phase == NoteCallPhase.Unspecified) listed?.phase ?: held.phase else held.phase,
            )
        }
        val seen = merged.mapTo(mutableSetOf()) { it.id }
        val rest = fetched
            .sortedByDescending { it.startedAt ?: Instant.EPOCH }
            .filter { seen.add(it.id) }
        return Fetched(merged + rest, failed)
    }

    private fun parseInstant(iso: String): Instant? = try {
        Instant.parse(iso)
    } catch (_: Exception) {
        null
    }

    private companion object {
        const val HISTORY_LIMIT = 50
    }
}
