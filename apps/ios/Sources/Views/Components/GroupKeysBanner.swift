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

    /// The erasure notice for a hub, or nil when this device revoked no one on one.
    static func erasure(revoked: [String]) -> GroupKeysNotice? {
        revoked.isEmpty ? nil : .erasureRevoked(members: revoked)
    }

    /// The notice for a hub, or nil when there is nothing to say. A refused grant comes
    /// first, then grants awaiting upload. "Waiting" needs the hub to have been loaded: a
    /// hub the keyring has not seen yet is not a hub without keys.
    static func of(
        alerts: [GroupKeysService.KeyAlert],
        loaded: Bool,
        held: [GroupKeysService.HeldEpoch],
        awaitingGrants: Set<String> = []
    ) -> GroupKeysNotice? {
        if !alerts.isEmpty {
            var codes: [String] = []
            for alert in alerts where !codes.contains(alert.code) { codes.append(alert.code) }
            return .grantRefused(count: alerts.count, codes: codes)
        }
        if !awaitingGrants.isEmpty { return .grantsPending(groups: awaitingGrants.count) }
        return loaded && held.isEmpty ? .waitingForAdmin : nil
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
/// instead of, the rest.
///
/// Browsing context only. The keyring follows every member hub's chain
/// (``GroupKeysService``, on each ``HubChainService`` verification), whatever hub is on
/// screen. An admin's outstanding key work (unreachable members, pending rotations and
/// re-wraps) is shown by desktop's banner.
struct GroupKeysBanner: View {
    let hubChain: HubChainService
    let hubId: String?

    @State private var notice: GroupKeysNotice?
    @State private var erasure: GroupKeysNotice?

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
            case .erasureRevoked?, nil:
                EmptyView()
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

    private func refresh(_ hubId: String?) {
        guard let hubId else { notice = nil; erasure = nil; return }
        let keys = hubChain.groupKeys
        erasure = GroupKeysNotice.erasure(revoked: keys.erasureRevocations(hubId: hubId))
        notice = GroupKeysNotice.of(
            alerts: keys.keyAlerts(hubId: hubId),
            loaded: keys.isLoaded(hubId: hubId),
            held: keys.heldEpochs(hubId: hubId),
            awaitingGrants: keys.awaitingGrants(hubId: hubId)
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
