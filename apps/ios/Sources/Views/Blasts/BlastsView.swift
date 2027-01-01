import SwiftUI

// MARK: - BlastsView

struct BlastsView: View {
    @Environment(AppState.self) private var appState
    @State private var viewModelBox = ViewModelBox<BlastsViewModel>()

    var body: some View {
        let vm = resolvedViewModel

        VStack(spacing: 0) {
            // A failed action, or a failed re-read of a list that still shows what it held.
            if let failure = vm.actionError ?? (vm.blasts.isEmpty ? nil : vm.errorMessage) {
                BlastFailureBanner(message: failure)
            }

            ZStack {
                if vm.isLoading && vm.blasts.isEmpty {
                    loadingState
                } else if let error = vm.errorMessage, vm.blasts.isEmpty {
                    errorState(error, vm: vm)
                } else if vm.blasts.isEmpty {
                    emptyState(vm: vm)
                } else {
                    blastsList(vm: vm)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .navigationTitle(NSLocalizedString("blasts_title", comment: "Message Blasts"))
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if canSend {
                    Button {
                        openCreateSheet(vm: vm)
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.brand(.body))
                    }
                    .accessibilityIdentifier("create-blast-button")
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { vm.showCreateSheet },
            set: { vm.showCreateSheet = $0 }
        )) {
            CreateBlastView(viewModel: vm, canSchedule: appState.hasPermission("blasts:schedule"))
        }
        // The sheet presents its own copy while it is up.
        .blastSendConfirmationAlert(vm, isActive: !vm.showCreateSheet)
        .refreshable {
            await vm.refresh()
        }
        .task(id: appState.hubContext.browsing) {
            await vm.refresh()
        }
    }

    private var canSend: Bool { appState.hasPermission("blasts:send") }

    private func openCreateSheet(vm: BlastsViewModel) {
        vm.actionError = nil
        vm.showCreateSheet = true
    }

    // MARK: - Blasts List

    @ViewBuilder
    private func blastsList(vm: BlastsViewModel) -> some View {
        List {
            // Subscriber stats section
            if let stats = vm.subscriberStats {
                Section {
                    HStack(spacing: 16) {
                        statBadge(
                            label: NSLocalizedString("blast_stat_active", comment: "Active"),
                            count: Int(stats.byStatus["active"] ?? 0),
                            color: .statusActive,
                            identifier: "blast-stat-active"
                        )
                        statBadge(
                            label: NSLocalizedString("blast_stat_total", comment: "Total"),
                            count: Int(stats.total),
                            color: Color.brandPrimary,
                            identifier: "blast-stat-total"
                        )
                        statBadge(
                            label: NSLocalizedString("blast_stat_paused", comment: "Paused"),
                            count: Int(stats.byStatus["paused"] ?? 0),
                            color: Color.brandAccent,
                            identifier: "blast-stat-paused"
                        )
                    }
                    .frame(maxWidth: .infinity)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("blast-subscriber-stats")
                }
            }

            // Blasts
            Section {
                ForEach(vm.blasts) { blast in
                    BlastRowView(blast: blast, canSend: canSend, isSending: vm.isSending, onSend: {
                        Task { await vm.requestSend(draft: blast) }
                    })
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("blast-row-\(blast.id)")
                }
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier("blasts-list")
    }

    // MARK: - Empty State

    @ViewBuilder
    private func emptyState(vm: BlastsViewModel) -> some View {
        ContentUnavailableView {
            Label(
                NSLocalizedString("blasts_empty_title", comment: "No Message Blasts"),
                systemImage: "megaphone"
            )
        } description: {
            Text(NSLocalizedString(
                "blasts_empty_message",
                comment: "Create a message blast to reach all subscribers at once."
            ))
        } actions: {
            if canSend {
                Button {
                    openCreateSheet(vm: vm)
                } label: {
                    Text(NSLocalizedString("blasts_create_first", comment: "Create First Blast"))
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("create-first-blast")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("blasts-empty-state")
    }

    // MARK: - Loading State

    private var loadingState: some View {
        VStack(spacing: 16) {
            ProgressView()
                .scaleEffect(1.2)
            Text(NSLocalizedString("blasts_loading", comment: "Loading blasts..."))
                .font(.brand(.subheadline))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("blasts-loading")
    }

    // MARK: - Error State

    @ViewBuilder
    private func errorState(_ error: String, vm: BlastsViewModel) -> some View {
        ContentUnavailableView {
            Label(
                NSLocalizedString("blasts_error_title", comment: "Unable to Load"),
                systemImage: "exclamationmark.triangle"
            )
        } description: {
            Text(error)
        } actions: {
            Button {
                Task { await vm.refresh() }
            } label: {
                Text(NSLocalizedString("retry", comment: "Retry"))
            }
            .buttonStyle(.bordered)
        }
        .accessibilityIdentifier("blasts-error")
    }

    // MARK: - Stat Badge

    @ViewBuilder
    private func statBadge(label: String, count: Int, color: Color, identifier: String) -> some View {
        VStack(spacing: 4) {
            Text("\(count)")
                .font(.brand(.title3))
                .fontWeight(.bold)
                .foregroundStyle(color)
            Text(label)
                .font(.brand(.caption))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }

    // MARK: - ViewModel Resolution

    private var resolvedViewModel: BlastsViewModel {
        if let existing = viewModelBox.value { return existing }
        let vm = BlastsViewModel(apiService: appState.apiService)
        viewModelBox.value = vm
        return vm
    }
}

// MARK: - BlastRowView

struct BlastRowView: View {
    let blast: BlastResponse
    let canSend: Bool
    let isSending: Bool
    let onSend: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Name + status
            HStack {
                Text(blast.name)
                    .font(.brand(.body))
                    .fontWeight(.medium)

                Spacer()

                statusBadge(blast.status)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("blast-status-\(blast.id)")
            }

            // Message preview
            Text(blast.messagePreview)
                .font(.brand(.caption))
                .foregroundStyle(.secondary)
                .lineLimit(2)

            // Channels + date
            HStack(spacing: 8) {
                ForEach(blast.targetChannels, id: \.self) { channel in
                    Text(ChannelEnum(rawValue: channel)?.displayName ?? channel)
                        .font(.brand(.caption))
                        .fontWeight(.medium)
                        .foregroundStyle(Color.brandAccent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.brandAccent.opacity(0.12)))
                }

                Spacer()

                if let date = DateFormatting.parseISO(blast.createdAt) {
                    Text(date.formatted(date: .abbreviated, time: .shortened))
                        .font(.brand(.footnote))
                        .foregroundStyle(.tertiary)
                }
            }

            if blast.status == .scheduled, let at = blast.scheduledAt.flatMap(DateFormatting.parseISO) {
                Text(L10n.format(
                    "blasts_scheduled_at",
                    comment: "Scheduled for a date and time",
                    at.formatted(date: .abbreviated, time: .shortened)
                ))
                .font(.brand(.footnote))
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("blast-scheduled-at-\(blast.id)")
            }

            // Send button for drafts
            if blast.status == .draft && canSend {
                Button {
                    onSend()
                } label: {
                    Label(
                        NSLocalizedString("blast_send", comment: "Send Now"),
                        systemImage: "paperplane.fill"
                    )
                    .font(.brand(.caption))
                }
                .buttonStyle(.bordered)
                .tint(.brandPrimary)
                .disabled(isSending)
                .accessibilityIdentifier("send-blast-\(blast.id)")
            }
        }
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private func statusBadge(_ status: BlastStatus) -> some View {
        HStack(spacing: 4) {
            Image(systemName: status.icon)
                .font(.brand(.caption))
            Text(status.displayName)
                .font(.brand(.caption))
                .fontWeight(.medium)
        }
        .foregroundStyle(status.color)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(Capsule().fill(status.color.opacity(0.12)))
    }
}

// MARK: - BlastFailureBanner

/// Why something did not happen, above whatever the screen still shows.
struct BlastFailureBanner: View {
    let message: String

    var body: some View {
        Label(message, systemImage: "exclamationmark.triangle")
            .font(.brand(.footnote))
            .foregroundStyle(Color.brandDestructive)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("blast-action-error")
    }
}

// MARK: - Send confirmation

extension View {
    /// Asks before anything is sent, naming how many it reaches.
    func blastSendConfirmationAlert(_ viewModel: BlastsViewModel, isActive: Bool) -> some View {
        alert(
            NSLocalizedString("blast_send_confirm_title", comment: "Send this blast now?"),
            isPresented: Binding(
                get: { isActive && viewModel.confirmation != nil },
                set: { if !$0 { viewModel.cancelSend() } }
            ),
            presenting: viewModel.confirmation
        ) { pending in
            Button(NSLocalizedString("blast_send_now", comment: "Send Now")) {
                Task { await viewModel.confirmSend(pending) }
            }
            Button(NSLocalizedString("cancel", comment: "Cancel"), role: .cancel) {
                viewModel.cancelSend()
            }
        } message: { pending in
            Text(pending.message)
        }
    }
}
