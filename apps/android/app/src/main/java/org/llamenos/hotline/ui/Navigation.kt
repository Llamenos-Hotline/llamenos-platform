package org.llamenos.hotline.ui

import android.widget.Toast
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import org.llamenos.hotline.telephony.LinphoneService
import org.llamenos.hotline.telephony.SipRegistrar
import org.llamenos.hotline.telephony.rememberMicrophoneRequest
import androidx.hilt.navigation.compose.hiltViewModel
import org.llamenos.hotline.api.VersionChecker
import org.llamenos.hotline.ui.components.UpdateBanner
import org.llamenos.hotline.ui.components.UpdateRequiredScreen
import androidx.lifecycle.ViewModel
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import java.net.URLEncoder
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.ui.admin.AdminScreen
import org.llamenos.hotline.ui.admin.AdminSettingsScreenWithSidebar
import org.llamenos.hotline.ui.admin.AdminViewModel
import org.llamenos.hotline.ui.admin.SchemaBrowserScreen
import org.llamenos.hotline.ui.admin.ShiftDetailScreen
import org.llamenos.hotline.ui.admin.UserDetailScreen
import org.llamenos.hotline.ui.auth.AuthUiState
import org.llamenos.hotline.ui.auth.AuthViewModel
import org.llamenos.hotline.R
import org.llamenos.hotline.ui.auth.InviteRedeemScreen
import org.llamenos.hotline.ui.auth.InviteStage
import org.llamenos.hotline.ui.auth.InviteUiState
import org.llamenos.hotline.ui.auth.InviteViewModel
import org.llamenos.hotline.ui.calls.CallHistoryScreen
import org.llamenos.hotline.ui.calls.CallHistoryViewModel
import org.llamenos.hotline.ui.calls.IncomingCallScreen
import org.llamenos.hotline.ui.contacts.ContactsScreen
import org.llamenos.hotline.ui.contacts.ContactsViewModel
import org.llamenos.hotline.ui.contacts.ContactTimelineScreen
import org.llamenos.hotline.ui.contacts.ContactTimelineViewModel
import org.llamenos.hotline.ui.incidents.IncidentsScreen
import org.llamenos.hotline.ui.incidents.IncidentsViewModel
import org.llamenos.hotline.ui.reports.ReportCreateScreen
import org.llamenos.hotline.ui.reports.ReportDetailScreen
import org.llamenos.hotline.ui.reports.ReportTypePickerScreen
import org.llamenos.hotline.ui.reports.ReportsScreen
import org.llamenos.hotline.ui.reports.ReportsViewModel
import org.llamenos.hotline.ui.reports.TypedReportCreateScreen
import org.llamenos.hotline.ui.auth.LoginScreen
import org.llamenos.hotline.ui.auth.OnboardingScreen
import org.llamenos.hotline.ui.auth.PINSetScreen
import org.llamenos.hotline.ui.auth.PINUnlockScreen
import org.llamenos.hotline.ui.conversations.ConversationDetailScreen
import org.llamenos.hotline.ui.messaging.BlastsScreen
import org.llamenos.hotline.ui.conversations.ConversationsViewModel
import org.llamenos.hotline.ui.help.HelpScreen
import org.llamenos.hotline.ui.notes.NoteCreateScreen
import org.llamenos.hotline.ui.notes.NoteDetailScreen
import org.llamenos.hotline.ui.notes.NotesViewModel
import org.llamenos.hotline.ui.cases.CaseDetailScreen
import org.llamenos.hotline.ui.cases.CaseListScreen
import org.llamenos.hotline.ui.cases.CaseManagementViewModel
import org.llamenos.hotline.ui.events.CreateEventScreen
import org.llamenos.hotline.ui.events.EventDetailScreen
import org.llamenos.hotline.ui.events.EventListScreen
import org.llamenos.hotline.ui.events.EventsViewModel
import org.llamenos.hotline.ui.hubs.CreateHubScreen
import org.llamenos.hotline.ui.hubs.HubListScreen
import org.llamenos.hotline.ui.hubs.HubManagementViewModel
import org.llamenos.hotline.ui.hubsettings.HubCommunicationsScreen
import org.llamenos.hotline.ui.settings.ErasureRequestScreen
import org.llamenos.hotline.ui.auth.DeviceAccessEndedScreen
import org.llamenos.hotline.ui.auth.DeviceAccessViewModel
import org.llamenos.hotline.ui.auth.DeviceWipeReceiptScreen
import org.llamenos.hotline.ui.contacts.ContactDetailScreen
import org.llamenos.hotline.ui.contacts.ContactDetailViewModel
import org.llamenos.hotline.ui.providersetup.APIKeyProviderScreen
import org.llamenos.hotline.ui.providersetup.OAuthProviderScreen
import org.llamenos.hotline.ui.providersetup.PhoneNumberScreen
import org.llamenos.hotline.ui.providersetup.ProviderSetupScreen
import org.llamenos.hotline.ui.providersetup.SignalRegistrationScreen
import org.llamenos.hotline.ui.providersetup.WebhookConfirmationScreen
import org.llamenos.hotline.ui.triage.TriageScreen
import org.llamenos.hotline.ui.triage.TriageDetailScreen
import org.llamenos.hotline.ui.triage.TriageViewModel
import org.llamenos.hotline.ui.security.DeviceListScreen
import org.llamenos.hotline.ui.security.SessionListScreen
import org.llamenos.hotline.ui.security.SecurityEventsScreen
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.unit.dp

/**
 * Type-safe route definitions for the navigation graph.
 *
 * Each route is a sealed interface member with a unique [route] string.
 * This avoids raw string matching throughout the codebase.
 */
sealed interface LlamenosRoute {
    val route: String

    /** Hub URL input, device key import, or new identity creation. */
    data object Login : LlamenosRoute {
        override val route = "login"
    }

    /** Display generated device key for user to back up. */
    data object Onboarding : LlamenosRoute {
        override val route = "onboarding"
    }

    /** Set a new PIN (enter + confirm). */
    data object PINSet : LlamenosRoute {
        override val route = "pin_set"
    }

    /** Unlock with existing PIN. */
    data object PINUnlock : LlamenosRoute {
        override val route = "pin_unlock"
    }

    /** Redeem a validated invite with the device keys just created (enrollment). */
    data object InviteRedeem : LlamenosRoute {
        override val route = "invite_redeem"
    }

    /** Main screen with bottom navigation (Dashboard, Notes, Conversations, Shifts, Settings). */
    data object Main : LlamenosRoute {
        override val route = "main"
    }

    /** Note detail view. */
    data class NoteDetail(val noteId: String) : LlamenosRoute {
        override val route = "note/{noteId}"

        companion object {
            const val ROUTE_PATTERN = "note/{noteId}"
        }
    }

    /**
     * Note creation form, optionally linked to a conversation or call. A call travels
     * with the hub it belongs to (`hubId`): the note is filed there, whichever hub is
     * being browsed. Without `hubId` the active hub is used (call history is the
     * active hub's).
     */
    data object NoteCreate : LlamenosRoute {
        override val route = "note_create"
        const val ROUTE_PATTERN = "note_create?conversationId={conversationId}&callId={callId}&hubId={hubId}"

        /** The route to the editor on [callId] in [hubId]; both null opens it on no call. */
        fun forCall(callId: String?, hubId: String?): String {
            val query = listOfNotNull(
                callId?.let { "callId=${URLEncoder.encode(it, "UTF-8")}" },
                hubId?.let { "hubId=${URLEncoder.encode(it, "UTF-8")}" },
            )
            return if (query.isEmpty()) route else "$route?${query.joinToString("&")}"
        }
    }

    /** Conversation detail view. */
    data class ConversationDetail(val conversationId: String) : LlamenosRoute {
        override val route = "conversation/{conversationId}"

        companion object {
            const val ROUTE_PATTERN = "conversation/{conversationId}"
        }
    }

    /** Call history list. */
    data object CallHistory : LlamenosRoute {
        override val route = "call_history"
    }

    /** Reports list. */
    data object Reports : LlamenosRoute {
        override val route = "reports"
    }

    /** Report creation form (legacy, no report type). */
    data object ReportCreate : LlamenosRoute {
        override val route = "report_create"
    }

    /** Report type picker for template-driven report creation. */
    data object ReportTypePicker : LlamenosRoute {
        override val route = "report_type_picker"
    }

    /** Typed report creation form with template fields. */
    data class TypedReportCreate(val reportTypeId: String) : LlamenosRoute {
        override val route = "typed_report_create/$reportTypeId"

        companion object {
            const val ROUTE_PATTERN = "typed_report_create/{reportTypeId}"
        }
    }

    /** Contacts list. */
    data object Contacts : LlamenosRoute {
        override val route = "contacts"
    }

    /** Report detail view. */
    data class ReportDetail(val reportId: String) : LlamenosRoute {
        override val route = "report/{reportId}"

        companion object {
            const val ROUTE_PATTERN = "report/{reportId}"
        }
    }

    /** Contact timeline view. */
    data class ContactTimeline(val contactHash: String) : LlamenosRoute {
        override val route = "contact/{contactHash}"

        companion object {
            const val ROUTE_PATTERN = "contact/{contactHash}"
        }
    }

    /** Admin panel. */
    data object Admin : LlamenosRoute {
        override val route = "admin"
    }

    /** One admin section, opened from the admin sidebar drawer. */
    data class AdminSection(val section: String) : LlamenosRoute {
        override val route = "admin/section/$section"

        companion object {
            const val ROUTE_PATTERN = "admin/section/{${AdminViewModel.SECTION_ARG}}"
        }
    }

    /** Blasts (broadcast messages). */
    data object Blasts : LlamenosRoute {
        override val route = "blasts"
    }

    /** Help & Reference. */
    data object Incidents : LlamenosRoute {
        override val route = "incidents"
    }

    data object Help : LlamenosRoute {
        override val route = "help"
    }

    /** Volunteer detail/profile view. */
    data class VolunteerDetail(val pubkey: String) : LlamenosRoute {
        override val route = "volunteer/$pubkey"

        companion object {
            const val ROUTE_PATTERN = "volunteer/{pubkey}"
        }
    }

    /** Shift detail/assignment view. */
    data class ShiftDetail(val shiftId: String) : LlamenosRoute {
        override val route = "shift/$shiftId"

        companion object {
            const val ROUTE_PATTERN = "shift/{shiftId}"
        }
    }

    /** Case management list. */
    data object CaseList : LlamenosRoute {
        override val route = "cases"
    }

    /** Case detail view. */
    data class CaseDetail(val recordId: String) : LlamenosRoute {
        override val route = "case/$recordId"

        companion object {
            const val ROUTE_PATTERN = "case/{recordId}"
        }
    }

    /** Hub management list. */
    data object HubList : LlamenosRoute {
        override val route = "hubs"
    }

    /** Create a new hub. */
    data object HubCreate : LlamenosRoute {
        override val route = "hub_create"
    }

    /** Schema browser (read-only entity types). */
    data object SchemaBrowser : LlamenosRoute {
        override val route = "schema_browser"
    }

    /** Events list. */
    data object Events : LlamenosRoute {
        override val route = "events"
    }

    /** Event detail view. */
    data class EventDetail(val eventId: String) : LlamenosRoute {
        override val route = "event/$eventId"

        companion object {
            const val ROUTE_PATTERN = "event/{eventId}"
        }
    }

    /** Create a new event. */
    data object EventCreate : LlamenosRoute {
        override val route = "event_create"
    }

    /** Triage queue. */
    data object Triage : LlamenosRoute {
        override val route = "triage"
    }

    /** Triage report detail. */
    data class TriageDetail(val reportId: String) : LlamenosRoute {
        override val route = "triage/$reportId"

        companion object {
            const val ROUTE_PATTERN = "triage/{reportId}"
        }
    }

    /** Contact profile detail. */
    data class ContactDetail(val contactHash: String) : LlamenosRoute {
        override val route = "contact_detail/$contactHash"

        companion object {
            const val ROUTE_PATTERN = "contact_detail/{contactHash}"
        }
    }

    /** Provider setup screen. */
    data object ProviderSetup : LlamenosRoute {
        override val route = "provider_setup"
    }

    /** OAuth provider connection. */
    data class OAuthProvider(val providerName: String) : LlamenosRoute {
        override val route = "oauth_provider/$providerName"
        companion object {
            const val ROUTE_PATTERN = "oauth_provider/{providerName}"
        }
    }

    /** API key provider connection. */
    data class APIKeyProvider(val providerName: String) : LlamenosRoute {
        override val route = "api_key_provider/$providerName"
        companion object {
            const val ROUTE_PATTERN = "api_key_provider/{providerName}"
        }
    }

    /** Phone number management. */
    data class PhoneNumbers(val providerName: String) : LlamenosRoute {
        override val route = "phone_numbers/$providerName"
        companion object {
            const val ROUTE_PATTERN = "phone_numbers/{providerName}"
        }
    }

    /** Webhook confirmation. */
    data object WebhookConfirmation : LlamenosRoute {
        override val route = "webhook_confirmation"
    }

    /** Signal registration. */
    data object SignalRegistration : LlamenosRoute {
        override val route = "signal_registration"
    }

    /** Hub communications settings. */
    data object HubCommunications : LlamenosRoute {
        override val route = "hub_communications"
    }

    data object ErasureRequest : LlamenosRoute {
        override val route = "erasure_request"
    }

    data object DeviceWipe : LlamenosRoute {
        override val route = "device_wipe"
    }

    /** EP02: Device list (security tab). */
    data object SecurityDevices : LlamenosRoute {
        override val route = "security_devices"
    }

    /** EP02: Session list (security tab). */
    data object SecuritySessions : LlamenosRoute {
        override val route = "security_sessions"
    }

    /** EP02: Security events timeline. */
    data object SecurityEvents : LlamenosRoute {
        override val route = "security_events"
    }
}

/**
 * Root navigation composable for the llamenos app.
 *
 * Determines the start destination based on whether encrypted keys exist
 * in secure storage:
 * - Keys exist -> PINUnlock (user has previously set up)
 * - No keys -> Login (fresh install or after reset)
 *
 * The [AuthViewModel] is scoped to the NavHost so it survives screen
 * transitions within the auth flow. The [MainScreen] contains bottom
 * navigation with Dashboard, Notes, Conversations, Shifts, and Settings tabs.
 *
 * @param cryptoService Injected from [MainActivity] for determining auth state
 * @param webSocketService Injected for passing to MainScreen
 * @param keystoreService Injected for hub URL access in MainScreen
 */
@Composable
fun LlamenosNavigation(
    cryptoService: CryptoService,
    webSocketService: WebSocketService,
    keystoreService: KeystoreService,
    networkMonitor: NetworkMonitor,
    offlineQueue: OfflineQueue,
    versionChecker: VersionChecker,
    linphoneService: LinphoneService,
    sipRegistrar: SipRegistrar,
    pendingDeepLink: DeepLinkDestination? = null,
    onDeepLinkConsumed: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val navController = rememberNavController()
    val authViewModel: AuthViewModel = hiltViewModel()
    val uiState by authViewModel.uiState.collectAsState()
    val inviteViewModel: InviteViewModel = hiltViewModel()
    val inviteState by inviteViewModel.uiState.collectAsState()

    // Version check state
    var versionStatus by remember { mutableStateOf<VersionChecker.VersionStatus>(VersionChecker.VersionStatus.Unknown) }
    var showUpdateBanner by remember { mutableStateOf(false) }

    // Check API version compatibility on first composition
    LaunchedEffect(Unit) {
        val status = versionChecker.check()
        versionStatus = status
        when (status) {
            is VersionChecker.VersionStatus.UpdateAvailable -> showUpdateBanner = true
            else -> { /* no banner */ }
        }
    }

    var isDeviceWiped by remember { mutableStateOf(false) }
    var deviceWipeReason by remember { mutableStateOf("") }

    DeviceWipeEffect(
        webSocketService = webSocketService,
        keystoreService = keystoreService,
        cryptoService = cryptoService,
        offlineQueue = offlineQueue,
        sipRegistrar = sipRegistrar,
        onWiped = { reason ->
            isDeviceWiped = true
            deviceWipeReason = reason
        },
    )

    if (isDeviceWiped) {
        DeviceWipeReceiptScreen(
            reason = deviceWipeReason,
            modifier = Modifier,
        )
        return
    }

    // Force-update screen blocks the entire app
    if (versionStatus is VersionChecker.VersionStatus.ForceUpdate) {
        val hubUrl = keystoreService.retrieve(KeystoreService.KEY_HUB_URL) ?: ""
        UpdateRequiredScreen(hubUrl = hubUrl)
        return
    }

    // Determine start destination based on stored key presence
    val startDestination = if (uiState.hasStoredKeys) {
        LlamenosRoute.PINUnlock.route
    } else {
        LlamenosRoute.Login.route
    }

    SessionLockEffect(
        navController = navController,
        cryptoService = cryptoService,
        authViewModel = authViewModel,
        keystoreService = keystoreService,
    )

    // A validated invite continues to PIN set, where the device keys are created.
    LaunchedEffect(inviteState.stage) {
        if (inviteState.stage == InviteStage.VALID &&
            navController.currentDestination?.route == LlamenosRoute.Login.route
        ) {
            navController.navigate(LlamenosRoute.PINSet.route) {
                popUpTo(LlamenosRoute.Login.route) { inclusive = false }
            }
        }
    }

    // An invite link (`llamenos://hub-invite`) lands here whatever the app was doing —
    // cold start, warm start, any active hub — because it is about this device's first
    // account, not about a hub. It fills the login screen's invite field and brings
    // that screen up; the invite is validated against the hub when the person continues.
    val inviteLinkContext = LocalContext.current
    val inviteWhileSignedIn = stringResource(R.string.onboarding_invite_while_signed_in)
    LaunchedEffect(pendingDeepLink) {
        val link = pendingDeepLink as? DeepLinkDestination.HubInvite ?: return@LaunchedEffect
        onDeepLinkConsumed()
        if (uiState.hasStoredKeys) {
            // Redeeming mints new device keys over this device's own, so a device that
            // already holds an identity is told rather than moved (desktop does the same).
            Toast.makeText(inviteLinkContext, inviteWhileSignedIn, Toast.LENGTH_LONG).show()
            return@LaunchedEffect
        }
        inviteViewModel.updateInput(link.input)
        // An invite link names its hub when it is an https link; use it unless one is set.
        val linkHub = InviteViewModel.parseInvite(link.input)?.hubUrl
        if (linkHub != null && uiState.hubUrl.isBlank()) authViewModel.updateHubUrl(linkHub)
        if (navController.currentDestination?.route != LlamenosRoute.Login.route) {
            navController.navigate(LlamenosRoute.Login.route) { popUpTo(0) { inclusive = true } }
        }
    }

    val deviceAccessViewModel: DeviceAccessViewModel = hiltViewModel()
    val refusedSigner by deviceAccessViewModel.refusedSigner.collectAsState()
    val unlocked by cryptoService.unlockedState.collectAsState()
    // The refusal holds only for the key that was refused; a new identity starts clean.
    val accessEnded = unlocked && refusedSigner != null && refusedSigner == cryptoService.signingPubkeyHex

    Column(modifier = modifier) {
        // Soft-update banner (dismissible)
        if (showUpdateBanner) {
            UpdateBanner(onDismiss = { showUpdateBanner = false })
        }

        // Ringing inbound in-app call covers whatever screen is up — tabbed main screen,
        // detail page, or the PIN unlock screen after a lockscreen full-screen intent.
        // State comes from LinphoneService's IncomingCallTracker (driven by liblinphone's
        // onCallStateChanged), so this composes identically whether the app was already
        // foregrounded or just launched by the incoming-call notification.
        val ringingCall by linphoneService.incomingCallTracker.ringingCall.collectAsState()
        val ringing = ringingCall
        val isUnlockedWhileRinging = remember(ringing) { cryptoService.isUnlocked }

        // RECORD_AUDIO is a dangerous permission: the manifest entry grants nothing on its own.
        // Clocking in asks for it up front (ShiftsScreen), and this is the backstop — a grant
        // revoked since, or a device that clocked in before that existed. Answering without it
        // would connect a call the volunteer cannot be heard on, so the refusal is shown and the
        // call left ringing instead.
        val requestMicrophone = rememberMicrophoneRequest()
        var microphoneDenied by remember(ringing?.callId) { mutableStateOf(false) }

        Box(modifier = Modifier.weight(1f)) {
            NavigationTree(
                navController = navController,
                startDestination = startDestination,
                authViewModel = authViewModel,
                inviteViewModel = inviteViewModel,
                inviteState = inviteState,
                uiState = uiState,
                cryptoService = cryptoService,
                webSocketService = webSocketService,
                keystoreService = keystoreService,
                networkMonitor = networkMonitor,
                offlineQueue = offlineQueue,
                pendingDeepLink = pendingDeepLink,
                onDeepLinkConsumed = onDeepLinkConsumed,
            )
            // The server no longer accepts this device (#3945): nothing behind this can
            // reach it, so it covers the unlocked app until the user signs in again.
            if (accessEnded) {
                DeviceAccessEndedScreen(
                    onReconnect = deviceAccessViewModel::reconnect,
                    onLogout = { confirmed ->
                        authViewModel.destroyIdentity(confirmed)
                        inviteViewModel.reset()
                        navController.navigate(LlamenosRoute.Login.route) {
                            popUpTo(0) { inclusive = true }
                        }
                    },
                )
            }
            if (ringing != null) {
                IncomingCallScreen(
                    info = ringing,
                    isUnlocked = isUnlockedWhileRinging,
                    onAccept = {
                        requestMicrophone { granted ->
                            microphoneDenied = !granted
                            if (granted) linphoneService.acceptIncomingCall()
                        }
                    },
                    onDecline = { linphoneService.declineIncomingCall() },
                    microphoneDenied = microphoneDenied,
                )
            }
        }
    }
}

/**
 * The route tree, extracted so the incoming-call overlay can sit above it in a [Box].
 * (Kept as a private composable to keep [LlamenosNavigation]'s structure readable.)
 */
@Composable
private fun NavigationTree(
    navController: androidx.navigation.NavHostController,
    startDestination: String,
    authViewModel: AuthViewModel,
    inviteViewModel: InviteViewModel,
    inviteState: InviteUiState,
    uiState: AuthUiState,
    cryptoService: CryptoService,
    webSocketService: WebSocketService,
    keystoreService: KeystoreService,
    networkMonitor: NetworkMonitor,
    offlineQueue: OfflineQueue,
    pendingDeepLink: DeepLinkDestination?,
    onDeepLinkConsumed: () -> Unit,
) {
    NavHost(
        navController = navController,
        startDestination = startDestination,
    ) {
        composable(LlamenosRoute.Login.route) {
            LoginScreen(
                viewModel = authViewModel,
                onNavigateToPinSet = {
                    navController.navigate(LlamenosRoute.PINSet.route) {
                        popUpTo(LlamenosRoute.Login.route) { inclusive = false }
                    }
                },
                inviteState = inviteState,
                onInviteChange = { input ->
                    inviteViewModel.updateInput(input)
                    // An invite link names its hub; use it unless the user typed one.
                    val linkHub = InviteViewModel.parseInvite(input)?.hubUrl
                    if (linkHub != null && uiState.hubUrl.isBlank()) authViewModel.updateHubUrl(linkHub)
                },
                onSubmitInvite = inviteViewModel::validate,
            )
        }

        composable(LlamenosRoute.Onboarding.route) {
            OnboardingScreen(
                viewModel = authViewModel,
                onNavigateToPinSet = {
                    navController.navigate(LlamenosRoute.PINSet.route) {
                        // Clear onboarding from back stack -- device key should not be re-shown
                        popUpTo(LlamenosRoute.Onboarding.route) { inclusive = true }
                    }
                },
            )
        }

        composable(LlamenosRoute.PINSet.route) {
            PINSetScreen(
                viewModel = authViewModel,
                onAuthenticated = {
                    // Enrolling with an invite: register the new keys before entering the app.
                    val next = if (inviteState.stage == InviteStage.VALID) {
                        LlamenosRoute.InviteRedeem.route
                    } else {
                        LlamenosRoute.Main.route
                    }
                    navController.navigate(next) {
                        // Clear entire auth flow from back stack
                        popUpTo(0) { inclusive = true }
                    }
                },
            )
        }

        composable(LlamenosRoute.InviteRedeem.route) {
            InviteRedeemScreen(
                viewModel = inviteViewModel,
                onRedeemed = {
                    navController.navigate(LlamenosRoute.Main.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
            )
        }

        composable(LlamenosRoute.PINUnlock.route) {
            PINUnlockScreen(
                viewModel = authViewModel,
                onAuthenticated = {
                    navController.navigate(LlamenosRoute.Main.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
                onResetIdentity = {
                    navController.navigate(LlamenosRoute.Login.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
            )
        }

        composable(LlamenosRoute.Main.route) {
            // Handle pending deep link after reaching the main authenticated screen
            LaunchedEffect(pendingDeepLink) {
                val destination = pendingDeepLink ?: return@LaunchedEffect
                // An invite link is LlamenosNavigation's to consume; taking it here would
                // cancel the effect that handles it.
                if (destination is DeepLinkDestination.HubInvite) return@LaunchedEffect
                onDeepLinkConsumed()
                when (destination) {
                    is DeepLinkDestination.Cases ->
                        navController.navigate(LlamenosRoute.CaseList.route)
                    is DeepLinkDestination.CaseDetail ->
                        navController.navigate("case/${destination.id}")
                    is DeepLinkDestination.Notes ->
                        { /* Already on main — user can tap Notes tab */ }
                    is DeepLinkDestination.NoteDetail ->
                        navController.navigate("note/${destination.id}")
                    is DeepLinkDestination.CallHistory ->
                        navController.navigate(LlamenosRoute.CallHistory.route)
                    is DeepLinkDestination.CallDetail ->
                        navController.navigate(LlamenosRoute.CallHistory.route)
                    is DeepLinkDestination.Conversations ->
                        { /* Already on main — user can tap Conversations tab */ }
                    is DeepLinkDestination.ConversationDetail ->
                        navController.navigate("conversation/${destination.id}")
                    is DeepLinkDestination.Reports ->
                        navController.navigate(LlamenosRoute.Reports.route)
                    is DeepLinkDestination.ReportDetail ->
                        navController.navigate("report/${destination.id}")
                    is DeepLinkDestination.Settings ->
                        { /* Already on main — user can tap Settings tab */ }
                    is DeepLinkDestination.Admin ->
                        navController.navigate(LlamenosRoute.Admin.route)
                    // The incident push names a hub, but opening the view never switches
                    // to it: the view lists every member hub (multi-hub axiom).
                    is DeepLinkDestination.Incidents ->
                        navController.navigate(LlamenosRoute.Incidents.route)
                    is DeepLinkDestination.HubInvite -> Unit // returned above
                }
            }
            MainScreen(
                cryptoService = cryptoService,
                webSocketService = webSocketService,
                keystoreService = keystoreService,
                networkMonitor = networkMonitor,
                offlineQueue = offlineQueue,
                // The unlockedState observer above moves the UI to the unlock screen.
                onLock = { cryptoService.lock() },
                onLogout = { confirmed ->
                    authViewModel.destroyIdentity(confirmed)
                    inviteViewModel.reset()
                    navController.navigate(LlamenosRoute.Login.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
                onPanicWipe = { confirmed ->
                    authViewModel.destroyIdentity(confirmed)
                    inviteViewModel.reset()
                    navController.navigate(LlamenosRoute.Login.route) {
                        popUpTo(0) { inclusive = true }
                    }
                },
                onNavigateToNoteDetail = { noteId ->
                    navController.navigate("note/$noteId")
                },
                onNavigateToNoteCreate = { callId, hubId ->
                    navController.navigate(LlamenosRoute.NoteCreate.forCall(callId, hubId))
                },
                onNavigateToConversationDetail = { conversationId ->
                    navController.navigate("conversation/$conversationId")
                },
                onNavigateToAdmin = {
                    navController.navigate(LlamenosRoute.Admin.route)
                },
                onNavigateToCommunications = {
                    navController.navigate(LlamenosRoute.HubCommunications.route)
                },
                onNavigateToCallHistory = {
                    navController.navigate(LlamenosRoute.CallHistory.route)
                },
                onNavigateToReports = {
                    navController.navigate(LlamenosRoute.Reports.route)
                },
                onNavigateToContacts = {
                    navController.navigate(LlamenosRoute.Contacts.route)
                },
                onNavigateToCases = {
                    navController.navigate(LlamenosRoute.CaseList.route)
                },
                onNavigateToBlasts = {
                    navController.navigate(LlamenosRoute.Blasts.route)
                },
                onNavigateToHelp = {
                    navController.navigate(LlamenosRoute.Help.route)
                },
                onNavigateToErasure = {
                    navController.navigate(LlamenosRoute.ErasureRequest.route)
                },
                onNavigateToHubs = {
                    navController.navigate(LlamenosRoute.HubList.route)
                },
                onNavigateToEvents = {
                    navController.navigate(LlamenosRoute.Events.route)
                },
                onNavigateToTriage = {
                    navController.navigate(LlamenosRoute.Triage.route)
                },
                onNavigateToIncidents = {
                    navController.navigate(LlamenosRoute.Incidents.route)
                },
            )
        }

        composable(LlamenosRoute.NoteDetail.ROUTE_PATTERN) { backStackEntry ->
            val notesViewModel: NotesViewModel = mainScopedViewModel(navController, backStackEntry)
            val noteId = backStackEntry.arguments?.getString("noteId")
            // The list selects the note before navigating here; a deep link does not, and a
            // shared view model may still hold a DIFFERENT note — select by the route's id.
            LaunchedEffect(noteId) { noteId?.let(notesViewModel::selectNoteById) }
            NoteDetailScreen(
                viewModel = notesViewModel,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(
            LlamenosRoute.NoteCreate.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("conversationId") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                navArgument("callId") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                navArgument("hubId") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
            ),
        ) { backStackEntry ->
            val notesViewModel: NotesViewModel = mainScopedViewModel(navController, backStackEntry)
            val conversationId = backStackEntry.arguments?.getString("conversationId")
            val callId = backStackEntry.arguments?.getString("callId")
            val hubId = backStackEntry.arguments?.getString("hubId")
            NoteCreateScreen(
                viewModel = notesViewModel,
                onNavigateBack = { navController.popBackStack() },
                conversationId = conversationId,
                callId = callId,
                hubId = hubId,
            )
        }

        composable(LlamenosRoute.ConversationDetail.ROUTE_PATTERN) { backStackEntry ->
            val conversationsViewModel: ConversationsViewModel = mainScopedViewModel(navController, backStackEntry)
            val conversationId = backStackEntry.arguments?.getString("conversationId")
            LaunchedEffect(conversationId) { conversationId?.let(conversationsViewModel::openConversationById) }
            ConversationDetailScreen(
                viewModel = conversationsViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToNoteCreate = { conversationId ->
                    navController.navigate("note_create?conversationId=$conversationId")
                },
            )
        }

        // Sections replace one another above the admin panel, so back from any
        // section returns to the panel.
        val navigateToAdminSection: (String) -> Unit = { section ->
            navController.navigate(LlamenosRoute.AdminSection(section).route) {
                popUpTo(LlamenosRoute.Admin.route)
            }
        }

        composable(LlamenosRoute.Admin.route) {
            AdminScreen(
                onNavigateBack = { navController.popBackStack() },
                onNavigateToVolunteerDetail = { pubkey ->
                    navController.navigate("volunteer/$pubkey")
                },
                onNavigateToShiftDetail = { shiftId ->
                    navController.navigate("shift/$shiftId")
                },
                onNavigateToSchemaBrowser = {
                    navController.navigate(LlamenosRoute.SchemaBrowser.route)
                },
                onNavigateToAdminSection = navigateToAdminSection,
            )
        }

        composable(LlamenosRoute.AdminSection.ROUTE_PATTERN) {
            AdminSettingsScreenWithSidebar(
                onNavigateBack = { navController.popBackStack() },
                onNavigateToAdminSection = navigateToAdminSection,
            )
        }

        composable(LlamenosRoute.SchemaBrowser.route) {
            SchemaBrowserScreen(
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.VolunteerDetail.ROUTE_PATTERN) { backStackEntry ->
            val pubkey = backStackEntry.arguments?.getString("pubkey") ?: ""
            UserDetailScreen(
                pubkey = pubkey,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.ShiftDetail.ROUTE_PATTERN) { backStackEntry ->
            val shiftId = backStackEntry.arguments?.getString("shiftId") ?: ""
            ShiftDetailScreen(
                shiftId = shiftId,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.CallHistory.route) {
            val callHistoryViewModel: CallHistoryViewModel = hiltViewModel()
            CallHistoryScreen(
                viewModel = callHistoryViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToNoteCreate = { callId ->
                    navController.navigate("note_create?callId=$callId")
                },
            )
        }

        composable(LlamenosRoute.Reports.route) {
            val reportsViewModel: ReportsViewModel = hiltViewModel()
            ReportsScreen(
                viewModel = reportsViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToReportDetail = { reportId ->
                    navController.navigate("report/$reportId")
                },
                onNavigateToReportCreate = {
                    navController.navigate(LlamenosRoute.ReportCreate.route)
                },
                onNavigateToReportTypePicker = {
                    navController.navigate(LlamenosRoute.ReportTypePicker.route)
                },
            )
        }

        composable(LlamenosRoute.ReportCreate.route) {
            val reportsViewModel: ReportsViewModel = hiltViewModel()
            ReportCreateScreen(
                viewModel = reportsViewModel,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.ReportTypePicker.route) {
            val reportsViewModel: ReportsViewModel = hiltViewModel()
            ReportTypePickerScreen(
                viewModel = reportsViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToTypedReport = { reportTypeId ->
                    navController.navigate("typed_report_create/$reportTypeId")
                },
                onNavigateToLegacyReport = {
                    navController.navigate(LlamenosRoute.ReportCreate.route)
                },
            )
        }

        composable(
            LlamenosRoute.TypedReportCreate.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("reportTypeId") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val reportTypeId = backStackEntry.arguments?.getString("reportTypeId") ?: ""
            val reportsViewModel: ReportsViewModel = hiltViewModel()
            TypedReportCreateScreen(
                viewModel = reportsViewModel,
                reportTypeId = reportTypeId,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.ReportDetail.ROUTE_PATTERN) {
            val reportsViewModel: ReportsViewModel = hiltViewModel()
            ReportDetailScreen(
                viewModel = reportsViewModel,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.Contacts.route) {
            val contactsViewModel: ContactsViewModel = hiltViewModel()
            ContactsScreen(
                viewModel = contactsViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToTimeline = { contactHash ->
                    navController.navigate("contact/$contactHash")
                },
                onNavigateToDetail = { contactHash ->
                    navController.navigate("contact_detail/$contactHash")
                },
            )
        }

        composable(
            LlamenosRoute.ContactDetail.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("contactHash") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val contactHash = backStackEntry.arguments?.getString("contactHash") ?: ""
            val contactDetailViewModel: ContactDetailViewModel = hiltViewModel()
            LaunchedEffect(contactHash) {
                contactDetailViewModel.loadContact(contactHash)
            }
            ContactDetailScreen(
                viewModel = contactDetailViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToTimeline = { hash ->
                    navController.navigate("contact/$hash")
                },
            )
        }

        composable(LlamenosRoute.ContactTimeline.ROUTE_PATTERN) { backStackEntry ->
            val contactHash = backStackEntry.arguments?.getString("contactHash") ?: ""
            val timelineViewModel: ContactTimelineViewModel = hiltViewModel()
            LaunchedEffect(contactHash) {
                timelineViewModel.loadTimeline(contactHash)
            }
            ContactTimelineScreen(
                viewModel = timelineViewModel,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.Triage.route) {
            val triageViewModel: TriageViewModel = hiltViewModel()
            TriageScreen(
                viewModel = triageViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToDetail = { reportId ->
                    navController.navigate("triage/$reportId")
                },
            )
        }

        composable(
            LlamenosRoute.TriageDetail.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("reportId") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val reportId = backStackEntry.arguments?.getString("reportId") ?: ""
            val triageViewModel: TriageViewModel = hiltViewModel()
            LaunchedEffect(reportId) {
                triageViewModel.loadReportById(reportId)
            }
            TriageDetailScreen(
                viewModel = triageViewModel,
                reportId = reportId,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.Blasts.route) {
            BlastsScreen(
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.Incidents.route) {
            val incidentsViewModel: IncidentsViewModel = hiltViewModel()
            IncidentsScreen(
                viewModel = incidentsViewModel,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.Help.route) {
            HelpScreen(
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.CaseList.route) {
            val caseViewModel: CaseManagementViewModel = hiltViewModel()
            CaseListScreen(
                viewModel = caseViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToCaseDetail = { recordId ->
                    navController.navigate("case/$recordId")
                },
            )
        }

        composable(
            LlamenosRoute.CaseDetail.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("recordId") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val recordId = backStackEntry.arguments?.getString("recordId") ?: ""
            val caseViewModel: CaseManagementViewModel = hiltViewModel()
            CaseDetailScreen(
                viewModel = caseViewModel,
                recordId = recordId,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.HubList.route) {
            val hubViewModel: HubManagementViewModel = hiltViewModel()
            HubListScreen(
                viewModel = hubViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToCreateHub = {
                    navController.navigate(LlamenosRoute.HubCreate.route)
                },
            )
        }

        composable(LlamenosRoute.HubCreate.route) {
            val hubViewModel: HubManagementViewModel = hiltViewModel()
            CreateHubScreen(
                viewModel = hubViewModel,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.Events.route) {
            val eventsViewModel: EventsViewModel = hiltViewModel()
            EventListScreen(
                viewModel = eventsViewModel,
                onNavigateBack = { navController.popBackStack() },
                onNavigateToEventDetail = { eventId ->
                    navController.navigate("event/$eventId")
                },
                onNavigateToCreateEvent = {
                    navController.navigate(LlamenosRoute.EventCreate.route)
                },
            )
        }

        composable(
            LlamenosRoute.EventDetail.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("eventId") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val eventId = backStackEntry.arguments?.getString("eventId") ?: ""
            val eventsViewModel: EventsViewModel = hiltViewModel()
            EventDetailScreen(
                viewModel = eventsViewModel,
                eventId = eventId,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.EventCreate.route) {
            val eventsViewModel: EventsViewModel = hiltViewModel()
            CreateEventScreen(
                viewModel = eventsViewModel,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.ProviderSetup.route) {
            ProviderSetupScreen(
                onNavigateBack = { navController.popBackStack() },
                onNavigateToOAuth = { provider ->
                    navController.navigate("oauth_provider/$provider")
                },
                onNavigateToApiKey = { provider ->
                    navController.navigate("api_key_provider/$provider")
                },
                onNavigateToPhoneNumbers = { provider ->
                    navController.navigate("phone_numbers/$provider")
                },
                onNavigateToSignalRegistration = {
                    navController.navigate(LlamenosRoute.SignalRegistration.route)
                },
            )
        }

        composable(
            LlamenosRoute.OAuthProvider.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("providerName") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val providerName = backStackEntry.arguments?.getString("providerName") ?: ""
            OAuthProviderScreen(
                provider = providerName,
                onNavigateBack = { navController.popBackStack() },
                onOAuthComplete = { success, _ ->
                    if (success) {
                        navController.popBackStack()
                    }
                },
            )
        }

        composable(
            LlamenosRoute.APIKeyProvider.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("providerName") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val providerName = backStackEntry.arguments?.getString("providerName") ?: ""
            APIKeyProviderScreen(
                provider = providerName,
                onNavigateBack = { navController.popBackStack() },
                onConfigured = { navController.popBackStack() },
            )
        }

        composable(
            LlamenosRoute.PhoneNumbers.ROUTE_PATTERN,
            arguments = listOf(
                navArgument("providerName") {
                    type = NavType.StringType
                },
            ),
        ) { backStackEntry ->
            val providerName = backStackEntry.arguments?.getString("providerName") ?: ""
            PhoneNumberScreen(
                provider = providerName,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.WebhookConfirmation.route) {
            val webhookBaseUrl = keystoreService.retrieve(KeystoreService.KEY_HUB_URL) ?: ""
            WebhookConfirmationScreen(
                provider = "twilio",
                phoneNumber = "",
                webhookBaseUrl = webhookBaseUrl,
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.SignalRegistration.route) {
            SignalRegistrationScreen(
                onNavigateBack = { navController.popBackStack() },
            )
        }

        composable(LlamenosRoute.HubCommunications.route) {
            HubCommunicationsScreen(
                onNavigateBack = { navController.popBackStack() },
                onNavigateToProviderSetup = {
                    navController.navigate(LlamenosRoute.ProviderSetup.route)
                },
                onNavigateToPhoneNumbers = { provider ->
                    navController.navigate("phone_numbers/$provider")
                },
            )
        }

        composable(LlamenosRoute.ErasureRequest.route) {
            ErasureRequestScreen(
                modifier = Modifier.padding(0.dp),
            )
        }

        composable(LlamenosRoute.DeviceWipe.route) {
            DeviceWipeReceiptScreen(
                reason = "",
                modifier = Modifier.padding(0.dp),
            )
        }

        // EP02: Security screens

        composable(LlamenosRoute.SecurityDevices.route) {
            DeviceListScreen(
                devices = emptyList(),
                loading = true,
            )
        }

        composable(LlamenosRoute.SecuritySessions.route) {
            SessionListScreen(
                sessions = emptyList(),
                loading = true,
            )
        }

        composable(LlamenosRoute.SecurityEvents.route) {
            SecurityEventsScreen(
                events = emptyList(),
                loading = true,
                total = 0,
            )
        }
    }
}

/**
 * The view model the Main tabs show — the one scoped to the [LlamenosRoute.Main] entry,
 * which every note and conversation screen is pushed on top of.
 *
 * Those screens used to ask for their own (`hiltViewModel()` scopes to the CURRENT entry),
 * so each got an empty copy of what the tab had (#1705): a note saved from the editor
 * reloaded a list nobody was looking at, and the Notes tab showed "No notes" for a note the
 * server held; note detail and conversation detail opened with nothing selected, so a
 * conversation's thread was empty and Send did nothing. One list, one selection.
 */
@Composable
private inline fun <reified VM : ViewModel> mainScopedViewModel(
    navController: NavHostController,
    entry: NavBackStackEntry,
): VM {
    val mainEntry = remember(entry) { navController.getBackStackEntry(LlamenosRoute.Main.route) }
    return hiltViewModel(mainEntry)
}
