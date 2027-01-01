import SwiftUI

// MARK: - Tab

/// Tabs in the main authenticated view.
enum Tab: String, CaseIterable, Sendable {
    case dashboard
    case notes
    case cases
    case conversations
    case shifts
    case settings

    var title: String {
        switch self {
        case .dashboard: return NSLocalizedString("tab_dashboard", comment: "Dashboard")
        case .notes: return NSLocalizedString("tab_notes", comment: "Notes")
        case .cases: return NSLocalizedString("tab_cases", comment: "Cases")
        case .conversations: return NSLocalizedString("tab_conversations", comment: "Messages")
        case .shifts: return NSLocalizedString("tab_shifts", comment: "Shifts")
        case .settings: return NSLocalizedString("tab_settings", comment: "Settings")
        }
    }

    var icon: String {
        switch self {
        case .dashboard: return "house.fill"
        case .notes: return "note.text"
        case .cases: return "folder.fill"
        case .conversations: return "bubble.left.and.bubble.right"
        case .shifts: return "calendar"
        case .settings: return "gearshape"
        }
    }
}

// MARK: - MainTabView

/// The primary authenticated experience. Contains a `TabView` with six tabs:
/// Dashboard, Notes, Cases, Conversations, Shifts, and Settings. Shown when `authStatus == .unlocked`.
///
/// Each tab has its own `NavigationStack` so navigation state is preserved
/// when switching between tabs.
///
/// It also shows where a notification tap or `llamenos://` link leads (#4301): the tab,
/// and over it the item, as a ``LinkedScreenView``.
struct MainTabView: View {
    @Environment(AppState.self) private var appState
    @Environment(Router.self) private var router
    @State private var selectedTab: Tab = .dashboard
    @State private var conversationsViewModel: ConversationsViewModel?
    /// The one-time dictation / keyboard privacy notice (#3168), shown until dismissed.
    @State private var showDictationNotice = !DictationNoticeStore().isAcknowledged
    /// What a tap or link opened over its tab: an item, a screen, or that its hub could not
    /// be confirmed.
    @State private var linkedScreen: FollowedDeepLink?

    var body: some View {
        @Bindable var incidentService = appState.incidentService
        // The banners sit ABOVE the tabs in a VStack, the way `LlamenosApp` stacks its own
        // banners above `ContentView` — never in a `.safeAreaInset` on the TabView. A tab's
        // content does not inherit that inset: the dashboard's own top inset (title and Lock
        // button) was drawn underneath the banners, so an open incident or the first-unlock
        // dictation notice left the Lock button unreachable (#3168).
        VStack(spacing: 0) {
            // Held at their height while a finger is down: a banner landing mid-tap cannot
            // move a tab's Lock, Hang up or Log out out from under the finger (#4065).
            VStack(spacing: 0) {
                // Open incidents in any member hub — above every tab, never dismissable (rule V).
                IncidentBanner()
                RejectedWritesBanner()
                if showDictationNotice {
                    DictationPrivacyNoticeBanner {
                        DictationNoticeStore().acknowledge()
                        showDictationNotice = false
                    }
                }
            }
            .holdHeightWhilePressed()
            tabs
                .accessibilityIdentifier("main-tab-view")
                .sheet(item: $linkedScreen) { LinkedScreenView(followed: $0) }
        }
        .sheet(isPresented: $incidentService.isIncidentViewPresented) {
            IncidentsView()
        }
        .task(id: appState.hubContext.browsing) {
            await fetchUnreadCount()
        }
        // Runs when the tabs appear, so a link held through a lock opens after unlock.
        .task(id: router.pendingDeepLink) {
            await openPendingDeepLink()
        }
        // The incident view is its own sheet: a tap on its push must not find ours in the way.
        .onChange(of: incidentService.isIncidentViewPresented) { _, presented in
            if presented { linkedScreen = nil }
        }
    }

    private func openPendingDeepLink() async {
        guard let followed = await router.followPendingDeepLink(
            hubContext: appState.hubContext, membership: appState.hubMembershipService
        ) else { return }
        switch followed {
        case .link(let link):
            // Presenting the incident view is what fetches (IncidentsView's .task).
            appState.incidentService.isIncidentViewPresented = link == .incidents
            if let tab = link.tab { selectedTab = tab }
            linkedScreen = link.presentsScreen ? followed : nil
        case .hubUnconfirmed:
            appState.incidentService.isIncidentViewPresented = false
            linkedScreen = followed
        }
    }

    private var tabs: some View {
        TabView(selection: $selectedTab) {
            // Dashboard
            DashboardView()
                .tabItem {
                    Label(Tab.dashboard.title, systemImage: Tab.dashboard.icon)
                }
                .tag(Tab.dashboard)

            // Notes
            NotesView()
                .tabItem {
                    Label(Tab.notes.title, systemImage: Tab.notes.icon)
                }
                .tag(Tab.notes)

            // Cases
            CaseListView()
                .tabItem {
                    Label(Tab.cases.title, systemImage: Tab.cases.icon)
                }
                .tag(Tab.cases)
                .accessibilityIdentifier("cases-tab")

            // Conversations
            ConversationsView()
                .tabItem {
                    Label(Tab.conversations.title, systemImage: Tab.conversations.icon)
                }
                .tag(Tab.conversations)
                .badge(appState.unreadConversationCount)

            // Shifts
            ShiftsView()
                .tabItem {
                    Label(Tab.shifts.title, systemImage: Tab.shifts.icon)
                }
                .tag(Tab.shifts)

            // Settings
            SettingsView()
                .tabItem {
                    Label(Tab.settings.title, systemImage: Tab.settings.icon)
                }
                .tag(Tab.settings)
        }
        .tint(.brandPrimary)
    }

    // MARK: - Unread Count

    /// Fetch the unread conversation count for the tab badge — the active hub's, the same
    /// list the Conversations tab shows. Conversations are hub-scoped only (#2381).
    private func fetchUnreadCount() async {
        guard let hubId = appState.apiService.activeHubId else {
            await MainActor.run { appState.unreadConversationCount = 0 }
            return
        }
        do {
            let response: ConversationsListResponse = try await appState.apiService.request(
                method: "GET",
                path: APIService.hubPath(hubId, "/api/conversations")
            )
            let total = response.conversations.reduce(0) { $0 + $1.unreadCount }
            await MainActor.run {
                appState.unreadConversationCount = total
            }
        } catch {
            // Non-critical — leave badge count as-is
        }
    }
}

// MARK: - Preview

#if DEBUG
#Preview("Main Tab View") {
    MainTabView()
        .environment(AppState(hubContext: HubContext()))
        .environment(Router())
}
#endif
