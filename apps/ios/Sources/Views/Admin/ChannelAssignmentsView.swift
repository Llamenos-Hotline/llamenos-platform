import SwiftUI

// MARK: - ChannelAssignmentsView

/// The instance administrator's one place to give each messaging channel and receiving
/// number to its hub (#3954). A channel no hub has been given is marked, because its
/// messages are refused until it is assigned.
struct ChannelAssignmentsView: View {
    @Environment(AppState.self) private var appState
    @State private var viewModelBox = ViewModelBox<ChannelAssignmentsViewModel>()

    var body: some View {
        ChannelAssignmentsContent(viewModel: resolvedViewModel)
    }

    private var resolvedViewModel: ChannelAssignmentsViewModel {
        if let vm = viewModelBox.value { return vm }
        let vm = ChannelAssignmentsViewModel(apiService: appState.apiService)
        viewModelBox.value = vm
        return vm
    }
}

private struct ChannelAssignmentsContent: View {
    @Bindable var viewModel: ChannelAssignmentsViewModel

    var body: some View {
        List {
            Section {
                Text(NSLocalizedString("channel_assignments_description", comment: "How channels and numbers belong to hubs"))
                    .font(.brand(.footnote))
                    .foregroundStyle(.secondary)
            }

            if let message = viewModel.errorMessage {
                Section {
                    Text(L10n.format("channel_assignments_failed", comment: "Assignment refused", message))
                        .font(.brand(.footnote))
                        .foregroundStyle(Color.brandDestructive)
                        .accessibilityIdentifier("channel-assignments-error")
                }
            }

            channelsSection
            numbersSection
            newNumberSection
        }
        .listStyle(.insetGrouped)
        .overlay {
            if viewModel.isLoading && viewModel.channels.isEmpty && viewModel.numbers.isEmpty {
                ProgressView()
            }
        }
        .refreshable { await viewModel.load() }
        .task { await viewModel.load() }
        .navigationTitle(NSLocalizedString("channel_assignments_title", comment: "Channels and numbers"))
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("channel-assignments-view")
    }

    // MARK: - Channels

    private var channelsSection: some View {
        Section(header: Text(NSLocalizedString("channel_assignments_channels_heading", comment: "Messaging channels"))) {
            if viewModel.channels.isEmpty && !viewModel.isLoading {
                Text(NSLocalizedString("channel_assignments_no_channels", comment: "No channel is set up"))
                    .foregroundStyle(.secondary)
            }
            ForEach(viewModel.channels, id: \.channel) { entry in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(channelName(entry.channel)).font(.brand(.body))
                            if let identity = entry.identity {
                                Text(identity)
                                    .font(.brandMono(.caption))
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        statusBadge(entry.status, hubID: entry.hubID, identifier: "channel-assignment-status-\(entry.channel.rawValue)")
                    }
                    hubPicker(
                        selection: entry.hubID,
                        archivedHubID: entry.status == .archivedHub ? entry.hubID : nil,
                        identifier: "channel-assignment-picker-\(entry.channel.rawValue)"
                    ) { hubID in
                        Task { await viewModel.assign(channel: entry.channel, to: hubID) }
                    }
                    refusedWarning(entry.status, identifier: "channel-assignment-warning-\(entry.channel.rawValue)")
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("channel-assignment-row-\(entry.channel.rawValue)")
            }
        }
    }

    /// What a status means for deliveries; a refused one is marked as such.
    @ViewBuilder
    private func statusBadge(_ status: ChannelAssignmentStatus, hubID: String?, identifier: String) -> some View {
        switch status {
        case .unassigned:
            BadgeView(
                text: NSLocalizedString("channel_assignments_unassigned", comment: "Unassigned"),
                icon: "exclamationmark.triangle.fill",
                color: .red,
                style: .subtle
            )
            .accessibilityIdentifier(identifier)
        case .archivedHub:
            BadgeView(
                text: NSLocalizedString("channel_assignments_archived_hub", comment: "Archived hub"),
                icon: "archivebox",
                color: .red,
                style: .subtle
            )
            .accessibilityIdentifier(identifier)
        case .switchedOff:
            BadgeView(
                text: NSLocalizedString("channel_assignments_switched_off", comment: "Switched off by its hub"),
                icon: "pause.circle",
                color: .red,
                style: .subtle
            )
            .accessibilityIdentifier(identifier)
        case .hubAccount:
            BadgeView(
                text: NSLocalizedString("channel_assignments_hub_account", comment: "Hub's own account"),
                icon: "exclamationmark.triangle.fill",
                color: .orange,
                style: .subtle
            )
            .accessibilityIdentifier(identifier)
        case .onlyHub:
            BadgeView(
                text: NSLocalizedString("channel_assignments_only_hub", comment: "Only hub"),
                icon: "building.2",
                color: .blue,
                style: .subtle
            )
            .accessibilityIdentifier(identifier)
        case .assigned:
            BadgeView(
                text: hubID.map(viewModel.hubName) ?? NSLocalizedString("channel_assignments_hub", comment: "Hub"),
                icon: "building.2",
                color: .green,
                style: .subtle
            )
            .accessibilityIdentifier(identifier)
        }
    }

    /// Why deliveries are refused, when they are: the screen never looks like it works while they are (#3954).
    @ViewBuilder
    private func refusedWarning(_ status: ChannelAssignmentStatus, identifier: String) -> some View {
        if let warning = refusedWarningText(status) {
            Label(warning, systemImage: "exclamationmark.triangle.fill")
                .font(.brand(.caption))
                .foregroundStyle(Color.brandDestructive)
                .accessibilityIdentifier(identifier)
        }
    }

    private func refusedWarningText(_ status: ChannelAssignmentStatus) -> String? {
        switch status {
        case .unassigned:
            return NSLocalizedString("channel_assignments_unassigned_warning", comment: "Messages are refused until assigned")
        case .archivedHub:
            return NSLocalizedString("channel_assignments_archived_hub_warning", comment: "Messages are refused while the hub is archived")
        case .switchedOff:
            return NSLocalizedString("channel_assignments_switched_off_warning", comment: "Messages are refused while the hub has the channel switched off")
        case .hubAccount:
            return NSLocalizedString("channel_assignments_hub_account_warning", comment: "Only the hub's own provider account reaches this number")
        case .assigned, .onlyHub:
            return nil
        }
    }

    // MARK: - Numbers

    private var numbersSection: some View {
        Section(header: Text(NSLocalizedString("channel_assignments_numbers_heading", comment: "Receiving numbers"))) {
            if viewModel.numbers.isEmpty && !viewModel.isLoading {
                Text(NSLocalizedString("channel_assignments_no_numbers", comment: "No hub holds a number"))
                    .foregroundStyle(.secondary)
            }
            ForEach(viewModel.numbers, id: \.number) { entry in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(entry.number).font(.brandMono(.body))
                        Spacer()
                        if entry.status != .assigned {
                            statusBadge(entry.status, hubID: entry.hubID, identifier: "number-assignment-status-\(entry.number)")
                        }
                    }
                    hubPicker(
                        selection: entry.hubID,
                        archivedHubID: entry.status == .archivedHub ? entry.hubID : nil,
                        identifier: "number-assignment-picker-\(entry.number)"
                    ) { hubID in
                        Task { await viewModel.assign(number: entry.number, to: hubID) }
                    }
                    refusedWarning(entry.status, identifier: "number-assignment-warning-\(entry.number)")
                    // Giving it to the hub that holds it makes it the deployment's, and routed.
                    if entry.status == .hubAccount {
                        Button(NSLocalizedString("channel_assignments_confirm_number", comment: "Confirm for this hub")) {
                            Task { await viewModel.assign(number: entry.number, to: entry.hubID) }
                        }
                        .accessibilityIdentifier("number-assignment-confirm-\(entry.number)")
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("number-assignment-row-\(entry.number)")
            }
        }
    }

    private var newNumberSection: some View {
        Section {
            TextField(
                NSLocalizedString("channel_assignments_number_placeholder", comment: "Receiving number"),
                text: $viewModel.newNumber
            )
            .font(.brandMono(.body))
            .keyboardType(.phonePad)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .accessibilityIdentifier("number-assignment-input")

            Picker(NSLocalizedString("channel_assignments_hub", comment: "Hub"), selection: $viewModel.newNumberHubID) {
                Text(NSLocalizedString("channel_assignments_hub", comment: "Hub")).tag(String?.none)
                ForEach(viewModel.hubs) { hub in
                    Text(hub.name).tag(Optional(hub.id))
                }
            }
            .accessibilityIdentifier("number-assignment-hub")

            Button(NSLocalizedString("channel_assignments_give_number", comment: "Give to hub")) {
                Task { await viewModel.giveNewNumber() }
            }
            .disabled(!viewModel.canGiveNewNumber)
            .accessibilityIdentifier("number-assignment-add")
        }
    }

    // MARK: - Hub picker

    /// A menu of the active hubs and "Unassigned", showing the hub the item is given to now:
    /// an archived one (`archivedHubID`) is listed too, so it can be shown, never chosen anew.
    private func hubPicker(
        selection: String?,
        archivedHubID: String? = nil,
        identifier: String,
        onChange: @escaping (String?) -> Void
    ) -> some View {
        Picker(
            NSLocalizedString("channel_assignments_hub", comment: "Hub"),
            selection: Binding<String?>(get: { selection }, set: onChange)
        ) {
            Text(NSLocalizedString("channel_assignments_unassigned", comment: "Unassigned")).tag(String?.none)
            if let archivedHubID {
                Text(viewModel.hubName(archivedHubID)).tag(Optional(archivedHubID))
            }
            ForEach(viewModel.hubs) { hub in
                Text(hub.name).tag(Optional(hub.id))
            }
        }
        .pickerStyle(.menu)
        .disabled(viewModel.isSaving)
        .accessibilityIdentifier(identifier)
    }
}

// MARK: - Channel names

/// A channel's name as the channel settings write it (`MessagingChannelType`): the generated
/// type and the settings' own carry the same raw values.
func channelName(_ channel: SharedAssignChannelRequestChannel) -> String {
    MessagingChannelType(rawValue: channel.rawValue)?.displayName ?? channel.rawValue
}
