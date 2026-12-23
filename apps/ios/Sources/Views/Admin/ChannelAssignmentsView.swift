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
                    Text(String(format: NSLocalizedString("channel_assignments_failed", comment: "Assignment refused"), message))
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
                            Text(entry.channel.displayName).font(.brand(.body))
                            if let identity = entry.identity {
                                Text(identity)
                                    .font(.brandMono(.caption))
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        statusBadge(entry)
                    }
                    hubPicker(
                        selection: entry.hubID,
                        identifier: "channel-assignment-picker-\(entry.channel.rawValue)"
                    ) { hubID in
                        Task { await viewModel.assign(channel: entry.channel, to: hubID) }
                    }
                    if entry.status == .unassigned {
                        Label(
                            NSLocalizedString("channel_assignments_unassigned_warning", comment: "Messages are refused until assigned"),
                            systemImage: "exclamationmark.triangle.fill"
                        )
                        .font(.brand(.caption))
                        .foregroundStyle(Color.brandDestructive)
                        .accessibilityIdentifier("channel-assignment-warning-\(entry.channel.rawValue)")
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("channel-assignment-row-\(entry.channel.rawValue)")
            }
        }
    }

    @ViewBuilder
    private func statusBadge(_ entry: ChannelAssignment) -> some View {
        switch entry.status {
        case .unassigned:
            BadgeView(
                text: NSLocalizedString("channel_assignments_unassigned", comment: "Unassigned"),
                icon: "exclamationmark.triangle.fill",
                color: .red,
                style: .subtle
            )
            .accessibilityIdentifier("channel-assignment-status-\(entry.channel.rawValue)")
        case .onlyHub:
            BadgeView(
                text: NSLocalizedString("channel_assignments_only_hub", comment: "Only hub"),
                icon: "building.2",
                color: .blue,
                style: .subtle
            )
            .accessibilityIdentifier("channel-assignment-status-\(entry.channel.rawValue)")
        case .assigned:
            BadgeView(
                text: entry.hubID.map(viewModel.hubName) ?? NSLocalizedString("channel_assignments_hub", comment: "Hub"),
                icon: "building.2",
                color: .green,
                style: .subtle
            )
            .accessibilityIdentifier("channel-assignment-status-\(entry.channel.rawValue)")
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
                    Text(entry.number).font(.brandMono(.body))
                    hubPicker(
                        selection: entry.hubID,
                        identifier: "number-assignment-picker-\(entry.number)"
                    ) { hubID in
                        Task { await viewModel.assign(number: entry.number, to: hubID) }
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

    /// A menu of the active hubs and "Unassigned", showing the hub the item is given to now.
    private func hubPicker(
        selection: String?,
        identifier: String,
        onChange: @escaping (String?) -> Void
    ) -> some View {
        Picker(
            NSLocalizedString("channel_assignments_hub", comment: "Hub"),
            selection: Binding<String?>(get: { selection }, set: onChange)
        ) {
            Text(NSLocalizedString("channel_assignments_unassigned", comment: "Unassigned")).tag(String?.none)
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

extension SharedAssignChannelRequestChannel {
    /// The channel's name as every other screen of the app writes it.
    var displayName: String {
        switch self {
        case .sms: return NSLocalizedString("user_profile_channel_sms", comment: "SMS")
        case .whatsapp: return NSLocalizedString("user_profile_channel_whatsapp", comment: "WhatsApp")
        case .signal: return NSLocalizedString("user_profile_channel_signal", comment: "Signal")
        case .rcs: return NSLocalizedString("user_profile_channel_rcs", comment: "RCS")
        case .telegram: return NSLocalizedString("user_profile_channel_telegram", comment: "Telegram")
        }
    }
}
