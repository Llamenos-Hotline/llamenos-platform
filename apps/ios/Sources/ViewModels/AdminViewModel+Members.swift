import Foundation
import UIKit

// MARK: - Member management (#4311)

/// Roles, removal and deactivation. A hub role is a link this device signs on the hub's
/// authority chain (#3133) — the server has no unsigned role write.
extension AdminViewModel {
    /// What the chain says each member holds, then the roles that can be given. The chain
    /// comes first: verifying it is what brings the keys a hub role's name opens with.
    func loadRoleData() async {
        await loadMemberRoles()
        await loadHubRoles()
    }

    func loadMemberRoles() async {
        let hubId = apiService.activeHubId
        if hubId != memberRolesHubId {
            memberRolesHubId = hubId
            memberRoles = [:]
            canManageRoles = false
            keyRotation = [:]
        }
        guard let hubChain = apiService.hubChain, let signer = cryptoService.signingPubkeyHex,
              let hubId else { return }
        do {
            guard case .verified = try await hubChain.load(hubId: hubId),
                  let state = hubChain.verified(hubId: hubId)?.state else {
                guard hubId == apiService.activeHubId else { return }
                memberRoles = [:]
                canManageRoles = false
                return
            }
            guard hubId == apiService.activeHubId else { return }
            memberRoles = Dictionary(uniqueKeysWithValues: state.members.map { ($0.user, Set($0.bundles)) })
            canManageRoles = (try? hubChain.managesRoles(state, user: signer)) == true
        } catch {
            // Could not ask: keep what was shown, and say so.
            guard hubId == apiService.activeHubId else { return }
            errorMessage = error.localizedDescription
        }
    }

    /// The roles the browsed hub lists that its chain can grant. A role with
    /// instance-level authority has no bundle there and is never offered.
    func loadHubRoles() async {
        await read(\.rolesLoad, hubOwned: true, clear: { hubRoles = [] }, fetch: { () -> [DecryptedRole] in
            guard let hubId = apiService.activeHubId else { return [] }
            let listed: RoleListResponse = try await apiService.request(
                method: "GET", path: APIService.hubPath(hubId, "/api/settings/roles")
            )
            let grantable: HubFoundingResponse = try await apiService.request(
                method: "GET", path: APIService.hubPath(hubId, "/api/bundles")
            )
            let ids = Set(grantable.bundles.map(\.bundle))
            let keys = apiService.hubChain?.groupKeys
            return RolesViewModel.sortRoles(
                listed.roles.filter { ids.contains($0.id) }.map { DecryptedRole.opening($0, with: keys) }
            )
        }, adopt: { hubRoles = $0 })
    }

    /// A role's name, or its id when this hub offers no such role to this device.
    func roleName(_ roleId: String) -> String {
        hubRoles.first { $0.id == roleId }?.name ?? roleId
    }

    /// Give `pubkey` the role, or take it away, leaving every other role they hold.
    func setMemberRole(pubkey: String, roleId: String, held: Bool) async {
        await memberAction(pubkey) { hubId in
            let unfinished = try await self.changeBundles(hubId: hubId, pubkey: pubkey) { current in
                held ? current.union([roleId]) : current.subtracting([roleId])
            }
            self.successMessage = NSLocalizedString("admin_role_updated", comment: "Role updated successfully")
            self.reportUnfinished(unfinished)
        }
    }

    /// Take every role `pubkey` holds in the hub, which rotates the keys they could read.
    /// Their account is untouched. Needs the confirmation only its dialog mints (#2575).
    func removeMember(pubkey: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.removeMember, pubkey) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        await memberAction(pubkey) { hubId in
            try await self.takeEveryRole(hubId: hubId, pubkey: pubkey)
            self.successMessage = NSLocalizedString("admin_member_removed", comment: "Member removed from this hub")
        }
    }

    /// Deactivate the account, then take the member's roles so that the keys they could
    /// read rotate now. The server refuses a hub admin for an account that reaches beyond
    /// this hub, and then nothing is signed.
    func deactivateMember(pubkey: String, confirmed: DeletionConfirmed) async {
        guard confirmed.authorises(.deactivateMember, pubkey) else {
            errorMessage = DeletionConfirmed.mismatchMessage
            return
        }
        await memberAction(pubkey) { hubId in
            try await self.setActive(false, hubId: hubId, pubkey: pubkey)
            self.successMessage = NSLocalizedString("admin_member_deactivated", comment: "Member deactivated")
            try await self.takeEveryRole(hubId: hubId, pubkey: pubkey)
        }
    }

    /// Reactivate an account whose roles are still on the chain.
    func reactivateMember(pubkey: String) async {
        await memberAction(pubkey) { hubId in
            try await self.setActive(true, hubId: hubId, pubkey: pubkey)
            self.successMessage = NSLocalizedString("admin_member_reactivated", comment: "Member reactivated")
        }
    }

    // MARK: - Private

    /// One change to one member, in the hub their row was read from: a hub switch
    /// meanwhile must not sign for another. The lists are read again whatever happened.
    private func memberAction(_ pubkey: String, _ action: (_ hubId: String) async throws -> Void) async {
        errorMessage = nil
        successMessage = nil
        busyMember = pubkey
        defer { busyMember = nil }
        do {
            try await action(try usersLoad.hubId ?? apiService.activeHubIdOrThrow())
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            errorMessage = error.localizedDescription
        }
        await loadMemberRoles()
        await loadUsers()
    }

    private func changeBundles(
        hubId: String, pubkey: String, change: @escaping @Sendable (Set<String>) -> Set<String>
    ) async throws -> Int {
        guard let hubChain = apiService.hubChain else { throw HubChainService.ChainError.sealingStopped(hubId: hubId) }
        return try await hubChain.changeMemberBundles(hubId: hubId, user: pubkey, change: change)
    }

    private func takeEveryRole(hubId: String, pubkey: String) async throws {
        do {
            let unfinished = try await changeBundles(hubId: hubId, pubkey: pubkey) { _ in [] }
            keyRotation[pubkey] = unfinished > 0 ? .pending(groups: unfinished) : .done
            reportUnfinished(unfinished)
        } catch {
            keyRotation[pubkey] = .rolesNotRevoked
            throw error
        }
    }

    /// A revoke re-keys in the same action; what it could not finish is said.
    private func reportUnfinished(_ unfinished: Int) {
        guard unfinished > 0 else { return }
        errorMessage = L10n.format("group_keys_admin_rotation_pending", comment: "Key rotation pending", unfinished)
    }

    private func setActive(_ active: Bool, hubId: String, pubkey: String) async throws {
        try await apiService.request(
            method: "PATCH",
            path: APIService.hubPath(hubId, "/api/users/\(pubkey)"),
            wireBody: AdminUpdateUserBody(
                active: active, callPreference: nil, maxCaseAssignments: nil, messagingEnabled: nil,
                name: nil, onBreak: nil, phone: nil, profileCompleted: nil, roles: nil,
                specializations: nil, spokenLanguages: nil, supervisorPubkey: nil,
                supportedMessagingChannels: nil, teamID: nil, transcriptionEnabled: nil, uiLanguage: nil
            )
        )
    }
}
