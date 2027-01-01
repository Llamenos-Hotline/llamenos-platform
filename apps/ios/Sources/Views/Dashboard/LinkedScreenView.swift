import SwiftUI

// MARK: - LinkedScreenView

/// What a notification tap or `llamenos://` link opens over its tab (#4301): one item,
/// loaded by id from the active hub, a screen that no tab shows, or that the tapped hub
/// could not be confirmed.
struct LinkedScreenView: View {
    let followed: FollowedDeepLink

    @Environment(AppState.self) private var appState
    @Environment(HubContext.self) private var hubContext
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button(NSLocalizedString("common_close", comment: "Close")) { dismiss() }
                    .accessibilityIdentifier("linked-screen-close")
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)

            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("linked-screen")
    }

    @ViewBuilder
    private var content: some View {
        switch followed {
        case .link(let link): screen(link)
        case .hubUnconfirmed(let tap): hubUnconfirmed(tap)
        }
    }

    /// Retrying follows the tap again; this screen stays up until that has answered.
    @ViewBuilder
    private func hubUnconfirmed(_ tap: PendingDeepLink) -> some View {
        if router.pendingDeepLink == nil {
            BrandEmptyState(
                icon: "exclamationmark.triangle",
                title: NSLocalizedString("common_error", comment: "Error"),
                message: NSLocalizedString("errors_server_unavailable", comment: "Can't reach the server"),
                action: { router.open(tap.link, hubId: tap.hubId) },
                actionLabel: NSLocalizedString("common_retry", comment: "Retry"),
                actionAccessibilityID: "linked-hub-retry",
                accessibilityID: "linked-hub-unavailable"
            )
        } else {
            ProgressView()
        }
    }

    @ViewBuilder
    private func screen(_ link: DeepLink) -> some View {
        switch link {
        case .conversations(let id?):
            NavigationStack { ConversationDetailView(conversationId: id) }
        case .notes(let id?):
            note(id)
        case .cases(let id?):
            linkedCase(id)
        case .reports(let id?):
            report(id)
        case .reports(nil):
            NavigationStack { ReportsView() }
        case .calls(let id?) where appState.hasPermission("calls:read-history"):
            call(id)
        // Without the permission this is the history screen, which says so.
        case .calls:
            CallHistoryView()
        case .admin:
            admin
        // These lead to a tab or to the incident sheet, and are never presented here.
        case .dashboard, .shifts, .settings, .incidents, .notes(nil), .cases(nil), .conversations(nil):
            EmptyView()
        }
    }

    private func note(_ id: String) -> some View {
        LinkedItemView { () async throws -> (note: DecryptedNote, fields: [ProtocolCustomFieldDefinition])? in
            let vm = NotesViewModel(apiService: appState.apiService, cryptoService: appState.cryptoService)
            let note = await vm.findNote(id: id)
            if note == nil, let message = vm.errorMessage {
                throw LinkedItemLoadFailure(errorDescription: message)
            }
            return note.map { (note: $0, fields: vm.customFields) }
        } content: { item in
            NavigationStack { NoteDetailView(note: item.note, customFields: item.fields) }
        }
    }

    private func linkedCase(_ id: String) -> some View {
        LinkedItemView { () async throws -> (record: SharedRecordListResponseRecord, type: EntityType, viewModel: CaseManagementViewModel)? in
            let vm = CaseManagementViewModel(apiService: appState.apiService, cryptoService: appState.cryptoService)
            return try await vm.openRecord(id: id).map { (record: $0.0, type: $0.1, viewModel: vm) }
        } content: { item in
            // The selected record is the one a status change or an assignment refreshes.
            CaseDetailView(
                record: item.viewModel.selectedRecord ?? item.record,
                entityType: item.type,
                viewModel: item.viewModel,
                appState: appState
            )
        }
    }

    private func report(_ id: String) -> some View {
        LinkedItemView { () async throws -> (report: ReportConversation, viewModel: ReportsViewModel)? in
            let vm = ReportsViewModel(apiService: appState.apiService, cryptoService: appState.cryptoService)
            return try await vm.findReport(id: id).map { (report: $0, viewModel: vm) }
        } content: { item in
            NavigationStack { ReportDetailView(report: item.report, viewModel: item.viewModel) }
        }
    }

    private func call(_ id: String) -> some View {
        LinkedItemView { () async throws -> CallHistoryEntry? in
            let vm = CallHistoryViewModel(apiService: appState.apiService, cryptoService: appState.cryptoService)
            guard let hubId = hubContext.activeHubId else { return nil }
            return try await vm.findCall(id: id, hubId: hubId)
        } content: { call in
            NavigationStack { CallHistoryDetailView(call: call) }
        }
    }

    @ViewBuilder
    private var admin: some View {
        // The permission that offers the admin panel in Settings.
        if appState.hasPermission("audit:read") {
            NavigationStack { AdminTabView() }
        } else {
            BrandEmptyState(
                icon: "lock",
                title: NSLocalizedString("settings_admin", comment: "Admin Panel"),
                message: NSLocalizedString("errors_forbidden", comment: "No permission"),
                accessibilityID: "linked-screen-forbidden"
            )
        }
    }
}

// MARK: - LinkedItemView

/// Loads one item, then shows it — or says that it is gone, or why it could not be loaded,
/// with a retry.
private struct LinkedItemView<Item, Content: View>: View {
    let load: @MainActor () async throws -> Item?
    @ViewBuilder let content: (Item) -> Content

    @State var result: Result<Item?, any Error>?

    var body: some View {
        switch result {
        case nil:
            ProgressView()
                .accessibilityIdentifier("linked-item-loading")
                .task {
                    do {
                        result = .success(try await load())
                    } catch {
                        result = .failure(error)
                    }
                }
        case .success(let item?):
            content(item)
        case .success(nil):
            unavailable(NSLocalizedString("errors_not_found", comment: "This no longer exists."))
        case .failure(let error):
            // No result is the loading state, whose task loads again.
            unavailable(error.localizedDescription, retry: { result = nil })
        }
    }

    private func unavailable(_ message: String, retry: (() -> Void)? = nil) -> some View {
        BrandEmptyState(
            icon: "exclamationmark.triangle",
            title: NSLocalizedString("common_error", comment: "Error"),
            message: message,
            action: retry,
            actionLabel: NSLocalizedString("common_retry", comment: "Retry"),
            actionAccessibilityID: "linked-item-retry",
            accessibilityID: "linked-item-unavailable"
        )
    }
}
