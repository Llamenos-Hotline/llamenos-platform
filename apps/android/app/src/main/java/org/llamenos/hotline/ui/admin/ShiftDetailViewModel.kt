package org.llamenos.hotline.ui.admin

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.HubMembershipPendingException
import org.llamenos.hotline.api.NoActiveHubException
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.launchOnBrowsingChange
import org.llamenos.hotline.model.ShiftResponse
import org.llamenos.hotline.model.ShiftsListResponse
import org.llamenos.hotline.model.Member
import org.llamenos.protocol.UpdateShiftBody
import javax.inject.Inject

data class ShiftDetailUiState(
    val shift: ShiftResponse? = null,
    val allVolunteers: List<Member> = emptyList(),
    val assignedPubkeys: Set<String> = emptySet(),
    /** True until a load has answered: before that, "not found" is not something anyone knows. */
    val isLoading: Boolean = true,
    val isSaving: Boolean = false,
    val error: String? = null,
    val saveSuccess: Boolean = false,
)

@HiltViewModel
class ShiftDetailViewModel @Inject constructor(
    private val apiService: ApiService,
    activeHubState: ActiveHubState,
) : ViewModel() {

    private val _uiState = MutableStateFlow(ShiftDetailUiState())
    val uiState: StateFlow<ShiftDetailUiState> = _uiState.asStateFlow()

    private var requestedShiftId: String? = null
    private var loadJob: Job? = null

    init {
        // A load made while the hub list was still being read has nothing to show yet.
        activeHubState.launchOnBrowsingChange(viewModelScope) { requestedShiftId?.let(::loadShift) }
    }

    /**
     * Read the shift and the members who can be put on it. The three outcomes are kept apart:
     * a load that failed sets [ShiftDetailUiState.error] with no shift, an id the hub's list
     * does not hold leaves both empty, and a member list that cannot be read is reported
     * beside the shift rather than hiding it.
     */
    fun loadShift(shiftId: String) {
        requestedShiftId = shiftId
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            _uiState.update { ShiftDetailUiState() }
            val shift = try {
                apiService.request<ShiftsListResponse>("GET", apiService.activeHubPath("/api/shifts"))
                    .shifts.find { it.id == shiftId }
            } catch (e: CancellationException) {
                throw e
            } catch (_: HubMembershipPendingException) {
                return@launch // still loading
            } catch (_: NoActiveHubException) {
                null // the user belongs to no hub, so no hub holds this shift
            } catch (e: Exception) {
                _uiState.update { it.copy(isLoading = false, error = e.message ?: "Failed to load shift") }
                return@launch
            }
            if (shift == null) {
                _uiState.update { it.copy(isLoading = false) }
                return@launch
            }

            var members = emptyList<Member>()
            var membersError: String? = null
            try {
                members = apiService.getMemberDirectory().members
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                membersError = e.message ?: "Failed to load members"
            }
            _uiState.update {
                it.copy(
                    shift = shift,
                    allVolunteers = members,
                    assignedPubkeys = shift.userPubkeys.toSet(),
                    isLoading = false,
                    error = membersError,
                )
            }
        }
    }

    fun toggleVolunteer(pubkey: String) {
        _uiState.update { state ->
            val current = state.assignedPubkeys
            val updated = if (pubkey in current) current - pubkey else current + pubkey
            state.copy(assignedPubkeys = updated)
        }
    }

    fun saveAssignments() {
        val shift = _uiState.value.shift ?: return
        // Only who joined and who left is sent: writing the whole roster back would undo a
        // change made since it was loaded (another admin, an approved join request).
        val opened = shift.userPubkeys.toSet()
        val saved = _uiState.value.assignedPubkeys
        val added = (saved - opened).toList()
        val removed = (opened - saved).toList()
        if (added.isEmpty() && removed.isEmpty()) {
            _uiState.update { it.copy(saveSuccess = true) }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isSaving = true, error = null) }
            try {
                // Only the volunteer roster changes here — `days`, `encryptedName`,
                // `startTime` and `endTime` are omitted so they are never touched by
                // this screen (see issue #1149: a resend-everything update silently
                // rewrote recurrence from this same code path before).
                val request = UpdateShiftBody(
                    addUserPubkeys = added.ifEmpty { null },
                    removeUserPubkeys = removed.ifEmpty { null },
                )
                // PATCH — see AdminViewModel.updateShift: `PUT /api/shifts/:id`
                // is not mounted and answered 404, so saving a roster from this
                // screen never reached the server (#1724).
                apiService.requestNoContent("PATCH", apiService.activeHubPath("/api/shifts/${shift.id}"), request)
                _uiState.update { it.copy(isSaving = false, saveSuccess = true) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(isSaving = false, error = e.message ?: "Failed to save assignments")
                }
            }
        }
    }

    fun dismissError() {
        _uiState.update { it.copy(error = null) }
    }
}
