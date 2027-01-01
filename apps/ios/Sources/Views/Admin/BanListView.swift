import SwiftUI

// MARK: - BanListView

/// Admin view for managing the ban list. Shows each ban's reason and date
/// and allows adding/removing bans.
struct BanListView: View {
    @Bindable var viewModel: AdminViewModel
    @State private var pendingDeletion: PendingDeletion?
    @Environment(HubContext.self) private var hubContext

    var body: some View {
        ZStack {
            switch viewModel.bansPhase {
            case .loading:
                loadingState
            case .failed(let message):
                LoadFailedView(message: message) { await viewModel.loadBans() }
            case .empty:
                emptyState
            case .content:
                banList
            }
        }
        .actionFailureAlert($viewModel.errorMessage, isSuppressed: viewModel.showAddBanSheet)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    viewModel.openAddBanSheet()
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.body)
                        .foregroundStyle(Color.brandPrimary)
                }
                .accessibilityIdentifier("add-ban-button")
                .accessibilityLabel(NSLocalizedString("admin_add_ban", comment: "Add Ban"))
            }
        }
        .sheet(isPresented: $viewModel.showAddBanSheet, onDismiss: { viewModel.errorMessage = nil }) {
            addBanSheet
        }
        .refreshable {
            await viewModel.loadBans()
        }
        .onChange(of: hubContext.browsing) {
            // A question about the last hub's ban must not be answered in this one.
            pendingDeletion = nil
        }
        .task(id: hubContext.browsing) {
            await viewModel.loadBans()
        }
        .deletionConfirmation($pendingDeletion) { confirmed in
            Task { await viewModel.removeBan(id: confirmed.targetId, confirmed: confirmed) }
        }
    }

    // MARK: - Ban List

    private var banList: some View {
        List {
            LoadFailureSection(message: viewModel.bansLoad.failure) { await viewModel.loadBans() }

            Section {
                ForEach(viewModel.bans) { ban in
                    let reason = viewModel.reason(of: ban)
                    BanRowView(ban: ban, reason: reason) {
                        // The subject is the reason as opened on this device (#2191): the
                        // server holds only ciphertext, so there is no plaintext to name it by.
                        pendingDeletion = PendingDeletion(.ban, targetId: ban.id, subject: reason?.openedText ?? "")
                    }
                    .accessibilityIdentifier("ban-row-\(ban.id)")
                }
            } header: {
                Text(L10n.format(
                    "admin_bans_header",
                    comment: "Banned (%d)",
                    viewModel.bans.count
                ))
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier("ban-list")
    }

    // MARK: - Add Ban Sheet

    private var addBanSheet: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(NSLocalizedString("admin_ban_hash_label", comment: "Identifier Hash"))
                            .font(.brand(.caption))
                            .foregroundStyle(.secondary)
                            .textCase(.uppercase)

                        TextField(
                            NSLocalizedString("admin_ban_hash_placeholder", comment: "SHA-256 hash of phone number or identifier"),
                            text: $viewModel.newBanPhone
                        )
                        .font(.brandMono(.body))
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityIdentifier("ban-hash-input")
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text(NSLocalizedString("admin_ban_reason_label", comment: "Reason (Optional)"))
                            .font(.brand(.caption))
                            .foregroundStyle(.secondary)
                            .textCase(.uppercase)

                        TextField(
                            NSLocalizedString("admin_ban_reason_placeholder", comment: "Reason for ban"),
                            text: $viewModel.newBanReason,
                            axis: .vertical
                        )
                        .lineLimit(2...4)
                        .accessibilityIdentifier("ban-reason-input")
                    }
                } header: {
                    Text(NSLocalizedString("admin_new_ban_header", comment: "New Ban Entry"))
                } footer: {
                    Text(NSLocalizedString(
                        "admin_ban_footer",
                        comment: "Enter the SHA-256 hash of the caller's phone number or identifier to ban."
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
            .navigationTitle(NSLocalizedString("admin_add_ban_title", comment: "Add Ban"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("cancel", comment: "Cancel")) {
                        viewModel.closeAddBanSheet()
                    }
                    .accessibilityIdentifier("cancel-add-ban")
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("admin_ban_submit", comment: "Add Ban")) {
                        Task { await viewModel.addBan() }
                    }
                    .fontWeight(.semibold)
                    .disabled(
                        viewModel.newBanPhone
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                            .isEmpty
                    )
                    .accessibilityIdentifier("submit-add-ban")
                }
            }
        }
    }

    // MARK: - Empty State

    private var emptyState: some View {
        ContentUnavailableView {
            Label(
                NSLocalizedString("admin_no_bans", comment: "No Bans"),
                systemImage: "hand.raised"
            )
        } description: {
            Text(NSLocalizedString(
                "admin_no_bans_message",
                comment: "No identifiers are currently banned."
            ))
        } actions: {
            Button {
                viewModel.openAddBanSheet()
            } label: {
                Text(NSLocalizedString("admin_add_first_ban", comment: "Add First Ban"))
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("add-first-ban")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("bans-empty-state")
    }

    // MARK: - Loading State

    private var loadingState: some View {
        VStack(spacing: 16) {
            ProgressView()
                .scaleEffect(1.2)
            Text(NSLocalizedString("admin_loading_bans", comment: "Loading ban list..."))
                .font(.brand(.subheadline))
                .foregroundStyle(Color.brandMutedForeground)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("bans-loading")
    }
}

// MARK: - BanRowView

/// A single ban entry row showing the reason, creator, and date. The server keeps no
/// number for a ban, so there is none to show, masked or otherwise.
struct BanRowView<Row: BanRowDisplay>: View {
    let ban: Row
    /// The ban's reason, opened on this device (#2191). `nil` for a ban with none, and
    /// for every platform ban, which carries none: the row then names the ban by the
    /// start of its digest instead.
    var reason: OpenedShiftField?
    let onDelete: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: "nosign")
                    .font(.caption)
                    .foregroundStyle(Color.brandDestructive)

                // Reason
                Text(reason?.displayText ?? String(ban.phoneHash.prefix(12)))
                    .font(.brand(.subheadline))
                    .foregroundStyle(Color.brandForeground)
                    .lineLimit(2)

                Spacer()

                Button(role: .destructive) {
                    onDelete()
                } label: {
                    Image(systemName: "trash")
                        .font(.caption)
                        .foregroundStyle(Color.brandDestructive)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("delete-ban-\(ban.id)")
                .accessibilityLabel(NSLocalizedString("admin_remove_ban", comment: "Remove ban"))
            }

            // Metadata
            HStack(spacing: 12) {
                HStack(spacing: 4) {
                    Image(systemName: "person.fill")
                        .font(.caption2)
                    Text(ban.bannedByDisplay)
                        .font(.brand(.caption))
                }
                .foregroundStyle(.tertiary)

                if let date = ban.bannedDate {
                    Text(date.formatted(date: .abbreviated, time: .shortened))
                        .font(.brand(.caption))
                        .foregroundStyle(.tertiary)
                }
            }
        }
        .padding(.vertical, 4)
    }
}
