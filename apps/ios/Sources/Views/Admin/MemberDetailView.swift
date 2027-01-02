import SwiftUI

// MARK: - MemberDetailView

/// One member of the browsed hub (#4311): their key, their roles, and deactivating or
/// removing them, with where the key rotation that follows stands.
struct MemberDetailView: View {
    @Bindable var viewModel: AdminViewModel
    /// The row that was opened: still shown once a removal drops them from the list.
    let member: ClientUser

    @Environment(AppState.self) private var appState
    @State private var pendingRoleChange: RoleChangeConfirmation?
    @State private var pendingDeletion: PendingDeletion?

    private var user: ClientUser { viewModel.users.first { $0.id == member.id } ?? member }
    private var held: Set<String> { viewModel.memberRoles[member.pubkey] ?? [] }
    private var fingerprint: String? { viewModel.memberFingerprint(member.pubkey) }
    private var isSelf: Bool { member.pubkey == appState.cryptoService.signingPubkeyHex }
    private var busy: Bool { viewModel.busyMember != nil }

    var body: some View {
        List {
            identitySection
            rolesSection
            if let rotation = viewModel.keyRotation(of: member.pubkey) {
                rotationSection(rotation)
            }
            if !isSelf {
                actionsSection
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(user.displayLabel)
        .navigationBarTitleDisplayMode(.inline)
        .actionFailureAlert($viewModel.errorMessage)
        .roleChangeConfirmation($pendingRoleChange, viewModel: viewModel)
        .deletionConfirmation($pendingDeletion) { confirmed in
            Task {
                if confirmed.action == .removeMember {
                    await viewModel.removeMember(pubkey: confirmed.targetId, confirmed: confirmed)
                } else {
                    await viewModel.deactivateMember(pubkey: confirmed.targetId, confirmed: confirmed)
                }
            }
        }
        .accessibilityIdentifier("member-detail")
    }

    private var identitySection: some View {
        Section {
            LabeledContent(NSLocalizedString("admin_member_status", comment: "Status")) {
                Text(user.userStatus.displayName)
                    .accessibilityIdentifier("member-status")
            }
            Text(member.pubkey)
                .font(.brandMono(.caption))
                .foregroundStyle(Color.brandMutedForeground)
                .accessibilityIdentifier("member-pubkey")
            MemberFingerprintView(
                fingerprint: fingerprint,
                hint: NSLocalizedString("hub_chain_fingerprint_compare", comment: "Compare the fingerprint")
            )
        }
    }

    private var rolesSection: some View {
        Section {
            ForEach(viewModel.hubRoles) { role in
                Button {
                    pendingRoleChange = RoleChangeConfirmation(
                        pubkey: member.pubkey, roleId: role.id, roleName: role.name, held: held,
                        fingerprintOf: viewModel.memberFingerprint
                    )
                } label: {
                    HStack {
                        Text(role.name)
                            .foregroundStyle(Color.brandForeground)
                        Spacer()
                        if held.contains(role.id) {
                            Image(systemName: "checkmark")
                                .foregroundStyle(Color.brandPrimary)
                        }
                    }
                }
                .disabled(!viewModel.canManageRoles || busy || (!held.contains(role.id) && fingerprint == nil))
                .accessibilityIdentifier("member-role-\(role.id)")
                .accessibilityAddTraits(held.contains(role.id) ? .isSelected : [])
            }
        } header: {
            Text(NSLocalizedString("admin_member_roles", comment: "Roles"))
        }
    }

    private func rotationSection(_ rotation: KeyRotationState) -> some View {
        Section {
            switch rotation {
            case .done:
                Label(
                    NSLocalizedString("admin_member_rotation_done", comment: "Keys rotated"),
                    systemImage: "checkmark.seal.fill"
                )
                .foregroundStyle(Color.statusActive)
            case .pending(let groups):
                unfinished(L10n.format("group_keys_admin_rotation_pending", comment: "Key rotation pending", groups))
            case .unconfirmed:
                unfinished(NSLocalizedString("admin_member_rotation_unconfirmed", comment: "Roles removed, rotation not confirmed"))
            case .waitingForAdminDevice:
                unfinished(NSLocalizedString("admin_member_rotation_waiting", comment: "Roles not yet removed"))
            case .notRemoved:
                unfinished(NSLocalizedString("admin_member_not_removed", comment: "Still a member: try again"))
            case .unknown:
                unfinished(NSLocalizedString("admin_member_change_unknown", comment: "Could not check the change: try again"))
            }
        }
        .accessibilityIdentifier("member-key-rotation")
    }

    private func unfinished(_ text: String) -> some View {
        Label(text, systemImage: "clock.badge.exclamationmark")
            .foregroundStyle(Color.brandDestructive)
    }

    private var actionsSection: some View {
        Section {
            if appState.hasPermission("users:update") {
                if user.userStatus == .active {
                    Button(role: .destructive) {
                        pendingDeletion = PendingDeletion(.deactivateMember, targetId: member.pubkey, subject: user.displayLabel)
                    } label: {
                        Text(AdminDeletion.deactivateMember.confirmLabel)
                    }
                    .accessibilityIdentifier("deactivate-member")
                } else {
                    Button(NSLocalizedString("admin_member_reactivate", comment: "Reactivate")) {
                        Task { await viewModel.reactivateMember(pubkey: member.pubkey) }
                    }
                    .accessibilityIdentifier("reactivate-member")
                }
            }
            if viewModel.canManageRoles && !held.isEmpty {
                Button(role: .destructive) {
                    pendingDeletion = PendingDeletion(.removeMember, targetId: member.pubkey, subject: user.displayLabel)
                } label: {
                    Text(AdminDeletion.removeMember.confirmLabel)
                }
                .accessibilityIdentifier("remove-member")
            }
        }
        .disabled(busy)
    }
}
