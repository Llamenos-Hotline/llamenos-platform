import SwiftUI

// MARK: - TriageDetailView

/// Detail view for a triage report. Shows report content, metadata, and a
/// "Convert to Case" button that creates a new case record from the report.
struct TriageDetailView: View {
    let report: ReportConversation
    let viewModel: TriageViewModel

    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    @State private var showConvertSheet: Bool = false
    @State private var converted: Bool = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                // Title
                Text(report.reportTitle)
                    .font(.brand(.title2))
                    .foregroundStyle(.primary)
                    .accessibilityIdentifier("triage-report-title")

                // Status and type chips
                statusRow

                // Metadata card
                metadataCard

                // Convert to case button
                if report.statusEnum != .closed {
                    convertButton
                }

                Spacer(minLength: 40)
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
        }
        .navigationTitle(NSLocalizedString("triage_detail_title", comment: "Triage Report"))
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showConvertSheet, onDismiss: leaveIfConverted) {
            ConvertToCaseSheet(report: report, viewModel: viewModel) {
                converted = true
                showConvertSheet = false
            }
        }
        .accessibilityIdentifier("triage-detail-view")
    }

    /// The converted report leaves the queue, so leave its screen and reload the queue.
    private func leaveIfConverted() {
        guard converted else { return }
        dismiss()
        Task { await viewModel.refresh() }
    }

    // MARK: - Status Row

    private var statusRow: some View {
        HStack(spacing: 10) {
            // Report status badge
            HStack(spacing: 4) {
                Image(systemName: report.statusEnum.icon)
                    .accessibilityHidden(true)
                    .font(.brand(.caption))
                Text(report.statusEnum.displayName)
                    .font(.brand(.caption))
                    .fontWeight(.semibold)
            }
            .foregroundStyle(report.statusEnum.color)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                Capsule().fill(report.statusEnum.color.opacity(0.12))
            )
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("triage-report-status")

            // Report type badge
            if let typeLabel = viewModel.reportTypeLabel(for: report.reportTypeId) {
                HStack(spacing: 4) {
                    Image(systemName: "doc.text.fill")
                        .accessibilityHidden(true)
                        .font(.brand(.caption))
                    Text(typeLabel)
                        .font(.brand(.caption))
                        .fontWeight(.semibold)
                }
                .foregroundStyle(Color.brandPrimary)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    Capsule().fill(Color.brandPrimary.opacity(0.12))
                )
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("triage-report-type")
            }

            // Category badge (legacy)
            if report.reportTypeId == nil, let category = report.reportCategory {
                HStack(spacing: 4) {
                    Image(systemName: "tag.fill")
                        .font(.brand(.caption))
                    Text(category)
                        .font(.brand(.caption))
                        .fontWeight(.semibold)
                }
                .foregroundStyle(Color.brandDarkTeal)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    Capsule().fill(Color.brandDarkTeal.opacity(0.12))
                )
            }
        }
    }

    // MARK: - Metadata Card

    private var metadataCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(NSLocalizedString("triage_detail_info", comment: "Report Info"))
                .font(.brand(.headline))

            LabeledContent {
                if let date = DateFormatting.parseISO(report.createdAt) {
                    Text(date.formatted(date: .long, time: .shortened))
                        .foregroundStyle(.primary)
                }
            } label: {
                Text(NSLocalizedString("triage_detail_created", comment: "Created"))
                    .foregroundStyle(.secondary)
            }

            if let assignedTo = report.assignedTo {
                LabeledContent {
                    Text(assignedTo.truncatedPubkey())
                        .font(.brandMono(.body))
                        .foregroundStyle(.primary)
                } label: {
                    Text(NSLocalizedString("triage_detail_assigned", comment: "Assigned To"))
                        .foregroundStyle(.secondary)
                }
                .accessibilityIdentifier("triage-assigned-to")
            }

            LabeledContent {
                Text("\(report.messageCount)")
                    .foregroundStyle(.primary)
            } label: {
                Text(NSLocalizedString("triage_detail_messages", comment: "Messages"))
                    .foregroundStyle(.secondary)
            }

            if let date = DateFormatting.parseISO(report.updatedAt) {
                LabeledContent {
                    Text(date.formatted(date: .long, time: .shortened))
                        .foregroundStyle(.primary)
                } label: {
                    Text(NSLocalizedString("triage_detail_updated", comment: "Updated"))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(16)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(Color.brandCard)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.brandBorder, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("triage-metadata")
    }

    // MARK: - Convert Button

    private var convertButton: some View {
        Button {
            showConvertSheet = true
        } label: {
            Label(
                NSLocalizedString("triage_convert_to_case", comment: "Convert to Case"),
                systemImage: "folder.badge.plus"
            )
            .fontWeight(.semibold)
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .tint(.brandPrimary)
        .disabled(viewModel.isActionInProgress)
        .accessibilityIdentifier("triage-convert-button")
    }
}

// MARK: - ConvertToCaseSheet

/// Confirms a conversion and asks which of the hub's case types the report becomes.
struct ConvertToCaseSheet: View {
    let report: ReportConversation
    let viewModel: TriageViewModel
    let onConverted: () -> Void

    @Environment(\.dismiss) private var dismiss

    /// nil while loading.
    @State private var caseTypes: [EntityType]?
    @State private var loadError: String?
    @State private var selectedTypeId: String?
    @State private var convertError: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    caseTypeRows
                } header: {
                    Text(NSLocalizedString("cases_select_type", comment: "Select Case Type"))
                } footer: {
                    Text(NSLocalizedString(
                        "triage_convert_confirm_message",
                        comment: "This will create a new case record from this report. The report will be linked to the new case."
                    ))
                }

                if let convertError {
                    Section {
                        Text(convertError)
                            .font(.brand(.footnote))
                            .foregroundStyle(Color.brandDestructive)
                            .accessibilityIdentifier("triage-convert-error")
                    }
                }
            }
            .navigationTitle(NSLocalizedString("triage_convert_to_case", comment: "Convert to Case"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("cancel", comment: "Cancel")) { dismiss() }
                        .accessibilityIdentifier("triage-convert-cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("triage_convert_confirm_action", comment: "Convert")) {
                        Task { await convert() }
                    }
                    .disabled(selectedTypeId == nil || viewModel.isActionInProgress)
                    .accessibilityIdentifier("triage-convert-confirm")
                }
            }
            .task { await loadCaseTypes() }
        }
    }

    @ViewBuilder
    private var caseTypeRows: some View {
        if let loadError {
            Text(loadError)
                .foregroundStyle(Color.brandDestructive)
                .accessibilityIdentifier("triage-convert-types-error")
            Button(NSLocalizedString("retry", comment: "Retry")) {
                Task { await loadCaseTypes() }
            }
        } else if let caseTypes {
            if caseTypes.isEmpty {
                Text(NSLocalizedString("cases_no_entity_types_hint", comment: "No case types"))
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("triage-convert-no-types")
            }
            ForEach(caseTypes) { type in
                Button {
                    selectedTypeId = type.id
                } label: {
                    HStack {
                        Text(type.label)
                            .foregroundStyle(Color.brandForeground)
                        Spacer()
                        if selectedTypeId == type.id {
                            Image(systemName: "checkmark")
                                .foregroundStyle(Color.brandPrimary)
                        }
                    }
                }
                .accessibilityIdentifier("triage-convert-type-\(type.name)")
                .accessibilityAddTraits(selectedTypeId == type.id ? .isSelected : [])
            }
        } else {
            ProgressView()
        }
    }

    private func loadCaseTypes() async {
        loadError = nil
        do {
            let types = try await viewModel.fetchCaseTypes()
            caseTypes = types
            // A hub with exactly one case type needs no choice.
            if types.count == 1 { selectedTypeId = types.first?.id }
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func convert() async {
        guard let type = caseTypes?.first(where: { $0.id == selectedTypeId }) else { return }
        convertError = nil
        do {
            try await viewModel.convertToCase(report: report, entityType: type)
            onConverted()
        } catch {
            convertError = error.localizedDescription
        }
    }
}

// MARK: - Preview

#if DEBUG
#Preview("Triage Detail") {
    NavigationStack {
        TriageDetailView(
            report: ReportConversation(
                assignedTo: nil,
                channelType: "reports",
                contactIdentifierHash: "hash",
                createdAt: ISO8601DateFormatter().string(from: Date()),
                id: "preview-1",
                lastMessageAt: nil,
                messageCount: 2,
                metadata: SharedReportConversationMetadata(
                    conversionStatus: nil,
                    customFieldValues: nil,
                    linkedCallID: nil,
                    reportCategory: "Safety",
                    reportID: nil,
                    reportTitle: "Incident near downtown shelter",
                    reportTypeID: nil,
                    type: .report
                ),
                status: .waiting,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            ),
            viewModel: TriageViewModel(
                apiService: APIService(cryptoService: CryptoService(), hubContext: HubContext()),
                cryptoService: CryptoService()
            )
        )
        .environment(AppState(hubContext: HubContext()))
    }
}
#endif
