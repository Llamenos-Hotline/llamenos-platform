import SwiftUI

/// Admin view for managing cross-hub platform-scoped bans.
/// Platform bans apply across ALL hubs. Hub admins with appropriate
/// permissions can promote hub-scoped bans to platform scope.
struct PlatformBansView: View {
    @Bindable var viewModel: AdminViewModel
    @State private var pendingDeletion: PendingDeletion?

    var body: some View {
        ZStack {
            switch viewModel.platformBansPhase {
            case .loading:
                loadingState
            case .failed(let message):
                LoadFailedView(message: message) { await viewModel.loadPlatformBans() }
            case .empty:
                emptyState
            case .content:
                banList
            }
        }
        .actionFailureAlert($viewModel.errorMessage, isSuppressed: viewModel.showAddPlatformBanSheet)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    viewModel.showAddPlatformBanSheet = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.body)
                        .foregroundStyle(Color.brandPrimary)
                }
                .accessibilityIdentifier("add-platform-ban-button")
            }
        }
        .searchable(
            text: $viewModel.platformBanSearchQuery,
            prompt: NSLocalizedString("ban_list_phone_number", comment: "Phone Number")
        )
        .onSubmit(of: .search) {
            Task { await viewModel.searchPlatformBans() }
        }
        .sheet(isPresented: $viewModel.showAddPlatformBanSheet, onDismiss: { viewModel.errorMessage = nil }) {
            addPlatformBanSheet
        }
        .refreshable {
            await viewModel.loadPlatformBans()
        }
        .task {
            await viewModel.loadPlatformBans()
        }
        .deletionConfirmation($pendingDeletion) { confirmed in
            Task { await viewModel.removePlatformBan(id: confirmed.targetId, confirmed: confirmed) }
        }
        .navigationTitle(NSLocalizedString("platform_bans_title", comment: "Platform Bans"))
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("platform-bans-view")
    }

    // MARK: - Ban List

    private var banList: some View {
        List {
            LoadFailureSection(message: viewModel.platformBansLoad.failure) { await viewModel.loadPlatformBans() }

            if !viewModel.platformBanSearchResults.isEmpty {
                Section(header: Text(NSLocalizedString("platform_bans_search_title", comment: "Search Results"))) {
                    ForEach(viewModel.platformBanSearchResults) { (ban: SearchBansResponseBan) in
                        BanRowView(ban: ban) {}
                            .overlay(alignment: .topTrailing) {
                                BadgeView(
                                    text: ban.hubID == nil
                                        ? NSLocalizedString("platform_bans_scope_platform", comment: "Platform")
                                        : NSLocalizedString("platform_bans_scope_hub", comment: "Hub"),
                                    icon: ban.hubID == nil ? "globe" : "building.2",
                                    color: ban.hubID == nil ? .purple : .blue,
                                    style: .subtle
                                )
                            }
                    }
                }
            }

            Section(header: Text(NSLocalizedString("platform_bans_title", comment: "Platform Bans"))) {
                ForEach(viewModel.platformBans) { ban in
                    BanRowView(ban: ban) {
                        // A platform ban carries no free text (#2191): the dialog names it by the start of
                        // its digest, as its row does.
                        pendingDeletion = PendingDeletion(.platformBan, targetId: ban.id, subject: String(ban.phoneHash.prefix(12)))
                    }
                    .accessibilityIdentifier("platform-ban-row-\(ban.id)")
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    // MARK: - Add Platform Ban Sheet

    private var addPlatformBanSheet: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(NSLocalizedString("ban_list_phone_number", comment: "Phone Number"))
                            .font(.brand(.caption))
                            .foregroundStyle(.secondary)
                            .textCase(.uppercase)

                        // Only the number's ban digest is ever sent (#2759, AdminViewModel).
                        TextField(
                            NSLocalizedString("ban_list_phone_number", comment: "Phone Number"),
                            text: $viewModel.newPlatformBanPhone
                        )
                        .font(.brandMono(.body))
                        .keyboardType(.phonePad)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityIdentifier("platform-ban-phone-input")
                    }
                } header: {
                    Text(NSLocalizedString("platform_bans_create_button", comment: "Create Platform Ban"))
                } footer: {
                    Text(NSLocalizedString(
                        "platform_bans_description",
                        comment: "Bans that apply across all hubs"
                    ))
                    .font(.brand(.caption))
                }

                if let error = viewModel.errorMessage {
                    Section {
                        Text(error)
                            .font(.brand(.footnote))
                            .foregroundStyle(Color.brandDestructive)
                    }
                }
            }
            .navigationTitle(NSLocalizedString("platform_bans_create_button", comment: "Create Platform Ban"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("cancel", comment: "Cancel")) {
                        viewModel.newPlatformBanPhone = ""
                        viewModel.showAddPlatformBanSheet = false
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("admin_ban_submit", comment: "Add Ban")) {
                        Task { await viewModel.addPlatformBan() }
                    }
                    .fontWeight(.semibold)
                    .disabled(viewModel.newPlatformBanPhone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    // MARK: - Empty / Loading

    private var emptyState: some View {
        ContentUnavailableView {
            Label(
                NSLocalizedString("platform_bans_empty_state", comment: "No platform-scoped bans"),
                systemImage: "hand.raised"
            )
        } description: {
            Text(NSLocalizedString(
                "platform_bans_empty_state_description",
                comment: "Platform bans block callers across all hubs."
            ))
        } actions: {
            Button {
                viewModel.showAddPlatformBanSheet = true
            } label: {
                Text(NSLocalizedString("platform_bans_create_button", comment: "Create Platform Ban"))
            }
            .buttonStyle(.bordered)
        }
    }

    private var loadingState: some View {
        VStack(spacing: 16) {
            ProgressView()
                .scaleEffect(1.2)
            Text(NSLocalizedString("admin_loading_bans", comment: "Loading ban list..."))
                .font(.brand(.subheadline))
                .foregroundStyle(Color.brandMutedForeground)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
