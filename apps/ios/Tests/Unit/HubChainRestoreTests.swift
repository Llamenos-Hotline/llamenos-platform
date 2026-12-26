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
    /// Every append in order — `hub <seq>` or `user <seq>`, each marked ` (replay)` when sent as one.
    static var posts: [String] = []
    /// Each user's whole chain, as the vectors hold it: a user-chain append is stored only
    /// when it is the next of these links, byte for byte by its hash.
    static var wholeUserChains: [String: [Any]] = [:]
    /// A server that refuses every user-chain append (403).
    static var refusesUserAppends = false
    /// A server that answers an append 201 without keeping the link.
    static var dropsAppends = false
    /// The restore hold the chain read reports (#3729 rule 7), as ISO 8601; nil when not held.
    static var restoreHoldUntil: String?
    private static let lock = NSLock()

    static func reset(hubId: String, chain: [[String: Any]], userChains: [String: [Any]]) {
        lock.lock(); defer { lock.unlock() }
        self.hubId = hubId
        self.chain = chain
        self.userChains = userChains
        wholeUserChains = userChains
        appended = []
        posts = []
        refusesUserAppends = false
        dropsAppends = false
        restoreHoldUntil = nil
    }

    static func hold(until: String?) {
        lock.lock(); defer { lock.unlock() }
        restoreHoldUntil = until
    }

    static func refuseUserAppends(_ refuse: Bool) {
        lock.lock(); defer { lock.unlock() }
        refusesUserAppends = refuse
    }

    static func postLog() -> [String] {
        lock.lock(); defer { lock.unlock() }
        return posts
    }

    static func userChainCount(_ user: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return userChains[user]?.count ?? 0
    }

    static func dropAppends() {
        lock.lock(); defer { lock.unlock() }
        dropsAppends = true
    }

    /// What the server stores for one user's chain: a restore serves it from the backup.
    static func setUserChain(_ user: String, _ links: [Any]) {
        lock.lock(); defer { lock.unlock() }
        userChains[user] = links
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
            Self.posts.append("hub \(link?["seq"] as? Int ?? 0)\(sent?["replay"] as? Bool == true ? " (replay)" : "")")
            if let link, let seq = link["seq"] as? Int, Self.dropsAppends {
                // Accepted, and not kept.
                Self.appended.append(seq)
                status = 201
                reply = ["head": ["seq": seq, "hash": link["entryHash"] ?? ""] as [String: Any]] as [String: Any]
            } else if let link, let seq = link["seq"] as? Int, seq == Self.chain.count + 1 {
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
            var page: [String: Any] = ["hubId": Self.hubId, "links": Self.chain, "head": NSNull(), "hasMore": false]
            if let until = Self.restoreHoldUntil { page["restoreHoldUntil"] = until }
            reply = page
        } else if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain"), request.httpMethod == "POST" {
            let user = String(path.dropFirst("/api/users/".count).dropLast("/sigchain".count))
            let sent = (try? JSONSerialization.jsonObject(with: body())) as? [String: Any] ?? [:]
            let seq = sent["seqNo"] as? Int ?? 0
            Self.posts.append("user \(seq)\(sent["replay"] as? Bool == true ? " (replay)" : "")")
            let have = Self.userChains[user] ?? []
            let whole = Self.wholeUserChains[user] ?? []
            let next = seq == have.count + 1 && seq <= whole.count ? whole[seq - 1] as? [String: Any] : nil
            if Self.refusesUserAppends {
                status = 403
                reply = ["error": "Forbidden"]
            } else if let next, next["entryHash"] as? String == sent["hash"] as? String {
                Self.userChains[user] = have + [next]
                status = 201
                reply = servedSigchainRecord(next)
            } else {
                status = 409
                reply = ["error": "Sigchain head moved"]
            }
        } else if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let user = path.dropFirst("/api/users/".count).dropLast("/sigchain".count)
            status = 200
            reply = ["links": (Self.userChains[String(user)] ?? []).map(servedSigchainRecord)] as [String: Any]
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
        keychain.delete(key: KeychainKey.ownUserChain)
    }

    private func makeService() throws -> HubChainService {
        try makeServiceAndAPI().service
    }

    private func makeServiceAndAPI() throws -> (service: HubChainService, api: APIService) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RestoredServerStubURLProtocol.self]
        let crypto = CryptoService()
        let api = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub-chain-restore.test")
        return (HubChainService(apiService: api, cryptoService: crypto, keychainService: KeychainService()), api)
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

    func testAServerThatAcceptsTheReSubmittedLinksWithoutKeepingThemStallsWithGuidance() async throws {
        let service = try makeService()
        try await deviceVerified(service, 6)
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(4)))
        RestoredServerStubURLProtocol.dropAppends()

        do {
            try await service.resubmitHeldLinks(hubId: hubId)
            XCTFail("a server that keeps nothing it accepts must not read as merely behind")
        } catch let stalled as HubChainService.ResubmitStalled {
            XCTAssertEqual(stalled, HubChainService.ResubmitStalled(hubId: hubId, servedSeq: 4, heldSeq: 6))
            XCTAssertEqual(
                stalled.description,
                "The server for hub \(hubId) accepted this device's re-submitted authority-chain links 3 times "
                    + "but still serves a chain ending at seq 4, behind this device's seq 6. "
                    + "It is not keeping the links it accepts: ask the server operator to check the server and its database."
            )
        }
        // Bounded: three rounds of the two lost links, and no more.
        XCTAssertEqual(RestoredServerStubURLProtocol.appendedSeqs(), [5, 6, 5, 6, 5, 6])
        let seals = await sealable(service)
        XCTAssertFalse(seals, "sealing still waits")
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
        try KeychainService().store(key: KeychainKey.ownUserChain, data: Data(#"{"user":"u","links":[]}"#.utf8))

        AuthService(cryptoService: CryptoService(), keychainService: KeychainService()).logout()

        XCTAssertNil(try service.held(hubId: hubId), "logout must delete the held chain")
        XCTAssertNil(try service.anchor(hubId: hubId), "logout must delete the anchor")
        XCTAssertNil(try KeychainService().retrieve(key: KeychainKey.ownUserChain), "logout must delete the held own user chain")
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

        try keychain.store(key: KeychainKey.ownUserChain, data: Data(#"{"user":"u","links":[]}"#.utf8))
        let viewModel = PINViewModel(mode: .unlock, authService: auth, keychainService: keychain, onSuccess: {})
        for _ in 0..<PINLockout.maxAttempts {
            keychain.setLockoutUntil(.distantPast)
            viewModel.onPINComplete("99999900")
        }

        XCTAssertNil(try keychain.retrieve(key: KeychainKey.encryptedKeys), "the lockout wipe ran")
        XCTAssertNil(try service.held(hubId: hubId), "the lockout wipe must delete the held chain")
        XCTAssertNil(try service.anchor(hubId: hubId), "the lockout wipe must delete the anchor")
        XCTAssertNil(try keychain.retrieve(key: KeychainKey.ownUserChain), "the lockout wipe must delete the held own user chain")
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
    // MARK: - The user chains a restore lost (#3729)

    /// The vector chain's third user: its first hub link is seq 8, pinning its user chain at
    /// seq 2 (a `device_add`); its chain goes on to a `device_remove` at seq 3.
    private func firstTimeSigner() throws -> (user: String, chain: [[String: Any]]) {
        let userChains = try XCTUnwrap(fixture["userChains"] as? [[[String: Any]]])
        let chain = try XCTUnwrap(userChains.first { $0.count == 3 })
        let user = try XCTUnwrap(chain.first?["signerPubkey"] as? String)
        let firstLink = try XCTUnwrap(self.chain.first { $0["signerUser"] as? String == user })
        XCTAssertEqual(firstLink["seq"] as? Int, 8)
        XCTAssertEqual((firstLink["signerUserHead"] as? [String: Any])?["seq"] as? Int, 2)
        return (user, chain)
    }

    func testARestoreThatLostAFirstTimeSignersDeviceAddIsBehindNeverAFork() async throws {
        let (user, userChain) = try firstTimeSigner()
        let service = try makeService()
        try await deviceVerified(service, 13)
        // Restored to seq 7: the signer's first hub link is lost, and so is the device add
        // it pins — the server's copy of that user chain is the genesis alone.
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(7)))
        RestoredServerStubURLProtocol.setUserChain(user, Array(userChain.prefix(1)))

        let status = try await service.load(hubId: hubId)
        XCTAssertEqual(status, .behind(servedSeq: 7, missing: 6))
        // Re-submitting puts the lost hub links back; the device keeps verifying with the
        // user chain it holds, so the hub verifies again.
        let after = try await service.resubmitHeldLinks(hubId: hubId)
        guard case .verified(let head, _, _) = after else { return XCTFail("expected verified, got \(after)") }
        XCTAssertEqual(head.seq, 13)
        XCTAssertEqual(RestoredServerStubURLProtocol.appendedSeqs(), [8, 9, 10, 11, 12, 13])
        // The signer's device may be gone: this device put their lost device add back, as a
        // replay, before the hub link that pins it — and every hub link went up as one. The
        // device removal past every pinned head followed on the verification after.
        XCTAssertEqual(
            RestoredServerStubURLProtocol.postLog(),
            ["user 2 (replay)"] + (8...13).map { "hub \($0) (replay)" } + ["user 3 (replay)"]
        )
        XCTAssertEqual(RestoredServerStubURLProtocol.userChainCount(user), userChain.count)
    }

    func testAUserChainServedShortOfTheHeldOneGoesBackOnEveryVerificationAndARefusalLeavesItVerified() async throws {
        let (user, userChain) = try firstTimeSigner()
        let service = try makeService()
        try await deviceVerified(service, 13)
        // The hub chain survived the restore; the signer's device removal (user seq 3),
        // pinned by no hub link, did not.
        RestoredServerStubURLProtocol.setUserChain(user, Array(userChain.prefix(2)))
        RestoredServerStubURLProtocol.refuseUserAppends(true)

        for _ in 0..<2 {
            let status = try await service.load(hubId: hubId)
            guard case .verified = status else { return XCTFail("a refused replay must not change the verdict, got \(status)") }
        }
        XCTAssertEqual(RestoredServerStubURLProtocol.postLog(), ["user 3 (replay)", "user 3 (replay)"], "tried on each verification")

        RestoredServerStubURLProtocol.refuseUserAppends(false)
        let status = try await service.load(hubId: hubId)
        guard case .verified = status else { return XCTFail("expected verified, got \(status)") }
        XCTAssertEqual(RestoredServerStubURLProtocol.userChainCount(user), 3)
        _ = try await service.load(hubId: hubId)
        XCTAssertEqual(RestoredServerStubURLProtocol.postLog().count, 3, "nothing left to replay")
    }

    func testARestoreWhereTheFirstTimeSignerRegisteredAfterTheBackupIsBehindNeverAFork() async throws {
        let (user, _) = try firstTimeSigner()
        let service = try makeService()
        try await deviceVerified(service, 13)
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(7)))
        // The backup predates the account: the server holds no user chain for it at all.
        RestoredServerStubURLProtocol.setUserChain(user, [])

        let status = try await service.load(hubId: hubId)
        XCTAssertEqual(status, .behind(servedSeq: 7, missing: 6))
    }

    func testARestoreThatLostADeviceRemovalIsBehindNeverAFork() async throws {
        let (user, userChain) = try firstTimeSigner()
        let service = try makeService()
        try await deviceVerified(service, 13)
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(10)))
        // The device removal (user seq 3) was made after the backup.
        RestoredServerStubURLProtocol.setUserChain(user, Array(userChain.prefix(2)))

        let status = try await service.load(hubId: hubId)
        XCTAssertEqual(status, .behind(servedSeq: 10, missing: 3))
        // The removal this device verified is held, so the truncated chain is not believed.
        let held = try XCTUnwrap(try service.held(hubId: hubId)?.userChains as? [[Any]])
        XCTAssertEqual(held.first { ($0.first as? [String: Any])?["signerPubkey"] as? String == user }?.count, 3)
    }

    func testAServedUserChainThatRewritesAHeldOneIsNeverBehind() async throws {
        let (user, userChain) = try firstTimeSigner()
        let service = try makeService()
        try await deviceVerified(service, 13)
        RestoredServerStubURLProtocol.serve(Array(chain.prefix(10)))
        var rewritten = userChain
        rewritten[1]["entryHash"] = String(repeating: "f", count: 64)
        RestoredServerStubURLProtocol.setUserChain(user, rewritten)

        let status = try await service.load(hubId: hubId)
        guard case .fork(let detail) = status else { return XCTFail("expected a fork, got \(status)") }
        XCTAssertTrue(detail.contains("differs from the one this device verified"), detail)
    }

    func testAUserChainRefusalIsNeverRecordedAsAFork() async throws {
        let (user, _) = try firstTimeSigner()
        let service = try makeService()
        // A device that never verified this hub holds no user chains: the server serves the
        // whole chain but none of the first-time signer's user chain.
        RestoredServerStubURLProtocol.serve(chain)
        RestoredServerStubURLProtocol.setUserChain(user, [])
        let status = try await service.load(hubId: hubId)
        guard case .refused(let code, _) = status else { return XCTFail("expected refused, got \(status)") }
        XCTAssertTrue(["chain_user_head", "chain_user_unknown"].contains(code), code)
    }

    // MARK: - The restore hold (#3729 rule 7)

    func testTheRestoreHoldIsReadFromTheChainAndIsGoneOnceAReadNoLongerReportsIt() async throws {
        let service = try makeService()
        RestoredServerStubURLProtocol.hold(until: "2099-01-01T00:00:00.000Z")
        try await deviceVerified(service, 6)
        XCTAssertTrue(service.restoreHeld(hubId: hubId))
        RestoredServerStubURLProtocol.hold(until: nil)
        _ = try await service.load(hubId: hubId)
        XCTAssertFalse(service.restoreHeld(hubId: hubId))
    }

    func testNoAdminJobRunsInAHeldHubAndEveryJobRunsOnceTheHoldIsGone() async throws {
        let (service, api) = try makeServiceAndAPI()
        let ran = RanHubs()
        let probe = AdminJobRunner.Job(id: "probe", applies: { _, _, _ in true }, run: { _, _, hub, _, _ in ran.add(hub) })
        let runner = AdminJobRunner(hubChain: service, apiService: api, jobs: [probe])
        RestoredServerStubURLProtocol.hold(until: "2099-01-01T00:00:00.000Z")
        try await deviceVerified(service, 6)
        await runner.run(hubIds: [hubId], signer: "c")
        XCTAssertEqual(ran.all, [], "a held hub signs nothing")
        RestoredServerStubURLProtocol.hold(until: nil)
        await runner.run(hubIds: [hubId], signer: "c")
        XCTAssertEqual(ran.all, [hubId])
    }

    // MARK: - A run requested during a run (#4093)

    private func probeRunner(_ service: HubChainService, _ api: APIService, _ probe: JobProbe, ids: [String] = ["probe"]) -> AdminJobRunner {
        let jobs = ids.map { id in
            AdminJobRunner.Job(id: id, applies: { _, _, _ in true }, run: { _, _, hub, signer, _ in await probe.enter(id, hub: hub, signer: signer) })
        }
        return AdminJobRunner(hubChain: service, apiService: api, jobs: jobs)
    }

    func testARunRequestedWhileOneIsGoingRunsAfterItWithoutAnUnlockAndNeverAlongsideIt() async throws {
        let (service, api) = try makeServiceAndAPI()
        try await deviceVerified(service, 6)
        let probe = JobProbe()
        let runner = probeRunner(service, api, probe)

        let first = Task { await runner.run(hubIds: [hubId], signer: "first") }
        await probe.waitUntil { $0.entered == 1 }
        // The request a hub joined mid-run makes: the run before it is cancelled, as
        // `AppState.loadMemberHubs` does, and it is still going when this one arrives.
        first.cancel()
        let second = Task { await runner.run(hubIds: [hubId], signer: "second") }
        await probe.waitUntil { _ in runner.queuedRuns == 1 }
        probe.open()
        await first.value
        await second.value

        XCTAssertEqual(probe.log, ["probe:\(hubId)/first", "probe:\(hubId)/second"], "the second request ran, with its own arguments, after the first")
        XCTAssertEqual(probe.maxActive, 1, "two runs never go at once")
        XCTAssertEqual(runner.queuedRuns, 0)
    }

    func testEveryRequestMadeDuringARunRunsInTheOrderItWasMade() async throws {
        let (service, api) = try makeServiceAndAPI()
        try await deviceVerified(service, 6)
        let probe = JobProbe()
        let runner = probeRunner(service, api, probe)

        let first = Task { await runner.run(hubIds: [hubId], signer: "a") }
        await probe.waitUntil { $0.entered == 1 }
        let second = Task { await runner.run(hubIds: [hubId], signer: "b") }
        await probe.waitUntil { _ in runner.queuedRuns == 1 }
        let third = Task { await runner.run(hubIds: [hubId], signer: "c") }
        await probe.waitUntil { _ in runner.queuedRuns == 2 }
        probe.open()
        for task in [first, second, third] { await task.value }

        XCTAssertEqual(probe.log.map { String($0.split(separator: "/").last ?? "") }, ["a", "b", "c"])
        XCTAssertEqual(probe.maxActive, 1)
    }

    func testCancellingARunStopsItsWorkAtTheNextStep() async throws {
        let (service, api) = try makeServiceAndAPI()
        try await deviceVerified(service, 6)
        let probe = JobProbe()
        let runner = probeRunner(service, api, probe, ids: ["one", "two"])

        let run = Task { await runner.run(hubIds: [hubId], signer: "me") }
        await probe.waitUntil { $0.entered == 1 }
        run.cancel()   // lock or sign-out
        probe.open()
        await run.value

        XCTAssertEqual(probe.log, ["one:\(hubId)/me"], "the job after the cancelled one never ran")
    }

    func testACancelledRequestWaitingForARunNeverStarts() async throws {
        let (service, api) = try makeServiceAndAPI()
        try await deviceVerified(service, 6)
        let probe = JobProbe()
        let runner = probeRunner(service, api, probe)

        let first = Task { await runner.run(hubIds: [hubId], signer: "first") }
        await probe.waitUntil { $0.entered == 1 }
        let waiting = Task { await runner.run(hubIds: [hubId], signer: "waiting") }
        await probe.waitUntil { _ in runner.queuedRuns == 1 }
        waiting.cancel()   // sign-out while it waits
        probe.open()
        await first.value
        await waiting.value

        XCTAssertEqual(probe.log, ["probe:\(hubId)/first"])
        XCTAssertEqual(runner.queuedRuns, 0)
    }
}

/// The hubs a probe job ran in, across the runner's concurrency domain.
private final class RanHubs: @unchecked Sendable {
    private let lock = NSLock()
    private var hubs: [String] = []

    func add(_ hub: String) {
        lock.lock(); defer { lock.unlock() }
        hubs.append(hub)
    }

    var all: [String] {
        lock.lock(); defer { lock.unlock() }
        return hubs
    }
}

/// A job that records each entry and holds every entry until opened, so a test decides
/// when a run in progress ends.
private final class JobProbe: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String] = []
    private var isOpen = false
    private var active = 0
    private var peak = 0

    var log: [String] { lock.withLock { entries } }
    var entered: Int { lock.withLock { entries.count } }
    var maxActive: Int { lock.withLock { peak } }

    func open() { lock.withLock { isOpen = true } }

    func enter(_ job: String, hub: String, signer: String) async {
        lock.withLock {
            entries.append("\(job):\(hub)/\(signer)")
            active += 1
            peak = max(peak, active)
        }
        defer { lock.withLock { active -= 1 } }
        let deadline = Date().addingTimeInterval(30)
        while !lock.withLock({ isOpen }), Date() < deadline { await Task.yield() }
    }

    /// Yield until `condition` holds; a fault is reported after a bound, never waited on.
    func waitUntil(_ condition: (JobProbe) -> Bool, line: UInt = #line) async {
        let deadline = Date().addingTimeInterval(30)
        while !condition(self), Date() < deadline { await Task.yield() }
        if !condition(self) { XCTFail("the awaited state never arrived", line: line) }
    }
}
