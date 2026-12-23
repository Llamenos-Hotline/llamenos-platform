package org.llamenos.hotline.ui.admin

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
import org.llamenos.hotline.model.ChannelAssignment
import org.llamenos.hotline.model.ChannelAssignmentStatus
import org.llamenos.hotline.model.Hub
import org.llamenos.hotline.model.MessagingChannel
import org.llamenos.protocol.AssignChannelRequest
import org.llamenos.protocol.AssignNumberRequest
import org.llamenos.protocol.ChannelAssignmentsResponse
import org.llamenos.protocol.ChannelAssignmentsResponseNumber
import javax.inject.Inject

/**
 * UI state for the channel assignments screen.
 */
data class ChannelAssignmentsUiState(
    val channels: List<ChannelAssignment> = emptyList(),
    val numbers: List<ChannelAssignmentsResponseNumber> = emptyList(),
    /** The hubs a channel or number can be given to: active ones only. */
    val hubs: List<Hub> = emptyList(),
    /** Every hub's name, archived ones too: an archived hub still holds what it held. */
    val hubNames: Map<String, String> = emptyMap(),
    val isLoading: Boolean = false,
    val isSaving: Boolean = false,
    /** A load or save that failed, as the server or the network said it. */
    val error: String? = null,
    /** The number typed in the "give a number to a hub" form, and the hub chosen for it. */
    val newNumber: String = "",
    val newNumberHubId: String? = null,
) {
    /** Channels whose messages are refused: nobody holds them, an archived hub does, or the hub they reach has switched them off. */
    val refusedChannels: List<ChannelAssignment>
        get() = channels.filter { it.status.refused }

    val canGiveNewNumber: Boolean
        get() = !isSaving && newNumber.isNotBlank() && newNumberHubId != null

    fun hubName(hubId: String): String = hubNames[hubId] ?: hubId
}

/** Whether deliveries under this status are refused (#3954): the screen must say so wherever it is shown. */
val ChannelAssignmentStatus.refused: Boolean
    get() = this == ChannelAssignmentStatus.Unassigned ||
        this == ChannelAssignmentStatus.ArchivedHub ||
        this == ChannelAssignmentStatus.SwitchedOff

/**
 * Whether deliveries under this status do not reach the hub shown: refused, or (a number only
 * that hub's own provider account reaches) routed by the channel's assignment instead.
 */
val ChannelAssignmentStatus.warned: Boolean
    get() = refused || this == ChannelAssignmentStatus.HubAccount

/**
 * What the instance administrator does here: gives each messaging channel and each receiving
 * number to the hub whose messages it carries (#3954).
 *
 * Which hub a channel belongs to is decided by instance authority alone (#3943), once for the
 * whole instance, so every path is the global `/api/provider-setup/...` one — not the active
 * hub's. A channel no hub has been given is not an error: it is a state the server reports
 * (`unassigned`), and the screen says its messages are refused until someone assigns it.
 */
@HiltViewModel
class ChannelAssignmentsViewModel @Inject constructor(
    private val apiService: ApiService,
) : ViewModel() {

    private val _uiState = MutableStateFlow(ChannelAssignmentsUiState())
    val uiState: StateFlow<ChannelAssignmentsUiState> = _uiState.asStateFlow()

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, error = null) }
            try {
                val assignments = apiService.request<ChannelAssignmentsResponse>(
                    "GET",
                    "/api/provider-setup/channel-assignments",
                )
                val all = apiService.getHubs()
                val active = all.hubs.filter { hub -> hub.id in assignments.activeHubIDS }
                _uiState.update {
                    it.copy(hubs = active, hubNames = all.hubs.associate { hub -> hub.id to hub.name }, isLoading = false)
                        .applying(assignments)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(isLoading = false, error = e.message ?: "Failed to load channel assignments") }
            }
        }
    }

    /** Give [channel] to [hubId], or release it (null). */
    fun assign(channel: MessagingChannel, hubId: String?) {
        save {
            apiService.request<ChannelAssignmentsResponse>(
                "PUT",
                "/api/provider-setup/channel-assignments",
                AssignChannelRequest(channel = channel, hubID = hubId),
            )
        }
    }

    /** Give [number] to [hubId], or release it (null). */
    fun assign(number: String, hubId: String?) {
        save { putNumber(number, hubId) }
    }

    fun updateNewNumber(value: String) = _uiState.update { it.copy(newNumber = value) }

    fun updateNewNumberHub(hubId: String?) = _uiState.update { it.copy(newNumberHubId = hubId) }

    /** Give the number typed in the form to the hub chosen for it; the form empties once it is accepted. */
    fun giveNewNumber() {
        val state = _uiState.value
        val hubId = state.newNumberHubId
        if (!state.canGiveNewNumber || hubId == null) return
        save(onSaved = { it.copy(newNumber = "") }) { putNumber(state.newNumber.trim(), hubId) }
    }

    fun dismissError() = _uiState.update { it.copy(error = null) }

    private suspend fun putNumber(number: String, hubId: String?): ChannelAssignmentsResponse =
        apiService.request(
            "PUT",
            "/api/provider-setup/number-assignments",
            AssignNumberRequest(number = number, hubID = hubId),
        )

    /** The server answers with the list after the change, which is what the screen shows; a refusal leaves it as it was. */
    private fun save(
        onSaved: (ChannelAssignmentsUiState) -> ChannelAssignmentsUiState = { it },
        request: suspend () -> ChannelAssignmentsResponse,
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(isSaving = true, error = null) }
            try {
                val assignments = request()
                _uiState.update { onSaved(it.applying(assignments)).copy(isSaving = false) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(isSaving = false, error = e.message ?: "Failed to save the assignment") }
            }
        }
    }

    private fun ChannelAssignmentsUiState.applying(assignments: ChannelAssignmentsResponse) =
        copy(channels = assignments.channels, numbers = assignments.numbers)
}
