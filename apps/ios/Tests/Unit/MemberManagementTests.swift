import Foundation
import XCTest
@testable import Llamenos

/// Managing a hub's members and invites (#4311, #4312), driven through the real crate: this
/// device founds the hub, so it holds role management on a chain it signed, and every role
/// change below is a link the crate builds and verifies. The server is
/// ``FoundingStubURLProtocol`` with the member, role and invite routes beside it.
@MainActor
final class MemberManagementTests: XCTestCase {

    private static let volunteer = "role-volunteer"
    private static let reporter = "role-reporter"

    private let server = MemberServer()
    private var viewModel: AdminViewModel!
    /// `APIService.hubChain` is weak, as `AppState` owns the service; the test owns it here.
    private var hubChain: HubChainService!
    private var api: APIService!
    private let hubContext = HubContext()
    private var hubId = ""
    /// The member every test manages.
    private var member = ""

    override func setUp() async throws {
        try await super.setUp()
        clearKeychain()
        let crypto = CryptoService()
        // The member first: the crate holds one device's keys, the last ones generated.
        let other = try FoundingHarness.makeService()
        member = other.signer
        let founder = try FoundingHarness.makeService(crypto: crypto, hubContext: hubContext)
        hubChain = founder.service
        api = founder.api
        api.hubChain = hubChain
        let catalog = try hubChain.vocabulary().catalogVersion
        FoundingStubURLProtocol.reset(
            userChains: founder.userChains.merging(other.userChains) { a, _ in a },
            bundles: try FoundingHarness.founderBundles(hubChain),
            catalogVersion: catalog
        )
        _ = try await hubChain.foundHub(fields: ["name": "Hub", "timezone": "UTC"])
        hubId = FoundingStubURLProtocol.hubId
        await hubChain.createFoundingGroups(hubId: hubId)
        FoundingStubURLProtocol.serveHubBundles(
            try [Self.volunteer, Self.reporter].map { role in
                ["bundle": role, "permissions": try XCTUnwrap(ShippedRoles.permissions(of: role, at: catalog))]
            },
            catalogVersion: catalog
        )
        server.hubId = hubId
        server.member = member
        server.founder = founder.signer
        FoundingStubURLProtocol.routes = { [server] in server.answer($0, $1, $2) }
        hubContext.setActiveHub(hubId)
        viewModel = AdminViewModel(apiService: api, cryptoService: crypto)
        await viewModel.loadUsers()
        await viewModel.loadRoleData()
    }

    override func tearDown() async throws {
        clearKeychain()
        MockURLProtocol.reset()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        try await super.tearDown()
    }

    private func clearKeychain() {
        let keychain = KeychainService()
        keychain.delete(key: KeychainKey.hubChainAnchors)
        if !hubId.isEmpty { keychain.delete(key: KeychainKey.hubChainHeldPrefix + hubId) }
        keychain.delete(key: KeychainKey.groupKeyGrantOutbox)
    }

    /// What the chain this device verified says `user` holds.
    private func chainRoles(_ user: String) throws -> Set<String> {
        Set(try XCTUnwrap(hubChain.verified(hubId: hubId)).state.members.first { $0.user == user }?.bundles ?? [])
    }

    private func give(_ roles: [String]) async throws {
        for role in roles {
            await viewModel.setMemberRole(pubkey: member, roleId: role, held: true)
            XCTAssertNil(viewModel.errorMessage)
        }
    }

    // MARK: - Roles (#4311)

    func testTheRoleMenuListsTheRolesTheHubCanGiveByName() {
        // The server lists a role the hub cannot grant (no bundle for it) too, and calls the
        // two it can by each other's names: a shipped role's name is this client's own.
        XCTAssertEqual(viewModel.hubRoles.map(\.id).sorted(), [Self.reporter, Self.volunteer])
        XCTAssertEqual(viewModel.roleName(Self.volunteer), "Volunteer")
        XCTAssertEqual(viewModel.roleName(Self.reporter), "Reporter")
        XCTAssertTrue(viewModel.canManageRoles)
    }

    func testAddingARoleKeepsTheOneTheMemberHolds() async throws {
        try await give([Self.volunteer])
        try await give([Self.reporter])

        XCTAssertEqual(try chainRoles(member), [Self.volunteer, Self.reporter])
        XCTAssertEqual(viewModel.memberRoles[member], [Self.volunteer, Self.reporter])
    }

    func testRemovingOneOfTwoRolesKeepsTheOther() async throws {
        try await give([Self.volunteer, Self.reporter])

        await viewModel.setMemberRole(pubkey: member, roleId: Self.volunteer, held: false)

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(try chainRoles(member), [Self.reporter])
        XCTAssertEqual(viewModel.memberRoles[member], [Self.reporter])
    }

    /// A change is decided on the chain as it is when it is signed, never on what the
    /// screen last showed: a role another admin gave meanwhile survives it.
    func testARoleGivenElsewhereMeanwhileIsKept() async throws {
        try await give([Self.volunteer])
        try await hubChain.changeMemberBundles(hubId: hubId, user: member) { $0.union([Self.reporter]) }
        XCTAssertEqual(viewModel.memberRoles[member], [Self.volunteer], "the screen still shows only the first role")

        await viewModel.setMemberRole(pubkey: member, roleId: Self.volunteer, held: false)

        XCTAssertEqual(try chainRoles(member), [Self.reporter])
    }

    /// The screen shows two roles and the chain holds one: what was confirmed keeps the
    /// member, what would be signed removes them.
    func testTakingTheOnlyRoleLeftAsksAgainBeforeItRemovesTheMember() async throws {
        try await give([Self.volunteer, Self.reporter])
        try await hubChain.changeMemberBundles(hubId: hubId, user: member) { $0.subtracting([Self.reporter]) }
        let confirmed = try XCTUnwrap(RoleChangeConfirmation(
            pubkey: member, roleId: Self.volunteer, roleName: "Volunteer",
            held: try XCTUnwrap(viewModel.memberRoles[member]), fingerprintOf: viewModel.memberFingerprint
        ))
        XCTAssertFalse(confirmed.removesFromHub)

        let again = await viewModel.apply(confirmed)

        XCTAssertEqual(try chainRoles(member), [Self.volunteer], "nothing is signed until the removal is confirmed")
        XCTAssertNil(viewModel.keyRotation(of: member))
        XCTAssertNil(viewModel.errorMessage)
        let removal = try XCTUnwrap(again)
        XCTAssertTrue(removal.removesFromHub)

        let after = await viewModel.apply(removal)

        XCTAssertNil(after)
        XCTAssertEqual(try chainRoles(member), [])
    }

    // MARK: - Key rotation (#4311)

    /// "Keys rotated" is about the last change: a grant ends it, and a revoke says its own.
    func testEachRoleChangeReplacesWhatWasSaidOfTheLastRotation() async throws {
        try await give([Self.volunteer, Self.reporter])
        await viewModel.setMemberRole(pubkey: member, roleId: Self.volunteer, held: false)
        XCTAssertEqual(viewModel.keyRotation(of: member), .done)

        try await give([Self.volunteer])
        XCTAssertNil(viewModel.keyRotation(of: member))

        await viewModel.setMemberRole(pubkey: member, roleId: Self.volunteer, held: false)
        XCTAssertEqual(viewModel.keyRotation(of: member), .done)
        try await hubChain.changeMemberBundles(hubId: hubId, user: member) { $0.union([Self.volunteer]) }
        FoundingStubURLProtocol.refuseNextKeyringAppends(.max)
        await viewModel.setMemberRole(pubkey: member, roleId: Self.volunteer, held: false)
        guard case .pending = viewModel.keyRotation(of: member) else {
            return XCTFail("\(String(describing: viewModel.keyRotation(of: member)))")
        }
    }

    /// Another device took the role and its rotation still waits: there is nothing left to
    /// revoke here, and the keys are not rotated.
    func testARoleAlreadyTakenElsewhereIsNotCalledRotatedWhileItWaits() async throws {
        try await give([Self.volunteer, Self.reporter])
        FoundingStubURLProtocol.refuseNextKeyringAppends(.max)
        try await hubChain.changeMemberBundles(hubId: hubId, user: member) { $0.subtracting([Self.volunteer]) }

        await viewModel.setMemberRole(pubkey: member, roleId: Self.volunteer, held: false)

        guard case .pending = viewModel.keyRotation(of: member) else {
            return XCTFail("\(String(describing: viewModel.keyRotation(of: member)))")
        }
    }

    /// The admin switched hubs while the removal ran: it says nothing of the hub they are in now.
    func testARemovalThatFinishesAfterAHubSwitchIsRecordedInItsOwnHub() async throws {
        try await give([Self.volunteer])
        hubContext.setActiveHub("another-hub")
        await viewModel.loadMemberRoles()

        await viewModel.removeMember(pubkey: member, confirmed: .mintedForTesting(.removeMember, member))

        XCTAssertEqual(try chainRoles(member), [])
        XCTAssertNil(viewModel.keyRotation(of: member))
        hubContext.setActiveHub(hubId)
        XCTAssertEqual(viewModel.keyRotation(of: member), .done)
    }

    // MARK: - Removal and deactivation (#4311)

    func testARemovedMemberHoldsNothingAndTheRotationIsReported() async throws {
        try await give([Self.volunteer, Self.reporter])

        await viewModel.removeMember(pubkey: member, confirmed: .mintedForTesting(.removeMember, member))

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(try chainRoles(member), [])
        XCTAssertNotNil(viewModel.keyRotation(of: member), "whether the keys were rotated is said")
        XCTAssertFalse(server.patched, "removing from the hub does not touch the account")
    }

    /// Removing again, with nothing left to revoke, does not call a waiting rotation done.
    func testARotationThatStillWaitsIsNeverCalledDone() async throws {
        try await give([Self.volunteer, Self.reporter])
        FoundingStubURLProtocol.refuseNextKeyringAppends(.max)

        for attempt in 1...2 {
            await viewModel.removeMember(pubkey: member, confirmed: .mintedForTesting(.removeMember, member))

            XCTAssertEqual(try chainRoles(member), [])
            guard case .pending = viewModel.keyRotation(of: member) else {
                return XCTFail("attempt \(attempt): \(String(describing: viewModel.keyRotation(of: member)))")
            }
        }
    }

    /// Their account is active, so no admin device will take their roles: the admin must retry.
    func testARefusedRemovalSaysTheyAreStillAMember() async throws {
        try await give([Self.volunteer])
        server.refuseRevokes = true

        await viewModel.removeMember(pubkey: member, confirmed: .mintedForTesting(.removeMember, member))

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertNil(viewModel.successMessage)
        XCTAssertEqual(try chainRoles(member), [Self.volunteer])
        XCTAssertEqual(viewModel.keyRotation(of: member), .notRemoved)
    }

    /// The revoke landed and what followed failed: they are gone, and only the rotation is in doubt.
    func testARemovalThatLandedBeforeItFailedIsNotCalledFailed() async throws {
        try await give([Self.volunteer])
        server.failChainReadsAfterRevoke = 1

        await viewModel.removeMember(pubkey: member, confirmed: .mintedForTesting(.removeMember, member))

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertEqual(try chainRoles(member), [])
        XCTAssertEqual(viewModel.keyRotation(of: member), .unconfirmed)
    }

    func testARemovalThatCannotBeCheckedClaimsNothing() async throws {
        try await give([Self.volunteer])
        server.failChainReadsAfterRevoke = .max

        await viewModel.removeMember(pubkey: member, confirmed: .mintedForTesting(.removeMember, member))

        XCTAssertEqual(viewModel.keyRotation(of: member), .unknown)
    }

    /// A deactivated account's roles are taken by the admin jobs; a reactivated one's are not.
    func testOnlyADeactivatedMembersRolesAreLeftToAnAdminDevice() async throws {
        try await give([Self.volunteer])
        server.refuseRevokes = true

        await viewModel.deactivateMember(pubkey: member, confirmed: .mintedForTesting(.deactivateMember, member))

        XCTAssertEqual(server.patches, [["active": false]])
        XCTAssertEqual(viewModel.keyRotation(of: member), .waitingForAdminDevice)

        await viewModel.reactivateMember(pubkey: member)

        XCTAssertNil(viewModel.keyRotation(of: member))
    }

    func testTheDeactivationDialogSaysWhoCannotUndoItAndHowFarItReaches() {
        let message = AdminDeletion.deactivateMember.message
        XCTAssertTrue(message.contains("A hub admin cannot undo this"), message)
        XCTAssertTrue(message.contains("every hub they belong to"), message)
    }

    func testAConfirmationForAnotherMemberRemovesNobody() async throws {
        try await give([Self.volunteer])

        await viewModel.removeMember(pubkey: member, confirmed: .mintedForTesting(.removeMember, "someone-else"))

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertEqual(try chainRoles(member), [Self.volunteer])
    }

    func testDeactivatingAMemberPatchesTheAccountAndTakesTheirRoles() async throws {
        try await give([Self.volunteer])

        await viewModel.deactivateMember(pubkey: member, confirmed: .mintedForTesting(.deactivateMember, member))

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(server.patches, [["active": false]])
        XCTAssertEqual(try chainRoles(member), [])
        XCTAssertNotNil(viewModel.keyRotation(of: member))
    }

    func testARefusedDeactivationSignsNothing() async throws {
        try await give([Self.volunteer])
        server.refusePatch = true

        await viewModel.deactivateMember(pubkey: member, confirmed: .mintedForTesting(.deactivateMember, member))

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertEqual(try chainRoles(member), [Self.volunteer])
        XCTAssertNil(viewModel.keyRotation(of: member))
    }

    // MARK: - Invites (#4312)

    func testAnInviteOffersTheHubsRolesWithItsDefaultsChosen() async throws {
        await viewModel.loadInviteDefaults()

        XCTAssertEqual(viewModel.newInviteRoleIds, [Self.volunteer])
        XCTAssertEqual(viewModel.hubRoles.count, 2)
    }

    /// The defaults arrive after the admin chose: the choice stands, an emptied one included.
    func testDefaultRolesThatArriveLateNeverReplaceAChoice() async throws {
        let viewModel = try XCTUnwrap(self.viewModel)
        let choose: @MainActor @Sendable (Int) -> Void = { times in
            for _ in 0..<times { viewModel.toggleInviteRole(Self.reporter) }
        }
        for (times, chosen) in [(1, [Self.reporter] as Set), (2, [])] {
            server.onDefaultRoles = { DispatchQueue.main.sync { MainActor.assumeIsolated { choose(times) } } }

            await viewModel.loadInviteDefaults()

            XCTAssertEqual(viewModel.newInviteRoleIds, chosen)
        }

        server.onDefaultRoles = nil
        await viewModel.loadInviteDefaults()
        XCTAssertEqual(viewModel.newInviteRoleIds, [Self.volunteer], "a new sheet starts from the defaults again")
    }

    func testAnInviteLinkMadeHereRedeemsOnAnotherDeviceWhichPinsTheHub() async throws {
        await viewModel.loadInviteDefaults()
        viewModel.newInviteRoleIds = [Self.volunteer, Self.reporter]
        viewModel.newInviteName = "Invitee"
        viewModel.newInvitePhone = "+15550123456"
        await viewModel.createInvite()
        XCTAssertNil(viewModel.errorMessage)

        let invite = try XCTUnwrap(viewModel.invites.first)
        XCTAssertEqual(Set(invite.roleIDS), [Self.volunteer, Self.reporter])
        XCTAssertEqual(invite.name, "Invitee")
        let link = try XCTUnwrap(viewModel.inviteLink(for: invite))
        let anchor = try XCTUnwrap(invite.anchor)
        XCTAssertEqual(
            link,
            "https://hub-founding-groups.test/onboarding?code=\(invite.code)&anchor=\(anchor.hub).\(anchor.seq).\(anchor.hash)"
        )

        // The anchor in the link is the one this device verified, whatever the listing says.
        let forged = Invite(
            anchor: InviteAnchor(hash: String(repeating: "f", count: 64), hub: hubId, seq: anchor.seq + 1),
            code: invite.code, createdAt: invite.createdAt, createdBy: invite.createdBy,
            expiresAt: invite.expiresAt, hubID: invite.hubID, name: invite.name, phone: invite.phone,
            roleIDS: invite.roleIDS, usedAt: nil, usedBy: nil
        )
        XCTAssertEqual(viewModel.inviteLink(for: forged), link)

        // Another device, which has never verified this hub, opens the link.
        clearKeychain()
        MockURLProtocol.reset()
        let hub = hubId
        MockURLProtocol.requestHandler = { request in
            let path = request.url?.path ?? ""
            if path == "/api/invites/validate/\(invite.code)" {
                return (200, Data(#"{"valid":true,"hubId":"\#(hub)"}"#.utf8))
            }
            if path == "/api/invites/redeem" {
                return (200, Data(#"{"ok":true,"hubId":"\#(hub)","pending":true}"#.utf8))
            }
            return (404, Data(#"{"error":"Not Found"}"#.utf8))
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        let invitee = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try invitee.configure(hubURLString: "https://hub-founding-groups.test")
        let chain = HubChainService(apiService: invitee, cryptoService: crypto, keychainService: KeychainService())
        invitee.hubChain = chain
        let enrollment = InviteEnrollmentService(apiService: invitee, cryptoService: crypto)
        enrollment.input = link

        let refusal = await enrollment.validate()
        XCTAssertNil(refusal)
        let redeemed = await enrollment.redeem()

        XCTAssertTrue(redeemed, enrollment.redeemError ?? "")
        let pinned = try XCTUnwrap(try chain.anchor(hubId: hubId))
        XCTAssertEqual(pinned, HubChainService.Head(seq: anchor.seq, hash: anchor.hash))
    }

    func testRevokingAnInviteDeletesItOnceConfirmed() async throws {
        server.invites = [server.invite(code: "c-1", name: "Invitee", roleIds: [Self.volunteer])]
        await viewModel.loadInvites()

        await viewModel.revokeInvite(code: "c-1", confirmed: .mintedForTesting(.invite, "another"))
        XCTAssertEqual(server.revoked, [])

        await viewModel.revokeInvite(code: "c-1", confirmed: .mintedForTesting(.invite, "c-1"))

        XCTAssertEqual(server.revoked, ["c-1"])
        XCTAssertTrue(viewModel.invites.isEmpty)
    }
}

// MARK: - MemberServer

/// The member, role and invite routes of one hub, as `apps/worker/routes/` mounts them.
private final class MemberServer: @unchecked Sendable {
    private let lock = NSLock()
    var hubId = ""
    var member = ""
    var founder = ""
    var refusePatch = false
    /// Refuse every `role_revoke` link.
    var refuseRevokes = false
    /// How many reads of the chain fail once a `role_revoke` has been stored.
    var failChainReadsAfterRevoke = 0
    private var chainReadsToFail = 0
    /// Called as the invite defaults are asked for, before they are answered.
    var onDefaultRoles: (@Sendable () -> Void)?
    var invites: [[String: Any]] = []
    private(set) var revoked: [String] = []
    private(set) var patches: [[String: Bool]] = []

    var patched: Bool { !patches.isEmpty }

    private static let time = "2027-01-01T00:00:00.000Z"

    func invite(code: String, name: String, roleIds: [String], anchor: [String: Any]? = nil) -> [String: Any] {
        var invite: [String: Any] = [
            "code": code, "name": name, "phone": "+15550123456", "roleIds": roleIds, "hubId": hubId,
            "createdBy": founder, "createdAt": Self.time, "expiresAt": "2099-01-01T00:00:00.000Z",
        ]
        invite["anchor"] = anchor
        return invite
    }

    private func role(_ id: String, _ name: String) -> [String: Any] {
        [
            "id": id, "name": name, "slug": id, "description": "", "permissions": [String](),
            "isDefault": true, "isSystem": false, "createdAt": Self.time, "updatedAt": Self.time,
        ]
    }

    func answer(_ method: String, _ path: String, _ body: [String: Any]) -> (Int, [String: Any])? {
        lock.lock(); defer { lock.unlock() }
        let hub = "/api/hubs/\(hubId)"
        switch (method, path) {
        case ("POST", "\(hub)/chain"):
            let link = (body["link"] as? [String: Any])?["body"] as? [String: Any]
            guard link?["type"] as? String == "role_revoke" else { return nil }
            if refuseRevokes { return (503, ["error": "unavailable"]) }
            chainReadsToFail = failChainReadsAfterRevoke
            return nil
        case ("GET", "\(hub)/chain") where chainReadsToFail > 0:
            chainReadsToFail -= 1
            return (503, ["error": "unavailable"])
        case ("GET", "\(hub)/identity/members"):
            return (200, ["members": [[
                "id": member, "pubkey": member, "displayName": "Member", "role": "volunteer",
                "status": "active", "createdAt": Self.time,
            ]]])
        case ("GET", "\(hub)/settings/roles"):
            return (200, ["roles": [
                role("role-volunteer", "Reporter"), role("role-reporter", "Volunteer"),
                role("role-super-admin", "Super Admin"),
            ]])
        case ("PATCH", "\(hub)/users/\(member)"):
            if refusePatch { return (409, ["error": "This user belongs to other hubs"]) }
            patches.append(body.compactMapValues { $0 as? Bool })
            return (200, [:])
        case ("GET", "/api/invites"):
            return (200, ["invites": invites])
        case ("GET", "/api/invites/default-roles"):
            onDefaultRoles?()
            return (200, ["roleIds": ["role-volunteer"]])
        case ("POST", "/api/invites"):
            let created = invite(
                code: body["code"] as? String ?? "", name: body["name"] as? String ?? "",
                roleIds: body["roleIds"] as? [String] ?? [], anchor: body["anchor"] as? [String: Any]
            )
            invites.append(created)
            return (201, ["invite": created])
        case ("DELETE", _) where path.hasPrefix("/api/invites/"):
            let code = String(path.dropFirst("/api/invites/".count))
            revoked.append(code)
            invites.removeAll { $0["code"] as? String == code }
            return (200, ["ok": true])
        default:
            return nil
        }
    }
}
