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

/// The admin notice of an erasure-driven revoke (#2961 Model 3): who is erased is the
/// server's word, and its audit entry may not say so, so the device that signed the
/// revoke does — and says nothing for an admin's own removal.
@Suite("Erasure-driven revoke notice")
struct ErasureRevokeNoticeTests {
    private static let gone = String(repeating: "e", count: 64)

    private static func service() -> GroupKeysService {
        let crypto = CryptoService()
        return GroupKeysService(
            apiService: APIService(cryptoService: crypto, hubContext: HubContext()),
            cryptoService: crypto,
            keychainService: KeychainService()
        )
    }

    @Test func aRevokeThisDeviceSignedOnAnErasureIsShown() {
        #expect(GroupKeysNotice.erasure(revoked: [Self.gone]) == .erasureRevoked(members: [Self.gone]))
    }

    @Test func noRevokeOnAnErasureShowsNothing() {
        #expect(GroupKeysNotice.erasure(revoked: []) == nil)
    }

    @Test func eachMemberIsRecordedOncePerHubAndKeptThroughALockAndARestartUntilDismissed() {
        let hub = "h-\(UUID().uuidString)"
        let keys = Self.service()
        keys.noteErasureRevoked(hubId: hub, user: Self.gone)
        keys.noteErasureRevoked(hubId: hub, user: Self.gone)
        #expect(keys.erasureRevocations(hubId: hub) == [Self.gone])
        #expect(keys.erasureRevocations(hubId: "other-\(UUID().uuidString)").isEmpty)
        // The job runs unattended: a lock, or a restarted app, keeps the notice (#3247).
        keys.reset()
        #expect(keys.erasureRevocations(hubId: hub) == [Self.gone])
        let restarted = Self.service()
        #expect(restarted.erasureRevocations(hubId: hub) == [Self.gone])
        // Only an admin's dismissal removes it.
        restarted.dismissErasureRevoked(hubId: hub)
        #expect(restarted.erasureRevocations(hubId: hub).isEmpty)
        #expect(keys.erasureRevocations(hubId: hub).isEmpty)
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
        let admin = try Self.decode(#"{"group":"g","kind":"purpose","subject":"admin","epoch":1,"departed":["u"],"firstMembers":[]}"#)
        #expect(admin.awaitsAdminAfterRemoval(of: "u"))
        #expect(!admin.awaitsAdminAfterRemoval(of: "someone-else"))
    }

    @Test func aReplacedEscrowKeyLeavesTheGroupAnAdminsToRotate() throws {
        let escrowed = try Self.decode(#"{"group":"g","kind":"purpose","subject":"members","epoch":3,"departed":[""],"firstMembers":[]}"#)
        #expect(escrowed.awaitsAdmin)
    }

    @Test func aUserGroupIsNeverAnAdminsToRotate() throws {
        let theirs = try Self.decode(#"{"group":"g","kind":"user","subject":"u","epoch":1,"departed":["u"],"firstMembers":[]}"#)
        #expect(!theirs.awaitsAdmin)
        #expect(!theirs.awaitsAdminAfterRemoval(of: "u"))
    }

    /// #2961 ruling on empty groups: a memberless group a grant gave its first member is
    /// the granting admin's to rotate in the same pass, and no removal's.
    @Test func aMemberlessGroupsFirstMemberIsAnAdminsToRotate() throws {
        let fax = try Self.decode(#"{"group":"g","kind":"purpose","subject":"perm:conversations:claim-fax","epoch":1,"departed":[],"firstMembers":["u"]}"#)
        #expect(fax.awaitsAdminForFirstMember("u"))
        #expect(!fax.awaitsAdminForFirstMember("someone-else"))
        #expect(!fax.awaitsAdminAfterRemoval(of: "u"))
    }
}
