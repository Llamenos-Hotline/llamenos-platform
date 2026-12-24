import XCTest
@testable import Llamenos

/// A hub server that answers each chain read with the next prefix it was given (the last
/// one from then on), and this user's grants. Registered per-session.
private final class RacedGrantStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var hubId = ""
    private static var chainReads: [[Any]] = []
    private static var grants: [Any] = []
    private static var userChains: [String: [Any]] = [:]
    private static var counts: [String: Int] = [:]

    static func reset(hubId: String, chainReads: [[Any]], grants: [Any], userChains: [String: [Any]]) {
        lock.lock(); defer { lock.unlock() }
        self.hubId = hubId
        self.chainReads = chainReads
        self.grants = grants
        self.userChains = userChains
        counts = [:]
    }

    static func reads(_ resource: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return counts[resource] ?? 0
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        var status = 200
        let reply: [String: Any]
        Self.lock.lock()
        if path == "/api/hubs/\(Self.hubId)/chain" {
            let n = Self.counts["chain"] ?? 0
            Self.counts["chain"] = n + 1
            reply = ["hubId": Self.hubId, "links": Self.chainReads[min(n, Self.chainReads.count - 1)], "head": NSNull(), "hasMore": false]
        } else if path == "/api/hubs/\(Self.hubId)/keys/grants" {
            Self.counts["grants", default: 0] += 1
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

/// A grant ahead of the chain this device read (#3247). The server commits a rotation's
/// link with its grants, but a client reads the chain and the grants in two requests, so a
/// rotation landing between them serves a grant the chain just read does not hold. Run
/// through the real crate, on the chain, device and grants of its own vectors
/// (`packages/crypto/tests/fixtures/v2/group-grant.json`).
final class HubChainRacedGrantTests: XCTestCase {

    private var hubId = ""
    private var links: [[String: Any]] = []
    private var userChains: [String: [Any]] = [:]
    /// The fixture's grants to its own user, as the server serves them.
    private var grants: [[String: Any]] = []

    override func setUpWithError() throws {
        try super.setUpWithError()
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir.deleteLastPathComponent() }   // Unit, Tests, ios, apps, <repo>
        let url = dir.appendingPathComponent("packages/crypto/tests/fixtures/v2/group-grant.json")
        let fixture = try XCTUnwrap(try JSONSerialization.jsonObject(with: try Data(contentsOf: url)) as? [String: Any])
        hubId = try XCTUnwrap(fixture["hub"] as? String)
        let user = try XCTUnwrap(fixture["user"] as? String)
        let chain = try XCTUnwrap(fixture["chain"] as? [String: Any])
        links = try XCTUnwrap(chain["links"] as? [[String: Any]])
        for c in try XCTUnwrap(chain["userChains"] as? [[[String: Any]]]) {
            if let signer = c.first?["signerPubkey"] as? String { userChains[signer] = c }
        }
        let steps = try XCTUnwrap(fixture["steps"] as? [[String: Any]])
        let adopt = try XCTUnwrap(steps.first { $0["op"] as? String == "adoptGrants" && $0["name"] == nil })
        let request = try XCTUnwrap(adopt["request"] as? [String: Any])
        grants = try XCTUnwrap(request["grants"] as? [[String: Any]]).filter { $0["ownerUser"] as? String == user }
        clearKeychain()
    }

    override func tearDown() {
        clearKeychain()
        super.tearDown()
    }

    private func clearKeychain() {
        let keychain = KeychainService()
        keychain.delete(key: KeychainKey.hubChainAnchors)
        keychain.delete(key: KeychainKey.hubChainHeldPrefix + hubId)
        keychain.delete(key: KeychainKey.groupKeyGrantOutbox)
    }

    private func makeService() throws -> HubChainService {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RacedGrantStubURLProtocol.self]
        let crypto = CryptoService()
        try unlockAsKeyringFixtureDevice(crypto, fixture: "group-grant")
        let api = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub-chain-raced-grant.test")
        return HubChainService(apiService: api, cryptoService: crypto, keychainService: KeychainService())
    }

    private func head(of status: HubChainService.Status) -> Int? {
        guard case .verified(let head, _, _) = status else { return nil }
        return head.seq
    }

    private var lastEpochGroup: String? { (links.last?["body"] as? [String: Any])?["group"] as? String }

    func testARotationCommittedBetweenTheChainReadAndTheGrantsReadIsAdoptedNotRefused() async throws {
        // The first chain read ends just before the last `group_epoch` link.
        RacedGrantStubURLProtocol.reset(
            hubId: hubId, chainReads: [Array(links.dropLast()), links], grants: grants, userChains: userChains
        )
        let service = try makeService()

        let status = try await service.load(hubId: hubId)

        XCTAssertEqual(head(of: status), links.count)
        XCTAssertEqual(service.groupKeys.keyAlerts(hubId: hubId), [])
        let raced = try XCTUnwrap(lastEpochGroup)
        XCTAssertTrue(service.groupKeys.heldEpochs(hubId: hubId).contains { $0.group == raced && $0.epoch == 1 })
        // The same grants are judged again: reading them afresh would reopen the window.
        XCTAssertEqual(RacedGrantStubURLProtocol.reads("grants"), 1)
        XCTAssertEqual(RacedGrantStubURLProtocol.reads("chain"), 2)
    }

    func testAGrantForAnEpochTheChainNeverSignedIsRefusedAfterOneFreshRead() async throws {
        // The server keeps serving a chain without the epoch: the grant has no link.
        RacedGrantStubURLProtocol.reset(
            hubId: hubId, chainReads: [Array(links.dropLast())], grants: grants, userChains: userChains
        )
        let service = try makeService()

        _ = try await service.load(hubId: hubId)

        let unsigned = try XCTUnwrap(lastEpochGroup)
        let refused = service.groupKeys.keyAlerts(hubId: hubId).filter { $0.group == unsigned }
        XCTAssertFalse(refused.isEmpty)
        XCTAssertTrue(refused.allSatisfy { $0.code == "unknown_epoch" })
        XCTAssertFalse(service.groupKeys.heldEpochs(hubId: hubId).contains { $0.group == unsigned })
        // Bounded: a forged grant buys one more read, never a loop.
        XCTAssertEqual(RacedGrantStubURLProtocol.reads("chain"), 2)
        XCTAssertEqual(RacedGrantStubURLProtocol.reads("grants"), 1)
    }
}
