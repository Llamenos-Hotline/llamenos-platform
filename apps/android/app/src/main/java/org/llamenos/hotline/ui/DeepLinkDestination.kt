package org.llamenos.hotline.ui

/**
 * Sealed hierarchy representing deep link navigation destinations
 * parsed from `llamenos://` URIs. Consumed by [LlamenosNavigation]
 * to navigate to the correct screen after authentication.
 */
sealed interface DeepLinkDestination {
    data object Cases : DeepLinkDestination
    data class CaseDetail(val id: String) : DeepLinkDestination
    data object Notes : DeepLinkDestination
    data class NoteDetail(val id: String) : DeepLinkDestination
    data object CallHistory : DeepLinkDestination
    data class CallDetail(val id: String) : DeepLinkDestination
    data object Conversations : DeepLinkDestination
    data class ConversationDetail(val id: String) : DeepLinkDestination
    data object Reports : DeepLinkDestination
    data class ReportDetail(val id: String) : DeepLinkDestination
    data object Settings : DeepLinkDestination
    data object Admin : DeepLinkDestination
    /**
     * An invite link opened on a device that may not have an account yet
     * (`llamenos://hub-invite?code=<uuid>`, where the invite page's "Open in app"
     * button lands). [input] is the link exactly as received, never a trusted code:
     * it is handed to the login screen's invite field and validated against the hub
     * when the person continues, the same path as a pasted code. A malformed or
     * missing code therefore reaches the same "invalid invite" error as a typed one.
     */
    data class HubInvite(val input: String) : DeepLinkDestination
    /** The incident view — opened by tapping the content-free incident push. */
    data object Incidents : DeepLinkDestination
}
