import XCTest
@testable import Llamenos

/// A hub server for founding: it serves the founder bundles, stores a created hub's
/// genesis, extends the chain with each append whose seq is the next one (anything else
/// loses the head race, 409), stores the grants sent with an append, and serves the
/// chain, the grants and the founder's user chain back. Registered per-session.
final class FoundingStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var userChains: [String: [Any]] = [:]
    private static var bundles: [[String: Any]] = []
    /// The catalogue version the founder bundles are said to be expanded at.
    private static var catalogVersion = 1
    /// The created hub, its stored links and grants.
    private(set) static var hubId = ""
    private static var links: [[String: Any]] = []
    private static var grants: [Any] = []
    /// The number of `group_epoch` appends the server refuses before it stores one.
    private static var refuseKeyringAppends = 0
    /// What `GET /api/hubs/:hubId/bundles` serves once the hub exists; nil answers 404.
    private static var hubBundles: [String: Any]?
    /// Called as each `group_epoch` append arrives, before it is stored.
    static var onKeyringAppend: (@Sendable () -> Void)?
    /// Called as the create request arrives, before the hub is stored.
    static var onCreate: (@Sendable () -> Void)?
    /// Routes a suite serves beside the founding ones, asked first: the status and body, or nil.
    static var routes: ((_ method: String, _ path: String, _ body: [String: Any]) -> (Int, [String: Any])?)?

    static func reset(userChains: [String: [Any]], bundles: [[String: Any]], catalogVersion: Int, refuseKeyringAppends: Int = 0) {
        lock.lock(); defer { lock.unlock() }
        self.userChains = userChains
        self.bundles = bundles
        self.catalogVersion = catalogVersion
        self.refuseKeyringAppends = refuseKeyringAppends
        hubId = ""
        links = []
        grants = []
        hubBundles = nil
        onKeyringAppend = nil
        onCreate = nil
        routes = nil
    }

    /// Serve `bundles`, said to be expanded at `catalogVersion`, from the created hub's
    /// `GET /api/hubs/:hubId/bundles` — the sets a bundle policy is signed from.
    /// Refuse the next `count` `group_epoch` appends.
    static func refuseNextKeyringAppends(_ count: Int) {
        lock.lock(); defer { lock.unlock() }
        refuseKeyringAppends = count
    }

    static func serveHubBundles(_ bundles: [[String: Any]], catalogVersion: Int) {
        lock.lock(); defer { lock.unlock() }
        hubBundles = ["bundles": bundles, "catalogVersion": catalogVersion]
    }

    /// The `body.type` of every stored link, in seq order.
    static var linkTypes: [String] {
        lock.lock(); defer { lock.unlock() }
        return links.compactMap { ($0["body"] as? [String: Any])?["type"] as? String }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private func body() -> [String: Any] {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 16 * 1024)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                data.append(buffer, count: n)
            }
        }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    override func startLoading() {
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        let sent = method == "GET" ? [:] : body()
        var status = 200
        var reply: [String: Any]
        let extra = Self.routes?(method, path, sent)
        Self.lock.lock()
        if let extra {
            (status, reply) = extra
        } else if path == "/api/hubs/founding" {
            reply = ["bundles": Self.bundles, "catalogVersion": Self.catalogVersion]
        } else if path == "/api/hubs", method == "POST" {
            Self.onCreate?()
            Self.hubId = sent["id"] as? String ?? ""
            Self.links = [sent["genesis"] as? [String: Any] ?? [:]]
            status = 201
            reply = ["hub": ["id": Self.hubId, "name": sent["name"] ?? "", "slug": "new-hub", "status": "active"]]
        } else if path == "/api/hubs/\(Self.hubId)/chain", method == "POST" {
            let link = sent["link"] as? [String: Any] ?? [:]
            let keyring = (link["body"] as? [String: Any])?["type"] as? String == "group_epoch"
            if keyring { Self.onKeyringAppend?() }
            if keyring && Self.refuseKeyringAppends > 0 {
                Self.refuseKeyringAppends -= 1
                status = 503
                reply = ["error": "unavailable"]
            } else if link["seq"] as? Int == Self.links.count + 1 {
                Self.links.append(link)
                Self.grants.append(contentsOf: sent["grants"] as? [Any] ?? [])
                status = 201
                reply = ["head": ["seq": Self.links.count, "hash": link["entryHash"] ?? ""]]
            } else {
                status = 409
                reply = ["error": "moved", "code": "chain_head_moved", "head": NSNull()]
            }
        } else if path == "/api/hubs/\(Self.hubId)/chain" {
            reply = ["hubId": Self.hubId, "links": Self.links, "head": NSNull(), "hasMore": false]
        } else if path == "/api/hubs/\(Self.hubId)/bundles", let served = Self.hubBundles {
            reply = served
        } else if path == "/api/hubs/\(Self.hubId)/keys/grants/index" {
            let index = ["group", "epoch", "rkeyId"]
            reply = ["existing": Self.grants.compactMap { ($0 as? [String: Any])?.filter { index.contains($0.key) } }]
        } else if path == "/api/hubs/\(Self.hubId)/keys/grants" {
            reply = ["grants": Self.grants]
        } else if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let user = path.dropFirst("/api/users/".count).dropLast("/sigchain".count)
            reply = ["links": (Self.userChains[String(user)] ?? []).map(servedSigchainRecord)]
        } else {
            status = 404
            reply = ["error": "Not Found"]
        }
        Self.lock.unlock()
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (try? JSONSerialization.data(withJSONObject: reply)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// A device that can found and run a hub against ``FoundingStubURLProtocol``.
enum FoundingHarness {
    /// A fresh device that is its own user: it signs its user chain's genesis in the crate,
    /// as onboarding does (`DeviceIdentityService`), and the stub serves that chain.
    static func makeService(
        crypto: CryptoService = CryptoService(), hubContext: HubContext = HubContext()
    ) throws -> (service: HubChainService, api: APIService, signer: String, userChains: [String: [Any]]) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FoundingStubURLProtocol.self]
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString.lowercased(), pin: "12345678")
        let signer = try XCTUnwrap(crypto.signingPubkeyHex)
        let id = UUID().uuidString.lowercased()
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let payload = try crypto.userInitPayload()
        let genesis = try crypto.createSigchainLink(id: id, seq: 1, prevHash: nil, timestamp: timestamp, payloadJson: payload)
        let link: [String: Any] = [
            "id": id, "seq": 1, "prevHash": NSNull(), "timestamp": timestamp, "payloadJson": payload,
            "entryHash": genesis.entryHash, "signature": genesis.signature,
            "signerPubkey": genesis.signerPubkey, "signerDeviceId": genesis.signerDeviceId,
        ]
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub-founding-groups.test")
        let service = HubChainService(apiService: api, cryptoService: crypto, keychainService: KeychainService())
        return (service, api, signer, [signer: [link]])
    }

    /// The founder role as this client ships it, at the catalogue the crate's genesis pins:
    /// it confers role management, the permission that authorises a purpose group.
    static func founderBundles(_ service: HubChainService, extra: [String] = []) throws -> [[String: Any]] {
        let version = try service.vocabulary().catalogVersion
        let shipped = try XCTUnwrap(ShippedRoles.permissions(of: "role-hub-admin", at: version))
        XCTAssertTrue(shipped.contains(try service.vocabulary().roleManagement))
        return [["bundle": "role-hub-admin", "permissions": shipped + extra]]
    }
}

/// A hub's creator must not be told they are waiting for an admin (#3247 review). Founding
/// signed the genesis and the bundle policies and stopped, so the founder's device held no
/// epoch in the hub it had just created, and the group-keys banner said "waiting for an
/// admin to finish setup" — over the hub list HubSwitchUITests taps. Founding now creates
/// each purpose group. Run through the real crate, as a fresh device that is its own user.
final class HubFoundingGroupsTests: XCTestCase {

    override func setUpWithError() throws {
        try super.setUpWithError()
        clearKeychain()
    }

    override func tearDown() {
        clearKeychain()
        super.tearDown()
    }

    private func clearKeychain() {
        let keychain = KeychainService()
        keychain.delete(key: KeychainKey.hubChainAnchors)
        if !FoundingStubURLProtocol.hubId.isEmpty {
            keychain.delete(key: KeychainKey.hubChainHeldPrefix + FoundingStubURLProtocol.hubId)
        }
        keychain.delete(key: KeychainKey.groupKeyGrantOutbox)
    }

    /// The founding progress observed at each `group_epoch` append, from the stub's thread.
    private final class ProgressLog: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: [GroupKeysService.FoundingGroupsProgress?] = []
        func append(_ p: GroupKeysService.FoundingGroupsProgress?) { lock.lock(); stored.append(p); lock.unlock() }
        var entries: [GroupKeysService.FoundingGroupsProgress?] { lock.lock(); defer { lock.unlock() }; return stored }
    }

    /// The banner's notice for `hubId`, as ``GroupKeysBanner`` computes it.
    private func notice(_ keys: GroupKeysService, _ hubId: String) -> GroupKeysNotice? {
        GroupKeysNotice.of(
            alerts: keys.keyAlerts(hubId: hubId),
            loaded: keys.isLoaded(hubId: hubId),
            held: keys.heldEpochs(hubId: hubId),
            awaitingGrants: keys.awaitingGrants(hubId: hubId),
            required: keys.requiredEpochs(hubId: hubId)
        )
    }

    /// Every purpose group the founded hub has, at its chain's catalogue version (the crate's genesis pins the
    /// newest catalogue; the stub chain's state says which).
    private func purposeGroupCount(_ service: HubChainService, _ hubId: String) throws -> Int {
        let state = try XCTUnwrap(service.verified(hubId: hubId)).state
        let purposes = try service.vocabulary(catalogVersion: state.catalogVersion ?? 1).readerPurposes.keys
        return GroupKeysService.hubPurposeSubjects(readerPurposes: purposes).count
    }

    func testTheFoundersDeviceHoldsEveryPurposeGroupsFirstEpochOnceTheHubExists() async throws {
        let (service, _, _, userChains) = try FoundingHarness.makeService()
        FoundingStubURLProtocol.reset(userChains: userChains, bundles: try FoundingHarness.founderBundles(service), catalogVersion: try service.vocabulary().catalogVersion)

        let founded = try await service.foundHub(fields: ["name": "New hub", "timezone": "UTC"])
        let hubId = FoundingStubURLProtocol.hubId
        // The create sheet closes on this answer: the hub and its policy, and no group yet (#4000).
        XCTAssertEqual(founded.hubId, hubId)
        XCTAssertEqual(FoundingStubURLProtocol.linkTypes, ["genesis", "policy"])

        // Then the groups, each link appended with the count the chain held before it.
        let progress = ProgressLog()
        let keys0 = service.groupKeys
        FoundingStubURLProtocol.onKeyringAppend = { progress.append(keys0.pendingWork(hubId: hubId)?.foundingGroups) }
        await service.createFoundingGroups(hubId: hubId)
        let total = progress.entries.count
        XCTAssertGreaterThan(total, 0)
        let expected: [GroupKeysService.FoundingGroupsProgress?] = (0..<total).map { .init(created: $0, total: total) }
        XCTAssertEqual(progress.entries, expected)
        XCTAssertNil(keys0.pendingWork(hubId: hubId)?.foundingGroups, "The step has ended: no progress is left on the row")

        // Switching to the hub verifies its chain and loads its keyring, as the hub list does.
        guard case .verified = try await service.load(hubId: hubId) else { return XCTFail("The founder's chain must verify") }
        let keys = service.groupKeys
        XCTAssertTrue(keys.isLoaded(hubId: hubId))
        XCTAssertNil(notice(keys, hubId), "A hub's creator must not be told they wait for an admin")

        // The founding links, then one `group_epoch` per purpose group, each landed and held here.
        let types = FoundingStubURLProtocol.linkTypes
        XCTAssertEqual(Array(types.prefix(2)), ["genesis", "policy"])
        XCTAssertEqual(types.filter { $0 == "group_epoch" }.count, try purposeGroupCount(service, hubId))
        XCTAssertEqual(keys.heldEpochs(hubId: hubId).count, try purposeGroupCount(service, hubId))
    }

    func testAFoundingWhoseGroupsCouldNotBeMadeStillFoundsTheHubAndSaysTheSetupIsUnfinished() async throws {
        let (service, api, signer, userChains) = try FoundingHarness.makeService()
        FoundingStubURLProtocol.reset(
            userChains: userChains, bundles: try FoundingHarness.founderBundles(service),
            catalogVersion: try service.vocabulary().catalogVersion, refuseKeyringAppends: 1
        )

        // The founding does not fail: the hub exists, and its admin jobs retry the groups.
        let founded = try await service.foundHub(fields: ["name": "New hub", "timezone": "UTC"])
        let hubId = FoundingStubURLProtocol.hubId
        await service.createFoundingGroups(hubId: founded.hubId)
        XCTAssertEqual(FoundingStubURLProtocol.linkTypes, ["genesis", "policy"])
        XCTAssertNil(service.groupKeys.pendingWork(hubId: hubId)?.foundingGroups)

        guard case .verified = try await service.load(hubId: hubId) else { return XCTFail("The founder's chain must verify") }
        XCTAssertEqual(notice(service.groupKeys, hubId), .waitingForAdmin)

        // The founder's maintain-groups run creates them.
        let runner = AdminJobRunner(hubChain: service, apiService: api, jobs: [AdminJobRunner.maintainGroups])
        await runner.run(hubIds: [hubId], signer: signer)
        XCTAssertEqual(FoundingStubURLProtocol.linkTypes.filter { $0 == "group_epoch" }.count, try purposeGroupCount(service, hubId))
        XCTAssertNil(notice(service.groupKeys, hubId))
    }

    // MARK: - #4295: an identity removed part-way

    /// What a removal leaves of hub chains and grants in the Keychain: nothing, so whatever is
    /// there afterwards was written by work that should have stopped.
    private func chainRecords(_ hubId: String) throws -> [String] {
        let keychain = KeychainService()
        return try [
            KeychainKey.hubChainAnchors, KeychainKey.hubChainHeldPrefix + hubId,
            KeychainKey.ownUserChain, KeychainKey.groupKeyGrantOutbox,
        ].filter { try keychain.retrieve(key: $0) != nil }
    }

    /// Remove the identity as a wipe does: stop the work, then delete what it kept.
    private static func remove(_ service: HubChainService) {
        service.reset()
        let keychain = KeychainService()
        keychain.deleteHubChainRecords()
        keychain.delete(key: KeychainKey.groupKeyGrantOutbox)
    }

    /// The identity goes while the server is creating the hub. The founding is not in any hub's
    /// queue yet, so it must find out for itself that it may not record the new chain.
    func testAFoundingWhoseIdentityWasRemovedMeanwhileStoresNothing() async throws {
        let (service, _, _, userChains) = try FoundingHarness.makeService()
        FoundingStubURLProtocol.reset(
            userChains: userChains, bundles: try FoundingHarness.founderBundles(service),
            catalogVersion: try service.vocabulary().catalogVersion
        )
        FoundingStubURLProtocol.onCreate = { Self.remove(service) }

        do {
            _ = try await service.foundHub(fields: ["name": "New hub", "timezone": "UTC"])
            XCTFail("A founding must not go on for an identity that is gone")
        } catch is CancellationError {}

        XCTAssertEqual(try chainRecords(FoundingStubURLProtocol.hubId), [])
        XCTAssertNil(service.verified(hubId: FoundingStubURLProtocol.hubId))
    }

    /// The identity goes while the new hub's reader groups are being made: neither the chain nor
    /// a grant still to upload is written back.
    func testReaderGroupWorkCutShortByARemovalStoresNothing() async throws {
        let (service, _, _, userChains) = try FoundingHarness.makeService()
        FoundingStubURLProtocol.reset(
            userChains: userChains, bundles: try FoundingHarness.founderBundles(service),
            catalogVersion: try service.vocabulary().catalogVersion
        )
        let founded = try await service.foundHub(fields: ["name": "New hub", "timezone": "UTC"])
        XCTAssertNotEqual(try chainRecords(founded.hubId), [], "the founded hub's chain is held")
        // The removal runs on the stub's thread and its first step cancels the append, so the work
        // below can return before the records are deleted: read them once the removal is over.
        let removed = expectation(description: "the identity is removed")
        FoundingStubURLProtocol.onKeyringAppend = {
            Self.remove(service)
            removed.fulfill()
        }

        await service.createFoundingGroups(hubId: founded.hubId)
        await fulfillment(of: [removed], timeout: 30)

        XCTAssertEqual(try chainRecords(founded.hubId), [])
        XCTAssertNil(service.verified(hubId: founded.hubId))
    }

    // MARK: - #3949: founding signs only the crate's catalogue and the shipped role's own set

    func testFoundingRefusesBundlesExpandedAtACatalogueTheCratesGenesisDoesNotPin() async throws {
        let (service, _, _, userChains) = try FoundingHarness.makeService()
        let pinned = try service.vocabulary().catalogVersion
        XCTAssertGreaterThan(pinned, 1)
        let older = try XCTUnwrap(ShippedRoles.permissions(of: "role-hub-admin", at: 1))
        FoundingStubURLProtocol.reset(userChains: userChains, bundles: [["bundle": "role-hub-admin", "permissions": older]], catalogVersion: 1)

        do {
            _ = try await service.foundHub(fields: ["name": "New hub", "timezone": "UTC"])
            XCTFail("A founding at a catalogue the genesis does not pin must not be signed")
        } catch HubChainService.RoleWriteError.catalogMismatch(let served, let expected) {
            XCTAssertEqual(served, 1)
            XCTAssertEqual(expected, pinned)
        }
        XCTAssertEqual(FoundingStubURLProtocol.hubId, "", "No hub is created")
        XCTAssertEqual(FoundingStubURLProtocol.linkTypes, [])
    }

    func testFoundingRefusesAShippedFounderRoleWhoseSetIsNotItsOwn() async throws {
        let (service, _, _, userChains) = try FoundingHarness.makeService()
        FoundingStubURLProtocol.reset(
            userChains: userChains, bundles: try FoundingHarness.founderBundles(service, extra: ["system:manage-instance"]),
            catalogVersion: try service.vocabulary().catalogVersion
        )

        do {
            _ = try await service.foundHub(fields: ["name": "New hub", "timezone": "UTC"])
            XCTFail("A shipped role's set beyond its own must not be signed")
        } catch HubChainService.RoleWriteError.notTheRolesOwn(let bundle) {
            XCTAssertEqual(bundle, "role-hub-admin")
        }
        XCTAssertEqual(FoundingStubURLProtocol.hubId, "", "No hub is created")
    }

    /// The check every other bundle policy passes (`missingBundlePolicies`), at the catalogue
    /// version of the chain this device verified.
    func testABundlePolicyIsSignedOnlyAtTheVerifiedChainsCatalogueAndAsShipped() throws {
        let v1 = try XCTUnwrap(ShippedRoles.permissions(of: "role-reporter", at: 1))
        let own = HubFoundingBundle(bundle: "role-reporter", permissions: v1.reversed())
        XCTAssertNoThrow(try HubChainService.assertSignable([own], servedAt: 1, catalogVersion: 1))

        XCTAssertThrowsError(try HubChainService.assertSignable([own], servedAt: 2, catalogVersion: 1)) { error in
            guard case HubChainService.RoleWriteError.catalogMismatch(served: 2, expected: 1) = error else { return XCTFail("\(error)") }
        }
        let widened = HubFoundingBundle(bundle: "role-reporter", permissions: v1 + ["notes:read-all"])
        XCTAssertThrowsError(try HubChainService.assertSignable([widened], servedAt: 1, catalogVersion: 1)) { error in
            guard case HubChainService.RoleWriteError.notTheRolesOwn("role-reporter") = error else { return XCTFail("\(error)") }
        }
        // A custom role's set is bounded by the signer's own permissions, not by a shipped one.
        let custom = HubFoundingBundle(bundle: "role-custom", permissions: ["calls:answer"])
        XCTAssertNoThrow(try HubChainService.assertSignable([custom], servedAt: 1, catalogVersion: 1))
    }

    // MARK: - #3949: changeMemberBundles signs a server-named set only at the verified chain's catalogue

    /// The founded hub's chain did not verify, so there is no verified state to drive.
    private struct FoundedChainNotVerified: Error { let status: HubChainService.Status }

    /// Found a hub through the real entry point, so the chain this device verifies is at the
    /// catalogue the crate's genesis pins; return the service, the hub and its links so far.
    /// Founding records the held chain and the anchor, not a verified state: that is the
    /// crate's answer to a verification, so the hub is loaded, as the hub list does.
    private func foundedHub() async throws -> (service: HubChainService, hubId: String, pinned: Int, links: [String]) {
        let (service, _, _, userChains) = try FoundingHarness.makeService()
        let pinned = try service.vocabulary().catalogVersion
        FoundingStubURLProtocol.reset(userChains: userChains, bundles: try FoundingHarness.founderBundles(service), catalogVersion: pinned)
        let founded = try await service.foundHub(fields: ["name": "New hub", "timezone": "UTC"])
        let hubId = FoundingStubURLProtocol.hubId
        XCTAssertEqual(founded.hubId, hubId)
        let status = try await service.load(hubId: hubId)
        guard case .verified = status else { throw FoundedChainNotVerified(status: status) }
        let state = try XCTUnwrap(service.verified(hubId: hubId)).state
        XCTAssertEqual(state.catalogVersion, pinned)
        XCTAssertFalse(state.bundles.contains { $0.bundle == "role-reporter" })
        return (service, hubId, pinned, FoundingStubURLProtocol.linkTypes)
    }

    func testChangeMemberBundlesNeverSignsABundleExpandedAtACatalogueTheVerifiedChainIsNotAt() async throws {
        let (service, hubId, pinned, before) = try await foundedHub()
        // The server answers at an older catalogue than the chain this device verified.
        let older = pinned - 1
        let reporter = try XCTUnwrap(ShippedRoles.permissions(of: "role-reporter", at: older))
        FoundingStubURLProtocol.serveHubBundles([["bundle": "role-reporter", "permissions": reporter]], catalogVersion: older)

        do {
            try await service.changeMemberBundles(hubId: hubId, user: String(repeating: "d", count: 64)) { $0.union(["role-reporter"]) }
            XCTFail("A bundle expanded at a catalogue the verified chain is not at must not be signed")
        } catch HubChainService.RoleWriteError.catalogMismatch(let served, let expected) {
            XCTAssertEqual(served, older)
            XCTAssertEqual(expected, pinned)
        }
        XCTAssertEqual(FoundingStubURLProtocol.linkTypes, before, "No link is appended")
    }

    func testChangeMemberBundlesNeverSignsAShippedRoleWidenedBeyondItsOwnSet() async throws {
        let (service, hubId, pinned, before) = try await foundedHub()
        // The server answers at the chain's catalogue, but widens the shipped role.
        let reporter = try XCTUnwrap(ShippedRoles.permissions(of: "role-reporter", at: pinned))
        XCTAssertFalse(reporter.contains("notes:read-all"))
        FoundingStubURLProtocol.serveHubBundles([["bundle": "role-reporter", "permissions": reporter + ["notes:read-all"]]], catalogVersion: pinned)

        do {
            try await service.changeMemberBundles(hubId: hubId, user: String(repeating: "d", count: 64)) { $0.union(["role-reporter"]) }
            XCTFail("A shipped role's set beyond its own must not be signed")
        } catch HubChainService.RoleWriteError.notTheRolesOwn(let bundle) {
            XCTAssertEqual(bundle, "role-reporter")
        }
        XCTAssertEqual(FoundingStubURLProtocol.linkTypes, before, "No link is appended")
    }
}
