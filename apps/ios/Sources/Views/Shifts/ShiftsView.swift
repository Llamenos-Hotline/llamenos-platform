import SwiftUI

// MARK: - ShiftsView

/// Shifts tab view showing weekly schedule, clock in/out toggle, and shift signup.
/// Uses a native iOS List with sections per day.
struct ShiftsView: View {
    @Environment(AppState.self) private var appState
    @Environment(HubContext.self) private var hubContext
    @State private var viewModelBox = ViewModelBox<ShiftsViewModel>()

    var body: some View {
        let vm = resolvedViewModel

        NavigationStack {
            // One stable root. This used to swap between a loading view and the
            // List, which rebuilt the nav bar (and the Manage toolbar link in
            // it) the moment the load finished — a tap on Manage landing in
            // that window was dropped and the Shifts screen stayed up (#1992
            // merge group, ShiftAdminUITests.testCreateOverridePersistedOnServer).
            shiftList(vm: vm)
            .navigationTitle(NSLocalizedString("shifts_title", comment: "Shifts"))
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                if canManageShifts {
                    ToolbarItem(placement: .primaryAction) {
                        NavigationLink {
                            ShiftAdminView()
                        } label: {
                            Label(
                                NSLocalizedString("shifts_manage", comment: "Manage"),
                                systemImage: "gearshape.fill"
                            )
                        }
                        .accessibilityIdentifier("shifts-admin-link")
                    }
                }
            }
            .sheet(isPresented: Binding(
                get: { vm.showAvailabilitySheet },
                set: { vm.showAvailabilitySheet = $0 }
            )) {
                AvailabilityBlockSheet(viewModel: vm)
            }
            .refreshable {
                await vm.refresh()
            }
            .task(id: hubContext.browsing) {
                await vm.loadShifts()
                if appState.hasPermission("shifts:set-availability") {
                    await vm.loadAvailabilityBlocks()
                }
            }
            .alert(
                NSLocalizedString("shifts_clock_out_title", comment: "End Shift?"),
                isPresented: Binding(
                    get: { vm.showClockOutConfirmation },
                    set: { vm.showClockOutConfirmation = $0 }
                )
            ) {
                Button(NSLocalizedString("cancel", comment: "Cancel"), role: .cancel) {}
                Button(NSLocalizedString("shifts_clock_out_confirm", comment: "Clock Out"), role: .destructive) {
                    Task { await vm.clockOut() }
                }
            } message: {
                Text(NSLocalizedString(
                    "shifts_clock_out_message",
                    comment: "You will stop receiving incoming calls."
                ))
            }
        }
    }

    // MARK: - Shift List

    @ViewBuilder
    private func shiftList(vm: ShiftsViewModel) -> some View {
        List {
            // Clock in/out section (prominent). Rendered whenever the screen is up —
            // clock-in is not tied to a scheduled shift, so this card must not depend
            // on the hub having a schedule or on the schedule loading (#1241).
            Section {
                VStack(spacing: 16) {
                    HStack(spacing: 10) {
                        if vm.readiness?.isRingTarget == true {
                            StatusDot(status: .active, animated: true)
                        } else {
                            StatusDot(status: .inactive)
                        }

                        Text(vm.readiness?.title ?? NSLocalizedString("dashboard_off_shift", comment: "Off Shift"))
                            .font(.brand(.headline))
                            .foregroundStyle(vm.readiness?.isRingTarget == true ? Color.statusActive : Color.brandMutedForeground)
                            .accessibilityIdentifier("shift-status-label")

                        Spacer()

                        if vm.isClockedIn {
                            Text(vm.elapsedTimeDisplay)
                                .font(.brandMono(.title2))
                                .fontWeight(.medium)
                                .foregroundStyle(vm.readiness?.isRingTarget == true ? Color.statusActive : Color.brandMutedForeground)
                                .contentTransition(.numericText())
                                .accessibilityIdentifier("shift-elapsed-time")
                        }
                    }

                    // Why the server will not ring this volunteer, when it will not.
                    if let explanation = vm.readiness?.explanation {
                        Text(explanation)
                            .font(.brand(.footnote))
                            .foregroundStyle(Color.brandMutedForeground)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityIdentifier("shift-readiness-explanation")
                    }

                    if vm.inAppCallsUnavailable { InAppCallsUnavailableNotice() }

                    // Active call count when the server is ringing this volunteer
                    if vm.readiness?.isRingTarget == true, let hubId = hubContext.activeHubId {
                        let callCount = appState.hubActivityService.state(for: hubId).activeCallCount
                        if callCount > 0 {
                            HStack(spacing: 8) {
                                Image(systemName: "phone.fill")
                                    .foregroundStyle(Color.brandPrimary)
                                Text(L10n.format("shifts_active_calls", comment: "%d active call(s)", callCount))
                                .font(.brand(.subheadline))
                                .foregroundStyle(Color.brandMutedForeground)
                                Spacer()
                            }
                        }
                    }

                    // Circular clock in/out button
                    Button {
                        Haptics.impact(.medium)
                        if vm.isClockedIn {
                            vm.showClockOutConfirmation = true
                        } else {
                            Task { await vm.clockIn() }
                        }
                    } label: {
                        ZStack {
                            Circle()
                                .fill(vm.isClockedIn ? Color.brandDestructive : Color.statusActive)
                                .frame(width: 80, height: 80)
                                .shadow(color: (vm.isClockedIn ? Color.brandDestructive : Color.statusActive).opacity(0.35), radius: 8, y: 4)

                            if vm.isTogglingShift {
                                ProgressView()
                                    .tint(.white)
                            } else {
                                Image(systemName: vm.isClockedIn ? "stop.fill" : "play.fill")
                                    .font(.title2)
                                    .fontWeight(.bold)
                                    .foregroundStyle(.white)
                            }
                        }
                    }
                    .buttonStyle(CircularClockButtonStyle())
                    .disabled(vm.isTogglingShift)
                    .accessibilityIdentifier(vm.isClockedIn ? "clock-out-button" : "clock-in-button")

                    Text(vm.isClockedIn
                        ? NSLocalizedString("shifts_clock_out", comment: "Clock Out")
                        : NSLocalizedString("shifts_clock_in", comment: "Clock In")
                    )
                    .font(.brand(.caption))
                    .fontWeight(.semibold)
                    .foregroundStyle(vm.isClockedIn ? Color.brandDestructive : Color.statusActive)

                    // The clock-in lapses if the app cannot beat it (ShiftClockService).
                    if vm.isClockedIn {
                        Text(NSLocalizedString("shifts_keep_app_open", comment: "Keep the app open to stay on shift"))
                            .font(.brand(.footnote))
                            .foregroundStyle(Color.brandMutedForeground)
                            .multilineTextAlignment(.center)
                            .accessibilityIdentifier("shift-keep-open-hint")
                    }

                    // Shown once the server has answered, so it never offers the wrong action.
                    if let onBreak = vm.onBreak {
                        Button {
                            Haptics.impact(.light)
                            Task { await vm.toggleBreak() }
                        } label: {
                            Label(
                                onBreak
                                    ? NSLocalizedString("dashboard_end_break", comment: "End Break")
                                    : NSLocalizedString("dashboard_go_on_break", comment: "Take a Break"),
                                systemImage: onBreak ? "play.circle" : "pause.circle"
                            )
                            .font(.brand(.subheadline))
                        }
                        .buttonStyle(.bordered)
                        .tint(Color.brandPrimary)
                        .disabled(vm.isTogglingBreak)
                        .accessibilityIdentifier("break-toggle-button")
                    }
                }
                .frame(maxWidth: .infinity)
            }

            // Error/Success messages
            if let error = vm.errorMessage {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                        Text(error)
                            .font(.brand(.footnote))
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("shifts-error")
            }

            if let success = vm.successMessage {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(.green)
                        Text(success)
                            .font(.brand(.footnote))
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("shifts-success")
            }

            // Weekly schedule sections, or the empty state inline — replacing the
            // schedule area only, never the clock card above it.
            if vm.isLoading && vm.shifts.isEmpty {
                Section {
                    loadingState
                        .listRowBackground(Color.clear)
                }
            } else if vm.shiftDays.isEmpty {
                Section {
                    BrandEmptyState(
                        icon: "calendar",
                        title: NSLocalizedString("shifts_empty_title", comment: "No Shifts"),
                        message: NSLocalizedString("shifts_empty_message", comment: "No shifts have been configured yet. Contact your administrator.")
                    )
                    .accessibilityIdentifier("shifts-empty-state")
                    .listRowBackground(Color.clear)
                }
            } else {
                // The schedule's times are the hub's wall clock, not the device's (#2625).
                Section {
                    HubTimezoneNote(timezone: appState.hubMembershipService.activeHubTimezone)
                }
                .listRowBackground(Color.clear)

                ForEach(vm.shiftDays) { shiftDay in
                    Section {
                        if shiftDay.shifts.isEmpty {
                            Text(NSLocalizedString("shifts_none_scheduled", comment: "No shifts scheduled"))
                                .font(.brand(.caption))
                                .foregroundStyle(Color.brandMutedForeground)
                        } else {
                            ForEach(shiftDay.shifts) { shift in
                                shiftRow(shift, vm: vm)
                            }
                        }
                    } header: {
                        HStack(spacing: 8) {
                            Text(shiftDay.name)
                                .font(.brand(.subheadline))
                                .fontWeight(shiftDay.isToday ? .bold : .medium)
                                .foregroundStyle(shiftDay.isToday ? Color.brandForeground : Color.brandMutedForeground)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(
                                    Capsule()
                                        .fill(shiftDay.isToday ? Color.brandPrimary.opacity(0.15) : Color.brandCard)
                                        .overlay(
                                            Capsule()
                                                .strokeBorder(shiftDay.isToday ? Color.brandPrimary.opacity(0.3) : Color.brandBorder, lineWidth: 1)
                                        )
                                )
                                .accessibilityIdentifier("shift-day-\(shiftDay.id)")

                            if shiftDay.isToday {
                                Text(NSLocalizedString("shifts_today", comment: "Today"))
                                    .font(.brand(.caption2))
                                    .fontWeight(.bold)
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill(Color.brandPrimary))
                            }

                            Spacer()

                            Text(L10n.format("shifts_count", comment: "%d shift(s)", shiftDay.shifts.count))
                            .font(.brand(.caption))
                            .foregroundStyle(Color.brandMutedForeground)
                        }
                        // Keep the day label's own identifier: without this the
                        // header's identifier is pushed onto every child.
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("weekly-schedule-header")
                    }
                    // No identifier on the Section itself: a List applies a Section's
                    // identifier to every row, overwriting the rows' own (the Sign Up
                    // buttons' `signup-shift-*` among them). The day is identified by
                    // its header label above.
                }
            }

            // My availability blocks (volunteer self-service). Blocked dates are
            // excluded from routing, so volunteers manage them where they manage
            // their shift. Desktop shows this as the Availability tab.
            if appState.hasPermission("shifts:set-availability") {
                availabilitySection(vm: vm)
            }
        }
        .listStyle(.insetGrouped)
    }

    // MARK: - Availability Section

    @ViewBuilder
    private func availabilitySection(vm: ShiftsViewModel) -> some View {
        Section {
            if vm.myAvailabilityBlocks.isEmpty && !vm.isLoadingAvailability {
                Text(NSLocalizedString("shifts_availability_empty", comment: "No availability blocks"))
                    .font(.brand(.caption))
                    .foregroundStyle(Color.brandMutedForeground)
                    .accessibilityIdentifier("availability-empty-state")
            } else {
                ForEach(vm.myAvailabilityBlocks) { block in
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(block.startDate) – \(block.endDate)")
                                .font(.brand(.body))
                                .foregroundStyle(Color.brandForeground)
                            if let reason = vm.openedReasons[block.id] {
                                Text(reason.displayText)
                                    .font(.brand(.caption))
                                    .foregroundStyle(Color.brandMutedForeground)
                            }
                        }
                        Spacer()
                        Button {
                            Task { await vm.deleteAvailabilityBlock(id: block.id) }
                        } label: {
                            Image(systemName: "trash")
                                .foregroundStyle(Color.brandDestructive)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityIdentifier("availability-delete-\(block.id)")
                    }
                    // Keep the delete button's own identifier: without this the row's
                    // identifier is pushed onto every child, the button included.
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("availability-block-row-\(block.id)")
                }
            }

            Button {
                vm.showAvailabilitySheet = true
            } label: {
                Label(
                    NSLocalizedString("shifts_availability_create", comment: "Add Availability Block"),
                    systemImage: "calendar.badge.plus"
                )
                .font(.brand(.subheadline))
                .foregroundStyle(Color.brandPrimary)
            }
            .accessibilityIdentifier("availability-add-button")
        } header: {
            // The section is identified by its header, not by an identifier on the
            // Section: a List applies a Section's identifier to every row, which
            // overwrote `availability-add-button` and the block rows' identifiers.
            Text(NSLocalizedString("shifts_availability_title", comment: "Availability"))
                .accessibilityIdentifier("availability-section")
        }
    }

    // MARK: - Shift Row

    @ViewBuilder
    private func shiftRow(_ shift: Shift, vm: ShiftsViewModel) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(shift.timeRangeDisplay)
                    .font(.brand(.body))
                    .fontWeight(.medium)
                    .foregroundStyle(Color.brandForeground)

                if !shift.encryptedName.isEmpty {
                    Text(shift.encryptedName)
                        .font(.brand(.caption))
                        .foregroundStyle(Color.brandMutedForeground)
                }
            }

            Spacer()

            BadgeView(
                text: "\(shift.volunteerCount)",
                icon: "person.2.fill",
                color: .brandPrimary,
                style: .subtle
            )

            let leaving = vm.requestType(for: shift) == .leave
            let requestIdentifier = leaving ? "leave-shift-\(shift.id)" : "signup-shift-\(shift.id)"
            if vm.isRequestPending(for: shift) {
                Text(NSLocalizedString("shifts_requests_status_pending", comment: "Pending"))
                    .font(.brand(.caption))
                    .fontWeight(.semibold)
                    .foregroundStyle(Color.brandMutedForeground)
                    .accessibilityIdentifier(requestIdentifier)
            } else {
                Button {
                    Haptics.impact(.light)
                    Task { await vm.submitRequest(for: shift) }
                } label: {
                    Text(leaving
                        ? NSLocalizedString("shifts_ask_to_leave", comment: "Ask to Leave")
                        : NSLocalizedString("shifts_sign_up", comment: "Sign Up"))
                        .font(.brand(.caption))
                        .fontWeight(.semibold)
                }
                .buttonStyle(.bordered)
                .tint(Color.brandPrimary)
                .controlSize(.small)
                .accessibilityIdentifier(requestIdentifier)
            }
        }
        // Keep the request button's own identifier: without this the row's
        // identifier is pushed onto every child, the button included.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("shift-card-\(shift.id)")
    }

    // MARK: - Loading State

    /// Whether any shift-admin surface is reachable. The Manage entry mirrors
    /// desktop's admin-only tabs: visible when the user holds at least one of
    /// the shift administration permissions for the active hub.
    private var canManageShifts: Bool {
        ShiftAdminView.canEditSchedule(appState)
            || appState.hasPermission("shifts:manage-ring-groups")
            || appState.hasPermission("shifts:manage-overrides")
            || appState.hasPermission("shifts:approve-requests")
            || appState.hasPermission("shifts:manage-fallback")
    }

    private var loadingState: some View {
        VStack(spacing: 16) {
            ProgressView()
                .scaleEffect(1.2)
            Text(NSLocalizedString("shifts_loading", comment: "Loading schedule..."))
                .font(.brand(.subheadline))
                .foregroundStyle(Color.brandMutedForeground)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("shifts-loading")
    }

    // MARK: - ViewModel Resolution

    private var resolvedViewModel: ShiftsViewModel {
        if let vm = viewModelBox.value {
            return vm
        }
        let vm = ShiftsViewModel(
            apiService: appState.apiService,
            cryptoService: appState.cryptoService,
            hubContext: hubContext,
            shiftClockService: appState.shiftClockService
        )
        viewModelBox.value = vm
        return vm
    }
}

// MARK: - Circular Clock Button Style

/// Press-scale button style for the circular clock in/out button.
private struct CircularClockButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.92 : 1.0)
            .animation(.easeInOut(duration: 0.15), value: configuration.isPressed)
    }
}

// MARK: - Preview

#if DEBUG
#Preview("Shifts - Off Shift") {
    ShiftsView()
        .environment(AppState(hubContext: HubContext()))
}
#endif
