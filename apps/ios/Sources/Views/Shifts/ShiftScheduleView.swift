import SwiftUI

// MARK: - ShiftScheduleView

/// Admin editing of the hub's shift schedule — what decides who is rung. Parity with
/// desktop's schedule tab (`src/client/routes/shifts.tsx`) and Android's `ShiftScheduleTab`:
/// create, edit and delete shifts, and say who is on each. Each action is offered only to a
/// user holding its permission, and changing or deleting a shift only to its creator or a
/// holder of `shifts:manage`; the server checks the same things.
struct ShiftScheduleView: View {
    @Bindable var viewModel: ShiftAdminViewModel
    @Environment(AppState.self) private var appState
    @Environment(HubContext.self) private var hubContext

    @State private var editor: ShiftEditorTarget?
    @State private var pendingDeletion: PendingDeletion?

    var body: some View {
        List {
            if let error = viewModel.errorMessage {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.brand(.footnote))
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("shift-schedule-error")
                }
            }

            if viewModel.shifts.isEmpty {
                // A schedule that could not be read is not an empty schedule.
                if viewModel.isLoading {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .accessibilityIdentifier("shift-schedule-loading")
                } else if viewModel.errorMessage == nil {
                    BrandEmptyState(
                        icon: "calendar",
                        title: NSLocalizedString("shifts_empty_title", comment: "No Shifts"),
                        message: NSLocalizedString("shifts_no_shifts", comment: "No shifts scheduled")
                    )
                    .accessibilityIdentifier("shift-schedule-empty-state")
                    .listRowBackground(Color.clear)
                }
            } else {
                Section {
                    ForEach(viewModel.shifts) { shift in
                        shiftRow(shift)
                    }
                } footer: {
                    HubTimezoneNote(timezone: appState.hubMembershipService.activeHubTimezone)
                }
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier("shift-schedule-list")
        .navigationTitle(NSLocalizedString("shifts_schedule", comment: "Schedule"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if appState.hasPermission("shifts:create") {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        editor = ShiftEditorTarget(shift: nil)
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .foregroundStyle(Color.brandPrimary)
                    }
                    .accessibilityIdentifier("shift-create-button")
                    .accessibilityLabel(NSLocalizedString("shifts_create", comment: "Create Shift"))
                }
            }
        }
        .sheet(item: $editor) { target in
            ShiftEditorSheet(viewModel: viewModel, existing: target.shift) { editor = nil }
        }
        .refreshable {
            await viewModel.loadSchedule()
            await viewModel.loadUsers()
        }
        .task(id: hubContext.browsing) {
            await viewModel.loadSchedule()
            await viewModel.loadUsers()
        }
        // A form or a confirmation opened on one hub's shift must not be applied to another.
        .onChange(of: hubContext.browsing) { _, _ in
            editor = nil
            pendingDeletion = nil
        }
        .deletionConfirmation($pendingDeletion) { confirmed in
            Task { await viewModel.deleteShift(id: confirmed.targetId, confirmed: confirmed) }
        }
    }

    private func mayChange(_ shift: Shift) -> Bool {
        shift.mayBeChanged(
            by: appState.cryptoService.signingPubkeyHex,
            holdsManage: appState.hasPermission("shifts:manage")
        )
    }

    private func shiftRow(_ shift: Shift) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(shift.encryptedName)
                    .font(.brand(.body))
                    .fontWeight(.medium)
                    .foregroundStyle(Color.brandForeground)

                Text(shift.timeRangeDisplay)
                    .font(.brand(.subheadline))
                    .foregroundStyle(Color.brandForeground)

                Text(shift.dayNames.joined(separator: ", "))
                    .font(.brand(.caption))
                    .foregroundStyle(Color.brandMutedForeground)
            }

            Spacer()

            BadgeView(
                text: "\(shift.volunteerCount)",
                icon: "person.2.fill",
                color: .brandPrimary,
                style: .subtle
            )

            if appState.hasPermission("shifts:update"), mayChange(shift) {
                Button {
                    editor = ShiftEditorTarget(shift: shift)
                } label: {
                    Image(systemName: "pencil")
                        .foregroundStyle(Color.brandPrimary)
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("shift-edit-\(shift.id)")
                .accessibilityLabel(NSLocalizedString("shifts_edit", comment: "Edit Shift"))
            }

            if appState.hasPermission("shifts:delete"), mayChange(shift) {
                Button {
                    pendingDeletion = PendingDeletion(
                        .shift,
                        targetId: shift.id,
                        subject: "\(shift.encryptedName) · \(shift.timeRangeDisplay)"
                    )
                } label: {
                    Image(systemName: "trash")
                        .foregroundStyle(Color.brandDestructive)
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("shift-delete-\(shift.id)")
                .accessibilityLabel(NSLocalizedString("shifts_delete", comment: "Delete Shift"))
            }
        }
        // Keep the buttons' own identifiers: without this the row's identifier is pushed
        // onto every child.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("shift-schedule-row-\(shift.id)")
    }
}

// MARK: - ShiftEditorTarget

/// What the editor sheet was opened for: a new shift, or an existing one.
struct ShiftEditorTarget: Identifiable {
    let shift: Shift?
    var id: String { shift?.id ?? "new" }
}

// MARK: - ShiftEditorSheet

/// Create or edit one shift: name, hours in the hub's zone, weekdays and who is on it.
struct ShiftEditorSheet: View {
    @Bindable var viewModel: ShiftAdminViewModel
    let existing: Shift?
    let dismiss: () -> Void
    @Environment(AppState.self) private var appState

    @State private var draft: ShiftDraft

    /// `days` on the wire is 0 (Sunday) to 6 (Saturday).
    private static let dayKeys = [
        "shifts_days_sunday", "shifts_days_monday", "shifts_days_tuesday", "shifts_days_wednesday",
        "shifts_days_thursday", "shifts_days_friday", "shifts_days_saturday",
    ]

    init(viewModel: ShiftAdminViewModel, existing: Shift?, dismiss: @escaping () -> Void) {
        self.viewModel = viewModel
        self.existing = existing
        self.dismiss = dismiss
        _draft = State(initialValue: existing.map { ShiftDraft($0) } ?? ShiftDraft())
    }

    /// The roster of an existing shift is narrowed to the caller without `shifts:read`, so
    /// editing it then would remove everyone they cannot see.
    private var canEditRoster: Bool {
        existing == nil || appState.hasPermission("shifts:read")
    }

    /// Active members, then anyone on the shift who is not among them, so they can be removed.
    private var rosterRows: [(pubkey: String, name: String)] {
        let known = viewModel.users.map { (pubkey: $0.pubkey, name: $0.name) }
        let knownKeys = Set(known.map(\.pubkey))
        let others = (existing?.userPubkeys ?? []).filter { !knownKeys.contains($0) }
        return known + others.map { (pubkey: $0, name: "") }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error = viewModel.errorMessage {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(.brand(.footnote))
                            .foregroundStyle(.secondary)
                            .accessibilityIdentifier("shift-form-error")
                    }
                }

                Section {
                    TextField(NSLocalizedString("shifts_name", comment: "Shift Name"), text: $draft.name)
                        .accessibilityIdentifier("shift-form-name")
                }

                Section {
                    timePicker("shifts_start_time", $draft.startTime, identifier: "shift-form-start-time")
                    timePicker("shifts_end_time", $draft.endTime, identifier: "shift-form-end-time")
                } footer: {
                    HubTimezoneNote(timezone: appState.hubMembershipService.activeHubTimezone)
                }

                Section {
                    ForEach(Self.dayKeys.indices, id: \.self) { day in
                        selectionRow(
                            NSLocalizedString(Self.dayKeys[day], comment: "Weekday"),
                            isSelected: draft.days.contains(day),
                            identifier: "shift-form-day-\(day)"
                        ) {
                            draft.days.formSymmetricDifference([day])
                        }
                    }
                } header: {
                    Text(NSLocalizedString("shifts_recurring", comment: "Recurring"))
                }

                if canEditRoster {
                    rosterSection
                }
            }
            .navigationTitle(existing == nil
                ? NSLocalizedString("shifts_create", comment: "Create Shift")
                : NSLocalizedString("shifts_edit", comment: "Edit Shift"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("cancel", comment: "Cancel"), action: dismiss)
                        .accessibilityIdentifier("shift-form-cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("save", comment: "Save")) {
                        Task {
                            if await viewModel.saveShift(draft, editing: existing) { dismiss() }
                        }
                    }
                    .disabled(!draft.canSave || viewModel.isSaving)
                    .accessibilityIdentifier("shift-form-save")
                }
            }
        }
    }

    private var rosterSection: some View {
        Section {
            if let error = viewModel.usersError {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(.brand(.footnote))
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("shift-form-users-error")
            } else if rosterRows.isEmpty {
                Text(NSLocalizedString("shifts_no_users_found", comment: "No volunteers found"))
                    .font(.brand(.caption))
                    .foregroundStyle(Color.brandMutedForeground)
            }
            ForEach(rosterRows, id: \.pubkey) { row in
                selectionRow(
                    row.name.isEmpty ? row.pubkey.truncatedPubkey() : row.name,
                    isSelected: draft.userPubkeys.contains(row.pubkey),
                    identifier: "shift-form-user-\(row.pubkey)"
                ) {
                    draft.userPubkeys.formSymmetricDifference([row.pubkey])
                }
            }
        } header: {
            Text(NSLocalizedString("shifts_assign_users", comment: "Assign Volunteers"))
        }
    }

    private func timePicker(_ titleKey: String, _ time: Binding<String>, identifier: String) -> some View {
        DatePicker(
            NSLocalizedString(titleKey, comment: "Shift time"),
            selection: Binding(
                get: { DateFormatting.wireTime(from: time.wrappedValue) ?? Date(timeIntervalSince1970: 0) },
                set: { time.wrappedValue = DateFormatting.wireTimeString(from: $0) }
            ),
            displayedComponents: .hourAndMinute
        )
        // The value is the hub's wall clock; see `DateFormatting.wireTime`.
        .environment(\.timeZone, TimeZone(identifier: "UTC") ?? .current)
        .accessibilityIdentifier(identifier)
    }

    private func selectionRow(
        _ title: String,
        isSelected: Bool,
        identifier: String,
        toggle: @escaping () -> Void
    ) -> some View {
        Button(action: toggle) {
            HStack {
                Text(title)
                    .font(.brand(.body))
                    .foregroundStyle(Color.brandForeground)
                Spacer()
                if isSelected {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(Color.brandPrimary)
                }
            }
            // A .plain button is only hit-testable where it draws.
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}
