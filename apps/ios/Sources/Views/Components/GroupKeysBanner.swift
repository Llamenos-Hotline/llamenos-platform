import SwiftUI

/// What the group-keys banner shows for one hub (#2961).
enum GroupKeysNotice: Equatable {
    /// Grants this device refused, by their closed codes (A2): never skipped silently.
    case grantRefused(count: Int, codes: [String])
    /// The keyring has loaded the hub and holds no epoch in it (Model 5, #1105).
    case waitingForAdmin
    /// Epochs this device made whose grants the server has not stored (#2961): the
    /// rotation is not finished. The outbox keeps them and the grant job retries.
    case grantsPending(groups: Int)
    /// Members this device signed out because the server reported them erased (#2961
    /// Model 3). Who is erased is the server's word; this notice is the record of it a
    /// server cannot suppress. Shown beside, never instead of, the notice from ``of``.
    case erasureRevoked(members: [String])
    /// The key work this device's jobs left unfinished in the hub (invariant 4: a stall is
    /// stated, with who it waits on): members waiting for a device that supports the
    /// current encryption, epochs the current escrow key does not cover, grants the crate
    /// refused (by code), groups whose rotation is pending, and headers still to be
    /// re-wrapped. Desktop's admin lines. Shown beside, never instead of, the notice from ``of``.
    case adminWork(AdminWork)
    /// A write was refused with `epoch_memberless` and the chain has not moved since (#3725,
    /// wire spec §5.6): the hub has no admin, so no write of a user is sealed (a caller's
    /// messages on existing threads still are) until a member who can manage roles gives an
    /// existing member an admin role. Shown beside, never instead of, the notice from ``of``.
    case adminMemberless

    struct AdminWork: Equatable {
        let waitingMembers: Int
        let escrowRotated: Int
        let refused: Int
        let refusedCodes: [String]
        let rotationPending: Int
        let rewrapPending: Int
    }

    /// `unreachable` reason: the member has no device that supports the current encryption.
    static let noDeviceKey = "no_device_key"
    /// `unreachable` reason: the epoch was made under an escrow key since changed or removed.
    static let escrowRotated = "escrow_rotated"

    /// The admin-work notice for a hub, or nil when no job left anything unfinished there.
    static func adminWork(_ work: GroupKeysService.PendingWork?) -> GroupKeysNotice? {
        guard let work else { return nil }
        let refused = work.unreachable.filter { $0.reason != noDeviceKey && $0.reason != escrowRotated }
        var codes: [String] = []
        for item in refused where !codes.contains(item.reason) { codes.append(item.reason) }
        let notice = AdminWork(
            waitingMembers: Set(work.unreachable.filter { $0.reason == noDeviceKey }.map(\.user)).count,
            escrowRotated: work.unreachable.filter { $0.reason == escrowRotated }.count,
            refused: refused.count,
            refusedCodes: codes,
            rotationPending: work.rotationPending.count,
            rewrapPending: work.rewrapPending
        )
        let empty = notice.waitingMembers == 0 && notice.escrowRotated == 0 && notice.refused == 0
            && notice.rotationPending == 0 && notice.rewrapPending == 0
        return empty ? nil : .adminWork(notice)
    }

    /// The no-admin notice for a hub, or nil when no write there was refused for it.
    static func adminMemberless(_ refused: Bool) -> GroupKeysNotice? {
        refused ? .adminMemberless : nil
    }

    /// The erasure notice for a hub, or nil when this device revoked no one on one.
    static func erasure(revoked: [String]) -> GroupKeysNotice? {
        revoked.isEmpty ? nil : .erasureRevoked(members: revoked)
    }

    static func waiting(loaded: Bool, held: [GroupKeysService.HeldEpoch], required: [GroupKeysService.HeldEpoch]) -> Bool {
        guard loaded else { return false }
        if required.isEmpty { return held.isEmpty }
        let heldKeys = Set(held.map { "\($0.group):\($0.epoch)" })
        return required.contains { !heldKeys.contains("\($0.group):\($0.epoch)") }
    }

    /// The notice for a hub, or nil when there is nothing to say. A refused grant comes
    /// first, then grants awaiting upload. "Waiting" needs the hub to have been loaded: a
    /// hub the keyring has not seen yet is not a hub without keys.
    static func of(
        alerts: [GroupKeysService.KeyAlert],
        loaded: Bool,
        held: [GroupKeysService.HeldEpoch],
        awaitingGrants: Set<String> = [],
        required: [GroupKeysService.HeldEpoch] = []
    ) -> GroupKeysNotice? {
        if !alerts.isEmpty {
            var codes: [String] = []
            for alert in alerts where !codes.contains(alert.code) { codes.append(alert.code) }
            return .grantRefused(count: alerts.count, codes: codes)
        }
        if !awaitingGrants.isEmpty { return .grantsPending(groups: awaitingGrants.count) }
        return waiting(loaded: loaded, held: held, required: required) ? .waitingForAdmin : nil
    }
}

/// The active hub's format-2 keyring, as its user needs to see it (#2961). It shows a
/// **refused grant** (A2): a grant this device was handed failed one of the crate's four
/// checks, so it is shown by its closed code. It also shows **waiting for an admin to
/// finish setup** (Model 5, #1105): this device holds no epoch in the hub yet, so
/// nothing sealed there opens here. And it shows **grants awaiting upload**: an epoch
/// this device made (a rotation) whose grants the server has not stored yet, which the
/// outbox keeps and the grant job retries. On the admin device that signed them, it
/// shows the members it revoked because the server reported them erased — beside, never
/// instead of, the rest. And it shows the key work this device's jobs
/// (``AdminJobRunner``) could not finish: members it could not grant and why, groups
/// whose rotation is pending, headers still to be re-wrapped — so a hub whose admins use
/// only mobile is never left with a silent stall (invariant 4).
///
/// Browsing context only. The keyring follows every member hub's chain
/// (``GroupKeysService``, on each ``HubChainService`` verification), whatever hub is on
/// screen.
struct GroupKeysBanner: View {
    let hubChain: HubChainService
    let hubId: String?

    @State private var notice: GroupKeysNotice?
    @State private var erasure: GroupKeysNotice?
    @State private var adminWork: GroupKeysNotice?
    @State private var memberless: GroupKeysNotice?
    @State private var waitingBeside = false

    var body: some View {
        VStack(spacing: 0) {
            if case .erasureRevoked(let members)? = erasure {
                row(
                    title: L10n.format(
                        "group_keys_admin_erasure_revoked", comment: "Members revoked on the server's report of their erasure",
                        members.count, members.map { $0.truncatedPubkey() }.joined(separator: ", ")
                    ),
                    body: nil,
                    icon: "person.crop.circle.badge.xmark", tint: .orange, kind: "erasure-revoked",
                    dismiss: hubId.map { hub in { hubChain.groupKeys.dismissErasureRevoked(hubId: hub) } }
                )
            }
            if case .adminMemberless? = memberless {
                row(
                    title: NSLocalizedString("group_keys_admin_memberless_refusal", comment: "The hub has no admin; who can fix it"),
                    body: nil,
                    icon: "person.crop.circle.badge.exclamationmark", tint: .red, kind: "admin-memberless"
                )
            }
            if waitingBeside {
                row(
                    title: NSLocalizedString("group_keys_waiting_title", comment: "Waiting for an admin"),
                    body: NSLocalizedString("group_keys_waiting_body", comment: "Waiting for an admin"),
                    icon: "key", tint: .orange, kind: "waiting-for-admin"
                )
            }
            switch notice {
            case .grantRefused(let count, let codes)?:
                row(
                    title: L10n.format("group_keys_alert_grant_refused_title", comment: "Grant refused", count),
                    body: L10n.format("group_keys_alert_grant_refused_body", comment: "Grant refused", codes.joined(separator: ", ")),
                    icon: "key.slash", tint: .red, kind: "grant-refused"
                )
            case .waitingForAdmin?:
                row(
                    title: NSLocalizedString("group_keys_waiting_title", comment: "Waiting for an admin"),
                    body: NSLocalizedString("group_keys_waiting_body", comment: "Waiting for an admin"),
                    icon: "key", tint: .orange, kind: "waiting-for-admin"
                )
            case .grantsPending(let groups)?:
                row(
                    title: L10n.format("group_keys_admin_grants_pending", comment: "Grants awaiting upload", groups),
                    body: nil,
                    icon: "key", tint: .orange, kind: "grants-pending"
                )
            case .erasureRevoked?, .adminWork?, .adminMemberless?, nil:
                EmptyView()
            }
            if case .adminWork(let work)? = adminWork {
                let lines = Self.adminLines(work)
                if let first = lines.first {
                    row(
                        title: first,
                        body: lines.count > 1 ? lines.dropFirst().joined(separator: "\n") : nil,
                        icon: "key", tint: .orange, kind: "admin-work"
                    )
                }
            }
        }
        .task(id: hubId) { refresh(hubId) }
        // The keyring syncs inside each chain verification, which then records its
        // status: the same notification tells this banner the keyring moved.
        .onReceive(NotificationCenter.default.publisher(for: HubChainService.statusDidChange)) { note in
            guard let changed = note.object as? String, changed == hubId else { return }
            refresh(changed)
        }
    }

    /// Desktop's admin lines, in its order.
    static func adminLines(_ work: GroupKeysNotice.AdminWork) -> [String] {
        var lines: [String] = []
        if work.waitingMembers > 0 {
            lines.append(L10n.format("group_keys_admin_unreachable", comment: "Members waiting for a supported device", work.waitingMembers))
        }
        if work.escrowRotated > 0 {
            lines.append(L10n.format("group_keys_admin_escrow_rotated", comment: "Epochs the escrow key does not cover", work.escrowRotated))
        }
        if work.refused > 0 {
            lines.append(L10n.format(
                "group_keys_admin_refused", comment: "Grants the crate refused",
                work.refused, work.refusedCodes.joined(separator: ", ")
            ))
        }
        if work.rotationPending > 0 {
            lines.append(L10n.format("group_keys_admin_rotation_pending", comment: "Groups awaiting a rotation", work.rotationPending))
        }
        if work.rewrapPending > 0 {
            lines.append(L10n.format("group_keys_admin_rewrap_pending", comment: "Headers awaiting a re-wrap", work.rewrapPending))
        }
        return lines
    }

    private func refresh(_ hubId: String?) {
        guard let hubId else { notice = nil; erasure = nil; adminWork = nil; memberless = nil; waitingBeside = false; return }
        let keys = hubChain.groupKeys
        let alerts = keys.keyAlerts(hubId: hubId)
        let held = keys.heldEpochs(hubId: hubId)
        let required = keys.requiredEpochs(hubId: hubId)
        let awaiting = keys.awaitingGrants(hubId: hubId)
        let waiting = GroupKeysNotice.waiting(loaded: keys.isLoaded(hubId: hubId), held: held, required: required)
        waitingBeside = waiting && (!alerts.isEmpty || !awaiting.isEmpty)
        erasure = GroupKeysNotice.erasure(revoked: keys.erasureRevocations(hubId: hubId))
        adminWork = GroupKeysNotice.adminWork(keys.pendingWork(hubId: hubId))
        memberless = GroupKeysNotice.adminMemberless(keys.isAdminMemberless(hubId: hubId))
        notice = GroupKeysNotice.of(
            alerts: alerts,
            loaded: keys.isLoaded(hubId: hubId),
            held: held,
            awaitingGrants: awaiting,
            required: required
        )
    }

    private func row(title: String, body: String?, icon: String, tint: Color, kind: String, dismiss: (() -> Void)? = nil) -> some View {
        HStack(alignment: .top, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: icon).foregroundStyle(tint).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.subheadline.weight(.semibold))
                    if let body { Text(body).font(.footnote) }
                }
                Spacer()
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("group-keys-alert-\(kind)")
            if let dismiss {
                Button(NSLocalizedString("common_dismiss", comment: "Dismiss"), action: dismiss)
                    .font(.footnote)
                    .accessibilityIdentifier("group-keys-alert-\(kind)-dismiss")
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .background(tint.opacity(0.1))
    }
}
