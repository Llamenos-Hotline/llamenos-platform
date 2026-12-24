package org.llamenos.hotline.ui.conversations

import androidx.annotation.StringRes
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.llamenos.hotline.R
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.api.failureMessage
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.ConversationThreadKeys
import org.llamenos.hotline.hub.GroupKeysService
import org.llamenos.hotline.hub.ThreadOpenOutcome
import org.llamenos.hotline.logging.AppLog
import org.llamenos.hotline.model.DecryptedMessage
import org.llamenos.hotline.model.LlamenosEvent
import org.llamenos.hotline.model.SendMessageRequest
import org.llamenos.hotline.model.Member
import org.llamenos.hotline.model.MemberDirectory
import org.llamenos.protocol.ConversationListResponse
import org.llamenos.protocol.SharedConversation
import org.llamenos.protocol.Message
import org.llamenos.protocol.MessageListResponse
import org.llamenos.protocol.SealedConstants
import org.llamenos.protocol.SharedMemberDirectoryEntryStatus
import org.llamenos.protocol.SharedReportResponseStatus
import org.llamenos.protocol.UpdateConversationBody
import javax.inject.Inject

/**
 * Filter options for the conversations list.
 *
 * [status] is the `status` the server's `listConversationsQuerySchema` accepts
 * (`waiting | active | closed`); [ALL] sends none, which is how the server is asked
 * for every status — it has no `all` and answers one with a 400 (#2118). A newly
 * arrived conversation is `waiting` until someone claims it, so [WAITING] is the only
 * filter that reaches it besides [ALL].
 */
enum class ConversationFilter(val tag: String, val status: String?) {
    ACTIVE("active", "active"),
    WAITING("waiting", "waiting"),
    CLOSED("closed", "closed"),
    ALL("all", null),
}

data class ConversationsUiState(
    val conversations: List<SharedConversation> = emptyList(),
    val isLoading: Boolean = false,
    val isRefreshing: Boolean = false,
    val error: String? = null,
    val filter: ConversationFilter = ConversationFilter.ACTIVE,
    val totalConversations: Int = 0,

    // Detail view
    val selectedConversation: SharedConversation? = null,
    val messages: List<DecryptedMessage> = emptyList(),
    val isLoadingMessages: Boolean = false,
    val messagesError: String? = null,
    val totalMessages: Int = 0,

    // Sending
    val isSending: Boolean = false,
    val sendError: String? = null,
    /** A send refused for a reason the screen words itself (the hub has no admin, #3725); [sendError] is then null. */
    @StringRes val sendErrorRes: Int? = null,

    // Search
    val searchQuery: String = "",

    // Actions
    val showAssignDialog: Boolean = false,
    val assignableVolunteers: List<Member> = emptyList(),
    val isLoadingVolunteers: Boolean = false,
)

/**
 * ViewModel for the Conversations feature.
 *
 * Manages fetching, opening and sending E2EE messages within conversations. Every
 * message is the `message` tier of its own document, with a fresh key per message,
 * sealed to the thread's key generation (#2961, wire §2.7). The thread's readers are
 * the channel's responders and admins while it waits, and the assignee and admins once
 * it is claimed. They come from [ConversationThreadKeys], never from a list this screen
 * picks.
 *
 * Subscribes to WebSocket events for real-time message delivery and conversation
 * status updates.
 */
@HiltViewModel
class ConversationsViewModel @Inject constructor(
    private val apiService: ApiService,
    private val webSocketService: WebSocketService,
    private val activeHubState: ActiveHubState,
    /** The thread's key generations (#2961, wire §2.7): every message opens and seals through them. */
    private val threadKeys: ConversationThreadKeys,
) : ViewModel() {

    private val _uiState = MutableStateFlow(ConversationsUiState())
    val uiState: StateFlow<ConversationsUiState> = _uiState.asStateFlow()

    /**
     * The hub whose list is on screen. Conversations are served only under
     * `/api/hubs/{hubId}/conversations…` (#2381) — the server has no unscoped route to
     * fall back to — so every thread action goes to the hub its conversation was listed
     * from, not whichever hub is active by the time the user taps.
     */
    private var loadedHubId: String? = null

    /** The hub [ConversationsUiState.conversations] was listed from, so a failed load never shows another hub's rows. */
    private var listedHubId: String? = null

    private fun conversationsPath(path: String = ""): String {
        val hubId = checkNotNull(loadedHubId) { "Conversations are hub-scoped, but no hub is loaded" }
        return apiService.hubPath(hubId, "/api/conversations$path")
    }

    init {
        activeHubState.activeHubId
            .filterNotNull()
            .onEach { loadConversations() }
            .launchIn(viewModelScope)
        // The list follows events, and an event the relay published while this socket was
        // not subscribed never arrives: during a reconnect after a drop, or the
        // re-authentication that subscribes to a hub just joined (`syncMemberHubs` — a
        // volunteer an admin's device has just signed in, #3133, is assigned work at once).
        // So the list is re-read each time the socket is connected again.
        webSocketService.connectionState
            .filter { it == WebSocketService.ConnectionState.CONNECTED }
            .onEach { loadConversations() }
            .launchIn(viewModelScope)
        subscribeToEvents()
    }

    /**
     * Subscribe to real-time conversation and message events from the WebSocket.
     * Guard: skip events from non-active hubs to prevent spurious UI refreshes.
     */
    private fun subscribeToEvents() {
        viewModelScope.launch {
            webSocketService.typedEvents.collect { attributed ->
                if (attributed.hubId.isNotEmpty() && attributed.hubId != activeHubState.activeHubId.value) return@collect
                val event = attributed.event
                when (event) {
                    is LlamenosEvent.MessageNew -> {
                        // If we are viewing this conversation, reload messages
                        val selected = _uiState.value.selectedConversation
                        if (selected != null && selected.id == event.conversationId) {
                            loadMessages(event.conversationId)
                        }
                        // Refresh conversation list for unread count update
                        loadConversations()
                    }
                    is LlamenosEvent.ConversationAssigned,
                    is LlamenosEvent.ConversationClosed -> {
                        loadConversations()
                    }
                    is LlamenosEvent.ConversationThreadKey -> {
                        // Another client moved the thread to a new key generation: re-read,
                        // so messages sealed to it open now. No list change.
                        val selected = _uiState.value.selectedConversation
                        if (selected != null && selected.id == event.conversationId) loadMessages(event.conversationId)
                    }
                    else -> { /* ignore non-conversation events */ }
                }
            }
        }
    }

    /**
     * Load conversations from the API, filtered by the current status filter.
     */
    fun loadConversations() {
        val hubId = activeHubState.activeHubId.value
        loadedHubId = hubId
        if (hubId == null) {
            // No hub selected — nothing to list.
            _uiState.update {
                it.copy(conversations = emptyList(), totalConversations = 0, isLoading = false, isRefreshing = false)
            }
            return
        }
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    isLoading = it.conversations.isEmpty(),
                    isRefreshing = it.conversations.isNotEmpty(),
                    error = null,
                )
            }

            try {
                val status = _uiState.value.filter.status
                val response = apiService.request<ConversationListResponse>(
                    "GET",
                    conversationsPath() + (status?.let { "?status=$it" } ?: ""),
                )

                listedHubId = hubId
                _uiState.update {
                    it.copy(
                        conversations = response.conversations,
                        isLoading = false,
                        isRefreshing = false,
                        totalConversations = response.total.toInt(),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // A response we could not decode is a failure, never an empty list (#2118):
                // "the server has no conversations" and "I could not understand the server"
                // must not look alike. The error state replaces the list; rows already on
                // screen stay only if they are this hub's.
                val keep = listedHubId == hubId
                _uiState.update {
                    it.copy(
                        conversations = if (keep) it.conversations else emptyList(),
                        totalConversations = if (keep) it.totalConversations else 0,
                        isLoading = false,
                        isRefreshing = false,
                        error = e.failureMessage("Failed to load conversations"),
                    )
                }
            }
        }
    }

    /**
     * Change the status filter and reload.
     */
    fun setFilter(filter: ConversationFilter) {
        _uiState.update { it.copy(filter = filter) }
        loadConversations()
    }

    /**
     * Pull-to-refresh.
     */
    fun refresh() {
        loadConversations()
    }

    /**
     * Select a conversation and load its messages.
     */
    fun openConversation(conversation: SharedConversation) {
        _uiState.update {
            it.copy(
                selectedConversation = conversation,
                messages = emptyList(),
                isLoadingMessages = true,
                messagesError = null,
            )
        }
        viewModelScope.launch {
            bringThreadCurrent(conversation)
            loadMessages(conversation.id)
        }
    }

    /**
     * The first client to open a thread mints its generation 2. Whoever next opens it
     * after a claim, a transfer or a rotation of a reader group mints the next one (#2961,
     * wire §2.7). A failure leaves the thread readable as it is. The next send brings it
     * current or says why it cannot.
     */
    private suspend fun bringThreadCurrent(conversation: SharedConversation) {
        val hubId = loadedHubId ?: return
        try {
            threadKeys.bringCurrent(hubId, conversation)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            AppLog.w(TAG, "the thread key could not be brought current", detail = "conversation=${conversation.id}", cause = e)
        }
    }

    /**
     * Open the loaded conversation with [conversationId] — what a route that names a
     * conversation shows. The list opens it before navigating, so that is a no-op; a
     * deep link opens it here. One not in the loaded list clears the selection rather
     * than leaving another conversation's thread on screen.
     */
    fun openConversationById(conversationId: String) {
        val state = _uiState.value
        if (state.selectedConversation?.id == conversationId) return
        val conversation = state.conversations.firstOrNull { it.id == conversationId }
        if (conversation != null) openConversation(conversation) else closeConversation()
    }

    /**
     * Clear the selected conversation (navigating back).
     */
    fun closeConversation() {
        _uiState.update {
            it.copy(
                selectedConversation = null,
                messages = emptyList(),
                messagesError = null,
            )
        }
    }

    /**
     * Load and open the messages of a conversation.
     *
     * Every write is made only while [conversationId] is still the selected conversation.
     * Opening and assigning bring the thread key current before they load, and that can
     * be slow: a load that finishes after the volunteer moved to another conversation
     * must not put this caller's messages under that one — a reply typed there is sealed
     * and sent to the conversation that is selected (#2961).
     */
    fun loadMessages(conversationId: String) {
        val hubId = loadedHubId ?: return
        viewModelScope.launch {
            updateIfSelected(conversationId) { it.copy(isLoadingMessages = true, messagesError = null) }

            try {
                val response = apiService.request<MessageListResponse>(
                    "GET",
                    conversationsPath("/$conversationId/messages"),
                )

                val conversation = _uiState.value.selectedConversation
                    ?.takeIf { it.id == conversationId } ?: return@launch
                val outcomes = threadKeys.open(hubId, conversationId, response.messages)
                val decrypted = response.messages.mapNotNull { message ->
                    openedMessage(message, outcomes[message.id], conversation.channelType)
                }

                updateIfSelected(conversationId) {
                    it.copy(
                        messages = decrypted,
                        isLoadingMessages = false,
                        totalMessages = response.total.toInt(),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                updateIfSelected(conversationId) {
                    it.copy(
                        isLoadingMessages = false,
                        messagesError = e.message ?: "Failed to load messages",
                    )
                }
            }
        }
    }

    /** Apply [transform] atomically, and only while [conversationId] is the selected conversation. */
    private inline fun updateIfSelected(
        conversationId: String,
        crossinline transform: (ConversationsUiState) -> ConversationsUiState,
    ) {
        _uiState.update { state ->
            if (state.selectedConversation?.id == conversationId) transform(state) else state
        }
    }

    /**
     * Send an encrypted reply in the current conversation.
     *
     * @param text The plaintext message to send
     */
    fun sendReply(text: String) {
        val conversation = _uiState.value.selectedConversation ?: return
        val hubId = loadedHubId ?: return
        if (text.isBlank()) return

        viewModelScope.launch {
            _uiState.update { it.copy(isSending = true, sendError = null, sendErrorRes = null) }

            try {
                // The `message` tier, sealed to the thread's fresh key generation: its
                // readers are the thread's, never a list this device picks. A reply on a
                // channel a carrier transmits also carries the plaintext the carrier
                // transmits (#2500); the server keeps no plaintext and refuses an
                // external-channel send without it. While a reader group awaits a removal
                // rotation that plaintext alone goes, and the server seals it (#3247).
                val sealed = threadKeys.seal(hubId, conversation, text)
                val request = SendMessageRequest(
                    id = sealed.id,
                    sealed = sealed.sealed,
                    plaintextForSending = text.takeIf { SealedConstants.carrierTransmits(conversation.channelType) },
                )

                apiService.request<Message>(
                    "POST",
                    conversationsPath("/${conversation.id}/messages"),
                    request,
                )

                _uiState.update { it.copy(isSending = false) }

                // Reload messages to include the sent message
                loadMessages(conversation.id)
            } catch (e: Exception) {
                // The crate's refusal or the server's `epoch_memberless`: the hub has no admin,
                // so nothing new is sealed until a role manager gives a member an admin role.
                val noAdmin = GroupKeysService.isAdminMemberlessRefusal(e)
                _uiState.update {
                    it.copy(
                        isSending = false,
                        sendError = if (noAdmin) null else e.message ?: "Failed to send message",
                        sendErrorRes = if (noAdmin) R.string.group_keys_admin_memberless_refusal else null,
                    )
                }
            }
        }
    }

    /**
     * Clear the send error.
     */
    fun clearSendError() {
        _uiState.update { it.copy(sendError = null, sendErrorRes = null) }
    }

    fun dismissError() {
        _uiState.update { it.copy(error = null) }
    }

    // ---- Search ----

    /**
     * Set the search query and filter conversations.
     */
    fun setSearchQuery(query: String) {
        _uiState.update { it.copy(searchQuery = query) }
    }

    /**
     * Get conversations filtered by the current search query.
     */
    fun filteredConversations(): List<SharedConversation> {
        val query = _uiState.value.searchQuery.lowercase()
        if (query.isBlank()) return _uiState.value.conversations
        return _uiState.value.conversations.filter { conversation ->
            conversation.contactIdentifierHash.lowercase().contains(query) ||
                    conversation.channelType.lowercase().contains(query)
        }
    }

    // ---- Conversation Actions ----
    //
    // The server has no close/reopen/assign sub-routes. A conversation is changed
    // with `PATCH /conversations/:id` carrying `{ status }` and/or `{ assignedTo }`
    // (`updateConversationBodySchema`); the desktop client does the same. All three
    // used to POST to `/:id/close`, `/:id/reopen` and `/:id/assign`, which 404 (#1730).

    private suspend fun patchSelectedConversation(conversationId: String, body: UpdateConversationBody) {
        apiService.requestNoContent("PATCH", conversationsPath("/$conversationId"), body)
    }

    /**
     * Close/resolve the currently selected conversation.
     */
    fun closeSelectedConversation() {
        val conversation = _uiState.value.selectedConversation ?: return
        viewModelScope.launch {
            try {
                patchSelectedConversation(
                    conversation.id,
                    UpdateConversationBody(status = SharedReportResponseStatus.Closed),
                )
                // The patched conversation's state, never stamped on one selected since.
                updateIfSelected(conversation.id) {
                    it.copy(
                        selectedConversation = it.selectedConversation?.copy(
                            status = SharedReportResponseStatus.Closed,
                        ),
                    )
                }
                loadConversations()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(sendError = e.message ?: "Failed to close conversation")
                }
            }
        }
    }

    /**
     * Reopen a closed conversation.
     */
    fun reopenSelectedConversation() {
        val conversation = _uiState.value.selectedConversation ?: return
        viewModelScope.launch {
            try {
                patchSelectedConversation(
                    conversation.id,
                    UpdateConversationBody(status = SharedReportResponseStatus.Active),
                )
                // The patched conversation's state, never stamped on one selected since.
                updateIfSelected(conversation.id) {
                    it.copy(
                        selectedConversation = it.selectedConversation?.copy(
                            status = SharedReportResponseStatus.Active,
                        ),
                    )
                }
                loadConversations()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(sendError = e.message ?: "Failed to reopen conversation")
                }
            }
        }
    }

    /**
     * Assign the current conversation to a volunteer.
     */
    fun assignConversation(volunteerPubkey: String) {
        val conversation = _uiState.value.selectedConversation ?: return
        viewModelScope.launch {
            _uiState.update { it.copy(showAssignDialog = false) }
            try {
                patchSelectedConversation(
                    conversation.id,
                    UpdateConversationBody(assignedTo = volunteerPubkey),
                )
                // The patched conversation's state, never stamped on one selected since.
                updateIfSelected(conversation.id) {
                    it.copy(
                        selectedConversation = it.selectedConversation?.copy(
                            assignedTo = volunteerPubkey,
                        ),
                    )
                }
                // A transfer moves the thread's readers to the assignee's user group and
                // `admins`. Mint the generation for them, then re-read.
                bringThreadCurrent(conversation.copy(assignedTo = volunteerPubkey))
                loadMessages(conversation.id)
                loadConversations()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(sendError = e.message ?: "Failed to assign conversation")
                }
            }
        }
    }

    fun showAssignDialog() {
        _uiState.update { it.copy(showAssignDialog = true) }
        loadUsersForAssign()
    }

    fun dismissAssignDialog() {
        _uiState.update { it.copy(showAssignDialog = false) }
    }

    private fun loadUsersForAssign() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingVolunteers = true) }
            try {
                val response = apiService.getMemberDirectory()
                _uiState.update {
                    it.copy(
                        assignableVolunteers = response.members.filter { v -> v.status == SharedMemberDirectoryEntryStatus.Active },
                        isLoadingVolunteers = false,
                    )
                }
            } catch (_: Exception) {
                _uiState.update { it.copy(isLoadingVolunteers = false) }
            }
        }
    }

    /**
     * A message as the thread shows it, or null when this device could not open it:
     * it was sealed before this device was granted, or to readers it is not among.
     */
    private fun openedMessage(message: Message, outcome: ThreadOpenOutcome?, channelType: String): DecryptedMessage? =
        when (outcome) {
            is ThreadOpenOutcome.Opened -> DecryptedMessage(
                id = message.id,
                text = outcome.text,
                direction = message.direction?.value.orEmpty(),
                channelType = channelType,
                createdAt = message.createdAt,
                isRead = message.readAt != null,
                deliveryFailed = message.status == "failed",
            )
            is ThreadOpenOutcome.Failed -> {
                AppLog.w(TAG, "a message did not open", detail = "message=${message.id} code=${outcome.code}")
                null
            }
            ThreadOpenOutcome.NoKeyForThisDevice, null -> null
        }

    private companion object {
        const val TAG = "ConversationsViewModel"
    }
}
