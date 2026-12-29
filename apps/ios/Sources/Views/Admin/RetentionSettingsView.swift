import SwiftUI

/// Admin view for configuring per-hub data retention periods.
/// Each category the hub holds has its own retention period; the platform's
/// floor and maximum are enforced by the server.
struct RetentionSettingsView: View {
    @Bindable var viewModel: AdminViewModel
    @Environment(HubContext.self) private var hubContext

    var body: some View {
        Group {
            if viewModel.isLoadingRetention && viewModel.retentionSettings.isEmpty {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                settingsForm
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
                .disabled(viewModel.isSavingRetention)
                .accessibilityIdentifier("save-retention-button")
            }
        }
        .refreshable {
            viewModel.isLoadingRetention = false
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
            }

            if let error = viewModel.errorMessage {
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

    @State private var daysText: String = ""

    var body: some View {
        Section(header: Text(category.categoryDisplay)) {
            // The server has no "no purge" state and owns the floor: it refuses a value below it.
            VStack(alignment: .leading, spacing: 4) {
                Text(NSLocalizedString("retention_retention_days", comment: "Retention Period (days)"))
                    .font(.brand(.caption))
                    .foregroundStyle(.secondary)

                TextField("90", text: $daysText)
                    .keyboardType(.numberPad)
                    .onChange(of: daysText) { _, newValue in
                        if let days = Int(newValue) {
                            category.retentionDays = days
                        }
                    }
                    .accessibilityIdentifier("retention-days-\(category.category)")
            }
        }
        .onAppear {
            daysText = "\(category.retentionDays)"
        }
    }
}
