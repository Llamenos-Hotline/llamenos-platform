import SwiftUI

// MARK: - UsersView

/// Admin view for managing users. Shows a searchable list of all members
/// with role badges and allows role updates.
struct UsersView: View {
    @Bindable var viewModel: AdminViewModel
    @Environment(HubContext.self) private var hubContext
    @Environment(AppState.self) private var appState

    /// The member whose page is open.
    @State private var openedMember: ClientUser?

    /// The member whose effective permissions are open.
    @State private var permissionsMember: ClientUser?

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
        // A member page opened in one hub never changes a role in another.
        .onChange(of: hubContext.browsing) {
            openedMember = nil
            permissionsMember = nil
        }
        // The member page says its own failures.
        .actionFailureAlert($viewModel.errorMessage, isSuppressed: openedMember != nil)
        .navigationDestination(item: $openedMember) { member in
            MemberDetailView(viewModel: viewModel, member: member)
        }
        .navigationDestination(item: $permissionsMember) { member in
            EffectivePermissionsView(
                viewModel: EffectivePermissionsViewModel(
                    rolesAPI: RolesAPIService(apiService: appState.apiService),
                    userId: member.id
                ),
                displayName: member.displayLabel
            )
        }
        .searchable(
            text: $viewModel.userSearchText,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: NSLocalizedString("admin_search_users", comment: "Search volunteers...")
        )
        .refreshable {
            await viewModel.loadUsers()
            await viewModel.loadRoleData()
        }
        .task(id: hubContext.browsing) {
            await viewModel.loadUsers()
            await viewModel.loadRoleData()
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
                        viewModel: viewModel,
                        onOpen: { openedMember = user },
                        onPermissions: appState.hasPermission("users:read") ? { permissionsMember = user } : nil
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

/// One role to give or take, waiting for the admin to confirm. A grant signs for the
/// member's key, so it is confirmed only with that key's fingerprint on screen (#3971):
/// there is none to confirm for a key the crate refuses (`fingerprintOf` answers nil).
/// Taking a role away signs nothing for that key, so it is always possible. The change
/// carries the key it shows the fingerprint of, and confirming it signs for that key:
/// never for whatever key the row holds by the time the admin confirms.
struct RoleChangeConfirmation: Sendable {
    let pubkey: String
    let roleId: String
    let roleName: String
    /// Whether confirming gives the role (they do not hold it) or takes it away.
    let grants: Bool
    /// Whether confirming leaves them with no role, which removes them from the hub.
    let removesFromHub: Bool
    let fingerprint: String?

    init?(pubkey: String, roleId: String, roleName: String, held: Set<String>, fingerprintOf: (String) -> String?) {
        let grants = !held.contains(roleId)
        let fingerprint = grants ? fingerprintOf(pubkey) : nil
        if grants && fingerprint == nil { return nil }
        self.pubkey = pubkey
        self.roleId = roleId
        self.roleName = roleName
        self.grants = grants
        self.removesFromHub = !grants && held == [roleId]
        self.fingerprint = fingerprint
    }

    /// The same change, asked again as what it turned out to be: their removal from the hub.
    var asRemoval: RoleChangeConfirmation? {
        RoleChangeConfirmation(pubkey: pubkey, roleId: roleId, roleName: roleName, held: [roleId], fingerprintOf: { _ in nil })
    }

    var title: String {
        grants
            ? L10n.format("admin_role_add_title", comment: "Add role %@", roleName)
            : L10n.format("admin_role_remove_title", comment: "Remove role %@", roleName)
    }

    var confirmLabel: String {
        grants
            ? NSLocalizedString("admin_role_add", comment: "Add role")
            : NSLocalizedString("admin_role_remove", comment: "Remove role")
    }

    /// For a grant, the fingerprint under its label, then what to do with it.
    var message: String {
        guard let fingerprint else {
            return removesFromHub
                ? NSLocalizedString("admin_member_remove_message", comment: "Removing from the hub rotates its keys")
                : NSLocalizedString("admin_role_remove_message", comment: "The hub's keys rotate")
        }
        return [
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

extension View {
    /// Asks before a role is given or taken, then changes it — or asks again, when the hub's
    /// chain says the change removes them and that is not what was confirmed.
    func roleChangeConfirmation(
        _ pending: Binding<RoleChangeConfirmation?>, viewModel: AdminViewModel
    ) -> some View {
        alert(
            pending.wrappedValue?.title ?? "",
            isPresented: Binding(
                get: { pending.wrappedValue != nil },
                set: { if !$0 { pending.wrappedValue = nil } }
            ),
            presenting: pending.wrappedValue
        ) { change in
            Button(change.confirmLabel, role: change.grants ? nil : .destructive) {
                Task {
                    if let removal = await viewModel.apply(change) { pending.wrappedValue = removal }
                }
            }
            .accessibilityIdentifier("confirm-role-change")
            Button(NSLocalizedString("common_cancel", comment: "Cancel"), role: .cancel) {}
        } message: { change in
            Text(change.message)
        }
    }
}

// MARK: - UserRowView

/// A member row: name, key, status, and a menu of the hub's roles with those they hold.
struct UserRowView: View {
    let user: ClientUser
    let viewModel: AdminViewModel
    let onOpen: () -> Void
    var onPermissions: (() -> Void)?

    /// The role change the admin picked and has not yet confirmed.
    @State private var pendingRoleChange: RoleChangeConfirmation?

    /// The listed key's fingerprint (#3971); nil for a key the crate refuses.
    private var fingerprint: String? { viewModel.memberFingerprint(user.pubkey) }

    private var held: Set<String> { viewModel.memberRoles[user.pubkey] ?? [] }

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

            // Info: opens the member's page.
            Button(action: onOpen) {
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
                    // fingerprint is shown where it is compared: on the member's page and in the
                    // confirmation of a grant. In every row, it and its hint tripled the row's
                    // height and hid most of a large hub's list.
                    if fingerprint == nil {
                        MemberFingerprintView(fingerprint: nil)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityIdentifier("open-member-\(user.id)")

            Spacer()

            if let onPermissions {
                Button(action: onPermissions) {
                    Image(systemName: "key.fill")
                        .font(.caption)
                        .foregroundStyle(Color.brandPrimary)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(Color.brandPrimary.opacity(0.1)))
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(NSLocalizedString("roles_effective_permissions", comment: "Effective Permissions"))
                .accessibilityIdentifier("effective-permissions-\(user.id)")
            }

            // Role menu: each role is added or removed on its own.
            Menu {
                ForEach(viewModel.hubRoles) { role in
                    Button {
                        pendingRoleChange = RoleChangeConfirmation(
                            pubkey: user.pubkey, roleId: role.id, roleName: role.name, held: held,
                            fingerprintOf: viewModel.memberFingerprint
                        )
                    } label: {
                        if held.contains(role.id) {
                            Label(role.name, systemImage: "checkmark")
                        } else {
                            Text(role.name)
                        }
                    }
                    .disabled(!held.contains(role.id) && fingerprint == nil)
                    .accessibilityIdentifier("role-option-\(role.id)")
                }
            } label: {
                roleBadge
            }
            .disabled(!viewModel.canManageRoles || viewModel.busyMember != nil)
            .accessibilityIdentifier("role-menu-\(user.id)")
        }
        .roleChangeConfirmation($pendingRoleChange, viewModel: viewModel)
    }

    // MARK: - Badges

    /// The roles the member holds, by name; the directory's word where this device has
    /// not verified the hub's chain.
    private var roleSummary: String {
        held.isEmpty ? user.userRole.displayName : held.map(viewModel.roleName).sorted().joined(separator: ", ")
    }

    private var roleBadge: some View {
        Text(roleSummary)
            .lineLimit(2)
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
