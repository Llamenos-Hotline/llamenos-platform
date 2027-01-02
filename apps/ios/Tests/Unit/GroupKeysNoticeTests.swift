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

    @Test func anOwnGroupEpochDoesNotHideAnotherRequiredMissingGrant() {
        let own = GroupKeysService.HeldEpoch(group: "own", epoch: 1)
        let members = GroupKeysService.HeldEpoch(group: "members", epoch: 1)
        #expect(GroupKeysNotice.of(alerts: [], loaded: true, held: [own], required: [own, members]) == .waitingForAdmin)
        #expect(GroupKeysNotice.waiting(loaded: true, held: [own], required: [own, members]) == true)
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
        let admin = try Self.decode(#"{"group":"g","kind":"purpose","subject":"admin","epoch":1,"departed":["u"],"firstMembers":[],"reason":"removal"}"#)
        #expect(admin.awaitsAdminAfterRemoval(of: "u"))
        #expect(!admin.awaitsAdminAfterRemoval(of: "someone-else"))
    }

    @Test func aReplacedEscrowKeyLeavesTheGroupAnAdminsToRotate() throws {
        let escrowed = try Self.decode(#"{"group":"g","kind":"purpose","subject":"members","epoch":3,"departed":[""],"firstMembers":[],"reason":"removal"}"#)
        #expect(escrowed.awaitsAdmin)
    }

    @Test func aUserGroupIsNeverAnAdminsToRotate() throws {
        let theirs = try Self.decode(#"{"group":"g","kind":"user","subject":"u","epoch":1,"departed":["u"],"firstMembers":[],"reason":"removal"}"#)
        #expect(!theirs.awaitsAdmin)
        #expect(!theirs.awaitsAdminAfterRemoval(of: "u"))
    }

    /// #2961 ruling on empty groups: a memberless group a grant gave its first member is
    /// the granting admin's to rotate in the same pass, and no removal's.
    @Test func aMemberlessGroupsFirstMemberIsAnAdminsToRotate() throws {
        let fax = try Self.decode(#"{"group":"g","kind":"purpose","subject":"perm:conversations:claim-fax","epoch":1,"departed":[],"firstMembers":["u"],"reason":"first_member"}"#)
        #expect(fax.reason == "first_member")
        #expect(fax.awaitsAdminForFirstMember("u"))
        #expect(!fax.awaitsAdminForFirstMember("someone-else"))
        #expect(!fax.awaitsAdminAfterRemoval(of: "u"))
    }
}

/// The group-maintenance a mobile admin runs (#3247): the same jobs, in the same order, as
/// desktop's `ADMIN_JOBS`, so a hub whose admins use only mobile still gets its purpose
/// groups, its weekly rotations and its header re-wraps.
@Suite("Mobile group maintenance")
struct MobileGroupMaintenanceTests {
    private static func group(_ id: String, subject: String, epoch: Int = 1) -> String {
        #"{"group":"\#(id)","kind":"purpose","subject":"\#(subject)","epoch":\#(epoch),"format":2,"members":[],"pk":"","reason":"create"}"#
    }

    private static func state(groups: [String], rotations: String = "[]") throws -> HubChainState {
        let json = #"{"bootstrap":0,"bundles":[],"connectors":[],"founder":"f","groups":[\#(groups.joined(separator: ","))],"head":{"hash":"","seq":0},"hub":"h","members":[],"rotations":\#(rotations),"userHeads":[]}"#
        return try JSONDecoder().decode(HubChainState.self, from: Data(json.utf8))
    }

    private static func service(clock: UserDefaults) -> GroupKeysService {
        let crypto = CryptoService()
        return GroupKeysService(
            apiService: APIService(cryptoService: crypto, hubContext: HubContext()),
            cryptoService: crypto,
            keychainService: KeychainService(),
            epochClock: clock
        )
    }

    private static func freshClock() -> UserDefaults {
        let suite = "group-maintenance-\(UUID().uuidString)"
        let clock = UserDefaults(suiteName: suite)!
        clock.removePersistentDomain(forName: suite)
        return clock
    }

    @Test func theJobsAreDesktopsJobsInDesktopsOrder() {
        #expect(AdminJobRunner.defaultJobs.map(\.id) == [
            "revoke-erased-members", "maintain-groups", "rotate-after-removal", "report-unopenable-grant",
            "maintain-own-user-group", "grant-pending-epochs", "rewrap-stale-headers",
        ])
    }

    @Test func theHubsPurposeGroupsAreTheReaderPurposesThenEachChannelsResponders() {
        #expect(GroupKeysService.hubPurposeSubjects(readerPurposes: ["members", "admin"]) == [
            "admin", "members",
            "perm:conversations:claim-sms", "perm:conversations:claim-whatsapp", "perm:conversations:claim-signal",
            "perm:conversations:claim-rcs", "perm:conversations:claim-web",
        ])
    }

    /// #3949: the crate refuses a group for a purpose the chain has not adopted, and the
    /// job signs the first missing one, so asking for it would stop every group after it.
    @Test func aHubKeepsOnlyThePurposesItsChainHasAdopted() throws {
        let crypto = CryptoService()
        let chain = HubChainService(
            apiService: APIService(cryptoService: crypto, hubContext: HubContext()),
            cryptoService: crypto,
            keychainService: KeychainService()
        )
        let atVersion1 = try chain.vocabulary(catalogVersion: 1).readerPurposes
        #expect(atVersion1["shift-availability"] == nil)
        #expect(atVersion1["shift-overrides"] != nil)
        let atVersion2 = try chain.vocabulary(catalogVersion: 2).readerPurposes
        #expect(atVersion2["shift-availability"] != nil)
        #expect(atVersion2["members"] == nil)
        #expect(try chain.vocabulary(catalogVersion: 3).readerPurposes["members"] != nil)
        #expect(try chain.vocabulary().readerPurposes["shift-availability"] != nil)
    }

    @Test func theWeeklyRotationIsDeclaredOnceForAdminAndMembersOnly() throws {
        let fresh = try Self.state(groups: [
            Self.group("ga", subject: "admin"), Self.group("gm", subject: "members"),
            Self.group("gr", subject: "perm:conversations:claim-sms"),
        ])
        let wanted = GroupKeysService.missingRotationPolicies(fresh)
        #expect(wanted.map { $0["group"] as? String } == ["ga", "gm"])
        #expect(wanted.allSatisfy { $0["type"] as? String == "rotationPolicy" && $0["periodDays"] as? Int == 7 })

        let declared = try Self.state(
            groups: [Self.group("ga", subject: "admin"), Self.group("gm", subject: "members")],
            rotations: #"[{"group":"ga","periodDays":7},{"group":"gm","periodDays":7}]"#
        )
        #expect(GroupKeysService.missingRotationPolicies(declared).isEmpty)
    }

    /// The period runs from when THIS device first saw the epoch, never from a time the
    /// server serves; a new epoch restarts it.
    @Test func aScheduledRotationIsDueOnlyAPeriodAfterThisDeviceFirstSawTheEpoch() throws {
        let keys = Self.service(clock: Self.freshClock())
        let policies = #"[{"group":"ga","periodDays":7}]"#
        let epoch1 = try Self.state(groups: [Self.group("ga", subject: "admin")], rotations: policies)
        let start = Date(timeIntervalSince1970: 1_000_000)
        let day: TimeInterval = 24 * 60 * 60

        #expect(keys.scheduledRotationDue(hubId: "h", state: epoch1, now: start) == nil)
        #expect(keys.scheduledRotationDue(hubId: "h", state: epoch1, now: start + 6 * day) == nil)
        #expect(keys.scheduledRotationDue(hubId: "h", state: epoch1, now: start + 7 * day) == "ga")

        let epoch2 = try Self.state(groups: [Self.group("ga", subject: "admin", epoch: 2)], rotations: policies)
        #expect(keys.scheduledRotationDue(hubId: "h", state: epoch2, now: start + 8 * day) == nil)
        #expect(keys.scheduledRotationDue(hubId: "h", state: epoch2, now: start + 14 * day) == nil)
        #expect(keys.scheduledRotationDue(hubId: "h", state: epoch2, now: start + 15 * day) == "ga")
    }
}

/// A write refused while the hub's `admin` group has a memberless current epoch (#3725,
/// wire spec §5.6): the user is told the hub has no admin and who can fix it, whether the
/// refusal is this device's crate's or the server's; any other failure keeps its own message.
@Suite("Admin-memberless refusal")
struct AdminMemberlessRefusalTests {
    private struct CrateRefusal: Error, CustomStringConvertible {
        let description: String
    }

    private static let key = "group_keys_admin_memberless_refusal"

    @Test func theCratesRefusalIsToldAsTheHubHavingNoAdmin() {
        let refusal = CrateRefusal(description: "v2 rejected (epoch_memberless): the admin group's epoch 3 was made while it had no members")
        let message = GroupKeysService.refusalMessage(for: refusal)
        #expect(message != nil)
        #expect(message != Self.key)
        #expect(message == NSLocalizedString(Self.key, comment: ""))
    }

    @Test func theServersRefusalIsToldTheSame() {
        let refusal = APIError.requestFailed(
            statusCode: 400, body: #"{"error":"The admin group has a memberless current epoch","code":"epoch_memberless"}"#
        )
        #expect(GroupKeysService.isAdminMemberlessRefusal(refusal))
        #expect(GroupKeysService.refusalMessage(for: refusal) == NSLocalizedString(Self.key, comment: ""))
    }

    @Test func anyOtherFailureKeepsItsOwnMessage() {
        #expect(GroupKeysService.refusalMessage(for: CrateRefusal(description: "v2 rejected (rotation_pending)")) == nil)
        #expect(GroupKeysService.refusalMessage(for: APIError.requestFailed(statusCode: 500, body: #"{"error":"unavailable"}"#)) == nil)
    }

    @Test func theBannerShowsTheNoticeOnlyForARecordedRefusal() {
        #expect(GroupKeysNotice.adminMemberless(true) == .adminMemberless)
        #expect(GroupKeysNotice.adminMemberless(false) == nil)
    }

    @Test func aRefusalIsRecordedPerHubAndForgottenOnReset() {
        let crypto = CryptoService()
        let keys = GroupKeysService(
            apiService: APIService(cryptoService: crypto, hubContext: HubContext()), cryptoService: crypto, keychainService: KeychainService()
        )
        #expect(keys.isAdminMemberless(hubId: "h") == false)
        keys.noteAdminMemberless(hubId: "h")
        #expect(keys.isAdminMemberless(hubId: "h"))
        #expect(keys.isAdminMemberless(hubId: "other") == false)
        keys.reset()
        #expect(keys.isAdminMemberless(hubId: "h") == false)
    }
}
