import SwiftUI

// MARK: - InviteView

/// Admin view for managing invite codes. Shows existing invites with their
/// status (active/claimed/expired) and allows generating new ones.
struct InviteView: View {
    @Bindable var viewModel: AdminViewModel
    @Environment(HubContext.self) private var hubContext
    @Environment(AppState.self) private var appState

    /// The invite the admin asked to revoke and has not yet confirmed.
    @State private var pendingDeletion: PendingDeletion?

    var body: some View {
        ZStack {
            switch viewModel.invitesPhase {
            case .loading:
                loadingState
            case .failed(let message):
                LoadFailedView(message: message) { await reload() }
            case .empty:
                emptyState
            case .content:
                inviteList
            }
        }
        .actionFailureAlert($viewModel.errorMessage, isSuppressed: viewModel.showCreateInviteSheet)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    viewModel.showCreateInviteSheet = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.body)
                        .foregroundStyle(Color.brandPrimary)
                }
                .accessibilityIdentifier("create-invite-button")
                .accessibilityLabel(NSLocalizedString("admin_create_invite", comment: "Create Invite"))
            }
        }
        .sheet(isPresented: $viewModel.showCreateInviteSheet, onDismiss: { viewModel.errorMessage = nil }) {
            createInviteSheet
        }
        .refreshable {
            await reload()
        }
        // A sheet or a confirmation opened in one hub never acts in another.
        .onChange(of: hubContext.browsing) {
            viewModel.showCreateInviteSheet = false
            pendingDeletion = nil
        }
        .deletionConfirmation($pendingDeletion) { confirmed in
            Task { await viewModel.revokeInvite(code: confirmed.targetId, confirmed: confirmed) }
        }
        .task(id: hubContext.browsing) {
            await viewModel.loadInvites()
            await viewModel.loadRoleData()
        }
        .task(id: hubContext.browsing) {
            // The members the admin job will not sign in on its own (#3142); re-asked
            // every 30 seconds, like the waiting view's own check.
            while !Task.isCancelled {
                await viewModel.loadPendingReviews()
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }

    private func reload() async {
        await viewModel.loadInvites()
        await viewModel.loadPendingReviews()
    }

    // MARK: - Invite List

    private var inviteList: some View {
        List {
            LoadFailureSection(message: viewModel.invitesLoad.failure) { await reload() }

            pendingMembersSection

            // Active invites
            let activeInvites = viewModel.invites.filter { $0.isActive }
            if !activeInvites.isEmpty {
                Section {
                    ForEach(activeInvites) { invite in
                        row(invite)
                    }
                } header: {
                    Text(L10n.format(
                        "admin_active_invites_header",
                        comment: "Active (%d)",
                        activeInvites.count
                    ))
                }
            }

            // Claimed invites
            let claimedInvites = viewModel.invites.filter { $0.isClaimed }
            if !claimedInvites.isEmpty {
                Section {
                    ForEach(claimedInvites) { invite in
                        row(invite)
                    }
                } header: {
                    Text(L10n.format(
                        "admin_claimed_invites_header",
                        comment: "Claimed (%d)",
                        claimedInvites.count
                    ))
                }
            }

            // Expired invites
            let expiredInvites = viewModel.invites.filter { !$0.isClaimed && $0.isExpired }
            if !expiredInvites.isEmpty {
                Section {
                    ForEach(expiredInvites) { invite in
                        row(invite)
                    }
                } header: {
                    Text(L10n.format(
                        "admin_expired_invites_header",
                        comment: "Expired (%d)",
                        expiredInvites.count
                    ))
                }
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier("invites-list")
    }

    private func row(_ invite: Invite) -> some View {
        InviteRowView(
            invite: invite,
            roleNames: invite.roleIDS.map(viewModel.roleName),
            link: viewModel.inviteLink(for: invite),
            onRevoke: invite.isActive && appState.hasPermission("invites:revoke")
                ? { pendingDeletion = PendingDeletion(.invite, targetId: invite.code, subject: invite.name) }
                : nil
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("invite-row-\(invite.id)")
    }

    // MARK: - Pending members (#3142)

    /// People who redeemed an invite and wait for an admin. One whose invite an inviter
    /// signed can be approved; one with no valid inviter signature can only be rejected.
    @ViewBuilder
    private var pendingMembersSection: some View {
        LoadFailureSection(message: viewModel.pendingLoadError) { await viewModel.loadPendingReviews() }

        if !viewModel.pendingReviews.isEmpty || viewModel.pendingError != nil {
            Section {
                ForEach(viewModel.pendingReviews, id: \.member.pubkey) { review in
                    PendingMemberRow(
                        review: review,
                        fingerprint: viewModel.memberFingerprint(review.member.pubkey),
                        busy: viewModel.pendingBusy == review.member.pubkey,
                        onApprove: { Task { await viewModel.approvePending(review) } },
                        onReject: { Task { await viewModel.rejectPending(review) } }
                    )
                    .accessibilityIdentifier("pending-member-row-\(review.member.pubkey)")
                }
                if let error = viewModel.pendingError {
                    Text(error).font(.footnote).foregroundStyle(.red)
                        .accessibilityIdentifier("pending-members-error")
                }
            } header: {
                Text(NSLocalizedString("hub_chain_pending_members_title", comment: "Pending members"))
            } footer: {
                Text(NSLocalizedString("hub_chain_pending_members_description", comment: "Explains which pending members wait here"))
            }
        }
    }

    // MARK: - Create Invite Sheet

    private var createInviteSheet: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(
                        NSLocalizedString("invite_name_label", comment: "Volunteer name"),
                        text: $viewModel.newInviteName
                    )
                    .textContentType(.name)
                    .accessibilityIdentifier("invite-name-input")

                    TextField(
                        NSLocalizedString("invite_phone_label", comment: "Phone number"),
                        text: $viewModel.newInvitePhone
                    )
                    .textContentType(.telephoneNumber)
                    .keyboardType(.phonePad)
                    .accessibilityIdentifier("invite-phone-input")
                }

                Section {
                    ForEach(viewModel.hubRoles) { role in
                        Button {
                            viewModel.newInviteRoleIds.formSymmetricDifference([role.id])
                        } label: {
                            HStack {
                                Text(role.name)
                                    .foregroundStyle(Color.brandForeground)
                                Spacer()
                                if viewModel.newInviteRoleIds.contains(role.id) {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(Color.brandPrimary)
                                }
                            }
                        }
                        .accessibilityIdentifier("invite-role-\(role.id)")
                        .accessibilityAddTraits(viewModel.newInviteRoleIds.contains(role.id) ? .isSelected : [])
                    }
                } header: {
                    Text(NSLocalizedString("admin_invite_role_header", comment: "Invite Role"))
                } footer: {
                    Text(NSLocalizedString(
                        "admin_invite_roles_footer",
                        comment: "Choose the roles for the person being invited."
                    ))
                    .font(.brand(.caption))
                }

                if let error = viewModel.errorMessage {
                    Section {
                        Text(error)
                            .font(.brand(.footnote))
                            .foregroundStyle(Color.brandDestructive)
                    }
                }
            }
            .task { await viewModel.loadInviteDefaults() }
            .navigationTitle(NSLocalizedString("admin_create_invite_title", comment: "Create Invite"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("cancel", comment: "Cancel")) {
                        viewModel.showCreateInviteSheet = false
                    }
                    .accessibilityIdentifier("cancel-create-invite")
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("admin_generate_invite", comment: "Generate")) {
                        Task { await viewModel.createInvite() }
                    }
                    .fontWeight(.semibold)
                    .disabled(
                        viewModel.newInviteName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || viewModel.newInviteRoleIds.isEmpty
                    )
                    .accessibilityIdentifier("submit-create-invite")
                }
            }
        }
    }

    // MARK: - Empty State

    private var emptyState: some View {
        ContentUnavailableView {
            Label(
                NSLocalizedString("admin_no_invites", comment: "No Invites"),
                systemImage: "envelope.open"
            )
        } description: {
            Text(NSLocalizedString(
                "admin_no_invites_message",
                comment: "Generate invite codes to add new volunteers."
            ))
        } actions: {
            Button {
                viewModel.showCreateInviteSheet = true
            } label: {
                Text(NSLocalizedString("admin_create_first_invite", comment: "Create First Invite"))
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("create-first-invite")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("invites-empty-state")
    }

    // MARK: - Loading State

    private var loadingState: some View {
        VStack(spacing: 16) {
            ProgressView()
                .scaleEffect(1.2)
            Text(NSLocalizedString("admin_loading_invites", comment: "Loading invites..."))
                .font(.brand(.subheadline))
                .foregroundStyle(Color.brandMutedForeground)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("invites-loading")
    }
}

// MARK: - InviteRowView

/// One invite: who it is for, the roles it grants, its status, and — while it can still
/// be used — sharing or copying its link and revoking it.
struct InviteRowView: View {
    let invite: Invite
    let roleNames: [String]
    /// The signed link (#4312); nil with no hub address configured.
    let link: String?
    var onRevoke: (() -> Void)?

    @State private var showCopied: Bool = false
    @State private var showShare: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Invitee and actions
            HStack(spacing: 16) {
                Text(invite.name)
                    .font(.brand(.body))
                    .fontWeight(.medium)
                    .foregroundStyle(Color.brandForeground)
                    .lineLimit(1)
                    .accessibilityIdentifier("invite-name-\(invite.id)")

                Spacer()

                if invite.isActive, let link {
                    Button {
                        showShare = true
                    } label: {
                        Image(systemName: "square.and.arrow.up")
                            .foregroundStyle(Color.brandPrimary)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("share-invite-\(invite.id)")
                    .accessibilityLabel(NSLocalizedString("admin_invite_share", comment: "Share invite link"))
                    .sheet(isPresented: $showShare) { ShareSheet(text: link) }

                    Button {
                        SensitivePasteboard.copyAndAnnounce(link)
                        showCopyFeedback()
                    } label: {
                        Image(systemName: showCopied ? "checkmark.circle.fill" : "doc.on.doc")
                            .foregroundStyle(showCopied ? Color.statusActive : Color.brandPrimary)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("copy-invite-\(invite.id)")
                    .accessibilityLabel(NSLocalizedString("admin_invite_copy_link", comment: "Copy invite link"))
                }

                if let onRevoke {
                    Button(role: .destructive, action: onRevoke) {
                        Image(systemName: "trash")
                            .foregroundStyle(Color.brandDestructive)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("revoke-invite-\(invite.id)")
                    .accessibilityLabel(NSLocalizedString("users_revoke_invite", comment: "Revoke"))
                }
            }

            // Status badges
            HStack(spacing: 8) {
                Text(roleNames.sorted().joined(separator: ", "))
                    .font(.brand(.caption2))
                    .fontWeight(.medium)
                    .foregroundStyle(Color.brandPrimary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Color.brandPrimary.opacity(0.12)))
                    .accessibilityIdentifier("invite-roles-\(invite.id)")

                // Status badge
                statusBadge

                Spacer()

                // Expiry
                if let expiresDate = invite.expiresDate {
                    Text(expiresDate.formatted(date: .abbreviated, time: .shortened))
                        .font(.brand(.caption2))
                        .foregroundStyle(.tertiary)
                }
            }

            // Creator info
            HStack(spacing: 4) {
                Image(systemName: "person.fill")
                    .font(.caption2)
                Text(invite.creatorDisplay)
                    .font(.brandMono(.caption2))
            }
            .foregroundStyle(.tertiary)
        }
        .padding(.vertical, 4)
    }

    // MARK: - Status Badge

    private var statusBadge: some View {
        Group {
            if invite.isClaimed {
                HStack(spacing: 3) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.caption2)
                    Text(NSLocalizedString("admin_invite_claimed", comment: "Claimed"))
                        .font(.brand(.caption2))
                        .fontWeight(.medium)
                }
                .foregroundStyle(Color.statusActive)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule().fill(Color.statusActive.opacity(0.12)))
            } else if invite.isExpired {
                HStack(spacing: 3) {
                    Image(systemName: "clock.badge.exclamationmark")
                        .font(.caption2)
                    Text(NSLocalizedString("admin_invite_expired", comment: "Expired"))
                        .font(.brand(.caption2))
                        .fontWeight(.medium)
                }
                .foregroundStyle(Color.brandDestructive)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule().fill(Color.brandDestructive.opacity(0.12)))
            } else {
                HStack(spacing: 3) {
                    Image(systemName: "circle.fill")
                        .font(.system(size: 6))
                    Text(NSLocalizedString("admin_invite_active", comment: "Active"))
                        .font(.brand(.caption2))
                        .fontWeight(.medium)
                }
                .foregroundStyle(.orange)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule().fill(Color.orange.opacity(0.12)))
            }
        }
    }

    // MARK: - Copy Feedback

    private func showCopyFeedback() {
        let generator = UINotificationFeedbackGenerator()
        generator.notificationOccurred(.success)

        withAnimation(.easeInOut(duration: 0.2)) {
            showCopied = true
        }

        Task {
            try? await Task.sleep(for: .seconds(2))
            withAnimation(.easeInOut(duration: 0.2)) {
                showCopied = false
            }
        }
    }
}

// MARK: - PendingMemberRow

/// One pending member awaiting an admin's decision (#3142).
private struct PendingMemberRow: View {
    let review: AdminJobRunner.Review
    /// The listed key's fingerprint, to compare with the member before approving (#3971).
    let fingerprint: String?
    let busy: Bool
    let onApprove: () -> Void
    let onReject: () -> Void

    private var isApproval: Bool {
        if case .approval = review.decision { return true }
        return false
    }

    private var shortKey: String {
        let key = review.member.pubkey
        return "\(key.prefix(8))…\(key.suffix(4))"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(shortKey).font(.system(.subheadline, design: .monospaced))
            MemberFingerprintView(
                fingerprint: fingerprint,
                hint: isApproval
                    ? NSLocalizedString("hub_chain_fingerprint_compare", comment: "Compare the fingerprint before approving")
                    : nil
            )
            if case .approval(let bundles) = review.decision {
                Text(L10n.format("hub_chain_pending_members_roles", comment: "Roles: %@", bundles.joined(separator: ", ")))
                    .font(.footnote)
                Text(L10n.format(
                    "hub_chain_pending_members_invited_by", comment: "Invited by %@",
                    review.inviters.map { "\($0.prefix(8))…\($0.suffix(4))" }.joined(separator: ", ")
                ))
                .font(.footnote).foregroundStyle(.secondary)
                Text(NSLocalizedString("hub_chain_pending_members_needs_approval", comment: "Needs your approval"))
                    .font(.footnote).foregroundStyle(.secondary)
            } else {
                Text(NSLocalizedString("hub_chain_pending_members_unverified", comment: "No valid inviter signature"))
                    .font(.footnote).foregroundStyle(.red)
            }
            HStack {
                if case .approval = review.decision {
                    Button(NSLocalizedString("hub_chain_pending_members_approve", comment: "Approve"), action: onApprove)
                        .buttonStyle(.borderedProminent)
                        // Approving signs grants for this key: only once its fingerprint
                        // is on screen to compare, never for a key the crate refuses (#3971).
                        .disabled(fingerprint == nil)
                        .accessibilityIdentifier("pending-member-approve")
                }
                Button(NSLocalizedString("hub_chain_pending_members_reject", comment: "Reject"), role: .destructive, action: onReject)
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("pending-member-reject")
            }
            .disabled(busy)
        }
        .padding(.vertical, 4)
    }
}
