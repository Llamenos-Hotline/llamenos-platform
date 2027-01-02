import SwiftUI

// MARK: - CustomFieldEditView

struct CustomFieldEditView: View {
    @Environment(\.dismiss) private var dismiss

    let field: ProtocolCustomFieldDefinition?
    /// Why the last save was refused; the editor stays open with what was typed.
    let saveError: String?
    let onSave: (CustomFieldEdit) async -> Void

    @State private var edit = CustomFieldEdit()
    @State private var newOption: String = ""
    @State private var isSaving = false

    private var isEditing: Bool { field != nil }

    private var isFormValid: Bool {
        !edit.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var showsOptions: Bool {
        edit.type == .select
    }

    var body: some View {
        NavigationStack {
            Form {
                if let saveError {
                    Section {
                        Text(saveError)
                            .font(.brand(.footnote))
                            .foregroundStyle(Color.brandDestructive)
                            .accessibilityIdentifier("field-save-error")
                    }
                }

                // Label
                Section {
                    TextField(
                        NSLocalizedString("field_label_placeholder", comment: "Field label"),
                        text: $edit.label
                    )
                    .accessibilityIdentifier("field-label-input")
                }

                // Type
                Section {
                    Picker(
                        NSLocalizedString("field_type", comment: "Type"),
                        selection: $edit.type
                    ) {
                        Text(NSLocalizedString("field_type_text", comment: "Text")).tag(SharedCustomFieldDefinitionType.text)
                        Text(NSLocalizedString("field_type_number", comment: "Number")).tag(SharedCustomFieldDefinitionType.number)
                        Text(NSLocalizedString("field_type_select", comment: "Select")).tag(SharedCustomFieldDefinitionType.select)
                        Text(NSLocalizedString("field_type_checkbox", comment: "Checkbox")).tag(SharedCustomFieldDefinitionType.checkbox)
                        Text(NSLocalizedString("field_type_textarea", comment: "Text Area")).tag(SharedCustomFieldDefinitionType.textarea)
                    }
                    .accessibilityIdentifier("field-type-picker")
                }

                // Context
                Section {
                    Picker(
                        NSLocalizedString("field_context", comment: "Context"),
                        selection: $edit.context
                    ) {
                        Text(NSLocalizedString("field_context_notes", comment: "Notes")).tag(SharedContext.callNotes)
                        Text(NSLocalizedString("field_context_reports", comment: "Reports")).tag(SharedContext.reports)
                        Text(NSLocalizedString("field_context_both", comment: "Both")).tag(SharedContext.all)
                    }
                    .accessibilityIdentifier("field-context-picker")
                }

                // Options (for select type)
                if showsOptions {
                    Section(NSLocalizedString("field_options", comment: "Options")) {
                        ForEach(edit.options.indices, id: \.self) { index in
                            HStack {
                                Text(edit.options[index])
                                Spacer()
                                Button {
                                    edit.options.remove(at: index)
                                } label: {
                                    Image(systemName: "minus.circle.fill")
                                        .foregroundStyle(Color.brandDestructive)
                                }
                                .buttonStyle(.plain)
                            }
                        }

                        HStack {
                            TextField(
                                NSLocalizedString("field_new_option", comment: "New option"),
                                text: $newOption
                            )
                            Button {
                                let trimmed = newOption.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !trimmed.isEmpty else { return }
                                edit.options.append(trimmed)
                                newOption = ""
                            } label: {
                                Image(systemName: "plus.circle.fill")
                                    .foregroundStyle(Color.statusActive)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("add-option-button")
                        }
                    }
                }

                // Toggles
                Section {
                    Toggle(
                        NSLocalizedString("field_required_toggle", comment: "Required"),
                        isOn: $edit.isRequired
                    )
                    .accessibilityIdentifier("field-required-toggle")

                    Toggle(
                        NSLocalizedString("field_visible_users", comment: "Visible to volunteers"),
                        isOn: $edit.visibleToUsers
                    )

                }
            }
            .navigationTitle(isEditing
                ? NSLocalizedString("field_edit_title", comment: "Edit Field")
                : NSLocalizedString("field_create_title", comment: "New Field")
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("cancel", comment: "Cancel")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("cancel-field-edit")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("save", comment: "Save")) {
                        Task { await save() }
                    }
                    .disabled(!isFormValid || isSaving)
                    .accessibilityIdentifier("field-save-button")
                }
            }
            .onAppear {
                if let field {
                    edit = CustomFieldEdit(field)
                }
            }
        }
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }

        var saved = edit
        saved.label = edit.label.trimmingCharacters(in: .whitespacesAndNewlines)
        await onSave(saved)
    }
}
