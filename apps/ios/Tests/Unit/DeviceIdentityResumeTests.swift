import Foundation
import XCTest
@testable import Llamenos

// MARK: - SigchainServerURLProtocol

/// One user's sigchain and PUK envelopes, served the way the real routes serve them:
/// an append that is not off the head is refused with 409, envelopes are upserted
/// on (device, generation), and the next envelope POST can be made to fail.
/// Registered per session (protocolClasses), never globally.
private final class SigchainServerURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var links: [[String: Any]] = []
    private static var envelopes: [[String: Any]] = []
    private static var failNextEnvelopePost = false
    private static var dropNextEnvelopePost = false
    private static var dropNextEnvelopeGet = false
    private static var strayEnvelopeGets = 0
    private static var posted: [[String: Any]] = []
    private static var keep: Int?
    private static var fork: [[String: Any]]?

    static func reset() {
        lock.lock(); defer { lock.unlock() }
        links = []
        envelopes = []
        failNextEnvelopePost = false
        dropNextEnvelopePost = false
        dropNextEnvelopeGet = false
        strayEnvelopeGets = 0
        posted = []
        keep = nil
        fork = nil
    }

    /// Once the stored chain holds a `puk_epoch`, answer every GET with `chain`
    /// instead — a server that answers the re-fetch after the device's own append
    /// with another chain.
    static func serveOnceInitialised(_ chain: [[String: Any]]) {
        lock.lock(); defer { lock.unlock() }
        fork = chain
    }

    /// Every sigchain append body the server was sent, in order.
    static var postedLinks: [[String: Any]] {
        get { lock.lock(); defer { lock.unlock() }; return posted }
        set { lock.lock(); defer { lock.unlock() }; posted = newValue }
    }

    /// How many more appends the server keeps; nil keeps every one. Past it an append is
    /// answered 201 and not kept — a server that accepts a re-submission and loses it.
    static func keepOnly(_ count: Int) {
        lock.lock(); defer { lock.unlock() }
        keep = count
    }

    /// The next envelope POST never reaches the server: the connection drops (#4083).
    static func dropTheNextEnvelopePost() {
        lock.lock(); defer { lock.unlock() }
        dropNextEnvelopePost = true
    }

    private static func takeDroppedEnvelopePost(method: String, path: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard dropNextEnvelopePost, method == "POST", path.hasSuffix("/api/puk/envelopes") else { return false }
        dropNextEnvelopePost = false
        return true
    }

    /// The next read of a stored envelope never reaches the server: the connection drops (#4086).
    static func dropTheNextEnvelopeGet() {
        lock.lock(); defer { lock.unlock() }
        dropNextEnvelopeGet = true
    }

    private static func takeDroppedEnvelopeGet(method: String, path: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard dropNextEnvelopeGet, method == "GET", path.contains("/api/puk/envelopes/") else { return false }
        dropNextEnvelopeGet = false
        return true
    }

    /// Forget every stored envelope: the server has none for any device.
    static func dropStoredEnvelopes() {
        lock.lock(); defer { lock.unlock() }
        envelopes = []
    }

    /// The next `count` reads of a stored envelope answer another seed's envelope (#4083).
    static func answerEnvelopeReadsWithAStray(_ count: Int) {
        lock.lock(); defer { lock.unlock() }
        strayEnvelopeGets = count
    }

    static func failTheNextEnvelopePost() {
        lock.lock(); defer { lock.unlock() }
        failNextEnvelopePost = true
    }

    static var storedLinks: [[String: Any]] {
        get { lock.lock(); defer { lock.unlock() }; return links }
        set { lock.lock(); defer { lock.unlock() }; links = newValue }
    }

    static var storedEnvelopes: [[String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return envelopes
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let data = request.httpBody ?? request.httpBodyStream.map(Self.readStream) ?? Data()
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let path = request.url?.path ?? ""
        if Self.takeDroppedEnvelopePost(method: request.httpMethod ?? "GET", path: path)
            || Self.takeDroppedEnvelopeGet(method: request.httpMethod ?? "GET", path: path) {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        let (status, json) = Self.answer(method: request.httpMethod ?? "GET", path: path, body: body)
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (try? JSONSerialization.data(withJSONObject: json)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func answer(method: String, path: String, body: [String: Any]) -> (Int, Any) {
        lock.lock(); defer { lock.unlock() }
        if path.hasSuffix("/sigchain"), method == "GET" {
            if let served = fork, links.contains(where: { $0["linkType"] as? String == "puk_epoch" }) {
                return (200, ["links": served])
            }
            return (200, ["links": links])
        }
        if path.hasSuffix("/sigchain"), method == "POST" {
            posted.append(body)
            let keeps = keep.map { $0 > 0 } ?? true
            if let remaining = keep { keep = remaining - 1 }
            // As appendSigchainLinkBodySchema reads it: an absent `prevHash` IS null
            // (a genesis encodes none — synthesised Codable omits a nil optional), and
            // the stored record answers null for a genesis, as mapSigchainRow does.
            let prevHash = body["prevHash"] as? String
            let head = links.last
            let headSeq = head?["seqNo"] as? Int ?? 0
            if keeps {
                guard body["seqNo"] as? Int == headSeq + 1 else { return (409, ["error": "sequence mismatch"]) }
                guard prevHash == head?["hash"] as? String else {
                    return (409, ["error": "prevHash mismatch"])
                }
            }
            var record = body
            record["prevHash"] = prevHash ?? NSNull()
            record["id"] = UUID().uuidString.lowercased()
            record["userPubkey"] = path.split(separator: "/").dropLast().last.map(String.init) ?? ""
            record["createdAt"] = "2026-11-27T00:00:00Z"
            if keeps { links.append(record) }
            return (201, record)
        }
        if path.hasSuffix("/api/puk/envelopes"), method == "POST" {
            if failNextEnvelopePost {
                failNextEnvelopePost = false
                return (503, ["error": "unavailable"])
            }
            let sent = body["envelopes"] as? [[String: Any]] ?? []
            for e in sent {
                envelopes.removeAll {
                    $0["deviceId"] as? String == e["deviceId"] as? String && $0["generation"] as? Int == e["generation"] as? Int
                }
                envelopes.append(e)
            }
            return (200, ["distributed": sent.count, "envelopes": [Any]()])
        }
        if path.contains("/api/puk/envelopes/"), method == "GET" {
            let deviceId = path.split(separator: "/").last.map(String.init)?.removingPercentEncoding ?? ""
            guard let stored = envelopes.last(where: { $0["deviceId"] as? String == deviceId }) else {
                return (404, ["error": "no envelope"])
            }
            var envelope = stored["envelope"] as? [String: Any] ?? [:]
            if strayEnvelopeGets > 0 {
                strayEnvelopeGets -= 1
                envelope["ct"] = String(repeating: "f", count: (envelope["ct"] as? String)?.count ?? 64)
            }
            return (200, [
                "id": "env", "userPubkey": links.first?["userPubkey"] as? String ?? "", "deviceId": deviceId,
                "generation": stored["generation"] as? Int ?? 0, "envelope": envelope, "createdAt": "2026-11-27T00:00:00Z",
            ])
        }
        return (404, ["error": "not found"])
    }

    private static func readStream(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}

// MARK: - DeviceIdentityResumeTests

/// #3051: `DeviceIdentityService.ensureIdentity` finishes an identity initialisation
/// that stopped part-way, and a restore of another identity does not leave it
/// failing closed.
///
/// The `puk_epoch` link binds the PUK's public keys into the chain; a chain with
/// genesis but no `puk_epoch` leaves the generation-1 envelope with nothing to be
/// checked against, so it must be resumed — not verified as if finished.
///
/// Everything cryptographic is the app's own path over UniFFI into packages/crypto:
/// the genesis, the PUK and the links are made by Rust, and the chain the
/// assertions read back is verified by the crate's `verify_sigchain`.
@MainActor
final class DeviceIdentityResumeTests: XCTestCase {

    private let pin = "13572468"
    private let newPin = "86427531"
    private var crypto: CryptoService!
    private var api: APIService!
    private var keychain: KeychainService!

    private static let keychainKeys = [
        KeychainKey.sigchainHead, KeychainKey.ownUserChain, KeychainKey.encryptedKeys, KeychainKey.deviceID,
        KeychainKey.biometricEnabled,
    ]

    override func setUp() async throws {
        try await super.setUp()
        SigchainServerURLProtocol.reset()
        keychain = KeychainService()
        for key in Self.keychainKeys { keychain.delete(key: key) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SigchainServerURLProtocol.self]
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false

        crypto = CryptoService()
        api = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        api.configure(baseURL: URL(string: "https://hub.example.org")!)
    }

    override func tearDown() async throws {
        crypto.lock()
        for key in Self.keychainKeys { keychain.delete(key: key) }
        SigchainServerURLProtocol.reset()
        try await super.tearDown()
    }

    private func identity() -> DeviceIdentityService {
        DeviceIdentityService(apiService: api, cryptoService: crypto, keychainService: keychain)
    }

    /// Stop an initialisation after its genesis: the PUK envelope POST fails.
    private func strandAfterGenesis() async throws {
        SigchainServerURLProtocol.failTheNextEnvelopePost()
        do {
            try await identity().ensureIdentity()
            XCTFail("the envelope POST was refused, so initialisation cannot have finished")
        } catch {}
        XCTAssertEqual(SigchainServerURLProtocol.storedLinks.map { $0["linkType"] as? String }, ["genesis"])
    }

    /// The server's chain (or `served`) in the crate's `SigchainLink` JSON shape.
    private func serverChainJson(_ served: [[String: Any]]? = nil) throws -> String {
        let links = (served ?? SigchainServerURLProtocol.storedLinks).map { l -> [String: Any] in
            let payload = String(decoding: (try? JSONSerialization.data(withJSONObject: l["payload"] ?? [:])) ?? Data(), as: UTF8.self)
            return [
                "id": l["id"] ?? "", "seq": l["seqNo"] ?? 0, "prevHash": l["prevHash"] ?? NSNull(),
                "entryHash": l["hash"] ?? "", "signerDeviceId": l["signerDeviceId"] ?? "",
                "signerPubkey": l["signerPubkey"] ?? "", "signature": l["signature"] ?? "",
                "timestamp": l["timestamp"] ?? "", "payloadJson": payload,
            ]
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: links), as: UTF8.self)
    }

    /// The server's chain is complete and verifies in Rust: genesis then a
    /// generation-1 `puk_epoch`, the envelope stored for this device, and this
    /// device recorded the chain's head.
    ///
    /// `envelopeDevice` is the device that distributed the PUK envelope — this device,
    /// unless it was restored since: a restore assigns a fresh `deviceId`, and the
    /// envelope on the server is still the one the original device stored.
    private func assertCompleteChain(
        envelopeDevice: String? = nil, file: StaticString = #filePath, line: UInt = #line
    ) throws {
        let links = SigchainServerURLProtocol.storedLinks
        XCTAssertEqual(links.map { $0["linkType"] as? String }, ["genesis", "puk_epoch"], file: file, line: line)
        let verified = try crypto.verifySigchain(linksJson: try serverChainJson())
        let user = try XCTUnwrap(crypto.signingPubkeyHex)
        XCTAssertEqual(verified.userPubkey, user, file: file, line: line)
        XCTAssertEqual(verified.headSeq, 2, file: file, line: line)
        let epoch = try XCTUnwrap(links.last?["payload"] as? [String: Any])
        XCTAssertEqual(epoch["type"] as? String, "puk_epoch", file: file, line: line)
        XCTAssertEqual(epoch["generation"] as? Int, 1, file: file, line: line)
        XCTAssertNotNil(epoch["signPubkey"] as? String, file: file, line: line)
        XCTAssertNotNil(epoch["dhPubkey"] as? String, file: file, line: line)
        let stored = SigchainServerURLProtocol.storedEnvelopes.map { "\($0["deviceId"] ?? ""):\($0["generation"] ?? "")" }
        XCTAssertEqual(stored, ["\(envelopeDevice ?? crypto.deviceId ?? ""):1"], file: file, line: line)
        XCTAssertEqual(
            try keychain.retrieveString(key: KeychainKey.sigchainHead), "\(user):2:\(verified.headHash)",
            file: file, line: line
        )
    }

    // MARK: - Resume

    /// #4083: the network drops under the PUK envelope POST. The write is never held in the
    /// offline queue (a replay would land out of order with the retry, which draws a new
    /// seed); setup is reported unfinished, and the retry finishes it from the server's head
    /// with no second genesis.
    func testAnEnvelopePostTheNetworkDropsIsNeverQueuedAndTheRetryFinishesFromTheServersHead() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        let queue = OfflineQueue(apiService: api)
        queue.clear()
        api.offlineQueue = queue
        defer {
            queue.stopMonitoring()
            queue.clear()
            api.offlineQueue = nil
        }
        SigchainServerURLProtocol.dropTheNextEnvelopePost()
        let service = identity()

        do {
            try await service.ensureIdentity()
            XCTFail("the envelope POST never reached the server, so setup cannot have finished")
        } catch {}
        XCTAssertEqual(SigchainServerURLProtocol.storedLinks.map { $0["linkType"] as? String }, ["genesis"])
        XCTAssertEqual(queue.pendingCount, 0, "an identity write must never be queued for a later replay")
        XCTAssertEqual(service.setupState, .unfinished)

        try await service.ensureIdentity()

        try assertCompleteChain()
        XCTAssertEqual(service.setupState, .complete)
        XCTAssertEqual(SigchainServerURLProtocol.postedLinks.filter { $0["linkType"] as? String == "genesis" }.count, 1)
        XCTAssertEqual(queue.pendingCount, 0)
    }

    /// #4083: the envelope names the seed it seals by the key its claim names, so the server can
    /// tell a stray envelope of an abandoned attempt from it.
    func testTheEnvelopeNamesTheSeedItsClaimNames() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await identity().ensureIdentity()
        try assertCompleteChain()
        let epoch = try XCTUnwrap(SigchainServerURLProtocol.storedLinks.last?["payload"] as? [String: Any])
        XCTAssertEqual(
            SigchainServerURLProtocol.storedEnvelopes.map { $0["dhPubkey"] as? String }, [epoch["dhPubkey"] as? String]
        )
    }

    /// #4083: after the claim, a stored envelope that is not the one sealed with the claimed seed is
    /// reported — and still reported by a retry that only verifies the claimed chain — until the
    /// server answers the sealed one.
    func testAStoredEnvelopeNotSealedWithTheClaimedSeedIsReportedUntilTheServerStoresTheSealedOne() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        SigchainServerURLProtocol.answerEnvelopeReadsWithAStray(2)
        let service = identity()

        for _ in 0..<2 {
            do {
                try await service.ensureIdentity()
                XCTFail("the stored envelope is not the sealed one")
            } catch {
                XCTAssertEqual(error as? DeviceIdentityService.IdentityError, .pukEnvelopeMismatch)
            }
            XCTAssertEqual(SigchainServerURLProtocol.storedLinks.map { $0["linkType"] as? String }, ["genesis", "puk_epoch"])
            XCTAssertNotEqual(service.setupState, .complete)
        }

        try await service.ensureIdentity()
        XCTAssertEqual(service.setupState, .complete)
        try assertCompleteChain()
    }

    /// #4086: the check holds nothing between runs. The claim lands but the read of the stored
    /// envelope after it never reaches the server, so the claiming process never checks it.
    /// A new process — a fresh service, as after a restart — still checks the envelope it is
    /// served: another seed's is reported, and the sealed one completes the setup.
    func testARestartBetweenTheClaimAndTheCheckStillChecksTheServedEnvelope() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        SigchainServerURLProtocol.dropTheNextEnvelopeGet()
        do {
            try await identity().ensureIdentity()
            XCTFail("the envelope read after the claim never reached the server")
        } catch {}
        XCTAssertEqual(SigchainServerURLProtocol.storedLinks.map { $0["linkType"] as? String }, ["genesis", "puk_epoch"])

        SigchainServerURLProtocol.answerEnvelopeReadsWithAStray(1)
        let restarted = identity()
        do {
            try await restarted.ensureIdentity()
            XCTFail("the restarted process must still find the served envelope does not open to the claim")
        } catch {
            XCTAssertEqual(error as? DeviceIdentityService.IdentityError, .pukEnvelopeMismatch)
        }
        XCTAssertNotEqual(restarted.setupState, .complete)

        try await identity().ensureIdentity()
        try assertCompleteChain()
    }

    func testAGenesisOnlyChainIsResumedToItsPukEpoch() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await strandAfterGenesis()

        try await identity().ensureIdentity()

        try assertCompleteChain()
    }

    func testAGenesisOnlyChainThisDeviceRecordedAsItsHeadIsResumed() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await strandAfterGenesis()
        // A build that took the stranded chain as initialised verified it and kept its head.
        let genesisHash = try XCTUnwrap(SigchainServerURLProtocol.storedLinks.first?["hash"] as? String)
        try keychain.storeString("\(crypto.signingPubkeyHex ?? ""):1:\(genesisHash)", key: KeychainKey.sigchainHead)

        try await identity().ensureIdentity()

        try assertCompleteChain()
    }

    func testAServedGenesisThatDoesNotVerifyIsNotExtendedAndGetsNoPuk() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await strandAfterGenesis()
        // The server now serves a genesis naming another X-Wing key: its hash no longer matches.
        var links = SigchainServerURLProtocol.storedLinks
        var payload = try XCTUnwrap(links[0]["payload"] as? [String: Any])
        payload["encryptionPubkey"] = String(repeating: "ab", count: 1216)
        links[0]["payload"] = payload
        SigchainServerURLProtocol.storedLinks = links

        do {
            try await identity().ensureIdentity()
            XCTFail("a genesis that does not verify must not be extended")
        } catch {}

        XCTAssertEqual(SigchainServerURLProtocol.storedLinks.count, 1)
        XCTAssertEqual(SigchainServerURLProtocol.storedLinks.first?["hash"] as? String, links[0]["hash"] as? String)
        XCTAssertTrue(SigchainServerURLProtocol.storedEnvelopes.isEmpty)
    }

    // MARK: - Restore

    func testRestoringAnotherIdentityClearsItsHeadAndEnsureIdentityCompletes() async throws {
        // Identity B's backup, made elsewhere.
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        let recoveryKey = try crypto.generateRecoveryKey()
        let backup = try crypto.createBackup(pin: pin, recoveryKey: recoveryKey)
        crypto.lock()
        // Identity A verified its chain on this phone and recorded the head.
        let previousUser = String(repeating: "7a", count: 32)
        try keychain.storeString("\(previousUser):3:\(String(repeating: "9", count: 64))", key: KeychainKey.sigchainHead)

        let auth = AuthService(cryptoService: crypto, keychainService: keychain)
        let restored = try auth.restoreIdentity(
            backupJson: backup, credential: recoveryKey, isRecoveryKey: true, pin: newPin
        )

        XCTAssertNil(try keychain.retrieveString(key: KeychainKey.sigchainHead))
        XCTAssertTrue(auth.hasStoredKeys)
        XCTAssertEqual(try keychain.retrieveString(key: KeychainKey.deviceID), restored.deviceId)
        try await identity().ensureIdentity()
        try assertCompleteChain()
        // The stored blob is the restored identity, under the new PIN.
        crypto.lock()
        try auth.unlockWithPIN(newPin)
        XCTAssertEqual(crypto.signingPubkeyHex, restored.signingPubkeyHex)
    }

    /// Was `testRestoringTheSameIdentityKeepsItsHeadAsTheRollbackGuard` (#3051): restoring
    /// the same identity keeps its verified head, and the rollback guard still holds — this
    /// device never adopts or acts on a chain behind that head, never signs a second genesis
    /// over an emptied one. Since #3729 an EMPTIED served chain is a strict prefix of the
    /// chain this device holds, so the device re-submits its own verified links byte for
    /// byte: that signs nothing new and never moves the head backwards, and the guard runs
    /// on the re-fetched chain (a server that does not keep them is refused, below).
    func testRestoringTheSameIdentityResubmitsItsOwnLinksToAnEmptiedChainAndSignsNothingNew() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await identity().ensureIdentity()
        let head = try keychain.retrieveString(key: KeychainKey.sigchainHead)
        XCTAssertNotNil(head)
        let verified = SigchainServerURLProtocol.storedLinks
        let originalDevice = try XCTUnwrap(crypto.deviceId)
        let recoveryKey = try crypto.generateRecoveryKey()
        let backup = try crypto.createBackup(pin: pin, recoveryKey: recoveryKey)
        crypto.lock()

        let auth = AuthService(cryptoService: crypto, keychainService: keychain)
        _ = try auth.restoreIdentity(backupJson: backup, credential: recoveryKey, isRecoveryKey: true, pin: newPin)

        XCTAssertEqual(try keychain.retrieveString(key: KeychainKey.sigchainHead), head)
        SigchainServerURLProtocol.storedLinks = []
        SigchainServerURLProtocol.postedLinks = []

        try await identity().ensureIdentity()

        // The same links went back byte for byte — no second genesis, no new puk_epoch —
        // and the head this device verified is unchanged.
        XCTAssertEqual(SigchainServerURLProtocol.postedLinks.map(Self.signedFields), verified.map(Self.signedFields))
        XCTAssertEqual(SigchainServerURLProtocol.storedLinks.map(Self.signedFields), verified.map(Self.signedFields))
        XCTAssertEqual(SigchainServerURLProtocol.storedEnvelopes.count, 1)
        XCTAssertEqual(try keychain.retrieveString(key: KeychainKey.sigchainHead), head)
        // No new PUK envelope was distributed either: the one stored is still the
        // original device's, even though the restored device has a new id.
        XCTAssertNotEqual(crypto.deviceId, originalDevice)
        try assertCompleteChain(envelopeDevice: originalDevice)
    }

    // MARK: - A restored device's PUK (#4036)

    /// Back up this device's keys and restore them here: the same keys, under the new
    /// local device id a restore assigns (a backup carries none). Answers the id before.
    private func restoreUnderANewDeviceId() throws -> String {
        let originalDevice = try XCTUnwrap(crypto.deviceId)
        let recoveryKey = try crypto.generateRecoveryKey()
        let backup = try crypto.createBackup(pin: pin, recoveryKey: recoveryKey)
        crypto.lock()
        let auth = AuthService(cryptoService: crypto, keychainService: keychain)
        _ = try auth.restoreIdentity(backupJson: backup, credential: recoveryKey, isRecoveryKey: true, pin: newPin)
        XCTAssertNotEqual(crypto.deviceId, originalDevice)
        return originalDevice
    }

    /// #4036: a chain that stopped after its genesis is still the restored device's to
    /// resume — it is the device by its keys — and the generation-1 envelope is sealed
    /// and addressed to the id the chain names for those keys (the one the server
    /// authorises and the envelope's AAD binds), never the restored local id.
    func testARestoredDeviceResumesItsGenesisOnlyChainAndAddressesItsPukToTheChainsId() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await strandAfterGenesis()
        let originalDevice = try restoreUnderANewDeviceId()

        try await identity().ensureIdentity()

        try assertCompleteChain(envelopeDevice: originalDevice)
    }

    /// #4086: a device restored from a backup did not seal the envelope it is served, and
    /// checks it all the same — the genuine one, at the id the chain names, passes; another
    /// seed's, or none at all, is reported.
    func testARestoredDeviceChecksTheEnvelopeItDidNotSealAndReportsASwappedOrMissingOne() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await identity().ensureIdentity()
        let originalDevice = try restoreUnderANewDeviceId()

        try await identity().ensureIdentity()
        try assertCompleteChain(envelopeDevice: originalDevice)

        SigchainServerURLProtocol.answerEnvelopeReadsWithAStray(1)
        do {
            try await identity().ensureIdentity()
            XCTFail("another seed's envelope must be reported to a restored device")
        } catch {
            XCTAssertEqual(error as? DeviceIdentityService.IdentityError, .pukEnvelopeMismatch)
        }

        SigchainServerURLProtocol.dropStoredEnvelopes()
        do {
            try await identity().ensureIdentity()
            XCTFail("no envelope served under a claim sealed to this device must be reported")
        } catch {
            XCTAssertEqual(error as? DeviceIdentityService.IdentityError, .pukEnvelopeMismatch)
        }
    }

    /// The crate's PUK chain request for `links` (the crate's link JSON), held at the
    /// head this device recorded (`KeychainKey.sigchainHead`) — what
    /// `DeviceIdentityService.pukChainRequestJson` builds (#4042).
    private func pukChainRequest(links: String) throws -> String {
        let head = try XCTUnwrap(try keychain.retrieveString(key: KeychainKey.sigchainHead)).split(separator: ":").map(String.init)
        XCTAssertEqual(head.count, 3)
        let held = try JSONSerialization.data(
            withJSONObject: ["userPubkey": head[0], "seq": try XCTUnwrap(Int(head[1])), "hash": head[2]], options: [.sortedKeys]
        )
        return "{\"links\":\(links),\"heldHead\":\(String(decoding: held, as: UTF8.self))}"
    }

    /// #4036: after a same-identity restore the user's chain already holds its
    /// `puk_epoch`, so no envelope is distributed and the one stored names the original
    /// device id. The restored device opens it — Rust reads the address from the chain —
    /// and opens the envelope a later rotation seals to every address the chain names.
    /// The seed never reaches Swift (#4041): opening loads it into the Rust session,
    /// and only a loaded seed can be rotated.
    func testARestoredDeviceOpensItsPukNowAndAfterARotation() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await identity().ensureIdentity()
        let originalDevice = try restoreUnderANewDeviceId()
        try await identity().ensureIdentity()
        XCTAssertEqual(SigchainServerURLProtocol.storedEnvelopes.count, 1)

        let chain = try pukChainRequest(links: try serverChainJson())
        let stored = try XCTUnwrap(SigchainServerURLProtocol.storedEnvelopes.first)
        XCTAssertEqual(stored["deviceId"] as? String, originalDevice)
        let sealed = try XCTUnwrap(stored["envelope"] as? [String: Any])
        let envelope = HpkeEnvelope(enc: try XCTUnwrap(sealed["enc"] as? String), ct: try XCTUnwrap(sealed["ct"] as? String))

        // No seed is loaded after the restore, so nothing can be rotated yet.
        XCTAssertThrowsError(try crypto.rotatePuk(oldGen: 1, chainJson: chain))

        // Now: the stored envelope opens, loading the seed into the session.
        try crypto.unwrapPukSeed(envelope: envelope, chainJson: chain)

        // After a rotation sealed to every address the verified chain names: Rust reads
        // the recipients from the chain, so the one envelope is at the original id.
        let rotated = try crypto.rotatePuk(oldGen: 1, chainJson: chain)
        XCTAssertEqual(rotated.deviceEnvelopes.map(\.deviceId), [originalDevice])
        XCTAssertEqual(rotated.state.generation, 2)
        try crypto.unwrapPukSeed(envelope: try XCTUnwrap(rotated.deviceEnvelopes.first).envelope, chainJson: chain)
        // The generic open never hands the seed to Swift.
        XCTAssertThrowsError(try mobileShapeOpen(shape: .pukSeed, aadFields: [originalDevice], envelope: envelope))
    }

    /// #4042: a served chain cut short below the head this device holds still verifies
    /// on its own. Against the held head the crate refuses it for rotate and for
    /// `pukAddresses` — so a chain cut before a `device_remove` can never re-admit the
    /// removed device (that exact chain runs over the same UniFFI entry points in
    /// packages/crypto `ffi_v3.rs`, `a_chain_cut_short_before_a_device_remove_is_refused_on_mobile`).
    func testAChainCutShortBelowTheHeldHeadIsRefusedForRotateAndPukAddresses() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await identity().ensureIdentity()
        let full = try pukChainRequest(links: try serverChainJson())
        let stored = try XCTUnwrap(SigchainServerURLProtocol.storedEnvelopes.first)
        let sealed = try XCTUnwrap(stored["envelope"] as? [String: Any])
        let envelope = HpkeEnvelope(enc: try XCTUnwrap(sealed["enc"] as? String), ct: try XCTUnwrap(sealed["ct"] as? String))
        try crypto.unwrapPukSeed(envelope: envelope, chainJson: full)

        let verified = SigchainServerURLProtocol.storedLinks
        SigchainServerURLProtocol.storedLinks = Array(verified.prefix(1))
        let cut = try pukChainRequest(links: try serverChainJson())
        SigchainServerURLProtocol.storedLinks = verified

        XCTAssertEqual(codeOfFailure { _ = try crypto.rotatePuk(oldGen: 1, chainJson: cut) }, "puk_head_not_extended")
        var addresses = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(cut.utf8)) as? [String: Any])
        addresses["op"] = "pukAddresses"
        let request = String(decoding: try JSONSerialization.data(withJSONObject: addresses), as: UTF8.self)
        XCTAssertEqual(codeOfFailure { _ = try mobileHubChain(requestJson: request) }, "puk_head_not_extended")

        // The chain this device holds still rotates: the refusal kept the seed loaded.
        let rotated = try crypto.rotatePuk(oldGen: 1, chainJson: full)
        XCTAssertEqual(rotated.deviceEnvelopes.count, 1)
    }

    // MARK: - A re-submission the server does not keep

    func testAServerThatAcceptsTheResubmissionButKeepsNothingIsRefused() async throws {
        try await assertRefusedAfterLostResubmission(kept: 0)
    }

    /// It keeps the genesis and loses the puk_epoch: a genesis-only chain behind the head,
    /// which must not be "resumed" with a newly signed puk_epoch.
    func testAServerStillBehindTheHeadAfterTheResubmissionIsRefused() async throws {
        try await assertRefusedAfterLostResubmission(kept: 1)
    }

    func testAServedChainThatIsShorterAndDifferentIsRefusedAndNothingIsResubmitted() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await identity().ensureIdentity()
        let head = try keychain.retrieveString(key: KeychainKey.sigchainHead)
        var forged = try XCTUnwrap(SigchainServerURLProtocol.storedLinks.first)
        forged["hash"] = String(repeating: "f", count: 64)
        SigchainServerURLProtocol.storedLinks = [forged]
        SigchainServerURLProtocol.postedLinks = []

        do {
            try await identity().ensureIdentity()
            XCTFail("a chain that differs from the one this device verified must be refused")
        } catch DeviceIdentityService.IdentityError.chainRolledBack {}

        XCTAssertTrue(SigchainServerURLProtocol.postedLinks.isEmpty)
        XCTAssertEqual(SigchainServerURLProtocol.storedLinks.map(Self.signedFields), [Self.signedFields(forged)])
        XCTAssertEqual(try keychain.retrieveString(key: KeychainKey.sigchainHead), head)
    }

    /// The server loses the whole chain, then answers the re-submission 201 while keeping
    /// only `kept` of the links. The guard runs on the RE-FETCHED chain, still behind the
    /// head this device verified: identity setup is refused (`chainRolledBack`), the head
    /// is unchanged, and nothing new is signed — no genesis, no puk_epoch, no PUK.
    private func assertRefusedAfterLostResubmission(kept: Int, file: StaticString = #filePath, line: UInt = #line) async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        try await identity().ensureIdentity()
        let head = try keychain.retrieveString(key: KeychainKey.sigchainHead)
        let verified = SigchainServerURLProtocol.storedLinks
        SigchainServerURLProtocol.storedLinks = []
        SigchainServerURLProtocol.postedLinks = []
        SigchainServerURLProtocol.keepOnly(kept)

        do {
            try await identity().ensureIdentity()
            XCTFail("a chain still behind the verified head must be refused", file: file, line: line)
        } catch DeviceIdentityService.IdentityError.chainRolledBack {}

        // Only this device's own verified links went out, once each, byte for byte.
        XCTAssertEqual(
            SigchainServerURLProtocol.postedLinks.map(Self.signedFields), verified.map(Self.signedFields),
            file: file, line: line
        )
        XCTAssertEqual(
            SigchainServerURLProtocol.storedLinks.map(Self.signedFields), verified.prefix(kept).map(Self.signedFields),
            file: file, line: line
        )
        XCTAssertEqual(SigchainServerURLProtocol.storedEnvelopes.count, 1, file: file, line: line)
        XCTAssertEqual(try keychain.retrieveString(key: KeychainKey.sigchainHead), head, file: file, line: line)
    }

    /// #4047 (F1): the chain re-fetched after this device's own `puk_epoch` append is
    /// recorded only if it extends the head this device holds. A server that answers
    /// the re-fetch with a fork — a genesis of this same device, signed in Rust at
    /// another time, valid on its own — is refused (`chainRolledBack`), and the held
    /// head stays at the genesis this device verified.
    func testARefetchAfterThePukEpochAppendThatForksFromTheHeldHeadIsNotRecorded() async throws {
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        let user = try XCTUnwrap(crypto.signingPubkeyHex)
        let payloadJson = try crypto.userInitPayload()
        let payload = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(payloadJson.utf8)) as? [String: Any]
        )
        let id = UUID().uuidString.lowercased()
        let timestamp = "2026-12-24T00:00:00Z"
        let forked = try crypto.createSigchainLink(
            id: id, seq: 1, prevHash: nil, timestamp: timestamp, payloadJson: payloadJson
        )
        let forkRecord: [String: Any] = [
            "id": id, "seqNo": 1, "linkType": "genesis", "payload": payload,
            "signature": forked.signature, "prevHash": NSNull(), "hash": forked.entryHash,
            "signerDeviceId": forked.signerDeviceId, "signerPubkey": forked.signerPubkey,
            "timestamp": timestamp, "userPubkey": user, "createdAt": "2026-11-27T00:00:00Z",
        ]
        // The fork verifies in Rust on its own: only the held head refuses it.
        XCTAssertEqual(try crypto.verifySigchain(linksJson: try serverChainJson([forkRecord])).headSeq, 1)
        SigchainServerURLProtocol.serveOnceInitialised([forkRecord])

        do {
            try await identity().ensureIdentity()
            XCTFail("a re-fetched chain that forks from the held head must not be recorded")
        } catch DeviceIdentityService.IdentityError.chainRolledBack {}

        let stored = SigchainServerURLProtocol.storedLinks
        XCTAssertEqual(stored.map { $0["linkType"] as? String }, ["genesis", "puk_epoch"])
        let genesisHash = try XCTUnwrap(stored.first?["hash"] as? String)
        XCTAssertNotEqual(genesisHash, forked.entryHash)
        XCTAssertEqual(try keychain.retrieveString(key: KeychainKey.sigchainHead), "\(user):1:\(genesisHash)")
    }

    /// The fields a link is signed and chained over, as sent or as stored, comparable:
    /// the payload as sorted-key JSON, an absent `prevHash` as the genesis's null.
    private static func signedFields(_ link: [String: Any]) -> [String] {
        let payload = (try? JSONSerialization.data(withJSONObject: link["payload"] ?? [:], options: [.sortedKeys]))
            .map { String(decoding: $0, as: UTF8.self) } ?? ""
        let prevHash = link["prevHash"] as? String ?? "null"
        return [
            "\(link["seqNo"] as? Int ?? -1)", link["linkType"] as? String ?? "", payload, link["signature"] as? String ?? "",
            prevHash, link["hash"] as? String ?? "", link["signerDeviceId"] as? String ?? "",
            link["signerPubkey"] as? String ?? "", link["timestamp"] as? String ?? "",
        ]
    }
}
