import SwiftUI

/// Admin view for configuring per-hub data retention periods.
/// Each category the hub holds has its own retention period; the platform's
/// floor and maximum are enforced by the server.
struct RetentionSettingsView: View {
    @Bindable var viewModel: AdminViewModel
    @Environment(HubContext.self) private var hubContext

    var body: some View {
        // The form stays in place while loading: a `.task` on a branch that swaps with a
        // spinner is restarted by its own load clearing the rows.
        settingsForm
            .overlay {
                if viewModel.isLoadingRetention && viewModel.retentionSettings.isEmpty {
                    ProgressView()
                }
            }
            .navigationTitle(NSLocalizedString("retention_title", comment: "Data Retention"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("action_save", comment: "Save")) {
                        Task { await viewModel.saveRetentionSettings() }
                    }
                    .fontWeight(.semibold)
                    .disabled(!viewModel.canSaveRetention)
                    .accessibilityIdentifier("save-retention-button")
                }
            }
            .refreshable {
                await viewModel.loadRetentionSettings()
            }
            .task(id: hubContext.browsing) {
                await viewModel.loadRetentionSettings()
            }
            .accessibilityIdentifier("retention-settings-view")
    }

    private var settingsForm: some View {
        Form {
            Section {
                Text(NSLocalizedString(
                    "retention_description",
                    comment: "Configure how long data is kept before automatic deletion"
                ))
                .font(.brand(.subheadline))
                .foregroundStyle(.secondary)
            }

            ForEach($viewModel.retentionSettings) { $category in
                AppRetentionCategoryRow(category: $category)
                    .disabled(!viewModel.canEditRetention)
            }

            if viewModel.retentionSettings.isEmpty {
                // Nothing was read: say why and offer the read again.
                LoadFailureSection(message: viewModel.errorMessage) { await viewModel.loadRetentionSettings() }
            } else if let error = viewModel.errorMessage {
                Section {
                    Text(error)
                        .font(.brand(.footnote))
                        .foregroundStyle(Color.brandDestructive)
                }
            }

            if let success = viewModel.successMessage {
                Section {
                    Text(success)
                        .font(.brand(.footnote))
                        .foregroundStyle(.green)
                }
            }
        }
    }
}

// MARK: - AppRetentionCategoryRow

struct AppRetentionCategoryRow: View {
    @Binding var category: AppRetentionCategory

    var body: some View {
        Section(header: Text(category.categoryDisplay)) {
            // The server has no "no purge" state and owns the floor: it refuses a value below it.
            VStack(alignment: .leading, spacing: 4) {
                Text(NSLocalizedString("retention_retention_days", comment: "Retention Period (days)"))
                    .font(.brand(.caption))
                    .foregroundStyle(.secondary)

                TextField("90", text: $category.daysText)
                    .keyboardType(.numberPad)
                    .accessibilityIdentifier("retention-days-\(category.id)")

                if category.days == nil {
                    Text(NSLocalizedString("retention_invalid_days", comment: "Enter a whole number of days"))
                        .font(.brand(.caption))
                        .foregroundStyle(Color.brandDestructive)
                }
            }
        }
    }
}
