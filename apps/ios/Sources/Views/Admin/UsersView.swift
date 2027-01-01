import SwiftUI

// MARK: - UsersView

/// Admin view for managing users. Shows a searchable list of all members
/// with role badges and allows role updates.
struct UsersView: View {
    @Bindable var viewModel: AdminViewModel
    @Environment(HubContext.self) private var hubContext
    @Environment(AppState.self) private var appState

    var body: some View {
        ZStack {
            switch viewModel.usersPhase {
            case .loading:
                loadingState
            case .failed(let message):
                LoadFailedView(message: message) { await viewModel.loadUsers() }
            case .empty:
                emptyState
            case .content:
                // Members, none matching the search.
                if viewModel.filteredUsers.isEmpty {
                    emptyState
                } else {
                    usersList
                }
            }
        }
        .actionFailureAlert($viewModel.errorMessage)
        .searchable(
            text: $viewModel.userSearchText,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: NSLocalizedString("admin_search_users", comment: "Search volunteers...")
        )
        .refreshable {
            await viewModel.loadUsers()
        }
        .task(id: hubContext.browsing) {
            await viewModel.loadUsers()
        }
    }

    // MARK: - Users List

    private var usersList: some View {
        List {
            LoadFailureSection(message: viewModel.usersLoad.failure) { await viewModel.loadUsers() }

            // Stats header
            Section {
                HStack {
                    StatCard(
                        title: L10n.format("admin_total_members", viewModel.users.count),
                        value: "\(viewModel.users.count)",
                        icon: "person.3.fill",
                        color: Color.brandPrimary
                    )

                    StatCard(
                        title: L10n.format("admin_admin_count", viewModel.users.filter { $0.userRole == .admin }.count),
                        value: "\(viewModel.users.filter { $0.userRole == .admin }.count)",
                        icon: "shield.fill",
                        color: Color.brandDarkTeal
                    )

                    StatCard(
                        title: L10n.format("admin_active_count", viewModel.users.filter { $0.userStatus == .active }.count),
                        value: "\(viewModel.users.filter { $0.userStatus == .active }.count)",
                        icon: "checkmark.circle.fill",
                        color: Color.statusActive
                    )
                }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            }

            // Members list
            Section {
                ForEach(viewModel.filteredUsers) { user in
                    UserRowView(
                        user: user,
                        appState: appState,
                        onRoleChange: { change in
                            Task {
                                await viewModel.updateUserRole(
                                    pubkey: change.pubkey,
                                    newRole: change.requested
                                )
                            }
                        },
                        canViewPermissions: appState.hasPermission("users:read")
                    )
                    // `.contain` keeps the row's own controls addressable. A bare
                    // identifier here is applied to every child that has none of
                    // its own AND overrides the ones that do, which collapsed the
                    // permissions button and the role menu into
                    // "volunteer-row-<id>" in the accessibility tree.
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("volunteer-row-\(user.id)")
                }
            } header: {
                Text(L10n.format(
                    "admin_members_header",
                    comment: "Members (%d)",
                    viewModel.filteredUsers.count
                ))
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier("volunteers-list")
    }

    // MARK: - Empty State

    private var emptyState: some View {
        ContentUnavailableView {
            Label(
                NSLocalizedString("admin_no_users", comment: "No Volunteers"),
                systemImage: "person.3"
            )
        } description: {
            if viewModel.userSearchText.isEmpty {
                Text(NSLocalizedString(
                    "admin_no_users_message",
                    comment: "No members have joined yet."
                ))
            } else {
                Text(NSLocalizedString(
                    "admin_no_search_results",
                    comment: "No members match your search."
                ))
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("volunteers-empty-state")
    }

    // MARK: - Loading State

    private var loadingState: some View {
        VStack(spacing: 16) {
            ProgressView()
                .scaleEffect(1.2)
            Text(NSLocalizedString("admin_loading_users", comment: "Loading members..."))
                .font(.brand(.subheadline))
                .foregroundStyle(Color.brandMutedForeground)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("volunteers-loading")
    }
}

// MARK: - RoleChangeConfirmation

/// A role change waiting for the admin to compare the member's key fingerprint (#3971).
/// Changing a role signs a grant for the member's key, so the change is confirmed only
/// with that key's fingerprint on screen: there is none to confirm for the role the
/// member already holds, or for a key the crate refuses (`fingerprintOf` answers nil).
/// The change carries the key it shows the fingerprint of, and confirming it signs for
/// that key: never for whatever key the row holds by the time the admin confirms.
struct RoleChangeConfirmation: Sendable {
    let pubkey: String
    let requested: UserRole
    let fingerprint: String

    init?(pubkey: String, current: UserRole, requested: UserRole, fingerprintOf: (String) -> String?) {
        guard requested != current, let fingerprint = fingerprintOf(pubkey) else { return nil }
        self.pubkey = pubkey
        self.requested = requested
        self.fingerprint = fingerprint
    }

    /// The fingerprint under its label, then what to do with it.
    var message: String {
        [
            NSLocalizedString("hub_chain_fingerprint_label", comment: "Key fingerprint"),
            fingerprint,
            "",
            NSLocalizedString(
                "hub_chain_fingerprint_compare",
                comment: "Compare the fingerprint before approving or changing roles"
            ),
        ].joined(separator: "\n")
    }
}

// MARK: - UserRowView

/// A single user row showing display name, pubkey, role badge, and status.
struct UserRowView: View {
    let user: ClientUser
    let appState: AppState
    let onRoleChange: (RoleChangeConfirmation) -> Void
    var canViewPermissions = false

    /// The listed key's fingerprint (#3971); nil for a key the crate refuses.
    private var fingerprint: String? { keyFingerprint(user.pubkey) }

    private func keyFingerprint(_ pubkey: String) -> String? {
        try? appState.cryptoService.memberKeyFingerprint(signingPubkeyHex: pubkey)
    }

    /// The role change the admin picked and has not yet confirmed against the fingerprint.
    @State private var pendingRoleChange: RoleChangeConfirmation?

    var body: some View {
        HStack(spacing: 12) {
            // Avatar
            Image(systemName: user.userRole == .admin ? "shield.fill" : "person.fill")
                .font(.title3)
                .foregroundStyle(user.userRole == .admin ? Color.brandDarkTeal : Color.brandPrimary)
                .frame(width: 36, height: 36)
                .background(
                    Circle()
                        .fill(
                            (user.userRole == .admin ? Color.brandDarkTeal : Color.brandPrimary)
                                .opacity(0.12)
                        )
                )

            // Info
            VStack(alignment: .leading, spacing: 4) {
                Text(user.displayLabel)
                    .font(.brand(.body))
                    .fontWeight(.medium)
                    .foregroundStyle(Color.brandForeground)
                    .lineLimit(1)

                HStack(spacing: 6) {
                    Text(user.truncatedPubkey)
                        .font(.brandMono(.caption))
                        .foregroundStyle(Color.brandMutedForeground)
                        .lineLimit(1)

                    statusBadge
                }

                // A key the crate refuses is said to be one in the row (#3971). A valid key's
                // fingerprint is shown where it is compared: in the confirmation of a role
                // change, the moment its grant is signed. In every row, it and its hint
                // tripled the row's height and hid most of a large hub's list.
                if fingerprint == nil {
                    MemberFingerprintView(fingerprint: nil)
                }
            }

            Spacer()

            if canViewPermissions {
                NavigationLink {
                    EffectivePermissionsView(
                        viewModel: EffectivePermissionsViewModel(
                            rolesAPI: RolesAPIService(apiService: appState.apiService),
                            userId: user.id
                        ),
                        displayName: user.displayLabel
                    )
                } label: {
                    Image(systemName: "key.fill")
                        .font(.caption)
                        .foregroundStyle(Color.brandPrimary)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(Color.brandPrimary.opacity(0.1)))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(NSLocalizedString("roles_effective_permissions", comment: "Effective Permissions"))
                .accessibilityIdentifier("effective-permissions-\(user.id)")
            }

            // Role menu
            Menu {
                ForEach(UserRole.allCases, id: \.self) { role in
                    Button {
                        pendingRoleChange = RoleChangeConfirmation(
                            pubkey: user.pubkey, current: user.userRole, requested: role,
                            fingerprintOf: keyFingerprint
                        )
                    } label: {
                        HStack {
                            Text(role.displayName)
                            if role == user.userRole {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            } label: {
                roleBadge
            }
            // A role change signs a grant for this key: only for a key with a fingerprint
            // to compare, never for one the crate refuses (#3971).
            .disabled(fingerprint == nil)
            .accessibilityIdentifier("role-menu-\(user.id)")
        }
        // Changing a role signs a grant for this key (#3971): the number to compare first.
        .alert(
            NSLocalizedString("users_change_role", comment: "Change role"),
            isPresented: Binding(
                get: { pendingRoleChange != nil },
                set: { if !$0 { pendingRoleChange = nil } }
            ),
            presenting: pendingRoleChange
        ) { change in
            Button(change.requested.displayName) { onRoleChange(change) }
                .accessibilityIdentifier("confirm-role-change")
            Button(NSLocalizedString("common_cancel", comment: "Cancel"), role: .cancel) {}
        } message: { change in
            Text(change.message)
        }
    }

    // MARK: - Badges

    private var roleBadge: some View {
        Text(user.userRole.displayName)
            .font(.brand(.caption2))
            .fontWeight(.semibold)
            .foregroundStyle(user.userRole == .admin ? Color.brandDarkTeal : Color.brandPrimary)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                Capsule()
                    .fill(
                        (user.userRole == .admin ? Color.brandDarkTeal : Color.brandPrimary)
                            .opacity(0.12)
                    )
            )
    }

    private var statusBadge: some View {
        HStack(spacing: 3) {
            Circle()
                .fill(statusColor)
                .frame(width: 6, height: 6)
            Text(user.userStatus.displayName)
                .font(.brand(.caption2))
                .foregroundStyle(.secondary)
        }
    }

    private var statusColor: Color {
        switch user.userStatus {
        case .active: return Color.statusActive
        case .inactive: return .secondary
        case .suspended: return Color.brandDestructive
        }
    }
}

// MARK: - StatCard

/// A compact stat display card used in the users header.
struct StatCard: View {
    let title: String
    let value: String
    let icon: String
    let color: Color

    var body: some View {
        VStack(spacing: 4) {
            Image(systemName: icon)
                .font(.title3)
                .foregroundStyle(color)
            Text(value)
                .font(.brand(.title3))
                .fontWeight(.bold)
                .foregroundStyle(Color.brandForeground)
            Text(title)
                .font(.brand(.caption2))
                .foregroundStyle(Color.brandMutedForeground)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color.brandCard)
        )
    }
}
