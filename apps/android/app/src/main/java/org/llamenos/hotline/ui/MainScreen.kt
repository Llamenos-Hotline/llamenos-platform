package org.llamenos.hotline.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.hilt.navigation.compose.hiltViewModel
import org.llamenos.hotline.R
import org.llamenos.hotline.api.NetworkMonitor
import org.llamenos.hotline.api.WebSocketService
import org.llamenos.hotline.service.OfflineQueue
import org.llamenos.hotline.ui.auth.DestructionConfirmed
import org.llamenos.hotline.ui.components.OfflineBanner
import org.llamenos.hotline.ui.components.FirstUnlockTextInputNotice
import org.llamenos.hotline.ui.components.HoldBannersWhilePressed
import org.llamenos.hotline.ui.components.ImeWarning
import org.llamenos.hotline.ui.components.holdHeightWhilePressed
import org.llamenos.hotline.ui.incidents.IncidentBanner
import org.llamenos.hotline.ui.incidents.IncidentsViewModel
import org.llamenos.hotline.crypto.CacheKeys
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.ui.conversations.ConversationsScreen
import org.llamenos.hotline.ui.conversations.ConversationsViewModel
import org.llamenos.hotline.ui.dashboard.DashboardScreen
import org.llamenos.hotline.ui.dashboard.DashboardViewModel
import org.llamenos.hotline.ui.hubs.HubMembershipBanner
import org.llamenos.hotline.ui.hubs.HubSelectionViewModel
import org.llamenos.hotline.ui.notes.NotesScreen
import org.llamenos.hotline.ui.notes.NotesViewModel
import org.llamenos.hotline.ui.settings.BiometricSectionEvent
import org.llamenos.hotline.ui.settings.BiometricSectionState
import org.llamenos.hotline.ui.settings.BiometricSettingsViewModel
import org.llamenos.hotline.ui.settings.CallPreferenceViewModel
import org.llamenos.hotline.ui.settings.SettingsScreen
import org.llamenos.hotline.ui.shifts.ShiftsScreen
import org.llamenos.hotline.ui.shifts.ShiftsViewModel

/**
 * Bottom navigation tab definitions.
 *
 * Each tab has an icon, label resource, and test tag. The [ordinal] order
 * determines the tab position in the bottom navigation bar.
 */
private enum class MainTab(
    val icon: ImageVector,
    val labelRes: Int,
    val testTagValue: String,
) {
    DASHBOARD(Icons.Filled.Home, R.string.nav_dashboard, "nav-dashboard"),
    NOTES(Icons.Filled.Description, R.string.nav_notes, "nav-notes"),
    CONVERSATIONS(Icons.Filled.Chat, R.string.nav_conversations, "nav-conversations"),
    SHIFTS(Icons.Filled.CalendarMonth, R.string.nav_shifts, "nav-shifts"),
    SETTINGS(Icons.Filled.Settings, R.string.nav_settings, "nav-settings"),
}

/**
 * Main screen with Material 3 bottom navigation.
 *
 * This composable is shown after successful authentication and contains
 * five tabs: Dashboard, Notes, Conversations, Shifts, and Settings.
 * Each tab maintains its own ViewModel and state independently.
 *
 * The selected tab index survives configuration changes (rotation) via
 * [rememberSaveable]. The NavController for note detail/create is passed
 * through from the parent navigation graph.
 *
 * @param cryptoService Injected crypto service for identity info
 * @param webSocketService Injected WebSocket service for connection state
 * @param keystoreService Injected keystore for hub URL
 * @param onLock Callback to lock the app (clears key from memory)
 * @param onLogout Callback to fully logout (clears all data); receives the user's confirmation
 * @param onNavigateToNoteDetail Callback to navigate to note detail screen
 * @param onNavigateToNoteCreate Callback to open the note editor on a call (id and its hub id), or on none
 * @param onNavigateToConversationDetail Callback to navigate to conversation detail screen
 * @param onNavigateToAdmin Callback to navigate to admin panel
 */
@Composable
fun MainScreen(
    cryptoService: CryptoService,
    webSocketService: WebSocketService,
    keystoreService: KeystoreService,
    networkMonitor: NetworkMonitor,
    offlineQueue: OfflineQueue,
    onLock: () -> Unit,
    onLogout: (DestructionConfirmed) -> Unit,
    onPanicWipe: (DestructionConfirmed) -> Unit,
    onNavigateToNoteDetail: (String) -> Unit,
    onNavigateToNoteCreate: (callId: String?, hubId: String?) -> Unit,
    onNavigateToConversationDetail: (String) -> Unit,
    onNavigateToAdmin: () -> Unit,
    onNavigateToCommunications: () -> Unit = {},
    onNavigateToCallHistory: () -> Unit,
    onNavigateToReports: () -> Unit,
    onNavigateToContacts: () -> Unit,
    onNavigateToCases: () -> Unit,
    onNavigateToBlasts: () -> Unit,
    onNavigateToHelp: () -> Unit,
    onNavigateToErasure: () -> Unit = {},
    onNavigateToHubs: () -> Unit = {},
    onNavigateToEvents: () -> Unit = {},
    onNavigateToTriage: () -> Unit = {},
    onNavigateToIncidents: () -> Unit = {},
    onNavigateToSecurityDevices: () -> Unit = {},
    onNavigateToSecuritySessions: () -> Unit = {},
    onNavigateToSecurityEvents: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    var selectedTab by rememberSaveable { mutableIntStateOf(0) }
    val connectionState by webSocketService.connectionState.collectAsState()

    // ViewModels scoped to this composable's lifecycle
    val dashboardViewModel: DashboardViewModel = hiltViewModel()
    val hubChainViewModel: org.llamenos.hotline.ui.hubs.HubChainViewModel = hiltViewModel()
    val groupKeysViewModel: org.llamenos.hotline.ui.hubs.GroupKeysViewModel = hiltViewModel()
    val pendingAccessViewModel: org.llamenos.hotline.ui.hubs.PendingAccessViewModel = hiltViewModel()
    val notesViewModel: NotesViewModel = hiltViewModel()
    val conversationsViewModel: ConversationsViewModel = hiltViewModel()
    val shiftsViewModel: ShiftsViewModel = hiltViewModel()
    val biometricSettingsViewModel: BiometricSettingsViewModel = hiltViewModel()
    val biometricSettingsUiState by biometricSettingsViewModel.uiState.collectAsState()
    val callPreferenceViewModel: CallPreferenceViewModel = hiltViewModel()
    val callPreferenceState by callPreferenceViewModel.state.collectAsState()
    // Picks the hub to browse when none is chosen yet (#1340); refreshed by pull-to-refresh.
    val hubSelectionViewModel: HubSelectionViewModel = hiltViewModel()
    val membershipUnavailable by hubSelectionViewModel.membershipUnavailable.collectAsState()
    val ownFingerprint by pendingAccessViewModel.ownFingerprint.collectAsState()
    // Open incidents from every member hub (rule V): a banner above every tab.
    val incidentsViewModel: IncidentsViewModel = hiltViewModel()
    val incidentRows by incidentsViewModel.rows.collectAsState()
    LaunchedEffect(incidentsViewModel) { incidentsViewModel.beginSession() }
    // The hub notices' work runs once for the main screen, wherever the notices are drawn.
    org.llamenos.hotline.ui.hubs.HubChainLoader(hubChainViewModel)
    LaunchedEffect(pendingAccessViewModel) { pendingAccessViewModel.onMainScreenShown() }
    // The active hub's chain, key and pending-access notices. Each one appears only once a
    // network answer lands, often after the screen is first drawn (#4025).
    val hubNotices: @Composable () -> Unit = {
        org.llamenos.hotline.ui.hubs.HubChainBanner(hubChainViewModel)
        org.llamenos.hotline.ui.hubs.GroupKeysBanner(groupKeysViewModel)
        org.llamenos.hotline.ui.hubs.PendingAccessBanner(pendingAccessViewModel)
    }
    // The shell leaves composition on logout and on lock: neither keeps the last session's
    // incidents, nor lets a late read answer into the next one.
    DisposableEffect(incidentsViewModel) { onDispose { incidentsViewModel.endSession() } }

    // Every banner area in the shell keeps its height while a finger is down, so a banner
    // landing mid-tap cannot move Lock, Log out, Emergency wipe or Hang up out from under the
    // finger (#4065). See OneTapControls.kt.
    HoldBannersWhilePressed(modifier = modifier) {
        Scaffold(
            bottomBar = {
                NavigationBar(
                    modifier = Modifier.testTag("bottom-nav"),
                ) {
                    MainTab.entries.forEachIndexed { index, tab ->
                        NavigationBarItem(
                            selected = selectedTab == index,
                            onClick = { selectedTab = index },
                            icon = {
                                Icon(
                                    imageVector = tab.icon,
                                    contentDescription = stringResource(tab.labelRes),
                                )
                            },
                            label = { Text(stringResource(tab.labelRes)) },
                            modifier = Modifier.testTag(tab.testTagValue),
                        )
                    }
                }
            },
        ) { paddingValues ->
            Column(modifier = Modifier.padding(paddingValues)) {
                Column(modifier = Modifier.holdHeightWhilePressed()) {
                    OfflineBanner(networkMonitor, offlineQueue)
                    org.llamenos.hotline.ui.components.IdentitySetupBanner()
                    ImeWarning()
                    HubMembershipBanner(visible = membershipUnavailable, onRetry = hubSelectionViewModel::refresh)
                    IncidentBanner(rows = incidentRows, onOpen = onNavigateToIncidents)
                }
                // On the dashboard the hub notices scroll with the page instead (see its
                // `banners`). Above it, they would take height from its pull-to-refresh area,
                // which a pending member pulls to learn they were admitted. On a small screen that
                // left the area too short for a pull to cross its threshold. A notice arriving
                // late would also move the dashboard's top bar, with Lock on it, under a tap.
                // Elsewhere they sit above the tab, in at most a share of its height (#3971).
                val tab = MainTab.entries[selectedTab]
                val tabContent: @Composable () -> Unit = {
                    when (tab) {
                        MainTab.DASHBOARD -> {
                            DashboardScreen(
                                viewModel = dashboardViewModel,
                                notesViewModel = notesViewModel,
                                onLock = onLock,
                                onLogout = onLogout,
                                onNavigateToNotes = { selectedTab = MainTab.NOTES.ordinal },
                                onNavigateToNoteCreate = onNavigateToNoteCreate,
                                onNavigateToNoteDetail = onNavigateToNoteDetail,
                                onNavigateToCallHistory = onNavigateToCallHistory,
                                onNavigateToReports = onNavigateToReports,
                                onNavigateToContacts = onNavigateToContacts,
                                onNavigateToCases = onNavigateToCases,
                                onNavigateToBlasts = onNavigateToBlasts,
                                onNavigateToHelp = onNavigateToHelp,
                                onNavigateToHubs = onNavigateToHubs,
                                onNavigateToEvents = onNavigateToEvents,
                                onNavigateToTriage = onNavigateToTriage,
                                onRefresh = hubSelectionViewModel::refresh,
                                banners = {
                                    hubNotices()
                                    FirstUnlockTextInputNotice(store = keystoreService)
                                },
                            )
                        }

                        MainTab.NOTES -> {
                            NotesScreen(
                                viewModel = notesViewModel,
                                // The editor opens on the volunteer's own call when there is one
                                // (the one in progress, else the one that just ended), else on none.
                                onNavigateToCreate = {
                                    val call = dashboardViewModel.noteTargetCall()
                                    onNavigateToNoteCreate(call?.id, call?.hubId)
                                },
                                onNavigateToDetail = onNavigateToNoteDetail,
                            )
                        }

                        MainTab.CONVERSATIONS -> {
                            ConversationsScreen(
                                viewModel = conversationsViewModel,
                                onNavigateToDetail = onNavigateToConversationDetail,
                            )
                        }

                        MainTab.SHIFTS -> {
                            ShiftsScreen(
                                viewModel = shiftsViewModel,
                            )
                        }

                        MainTab.SETTINGS -> {
                            SettingsScreen(
                                signingPubkey = cryptoService.signingPubkeyHex ?: "",
                                ownFingerprint = ownFingerprint,
                                encryptionPubkey = cryptoService.encryptionPubkeyHex ?: "",
                                hubUrl = keystoreService.retrieve(KeystoreService.KEY_HUB_URL) ?: "",
                                connectionState = connectionState,
                                selectedTheme = keystoreService.retrieve(CacheKeys.THEME) ?: "system",
                                onThemeChange = { theme ->
                                    keystoreService.store(CacheKeys.THEME, theme)
                                },
                                selectedLanguage = keystoreService.retrieve(CacheKeys.LANGUAGE) ?: "en",
                                onLanguageChange = { lang ->
                                    keystoreService.store(CacheKeys.LANGUAGE, lang)
                                },
                                spokenLanguages = (keystoreService.retrieve(CacheKeys.SPOKEN_LANGUAGES) ?: "")
                                    .split(",").filter { it.isNotBlank() }.toSet(),
                                onSpokenLanguagesChange = { langs ->
                                    keystoreService.store(CacheKeys.SPOKEN_LANGUAGES, langs.joinToString(","))
                                },
                                notifyCalls = (keystoreService.retrieve(CacheKeys.NOTIFY_CALLS) ?: "true") == "true",
                                notifyShifts = (keystoreService.retrieve(CacheKeys.NOTIFY_SHIFTS) ?: "true") == "true",
                                notifyGeneral = (keystoreService.retrieve(CacheKeys.NOTIFY_GENERAL) ?: "true") == "true",
                                onNotifyCallsChange = { keystoreService.store(CacheKeys.NOTIFY_CALLS, it.toString()) },
                                onNotifyShiftsChange = { keystoreService.store(CacheKeys.NOTIFY_SHIFTS, it.toString()) },
                                onNotifyGeneralChange = { keystoreService.store(CacheKeys.NOTIFY_GENERAL, it.toString()) },
                                transcriptionEnabled = (keystoreService.retrieve(CacheKeys.TRANSCRIPTION_ENABLED) ?: "true") == "true",
                                transcriptionCanOptOut = (keystoreService.retrieve("transcription_can_optout") ?: "true") == "true",
                                onTranscriptionChange = { keystoreService.store(CacheKeys.TRANSCRIPTION_ENABLED, it.toString()) },
                                autoLockMinutes = (keystoreService.retrieve(CacheKeys.AUTO_LOCK_MINUTES) ?: "5").toIntOrNull() ?: 5,
                                onAutoLockChange = { keystoreService.store(CacheKeys.AUTO_LOCK_MINUTES, it.toString()) },
                                debugLogging = (keystoreService.retrieve(CacheKeys.DEBUG_LOGGING) ?: "false") == "true",
                                onDebugLoggingChange = { keystoreService.store(CacheKeys.DEBUG_LOGGING, it.toString()) },
                                onClearCache = {
                                    keystoreService.clearCache()
                                },
                                onLock = onLock,
                                onLogout = onLogout,
                                onPanicWipe = onPanicWipe,
                                onNavigateToCommunications = onNavigateToCommunications,
                                onNavigateToAdmin = onNavigateToAdmin,
                                onNavigateToErasure = onNavigateToErasure,
                                callPreferenceState = callPreferenceState,
                                onCallPreferenceEvent = callPreferenceViewModel::onEvent,
                                biometricState = BiometricSectionState(
                                    enrolled = biometricSettingsUiState.isEnrolled,
                                    verifyingPin = biometricSettingsUiState.isVerifyingPin,
                                    pinError = biometricSettingsUiState.pinError,
                                    statusMessage = biometricSettingsUiState.statusMessage,
                                    enrollCipher = biometricSettingsUiState.enrollCipher,
                                ),
                                onBiometricEvent = { event ->
                                    when (event) {
                                        is BiometricSectionEvent.SubmitPin ->
                                            biometricSettingsViewModel.beginEnrollment(event.pin)
                                        is BiometricSectionEvent.DismissPinDialog ->
                                            biometricSettingsViewModel.cancelEnrollment()
                                        is BiometricSectionEvent.EnrollSucceeded ->
                                            biometricSettingsViewModel.completeEnrollment(event.cipher)
                                        is BiometricSectionEvent.EnrollCancelled ->
                                            biometricSettingsViewModel.cancelEnrollment()
                                        is BiometricSectionEvent.Disable ->
                                            biometricSettingsViewModel.unenroll()
                                    }
                                },
                            )
                        }
                    }
                }
                if (tab == MainTab.DASHBOARD) tabContent() else NoticesAboveTab(notices = hubNotices, tab = tabContent)
            }
        }
    }
}
