package org.llamenos.hotline.ui.messaging

import androidx.annotation.StringRes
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
import org.llamenos.hotline.R
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.protocol.BlastContentResponseValue
import org.llamenos.protocol.BlastEnvelopeResponse
import org.llamenos.protocol.BlastListResponse
import org.llamenos.protocol.BlastResponse
import java.io.IOException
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
    /** Shown instead of [error]: nobody knows whether the last write was done. */
    @StringRes val errorRes: Int? = null,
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
            .onEach {
                // A blast composed for one hub must not go to the one browsed next.
                dismissCreateDialog()
                loadBlasts()
            }
            .launchIn(viewModelScope)
    }

    fun loadBlasts() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, error = null, errorRes = null) }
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
        _uiState.update { it.copy(showCreateDialog = true, error = null, errorRes = null) }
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
        // One hub for both calls, whatever is browsed by the second.
        val blastsPath = apiService.hp("/api/blasts")
        viewModelScope.launch {
            _uiState.update { it.copy(isSaving = true, error = null, errorRes = null) }
            // A plain create sends nothing even if it was stored; a scheduled one goes out.
            var mayGoOut = scheduledAt != null
            try {
                val created = apiService.request<BlastEnvelopeResponse>(
                    "POST",
                    blastsPath,
                    CreateBlastRequest(
                        name = name.trim(),
                        content = BlastMessageContent(body = message),
                        channels = channels,
                        scheduledAt = scheduledAt?.toString(),
                    ),
                )
                _uiState.update { it.copy(showCreateDialog = false) }
                if (sendNow) {
                    mayGoOut = true
                    apiService.request<BlastEnvelopeResponse>("POST", "$blastsPath/${created.blast.id}/send")
                }
            } catch (e: Exception) {
                showFailure(e, mayGoOut, "Failed to create blast")
            }
            fetchBlasts()
            _uiState.update { it.copy(isSaving = false) }
        }
    }

    /** Send an existing draft. */
    fun sendBlast(id: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(isSaving = true, error = null, errorRes = null) }
            try {
                apiService.request<BlastEnvelopeResponse>("POST", apiService.hp("/api/blasts/$id/send"))
            } catch (e: Exception) {
                showFailure(e, mayGoOut = true, "Failed to send blast")
            }
            fetchBlasts()
            _uiState.update { it.copy(isSaving = false) }
        }
    }

    /**
     * Say why a write failed — or, when the blast [mayGoOut] and its answer was lost or is the
     * server's own failure, that it may have been done all the same. Then the create dialog
     * closes too: its filled-in form would invite a second copy of a blast that goes out.
     */
    private fun showFailure(e: Exception, mayGoOut: Boolean, fallback: String) {
        val unanswered = e is IOException || (e is ApiException && (e.code >= 500 || e.code == 408))
        _uiState.update {
            if (mayGoOut && unanswered) it.copy(errorRes = R.string.blast_outcome_unknown, showCreateDialog = false)
            else it.copy(error = e.message ?: fallback)
        }
    }
}
