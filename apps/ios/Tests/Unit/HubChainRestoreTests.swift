import XCTest
@testable import Llamenos

// MARK: - RestoredServerStubURLProtocol

/// A hub server holding one chain: reads serve it, an append extends it only at
/// head + 1 (the server's compare-and-set), every other append is a lost head race.
/// User chains come from the crate's vectors. Registered per-session.
private final class RestoredServerStubURLProtocol: URLProtocol {
    static var hubId = ""
    static var chain: [[String: Any]] = []
    static var userChains: [String: [Any]] = [:]
    static var appended: [Int] = []
    private static let lock = NSLock()

    static func reset(hubId: String, chain: [[String: Any]], userChains: [String: [Any]]) {
        lock.lock(); defer { lock.unlock() }
        self.hubId = hubId
        self.chain = chain
        self.userChains = userChains
        appended = []
    }

    static func serve(_ chain: [[String: Any]]) {
        lock.lock(); defer { lock.unlock() }
        self.chain = chain
    }

    static func served() -> [[String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return chain
    }

    static func appendedSeqs() -> [Int] {
        lock.lock(); defer { lock.unlock() }
        return appended
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private func body() -> Data {
        if let data = request.httpBody { return data }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open(); defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }

    override func startLoading() {
        let path = request.url?.path ?? ""
        let chainPath = "/api/hubs/\(Self.hubId)/chain"
        var status = 404
        var reply: Any = ["error": "Not Found"]
        Self.lock.lock()
        if path == chainPath && request.httpMethod == "POST" {
            let sent = (try? JSONSerialization.jsonObject(with: body())) as? [String: Any]
            let link = sent?["link"] as? [String: Any]
            if let link, let seq = link["seq"] as? Int, seq == Self.chain.count + 1 {
                Self.chain.append(link)
                Self.appended.append(seq)
                status = 201
                reply = ["head": ["seq": seq, "hash": link["entryHash"] ?? ""] as [String: Any]] as [String: Any]
            } else {
                status = 409
                reply = ["error": "The hub chain head moved", "code": "chain_head_moved", "head": NSNull()] as [String: Any]
            }
        } else if path == chainPath {
            status = 200
            reply = ["hubId": Self.hubId, "links": Self.chain, "head": NSNull(), "hasMore": false] as [String: Any]
        } else if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let user = path.dropFirst("/api/users/".count).dropLast("/sigchain".count)
            status = 200
            reply = ["links": Self.userChains[String(user)] ?? []] as [String: Any]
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

/// A server restored from a backup is BEHIND this device, not forked (#3717, wire spec §5.7
/// "Server behind"), through the real crate over UniFFI and the crate's own vector chain
/// (`packages/crypto/tests/fixtures/v2/hub-chain.json`): the device keeps the chain it
/// verified, proves a restored server's chain a strict prefix of it, and re-submits what the
/// server lost. A different link at an anchored seq stays a fork. Asserts on the verdicts, on
/// what reaches the server, and on whether the hub seals.
final class HubChainRestoreTests: XCTestCase {

    private var fixture: [String: Any] = [:]
    private var hubId = ""
    private var chain: [[String: Any]] = []

    override func setUpWithError() throws {
        try super.setUpWithError()
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir.deleteLastPathComponent() }   // Unit, Tests, ios, apps, <repo>
        let url = dir.appendingPathComponent("packages/crypto/tests/fixtures/v2/hub-chain.json")
        fixture = try XCTUnwrap(try JSONSerialization.jsonObject(with: try Data(contentsOf: url)) as? [String: Any])
        hubId = try XCTUnwrap(fixture["hub"] as? String)
        chain = try XCTUnwrap(fixture["chain"] as? [[String: Any]])
        let userChains = try XCTUnwrap(fixture["userChains"] as? [[[String: Any]]])
        var byUser: [String: [Any]] = [:]
        for c in userChains {
            if let user = c.first?["signerPubkey"] as? String { byUser[user] = c }
        }
        RestoredServerStubURLProtocol.reset(hubId: hubId, chain: [], userChains: byUser)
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
    }

    private func makeService() throws -> HubChainService {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RestoredServerStubURLProtocol.self]
        let crypto = CryptoService()
        let api = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub-chain-restore.test")
        return HubChainService(apiService: api, cryptoService: crypto, keychainService: KeychainService())
    }

    private func sealable(_ service: HubChainService) async -> Bool {
        do {
            try await service.assertSealable(hubId: hubId)
            return true
        } catch {
            return false
        }
    }

    /// This device verifies the first `n` links (so it holds them and anchors the last).
    private func deviceVerified(_ service: HubChainService, _ n: Int) async throws {
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(n)))
        let status = try await service.load(hubId: hubId)
        guard case .verified(let head, _, _) = status else { return XCTFail("expected verified, got \(status)") }
        XCTAssertEqual(head.seq, n)
        XCTAssertEqual(try service.held(hubId: hubId)?.links.count, n)
    }

    func testARestoredServerIsBehindAndReSubmittingTheLostLinksResumesSealing() async throws {
        let service = try makeService()
        try await deviceVerified(service, 6)
        // The server is restored to its backup, taken at seq 4.
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(4)))

        let status = try await service.load(hubId: hubId)
        XCTAssertEqual(status, .behind(servedSeq: 4, missing: 2))
        let sealsWhileBehind = await sealable(service)
        XCTAssertFalse(sealsWhileBehind, "sealing waits while the server is behind")

        let after = try await service.resubmitHeldLinks(hubId: hubId)
        guard case .verified(let head, _, _) = after else { return XCTFail("expected verified, got \(after)") }
        XCTAssertEqual(head.seq, 6)
        XCTAssertEqual(RestoredServerStubURLProtocol.appendedSeqs(), [5, 6], "exactly the lost links, in order")
        let sealsAfter = await sealable(service)
        XCTAssertTrue(sealsAfter)
    }

    func testADeviceThatWasBehindSealsAgainOnceAnotherDeviceReSubmitted() async throws {
        let service = try makeService()
        try await deviceVerified(service, 6)
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(4)))
        _ = try await service.load(hubId: hubId)
        // Another member's device puts the links back; this one re-checks at its next seal.
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(6)))
        let seals = await sealable(service)
        XCTAssertTrue(seals)
        XCTAssertEqual(RestoredServerStubURLProtocol.appendedSeqs(), [])
    }

    func testADifferentLinkAtAnAnchoredSeqIsStillAForkAndNothingIsReSubmitted() async throws {
        let negatives = try XCTUnwrap(fixture["negatives"] as? [[String: Any]])
        let otherCase = try XCTUnwrap(negatives.first { $0["name"] as? String == "fork-client-b-served-a" })
        let other6 = try XCTUnwrap((otherCase["append"] as? [[String: Any]])?.first)
        XCTAssertEqual(other6["seq"] as? Int, 6)
        XCTAssertNotEqual(other6["entryHash"] as? String, chain[5]["entryHash"] as? String)

        let service = try makeService()
        try await deviceVerified(service, 6)
        // The server holds a DIFFERENT link at the anchored seq 6.
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(5)) + [other6])
        let status = try await service.load(hubId: hubId)
        guard case .fork = status else { return XCTFail("expected a fork, got \(status)") }
        let after = try await service.resubmitHeldLinks(hubId: hubId)
        guard case .fork = after else { return XCTFail("expected a fork, got \(after)") }
        XCTAssertEqual(RestoredServerStubURLProtocol.appendedSeqs(), [])
        let seals = await sealable(service)
        XCTAssertFalse(seals)
        XCTAssertEqual(try service.anchor(hubId: hubId)?.hash, chain[5]["entryHash"] as? String)
    }

    // MARK: - Erasure: the held chains do not outlive the identity

    /// The held chain names every member of the hub and their roles: logging out deletes it
    /// with the anchor, through the real Keychain, so a signed-out device keeps neither.
    @MainActor
    func testLogoutDeletesTheHeldChainAndTheAnchor() async throws {
        let service = try makeService()
        try await deviceVerified(service, 6)
        XCTAssertNotNil(try service.anchor(hubId: hubId))

        AuthService(cryptoService: CryptoService(), keychainService: KeychainService()).logout()

        XCTAssertNil(try service.held(hubId: hubId), "logout must delete the held chain")
        XCTAssertNil(try service.anchor(hubId: hubId), "logout must delete the anchor")
    }

    /// The tenth wrong PIN tells the user "all keys have been wiped": that wipe takes the
    /// held chain and the anchor too, or a seized phone guessed until it wipes still gives
    /// up every hub's member roster.
    @MainActor
    func testTheTenthWrongPinWipesTheHeldChainAndTheAnchor() async throws {
        let keychain = KeychainService()
        let crypto = CryptoService()
        keychain.clearLockoutState()
        let auth = AuthService(cryptoService: crypto, keychainService: keychain)
        _ = try auth.createNewIdentity(pin: "12345678", enableBiometric: false)
        crypto.lock()
        defer { auth.logout() }

        let service = try makeService()
        try await deviceVerified(service, 6)

        let viewModel = PINViewModel(mode: .unlock, authService: auth, keychainService: keychain, onSuccess: {})
        for _ in 0..<PINLockout.maxAttempts {
            keychain.setLockoutUntil(.distantPast)
            viewModel.onPINComplete("99999900")
        }

        XCTAssertNil(try keychain.retrieve(key: KeychainKey.encryptedKeys), "the lockout wipe ran")
        XCTAssertNil(try service.held(hubId: hubId), "the lockout wipe must delete the held chain")
        XCTAssertNil(try service.anchor(hubId: hubId), "the lockout wipe must delete the anchor")
    }

    func testADeviceWithNoNewerLinksFollowsTheRestoredChain() async throws {
        let service = try makeService()
        try await deviceVerified(service, 3)
        // Restored to a backup at seq 4; this device last saw seq 3.
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(4)))
        let status = try await service.load(hubId: hubId)
        guard case .verified(let head, _, _) = status else { return XCTFail("expected verified, got \(status)") }
        XCTAssertEqual(head.seq, 4)
        XCTAssertEqual(try service.held(hubId: hubId)?.links.count, 4)
        let seals = await sealable(service)
        XCTAssertTrue(seals)
    }
}
