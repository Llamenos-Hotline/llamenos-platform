import Foundation
import Testing
@testable import Llamenos

/// What the group-keys banner says for a hub (#2961): a refused grant by its closed
/// code first, then "waiting for an admin" only for a hub the keyring has loaded and
/// holds no epoch in.
@Suite("Group-keys notice")
struct GroupKeysNoticeTests {
    private static let refused = GroupKeysService.KeyAlert(hub: "h", group: "g", epoch: 1, code: "grant_pk_mismatch", detail: "")

    @Test func aRefusedGrantComesFirstByItsDistinctCodes() {
        #expect(
            GroupKeysNotice.of(alerts: [Self.refused, Self.refused], loaded: true, held: [])
                == .grantRefused(count: 2, codes: ["grant_pk_mismatch"])
        )
    }

    @Test func aLoadedHubWithNoEpochIsWaitingForAnAdmin() {
        #expect(GroupKeysNotice.of(alerts: [], loaded: true, held: []) == .waitingForAdmin)
    }

    @Test func aHubTheKeyringHasNotLoadedIsNotAHubWithoutKeys() {
        #expect(GroupKeysNotice.of(alerts: [], loaded: false, held: []) == nil)
    }

    @Test func aHubWithAnEpochSaysNothing() {
        #expect(GroupKeysNotice.of(alerts: [], loaded: true, held: [.init(group: "g", epoch: 1)]) == nil)
    }

    @Test func grantsAwaitingUploadComeAfterARefusedGrantAndBeforeWaiting() {
        let held: [GroupKeysService.HeldEpoch] = [.init(group: "g", epoch: 2)]
        #expect(GroupKeysNotice.of(alerts: [], loaded: true, held: held, awaitingGrants: ["g"]) == .grantsPending(groups: 1))
        #expect(GroupKeysNotice.of(alerts: [], loaded: true, held: held, awaitingGrants: []) == nil)
        #expect(
            GroupKeysNotice.of(alerts: [Self.refused], loaded: true, held: held, awaitingGrants: ["g"])
                == .grantRefused(count: 1, codes: ["grant_pk_mismatch"])
        )
    }
}

/// Who rotates a pending group after a removal (#2961): an admin's device, any group but a
/// user group — which only its own subject's device signs (`nextOwnUserGroupLink`).
@Suite("Rotation pending after a removal")
struct RotationPendingTests {
    private static func decode(_ json: String) throws -> GroupKeysService.RotationPending {
        try JSONDecoder().decode(GroupKeysService.RotationPending.self, from: Data(json.utf8))
    }

    @Test func anAdminRotatesAPurposeGroupTheRemovedMemberCouldRead() throws {
        let admin = try Self.decode(#"{"group":"g","kind":"purpose","subject":"admin","epoch":1,"departed":["u"]}"#)
        #expect(admin.awaitsAdminAfterRemoval(of: "u"))
        #expect(!admin.awaitsAdminAfterRemoval(of: "someone-else"))
    }

    @Test func aReplacedEscrowKeyLeavesTheGroupAnAdminsToRotate() throws {
        let escrowed = try Self.decode(#"{"group":"g","kind":"purpose","subject":"members","epoch":3,"departed":[""]}"#)
        #expect(escrowed.awaitsAdmin)
    }

    @Test func aUserGroupIsNeverAnAdminsToRotate() throws {
        let theirs = try Self.decode(#"{"group":"g","kind":"user","subject":"u","epoch":1,"departed":["u"]}"#)
        #expect(!theirs.awaitsAdmin)
        #expect(!theirs.awaitsAdminAfterRemoval(of: "u"))
    }
}
