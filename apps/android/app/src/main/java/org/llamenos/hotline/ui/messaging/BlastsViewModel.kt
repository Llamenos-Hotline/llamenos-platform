package org.llamenos.hotline.ui.messaging

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.protocol.BlastContentResponseValue
import org.llamenos.protocol.BlastEnvelopeResponse
import org.llamenos.protocol.BlastListResponse
import org.llamenos.protocol.BlastResponse
import java.time.Instant
import javax.inject.Inject

/**
 * The text a blast list shows: the single-language body, or the first language's body.
 * `content` is `{body, mediaUrl?}` or `{<lang>: {body, mediaUrl?}}`, which codegen types as
 * one map whose values are either shape.
 */
val BlastResponse.messagePreview: String
    get() = (content["body"] as? BlastContentResponseValue.StringValue)?.value
        ?: content.values.firstNotNullOfOrNull {
            (it as? BlastContentResponseValue.BlastContentResponseClassValue)?.value?.body
        }.orEmpty()

val BlastResponse.recipientCount: Int get() = stats?.totalRecipients?.toInt() ?: 0

/** Single-language blast content (`singleBlastContentSchema`). */
@Serializable
data class BlastMessageContent(val body: String)

/**
 * Body of `POST /api/hubs/:hubId/blasts` (`createBlastBodySchema`). A blast goes to the
 * hub's opted-in subscribers on the named channels — not to hub members.
 */
@Serializable
data class CreateBlastRequest(
    val name: String,
    val content: BlastMessageContent,
    val channels: List<String>,
    /** ISO-8601 UTC instant; the server schedules the blast for then (`scheduleBlastBodySchema`). */
    val scheduledAt: String? = null,
)

/** Channels `createBlastBodySchema` accepts, in display order. */
val BLAST_CHANNELS: List<String> = listOf("sms", "whatsapp", "signal")

data class BlastsUiState(
    val blasts: List<BlastResponse> = emptyList(),
    val isLoading: Boolean = false,
    val isSaving: Boolean = false,
    val error: String? = null,
    val showCreateDialog: Boolean = false,
)

/**
 * ViewModel for the Blasts screen.
 *
 * Lists the active hub's blasts and creates them against the hub-scoped `/blasts`
 * routes (`apps/worker/routes/blasts.ts`). "Send now" is two calls, exactly as on
 * desktop: create the draft, then `POST /blasts/:id/send`.
 */
@HiltViewModel
class BlastsViewModel @Inject constructor(
    private val apiService: ApiService,
    private val activeHubState: ActiveHubState,
) : ViewModel() {

    private val _uiState = MutableStateFlow(BlastsUiState())
    val uiState: StateFlow<BlastsUiState> = _uiState.asStateFlow()

    init {
        activeHubState.activeHubId
            .filterNotNull()
            .onEach { loadBlasts() }
            .launchIn(viewModelScope)
    }

    fun loadBlasts() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, error = null) }
            fetchBlasts()
        }
    }

    /**
     * Reload the list without clearing [BlastsUiState.error] — after a mutation, so a failed
     * send stays on screen next to the list that shows what did get stored.
     */
    private suspend fun fetchBlasts() {
        try {
            val response = apiService.request<BlastListResponse>(
                "GET", apiService.hp("/api/blasts"),
            )
            _uiState.update { it.copy(blasts = response.blasts, isLoading = false) }
        } catch (e: Exception) {
            _uiState.update {
                it.copy(isLoading = false, error = e.message ?: "Failed to load blasts")
            }
        }
    }

    fun showCreateDialog() {
        _uiState.update { it.copy(showCreateDialog = true) }
    }

    fun dismissCreateDialog() {
        _uiState.update { it.copy(showCreateDialog = false) }
    }

    /**
     * Create a blast as a draft, and — when [sendNow] — send it straight away, or — when
     * [scheduledAt] is given — have the server schedule it for then (it must be in the future;
     * the server refuses a past time and creates nothing). A failed send leaves the draft
     * listed, so it can be retried from its card.
     */
    fun createBlast(
        name: String,
        message: String,
        channels: List<String>,
        sendNow: Boolean,
        scheduledAt: Instant? = null,
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(isSaving = true, error = null) }
            try {
                val created = apiService.request<BlastEnvelopeResponse>(
                    "POST",
                    apiService.hp("/api/blasts"),
                    CreateBlastRequest(
                        name = name.trim(),
                        content = BlastMessageContent(body = message),
                        channels = channels,
                        scheduledAt = scheduledAt?.toString(),
                    ),
                )
                _uiState.update { it.copy(showCreateDialog = false) }
                if (sendNow) {
                    apiService.request<BlastEnvelopeResponse>(
                        "POST", apiService.hp("/api/blasts/${created.blast.id}/send"),
                    )
                }
            } catch (e: Exception) {
                _uiState.update { it.copy(error = e.message ?: "Failed to create blast") }
            }
            fetchBlasts()
            _uiState.update { it.copy(isSaving = false) }
        }
    }

    /** Send an existing draft. */
    fun sendBlast(id: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(isSaving = true, error = null) }
            try {
                apiService.request<BlastEnvelopeResponse>("POST", apiService.hp("/api/blasts/$id/send"))
            } catch (e: Exception) {
                _uiState.update { it.copy(error = e.message ?: "Failed to send blast") }
            }
            fetchBlasts()
            _uiState.update { it.copy(isSaving = false) }
        }
    }
}
