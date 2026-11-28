import SwiftUI

// MARK: - CallPreferenceSettingsView

/// How should calls reach you, and what number does the organisation hold for you.
///
/// The three choices are the server's `phone` / `browser` / `both` (`users.call_preference`); on a
/// phone `browser` means "this app" (SIP), so it is labelled that way. The in-app choices are
/// disabled, never hidden, while the deployment cannot ring the app, with the reason shown: a
/// volunteer must be able to see that the only way they are reachable is on their personal phone.
struct CallPreferenceSettingsView: View {
    @Environment(AppState.self) private var appState

    @State private var viewModel: CallPreferenceViewModel?
    @State private var enteredPhone: String = ""

    var body: some View {
        List {
            if let viewModel {
                if viewModel.loadFailed {
                    loadFailedSection(viewModel)
                } else if !viewModel.isLoading {
                    preferenceSection(viewModel)
                    phoneSection(viewModel)
                    if viewModel.saveFailed {
                        Section {
                            Text(NSLocalizedString("common_error", comment: "Error"))
                                .foregroundStyle(Color.brandDestructive)
                                .accessibilityIdentifier("call-preference-save-error")
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(NSLocalizedString("settings_call_preference", comment: "Call Preference"))
        .navigationBarTitleDisplayMode(.inline)
        .task {
            let model = viewModel ?? CallPreferenceViewModel(apiService: appState.apiService)
            viewModel = model
            await model.load()
            enteredPhone = model.phone
        }
    }

    // MARK: - Preference

    private func preferenceSection(_ viewModel: CallPreferenceViewModel) -> some View {
        Section {
            optionRow(
                viewModel,
                preference: .phone,
                titleKey: "settings_call_pref_phone",
                descriptionKey: "settings_call_pref_phone_desc",
                enabled: true,
                identifier: "call-preference-phone"
            )
            optionRow(
                viewModel,
                preference: .browser,
                titleKey: "settings_call_pref_app",
                descriptionKey: "settings_call_pref_app_desc",
                enabled: viewModel.inAppAvailable,
                identifier: "call-preference-app"
            )
            optionRow(
                viewModel,
                preference: .both,
                titleKey: "settings_call_pref_app_and_phone",
                descriptionKey: "settings_call_pref_app_and_phone_desc",
                enabled: viewModel.inAppAvailable,
                identifier: "call-preference-both"
            )
        } header: {
            Text(NSLocalizedString("settings_call_preference_description", comment: "Choose how you receive incoming calls"))
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                if !viewModel.inAppAvailable {
                    Text(NSLocalizedString("settings_call_pref_app_unavailable", comment: "In-app calling is not available"))
                        .accessibilityIdentifier("call-preference-in-app-unavailable")
                }
                if viewModel.phoneRingsNobody {
                    Text(NSLocalizedString("settings_call_pref_phone_needs_number", comment: "Add a phone number"))
                        .foregroundStyle(Color.brandDestructive)
                        .accessibilityIdentifier("call-preference-needs-number")
                }
            }
        }
    }

    private func optionRow(
        _ viewModel: CallPreferenceViewModel,
        preference: SharedCallPreference,
        titleKey: String,
        descriptionKey: String,
        enabled: Bool,
        identifier: String
    ) -> some View {
        Button {
            Task { await viewModel.select(preference) }
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(NSLocalizedString(titleKey, comment: ""))
                        .font(.brand(.body))
                        .foregroundStyle(Color.brandForeground)
                    Text(NSLocalizedString(descriptionKey, comment: ""))
                        .font(.brand(.caption))
                        .foregroundStyle(Color.brandMutedForeground)
                }
                Spacer()
                if viewModel.callPreference == preference {
                    Image(systemName: "checkmark")
                        .foregroundStyle(Color.brandPrimary)
                }
            }
        }
        .disabled(!enabled || viewModel.isSaving)
        .accessibilityIdentifier(identifier)
        .accessibilityAddTraits(viewModel.callPreference == preference ? .isSelected : [])
    }

    // MARK: - Phone

    private func phoneSection(_ viewModel: CallPreferenceViewModel) -> some View {
        Section {
            TextField(
                NSLocalizedString("settings_phone_held", comment: "Number the organisation holds for you"),
                text: $enteredPhone
            )
            .keyboardType(.phonePad)
            .textContentType(.telephoneNumber)
            .autocorrectionDisabled()
            .accessibilityIdentifier("call-preference-phone-field")

            Button(NSLocalizedString("common_save", comment: "Save")) {
                Task {
                    await viewModel.savePhone(enteredPhone)
                    enteredPhone = viewModel.phone
                }
            }
            .disabled(viewModel.isSaving || enteredPhone.trimmingCharacters(in: .whitespaces) == viewModel.phone)
            .accessibilityIdentifier("call-preference-phone-save")

            if !viewModel.phone.isEmpty {
                Button(NSLocalizedString("settings_phone_remove", comment: "Remove number"), role: .destructive) {
                    Task {
                        await viewModel.clearPhone()
                        enteredPhone = viewModel.phone
                    }
                }
                .disabled(viewModel.isSaving)
                .accessibilityIdentifier("call-preference-phone-remove")
            }
        } header: {
            Text(NSLocalizedString("settings_phone_held", comment: "Number the organisation holds for you"))
        } footer: {
            Text(NSLocalizedString(
                viewModel.phone.isEmpty ? "settings_phone_none" : "settings_phone_held_description",
                comment: ""
            ))
        }
    }

    // MARK: - Load failure

    private func loadFailedSection(_ viewModel: CallPreferenceViewModel) -> some View {
        Section {
            Text(NSLocalizedString("common_error", comment: "Error"))
                .foregroundStyle(Color.brandDestructive)
                .accessibilityIdentifier("call-preference-load-error")
            Button(NSLocalizedString("common_retry", comment: "Retry")) {
                Task {
                    await viewModel.load()
                    enteredPhone = viewModel.phone
                }
            }
            .accessibilityIdentifier("call-preference-retry")
        }
    }
}
