import XCTest
@testable import Llamenos

/// A hub server for founding: it serves the founder bundles, stores a created hub's
/// genesis, extends the chain with each append whose seq is the next one (anything else
/// loses the head race, 409), stores the grants sent with an append, and serves the
/// chain, the grants and the founder's user chain back. Registered per-session.
private final class FoundingStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var userChains: [String: [Any]] = [:]
    private static var bundles: [[String: Any]] = []
    /// The created hub, its stored links and grants.
    private(set) static var hubId = ""
    private static var links: [[String: Any]] = []
    private static var grants: [Any] = []
    /// The number of `group_epoch` appends the server refuses before it stores one.
    private static var refuseKeyringAppends = 0
    /// Called as each `group_epoch` append arrives, before it is stored.
    static var onKeyringAppend: (@Sendable () -> Void)?

    static func reset(userChains: [String: [Any]], bundles: [[String: Any]], refuseKeyringAppends: Int = 0) {
        lock.lock(); defer { lock.unlock() }
        self.userChains = userChains
        self.bundles = bundles
        self.refuseKeyringAppends = refuseKeyringAppends
        hubId = ""
        links = []
        grants = []
        onKeyringAppend = nil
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
        let sent = method == "POST" ? body() : [:]
        var status = 200
        var reply: [String: Any]
        Self.lock.lock()
        if path == "/api/hubs/founding" {
            reply = ["bundles": Self.bundles, "catalogVersion": 1]
        } else if path == "/api/hubs", method == "POST" {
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
        } else if path == "/api/hubs/\(Self.hubId)/keys/grants" {
            reply = ["grants": Self.grants]
        } else if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let user = path.dropFirst("/api/users/".count).dropLast("/sigchain".count)
            reply = ["links": Self.userChains[String(user)] ?? []]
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

    /// A fresh device that is its own user: it signs its user chain's genesis in the crate,
    /// as onboarding does (`DeviceIdentityService`), and the stub serves that chain.
    private func makeService() throws -> (service: HubChainService, api: APIService, signer: String, userChains: [String: [Any]]) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FoundingStubURLProtocol.self]
        let crypto = CryptoService()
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
        let api = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub-founding-groups.test")
        let service = HubChainService(apiService: api, cryptoService: crypto, keychainService: KeychainService())
        return (service, api, signer, [signer: [link]])
    }

    /// The founder role: role management, the permission that authorises a purpose group.
    private func founderBundles(_ service: HubChainService) throws -> [[String: Any]] {
        [["bundle": "role-hub-admin", "permissions": [try service.vocabulary().roleManagement]]]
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

    /// Every purpose group a hub at catalogue version 1 has (the crate's genesis pins the
    /// newest catalogue; the stub chain's state says which).
    private func purposeGroupCount(_ service: HubChainService, _ hubId: String) throws -> Int {
        let state = try XCTUnwrap(service.verified(hubId: hubId)).state
        let purposes = try service.vocabulary(catalogVersion: state.catalogVersion ?? 1).readerPurposes.keys
        return GroupKeysService.hubPurposeSubjects(readerPurposes: purposes).count
    }

    func testTheFoundersDeviceHoldsEveryPurposeGroupsFirstEpochOnceTheHubExists() async throws {
        let (service, _, _, userChains) = try makeService()
        FoundingStubURLProtocol.reset(userChains: userChains, bundles: try founderBundles(service))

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
        let (service, api, signer, userChains) = try makeService()
        FoundingStubURLProtocol.reset(userChains: userChains, bundles: try founderBundles(service), refuseKeyringAppends: 1)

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
}
