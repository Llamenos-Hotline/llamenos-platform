import SwiftUI

/// Main dashboard screen shown after successful authentication. Uses a branded
/// ScrollView layout with hero shift card, activity stats, quick actions grid,
/// identity strip, and recent notes.
struct DashboardView: View {
    @Environment(AppState.self) private var appState
    @Environment(Router.self) private var router
    @Environment(HubContext.self) private var hubContext
    @State private var viewModelBox = ViewModelBox<DashboardViewModel>()
    /// The open screen that has a `NavigationStack` of its own (`hasOwnStack`).
    @State private var ownStackDestination: QuickActionDestination?
    /// The call a note is being written for, while the note editor is open.
    @State private var noteCall: CallReference?

    var body: some View {
        let vm = resolvedViewModel

        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    // What sits above Hang up and arrives on its own schedule (the offline queue,
                    // a ring on any member hub) is held at its height while a finger is down, so
                    // it cannot move Hang up out from under a tap (#4065).
                    VStack(spacing: 16) {
                        // Offline queue banner
                        OfflineBanner()

                        // Hidden identity for accessibility (BrandCard overlay blocks child identifiers)
                        if let signingPubkey = appState.cryptoService.signingPubkeyHex {
                            Text(signingPubkey)
                                .font(.brandMono(.caption))
                                .accessibilityIdentifier("dashboard-identity")
                                .frame(height: 0)
                                .clipped()
                        }

                        // 0. Calls that concern this volunteer (shown above everything): rings on
                        //    any member hub, the call they answered, and their call just ended.
                        ForEach(vm.ringingCalls) { call in
                            IncomingCallView(
                                call: call,
                                answerOnPhone: vm.answerOnPhoneCallIds.contains(call.id),
                                isAnswering: vm.answeringCallIds.contains(call.id),
                                onAnswer: { await vm.answerCall(call) }
                            )
                        }
                    }
                    .holdHeightWhilePressed()

                    if let call = vm.currentCall {
                        ActiveCallView(
                            call: call,
                            onHangup: { await vm.hangupCall() },
                            onReportSpam: { await vm.reportSpam() },
                            onBanAndHangup: { reason in await vm.banAndHangup(reason: reason) },
                            onQuickNote: { noteCall = call.reference }
                        )
                    }

                    if let ended = vm.endedCall {
                        EndedCallView(
                            onAddNote: { noteCall = ended },
                            onDismiss: { vm.dismissEndedCall() }
                        )
                    }

                    if let unsaved = vm.unsavedBanReason {
                        BanReasonUnsavedView(
                            reason: unsaved,
                            onDismiss: { vm.dismissUnsavedBanReason() }
                        )
                    }

                    // 1. Hero shift card
                    heroShiftCard(vm: vm)

                    // 2. Quick actions grid (early for reachability)
                    quickActionsGrid

                    // 3. Identity & connection strip
                    identityConnectionStrip

                    // 4. Activity stats row
                    activityStatsRow(vm: vm)

                    // 5. Recent notes section
                    if !vm.recentNotes.isEmpty {
                        recentNotesSection(vm: vm)
                    }

                    // 6. Error banner
                    if let error = vm.errorMessage {
                        errorBanner(error)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
            .navigationBarHidden(true)
            .accessibilityIdentifier("dashboard-title")
            .refreshable {
                await vm.refresh()
            }
            .safeAreaInset(edge: .top) {
                HStack {
                    Text(NSLocalizedString("dashboard_title", comment: "Dashboard"))
                        .font(.brand(.headline))
                        .fontWeight(.bold)
                    Spacer()
                    // Locks when the finger goes down: nothing that moves afterwards can drop it,
                    // and a press on Lock always locks (#4065).
                    Button {
                        appState.lockApp()
                    } label: {
                        Image(systemName: "lock.fill")
                            .foregroundStyle(Color.brandPrimary)
                    }
                    .buttonStyle(CommitOnPressButtonStyle())
                    .accessibilityIdentifier("lock-app")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(.bar)
            }
            .navigationDestination(for: QuickActionDestination.self) { quickActionScreen($0) }
            .navigationDestination(item: $ownStackDestination) { quickActionScreen($0) }
            // Keyed on the hubs the dashboard reads, not only the active one: shift state and
            // calls come from every member hub, and the member list arrives after launch.
            .task(id: vm.callHubIds) {
                await vm.loadDashboard()
                vm.startEventListener()
            }
            .onDisappear {
                vm.stopEventListener()
            }
            // The ended call's id is held in memory only: locking or logging out forgets it.
            .onChange(of: appState.authStatus) { _, status in
                if status != .unlocked { vm.clearCalls() }
            }
            .sheet(item: $noteCall) { call in
                NoteCreateSheet(initialCall: call, heldCalls: vm.heldCalls) { saved in
                    vm.noteSaved(for: saved)
                }
            }
        }
    }

    // MARK: - Hero Shift Card

    @ViewBuilder
    private func heroShiftCard(vm: DashboardViewModel) -> some View {
        BrandCard {
            VStack(spacing: 12) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            StatusDot(status: vm.readiness?.isRingTarget == true ? .active : .inactive, animated: vm.readiness?.isRingTarget == true)
                            Text(vm.readiness?.title ?? NSLocalizedString("dashboard_off_shift", comment: "Off Shift"))
                                .font(.brand(.headline))
                                .foregroundStyle(Color.brandForeground)
                        }
                        .accessibilityIdentifier("shift-status-text")

                        if let explanation = vm.readiness?.explanation {
                            Text(explanation)
                                .font(.brand(.footnote))
                                .foregroundStyle(Color.brandMutedForeground)
                                .accessibilityIdentifier("shift-readiness-explanation")
                        }

                        if vm.inAppCallsUnavailable { InAppCallsUnavailableNotice() }

                        if vm.readiness?.isRingTarget == true {
                            Text(vm.elapsedTimeDisplay)
                                .font(.brandMono(.title2))
                                .foregroundStyle(Color.statusActive)
                                .contentTransition(.numericText())
                                .accessibilityIdentifier("shift-elapsed-timer")
                        }
                    }

                    Spacer()

                    shiftStatusBadge(vm)
                }
            }
            .padding(16)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("shift-status-card")
    }

    // MARK: - Activity Stats Row

    @ViewBuilder
    private func activityStatsRow(vm: DashboardViewModel) -> some View {
        HStack(spacing: 12) {
            BrandCard {
                VStack(spacing: 4) {
                    Text("\(vm.activeCallCount)")
                        .font(.brand(.title))
                        .fontWeight(.bold)
                        .foregroundStyle(Color.brandPrimary)
                        .contentTransition(.numericText())
                        .accessibilityIdentifier("active-call-count")
                    Text(NSLocalizedString("dashboard_calls", comment: "Calls"))
                        .font(.brand(.caption))
                        .foregroundStyle(Color.brandMutedForeground)
                }
                .frame(maxWidth: .infinity)
                .padding(12)
            }
            .accessibilityIdentifier("active-calls-card")

            BrandCard {
                VStack(spacing: 4) {
                    Text("\(vm.recentNoteCount)")
                        .font(.brand(.title))
                        .fontWeight(.bold)
                        .foregroundStyle(Color.brandAccent)
                        .contentTransition(.numericText())
                        .accessibilityIdentifier("recent-note-count")
                    Text(NSLocalizedString("dashboard_notes", comment: "Notes"))
                        .font(.brand(.caption))
                        .foregroundStyle(Color.brandMutedForeground)
                }
                .frame(maxWidth: .infinity)
                .padding(12)
            }
            .accessibilityIdentifier("recent-notes-card")
        }
    }

    // MARK: - Quick Actions Grid

    private var quickActionsGrid: some View {
        Grid(horizontalSpacing: 12, verticalSpacing: 12) {
            GridRow {
                quickActionCard(
                    title: NSLocalizedString("dashboard_reports", comment: "Reports"),
                    icon: "doc.text.fill",
                    destination: .reports,
                    accessibilityID: "dashboard-reports-action"
                )

                quickActionCard(
                    title: NSLocalizedString("dashboard_cases", comment: "Cases"),
                    icon: "folder.fill",
                    destination: .cases,
                    accessibilityID: "dashboard-cases-action"
                )
            }

            // Two per row, whichever of the remaining screens this user may open.
            let restricted = restrictedQuickActions
            ForEach(Array(stride(from: 0, to: restricted.count, by: 2)), id: \.self) { start in
                GridRow {
                    ForEach(restricted[start..<min(start + 2, restricted.count)]) { action in
                        quickActionCard(
                            title: action.title,
                            icon: action.icon,
                            destination: action.destination,
                            accessibilityID: action.accessibilityID
                        )
                    }
                }
            }
        }
    }

    private struct QuickAction: Identifiable {
        let title: String
        let icon: String
        let destination: QuickActionDestination
        let accessibilityID: String
        var id: String { accessibilityID }
    }

    /// Quick actions for screens only some roles can use, each shown only with the
    /// permission its screen's API requires (apps/worker/routes: calls history →
    /// calls:read-history, contacts-v2 → contacts:view, blasts → blasts:read, records
    /// triage → reports:triage). They were all gated on settings:read, which every
    /// volunteer holds, so volunteers were offered screens the server then refused with
    /// a 403. Help has no permission and is always shown.
    private var restrictedQuickActions: [QuickAction] {
        let actions: [(permission: String?, action: QuickAction)] = [
            ("calls:read-history", QuickAction(
                title: NSLocalizedString("dashboard_call_history", comment: "Call History"),
                icon: "clock.arrow.circlepath",
                destination: .callHistory,
                accessibilityID: "dashboard-call-history-action"
            )),
            ("contacts:view", QuickAction(
                title: NSLocalizedString("dashboard_contacts", comment: "Contacts"),
                icon: "person.crop.circle.badge.clock",
                destination: .contacts,
                accessibilityID: "dashboard-contacts-action"
            )),
            ("blasts:read", QuickAction(
                title: NSLocalizedString("dashboard_blasts", comment: "Message Blasts"),
                icon: "megaphone.fill",
                destination: .blasts,
                accessibilityID: "dashboard-blasts-action"
            )),
            ("reports:triage", QuickAction(
                title: NSLocalizedString("dashboard_triage", comment: "Triage"),
                icon: "tray.and.arrow.down.fill",
                destination: .triage,
                accessibilityID: "dashboard-triage-action"
            )),
            (nil, QuickAction(
                title: NSLocalizedString("dashboard_help", comment: "Help"),
                icon: "questionmark.circle.fill",
                destination: .help,
                accessibilityID: "dashboard-help-action"
            )),
        ]
        return actions
            .filter { $0.permission.map(appState.hasPermission) ?? true }
            .map { $0.action }
    }

    @ViewBuilder
    private func quickActionScreen(_ destination: QuickActionDestination) -> some View {
        switch destination {
        case .reports:
            ReportsView()
        case .cases:
            CaseListView()
        case .contacts:
            ContactsView()
        case .blasts:
            BlastsView()
        case .help:
            HelpView()
        case .triage:
            TriageListView()
        case .callHistory:
            CallHistoryView()
        }
    }

    /// A card that opens `destination`.
    ///
    /// The screen is pushed as a value, like the rows inside it. Pushed by an item binding, it
    /// was pushed again on top of every row opened from it, so no report, triage report or
    /// contact could be opened from here. A screen with a stack of its own is the reverse:
    /// pushed as a value it never appears, and it pushes its rows on its own stack.
    @ViewBuilder
    private func quickActionCard(title: String, icon: String, destination: QuickActionDestination, accessibilityID: String) -> some View {
        Group {
            if destination.hasOwnStack {
                Button {
                    ownStackDestination = destination
                } label: {
                    quickActionLabel(title: title, icon: icon)
                }
            } else {
                NavigationLink(value: destination) {
                    quickActionLabel(title: title, icon: icon)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(accessibilityID)
    }

    private func quickActionLabel(title: String, icon: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.title2)
                .foregroundStyle(Color.brandPrimary)
            Text(title)
                .font(.brand(.caption))
                .fontWeight(.medium)
                .foregroundStyle(Color.brandForeground)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
        .padding(.horizontal, 16)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(Color.brandCard)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.brandBorder, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.04), radius: 2, y: 1)
    }

    // MARK: - Identity & Connection Strip

    private var identityConnectionStrip: some View {
        BrandCard(padding: 12) {
            VStack(spacing: 8) {
                if let signingPubkey = appState.cryptoService.signingPubkeyHex {
                    CopyableField(
                        label: NSLocalizedString("dashboard_identity", comment: "Identity"),
                        value: signingPubkey
                    )
                }

                Divider()

                HStack {
                    StatusDot(status: connectionDotState, animated: appState.webSocketService.connectionState == .connected)
                    Text(appState.webSocketService.connectionState.displayText)
                        .font(.brand(.caption))
                        .foregroundStyle(Color.brandMutedForeground)

                    Spacer()

                    if let hubURL = appState.authService.hubURL {
                        Text(hubURL)
                            .font(.brand(.caption))
                            .foregroundStyle(Color.brandMutedForeground)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .accessibilityIdentifier("connection-status")
            }
        }
        .accessibilityIdentifier("dashboard-connection-card")
    }

    private var connectionDotState: StatusDot.Status {
        switch appState.webSocketService.connectionState {
        case .connected: return .active
        case .connecting, .subscribing, .reconnecting(_): return .warning
        case .disconnected: return .inactive
        }
    }

    // MARK: - Recent Notes Section

    @ViewBuilder
    private func recentNotesSection(vm: DashboardViewModel) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(NSLocalizedString("dashboard_recent_notes", comment: "Recent Notes"))
                .font(.brand(.headline))
                .foregroundStyle(Color.brandForeground)
                .padding(.leading, 4)

            ForEach(vm.recentNotes.prefix(3)) { note in
                BrandCard {
                    HStack(alignment: .top, spacing: 10) {
                        Text(note.preview)
                            .font(.brand(.caption))
                            .foregroundStyle(Color.brandForeground)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        VStack(alignment: .trailing, spacing: 2) {
                            Text(note.createdAt.formatted(date: .omitted, time: .shortened))
                                .font(.brand(.footnote))
                                .foregroundStyle(Color.brandMutedForeground)

                            HStack(spacing: 4) {
                                if note.hasCall {
                                    Image(systemName: "phone.fill")
                                        .font(.caption2)
                                        .foregroundStyle(Color.brandPrimary)
                                }
                                if note.hasConversation {
                                    Image(systemName: "message.fill")
                                        .font(.caption2)
                                        .foregroundStyle(Color.statusActive)
                                }
                            }
                        }
                    }
                    .padding(12)
                }
                .accessibilityIdentifier("recent-note-\(note.id)")
            }
        }
    }

    // MARK: - Error Banner

    private func errorBanner(_ error: String) -> some View {
        BrandCard {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(Color.brandAccent)
                Text(error)
                    .font(.brand(.footnote))
                    .foregroundStyle(Color.brandMutedForeground)
            }
            .padding(12)
        }
        .accessibilityIdentifier("dashboard-error")
    }

    // MARK: - Quick Action Destination

    enum QuickActionDestination: Hashable {
        case reports
        case cases
        case contacts
        case blasts
        case help
        case triage
        case callHistory

        /// Whether the screen's body is a `NavigationStack`.
        var hasOwnStack: Bool {
            switch self {
            case .cases, .callHistory: return true
            case .reports, .contacts, .blasts, .help, .triage: return false
            }
        }
    }

    // MARK: - Shift Status Badge

    @ViewBuilder
    private func shiftStatusBadge(_ vm: DashboardViewModel) -> some View {
        if let readiness = vm.readiness {
            if readiness.isRingTarget, vm.currentCall != nil {
                Text(NSLocalizedString("badge_on_call", comment: "On Call"))
                    .font(.brand(.caption))
                    .fontWeight(.semibold)
                    .foregroundStyle(.blue)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(Color.blue.opacity(0.15)))
            } else if readiness.isRingTarget {
                Text(NSLocalizedString("badge_on_shift", comment: "On Shift"))
                    .font(.brand(.caption))
                    .fontWeight(.semibold)
                    .foregroundStyle(.green)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(Color.green.opacity(0.15)))
            } else {
                // Not a ring target: say so, whatever else is true (scheduled, clocked in).
                Text(NSLocalizedString("badge_off_shift", comment: "Off Shift"))
                    .font(.brand(.caption))
                    .fontWeight(.semibold)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(Color(.systemGray5)))
            }
        } else if vm.isLoading {
            ProgressView()
                .scaleEffect(0.7)
        } else {
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(.red)
        }
    }

    // MARK: - ViewModel Resolution

    private var resolvedViewModel: DashboardViewModel {
        if let vm = viewModelBox.value {
            return vm
        }
        let vm = DashboardViewModel(
            apiService: appState.apiService,
            cryptoService: appState.cryptoService,
            webSocketService: appState.webSocketService,
            hubContext: hubContext,
            shiftClockService: appState.shiftClockService
        )
        viewModelBox.value = vm
        return vm
    }
}

// MARK: - Preview

#if DEBUG
#Preview("Dashboard - Off Shift") {
    NavigationStack {
        DashboardView()
            .environment(AppState(hubContext: HubContext()))
            .environment(Router())
    }
}
#endif
