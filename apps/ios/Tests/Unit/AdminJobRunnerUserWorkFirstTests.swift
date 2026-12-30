import XCTest
@testable import Llamenos

/// A server for many hubs: it serves the founder bundles, stores each created hub's genesis,
/// extends a hub's chain with an append whose seq is the next one (anything else loses the
/// head race, 409, and is counted), and serves each chain, its (empty) grants and the
/// founder's user chain back. It can hold one request — its answer decided only when the
/// test releases it — to stand for the one background item in flight. It can also take a
/// fixed time to answer each request it does not hold. Registered per-session.
private final class ManyHubsStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var userChains: [String: [Any]] = [:]
    private static var founding: [String: Any] = [:]
    private static var links: [String: [[String: Any]]] = [:]
    private static var reads: [String: Int] = [:]
    private static var conflictCount = 0
    /// Every request as it arrives: `METHOD path` and, for a policy append, ` bundle`.
    private static var arrivals: [String] = []
    /// Decides, from (method, path, the bundle a policy append names), the request to hold.
    private static var holdWhen: ((String, String, String?) -> Bool)?
    private static var onHeld: (() -> Void)?
    private static var heldReplies: [() -> Void] = []
    /// Seconds each answer is late, so the work reaching a held item is real and slow, not instant.
    private static var latency: TimeInterval = 0
    /// Answers chain appends give before the server takes one: each is consumed by one append.
    private static var refusals: [(Int, [String: Any])] = []
    private static var appendPostCount = 0

    static func reset(userChains: [String: [Any]], bundles: [[String: Any]], catalogVersion: Int) {
        lock.lock(); defer { lock.unlock() }
        self.userChains = userChains
        founding = ["bundles": bundles, "catalogVersion": catalogVersion]
        links = [:]
        reads = [:]
        conflictCount = 0
        refusals = []
        appendPostCount = 0
        arrivals = []
        holdWhen = nil
        onHeld = nil
        heldReplies = []
        latency = 0
    }

    /// From now on every answer the server gives arrives `seconds` late.
    static func setLatency(_ seconds: TimeInterval) {
        lock.lock(); defer { lock.unlock() }
        latency = seconds
    }

    /// Hold the first request `when` matches; `onHeld` is called once it has arrived.
    static func hold(when: @escaping (String, String, String?) -> Bool, onHeld: @escaping () -> Void) {
        lock.lock(); defer { lock.unlock() }
        holdWhen = when
        self.onHeld = onHeld
    }

    /// Answer the held request now, on the server's state as it is now.
    static func release() {
        lock.lock()
        let replies = heldReplies
        heldReplies = []
        holdWhen = nil
        lock.unlock()
        for reply in replies { DispatchQueue.global().async(execute: reply) }
    }

    static var held: Int {
        lock.lock(); defer { lock.unlock() }
        return heldReplies.count
    }

    /// The next chain append is answered `status` with `reply`, whatever the chain's head.
    static func refuseNextAppend(status: Int, reply: [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        refusals.append((status, reply))
    }

    /// How many chain appends reached the server, refused or taken.
    static var appendPosts: Int {
        lock.lock(); defer { lock.unlock() }
        return appendPostCount
    }

    static var conflicts: Int {
        lock.lock(); defer { lock.unlock() }
        return conflictCount
    }

    static func chainReads(_ hub: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return reads[hub] ?? 0
    }

    static func arrived(_ entry: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return arrivals.contains(entry)
    }

    /// Each stored link of `hub`, in seq order: `genesis`, or the bundle a policy link defines.
    static func chain(_ hub: String) -> [String] {
        lock.lock(); defer { lock.unlock() }
        return (links[hub] ?? []).map { link in
            let body = link["body"] as? [String: Any] ?? [:]
            return body["bundle"] as? String ?? body["type"] as? String ?? "?"
        }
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
        let bundle = ((sent["link"] as? [String: Any])?["body"] as? [String: Any])?["bundle"] as? String
        let reply: () -> Void = { [self] in
            let (status, json) = Self.answer(method: method, path: path, sent: sent)
            respond(status, json)
        }
        Self.lock.lock()
        Self.arrivals.append("\(method) \(path)" + (bundle.map { " \($0)" } ?? ""))
        var onHeld: (() -> Void)?
        let late = Self.latency
        if let when = Self.holdWhen, when(method, path, bundle) {
            Self.holdWhen = nil
            Self.heldReplies.append(reply)
            onHeld = Self.onHeld ?? {}
        }
        Self.lock.unlock()
        if let onHeld {
            onHeld()
            return
        }
        if late > 0 {
            DispatchQueue.global().asyncAfter(deadline: .now() + late, execute: reply)
        } else {
            reply()
        }
    }

    private static func answer(method: String, path: String, sent: [String: Any]) -> (Int, [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        if path == "/api/hubs/founding" { return (200, founding) }
        if path == "/api/hubs", method == "POST" {
            let id = sent["id"] as? String ?? ""
            links[id] = [sent["genesis"] as? [String: Any] ?? [:]]
            let hub: [String: Any] = ["id": id, "name": sent["name"] ?? "", "slug": id, "status": "active"]
            return (201, ["hub": hub])
        }
        if path.hasPrefix("/api/users/"), path.hasSuffix("/sigchain") {
            let user = String(path.dropFirst("/api/users/".count).dropLast("/sigchain".count))
            return (200, ["links": (userChains[user] ?? []).map(servedSigchainRecord)])
        }
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count >= 4, parts[0] == "api", parts[1] == "hubs", let chain = links[parts[2]] else {
            return (404, ["error": "Not Found"])
        }
        let hub = parts[2]
        switch (method, parts.dropFirst(3).joined(separator: "/")) {
        case ("POST", "chain"):
            let link = sent["link"] as? [String: Any] ?? [:]
            appendPostCount += 1
            if !refusals.isEmpty { return refusals.removeFirst() }
            guard link["seq"] as? Int == chain.count + 1 else {
                conflictCount += 1
                return (409, ["error": "The hub chain head moved", "code": "chain_head_moved", "head": NSNull()])
            }
            links[hub] = chain + [link]
            let head: [String: Any] = ["seq": chain.count + 1, "hash": link["entryHash"] ?? ""]
            return (201, ["head": head])
        case ("GET", "chain"):
            reads[hub, default: 0] += 1
            return (200, ["hubId": hub, "links": chain, "head": NSNull(), "hasMore": false])
        case ("GET", "keys/grants"):
            return (200, ["grants": [Any]()])
        default:
            return (404, ["error": "Not Found"])
        }
    }

    private func respond(_ status: Int, _ reply: [String: Any]) {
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

/// Whether the user is still acting, and how many writes each of their loops landed.
private final class UserActivity: @unchecked Sendable {
    private let lock = NSLock()
    private var on = true
    private var writes: [String: Int] = [:]
    private let firstWrite: XCTestExpectation

    init(firstWrite: XCTestExpectation) { self.firstWrite = firstWrite }

    var acting: Bool {
        lock.lock(); defer { lock.unlock() }
        return on
    }

    func stop() {
        lock.lock(); defer { lock.unlock() }
        on = false
    }

    func wrote(_ hub: String) {
        lock.lock()
        writes[hub, default: 0] += 1
        let first = writes[hub] == 1
        lock.unlock()
        if first { firstWrite.fulfill() }
    }

    func count(_ hub: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return writes[hub] ?? 0
    }
}

/// A user's chain work is not queued behind background admin-job maintenance (#4074, desktop
/// #4069). Desktop's runner once put every joined hub's chain check into that hub's queue at
/// the same moment, so a user's append waited for all of them (~27 s at 36 hubs). This runner
/// works one hub and one step at a time, and a step enters its hub's queue
/// (``HubChainService``'s `serialised`: each item chained behind the hub's last, so strictly
/// first come, first served) only when it is about to run. So the background holds at most
/// one hub's queue, for one item:
///
/// - a user write in any other hub never waits for maintenance, whatever the hub count;
/// - in the hub the background is on, it waits for that one item and lands next, and the
///   background still finishes under continuous user work;
/// - every hub's appends land in strict sequence: no lost head race between the two.
///
/// Run through the real crate, as a fresh device that founds every hub itself.
final class AdminJobRunnerUserWorkFirstTests: XCTestCase {

    private var service: HubChainService!
    private var api: APIService!
    private var signer = ""
    /// A permission the founder holds, for the bundle policies both sides append.
    private var permission = ""

    override func setUpWithError() throws {
        try super.setUpWithError()
        clearKeychain()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ManyHubsStubURLProtocol.self]
        let crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString.lowercased(), pin: "12345678")
        signer = try XCTUnwrap(crypto.signingPubkeyHex)
        let id = UUID().uuidString.lowercased()
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let payload = try crypto.userInitPayload()
        let genesis = try crypto.createSigchainLink(id: id, seq: 1, prevHash: nil, timestamp: timestamp, payloadJson: payload)
        let link: [String: Any] = [
            "id": id, "seq": 1, "prevHash": NSNull(), "timestamp": timestamp, "payloadJson": payload,
            "entryHash": genesis.entryHash, "signature": genesis.signature,
            "signerPubkey": genesis.signerPubkey, "signerDeviceId": genesis.signerDeviceId,
        ]
        api = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try api.configure(hubURLString: "https://admin-jobs-user-first.test")
        service = HubChainService(apiService: api, cryptoService: crypto, keychainService: KeychainService())
        let version = try service.vocabulary().catalogVersion
        let shipped = try XCTUnwrap(ShippedRoles.permissions(of: "role-hub-admin", at: version))
        permission = try service.vocabulary().roleManagement
        XCTAssertTrue(shipped.contains(permission))
        ManyHubsStubURLProtocol.reset(
            userChains: [signer: [link]], bundles: [["bundle": "role-hub-admin", "permissions": shipped]], catalogVersion: version
        )
    }

    override func tearDown() {
        ManyHubsStubURLProtocol.release()
        clearKeychain()
        super.tearDown()
    }

    private func clearKeychain() {
        let keychain = KeychainService()
        _ = keychain.deleteHubChainRecords()
        _ = keychain.delete(key: KeychainKey.groupKeyGrantOutbox)
    }

    private static func policy(_ bundle: String, _ permission: String) -> [String: Any] {
        ["type": "bundlePolicy", "bundle": bundle, "permissions": [permission]]
    }

    private func found(_ n: Int) async throws -> [String] {
        var hubs: [String] = []
        for i in 0..<n {
            let hub = try await service.foundHub(fields: ["name": "Hub \(i)", "timezone": "UTC"])
            hubs.append(hub.hubId)
        }
        return hubs
    }

    /// Background maintenance as a real job runs it: one append per hub, through the hub's queue.
    private func makeRunner() -> AdminJobRunner {
        let permission = self.permission
        let topUp = AdminJobRunner.Job(id: "top-up", applies: { _, _, _ in true }, run: { hubChain, _, hubId, _, _ in
            _ = try await hubChain.appendIntents(hubId: hubId) { _ in [Self.policy(Self.background, permission)] }
        })
        return AdminJobRunner(hubChain: service, apiService: api, jobs: [topUp])
    }

    private func userWrite(_ hub: String, _ bundle: String) async throws {
        let permission = self.permission
        try await service.appendIntents(hubId: hub) { _ in [Self.policy(bundle, permission)] }
    }

    /// Writes as the user in `hub` and waits for it to finish. It is called while a background
    /// item is held, and the hold is only ever released by the test, so a write that queued behind
    /// the item would never finish: the ceiling is a hang guard that fails the test, not a bound.
    private func userWriteFinishesWhileHeld(_ hub: String, _ bundle: String) async {
        let finished = expectation(description: "the user's write finished while the background's item was still held")
        Task {
            defer { finished.fulfill() }
            do { try await self.userWrite(hub, bundle) } catch { XCTFail("the user's write failed: \(error)") }
        }
        await fulfillment(of: [finished], timeout: Self.hangSeconds)
    }

    private static let background = "bg-top-up"
    /// The server's time per request in the latency run.
    private static let latency: TimeInterval = 0.01
    /// A ceiling for a hang to fail on, not a wait.
    private static let hangSeconds: TimeInterval = 30
    private static let founded = ["genesis", "role-hub-admin"]

    // MARK: - Only a lost head race is retried (#3727, #3661)

    func testAHeadRaceLostOnceIsReReadReSignedAndLands() async throws {
        let hub = try await found(1)[0]
        ManyHubsStubURLProtocol.refuseNextAppend(
            status: 409, reply: ["error": "The hub chain head moved", "code": "chain_head_moved", "head": NSNull()]
        )
        let before = ManyHubsStubURLProtocol.appendPosts
        try await userWrite(hub, "user-1")
        XCTAssertEqual(ManyHubsStubURLProtocol.appendPosts - before, 2, "the lost race was retried once")
        XCTAssertEqual(ManyHubsStubURLProtocol.chain(hub), Self.founded + ["user-1"], "the write landed after the retry")
    }

    func testAnotherRefusal409IsNotRetriedAndSurfacesAsTheRefusalItIs() async throws {
        let hub = try await found(1)[0]
        let body = #"{"error":"The hub would have no admin left","code":"chain_last_admin"}"#
        ManyHubsStubURLProtocol.refuseNextAppend(
            status: 409, reply: ["error": "The hub would have no admin left", "code": "chain_last_admin"]
        )
        let before = ManyHubsStubURLProtocol.appendPosts
        do {
            try await userWrite(hub, "user-1")
            XCTFail("a refused write must throw")
        } catch APIError.requestFailed(let status, let refusal) {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(APIError.errorCode(body: refusal), "chain_last_admin", "the refusal is the one the server gave: \(body)")
        }
        XCTAssertEqual(ManyHubsStubURLProtocol.appendPosts - before, 1, "a refusal is not retried")
        XCTAssertEqual(ManyHubsStubURLProtocol.chain(hub), Self.founded, "nothing was appended")
    }

    func testAt52HubsAUsersWriteInAnotherHubRunsWhileTheBackgroundsOneItemIsStillInFlight() async throws {
        let hubs = try await found(52)
        let first = hubs[0], last = hubs[51]
        let held = expectation(description: "the background's first chain check reached the server")
        ManyHubsStubURLProtocol.hold(when: { method, path, _ in method == "GET" && path == "/api/hubs/\(first)/chain" }, onHeld: { held.fulfill() })
        let runner = makeRunner()
        let signer = self.signer
        let run = Task { await runner.run(hubIds: hubs, signer: signer) }
        await fulfillment(of: [held], timeout: 30)

        // The write finishes while the item is still held, so it did not wait for it: that is
        // the order, with no clock in it.
        await userWriteFinishesWhileHeld(last, "user-1")

        XCTAssertEqual(ManyHubsStubURLProtocol.chain(last), Self.founded + ["user-1"], "the user's link landed")
        XCTAssertEqual(ManyHubsStubURLProtocol.held, 1, "the background's first item is still held")
        XCTAssertTrue(
            hubs.dropFirst().dropLast().allSatisfy { ManyHubsStubURLProtocol.chainReads($0) == 0 },
            "the background checked no other hub first"
        )

        ManyHubsStubURLProtocol.release()
        await run.value
        // Every hub was still checked and topped up, the user's hub after the user's link.
        for hub in hubs {
            let expected = Self.founded + (hub == last ? ["user-1", Self.background] : [Self.background])
            XCTAssertEqual(ManyHubsStubURLProtocol.chain(hub), expected, hub)
        }
        XCTAssertEqual(ManyHubsStubURLProtocol.conflicts, 0, "no append lost a head race")
    }

    func testAt52HubsWithServerLatencyAUsersWriteInAnotherHubLandsBeforeTheBackgroundsInFlightItemIsReleased() async throws {
        let hubs = try await found(52)
        let busy = hubs[10], last = hubs[51]
        ManyHubsStubURLProtocol.setLatency(Self.latency)
        // The background reaches hub 11 of 52 through ten hubs of real, slow work, then its read there is held.
        let held = expectation(description: "the background reached the eleventh hub")
        ManyHubsStubURLProtocol.hold(when: { method, path, _ in method == "GET" && path == "/api/hubs/\(busy)/chain" }, onHeld: { held.fulfill() })
        let runner = makeRunner()
        let signer = self.signer
        let run = Task { await runner.run(hubIds: hubs, signer: signer) }
        await fulfillment(of: [held], timeout: Self.hangSeconds)

        // The write pays the server's latency itself, and finishes while the item is still held.
        await userWriteFinishesWhileHeld(last, "user-1")

        XCTAssertEqual(ManyHubsStubURLProtocol.held, 1, "the background's item is still held")
        XCTAssertEqual(ManyHubsStubURLProtocol.chain(last), Self.founded + ["user-1"], "the user's link landed")
        XCTAssertTrue(
            hubs.prefix(10).allSatisfy { ManyHubsStubURLProtocol.chain($0).contains(Self.background) },
            "the hubs before the held one were maintained"
        )
        XCTAssertTrue(
            hubs.dropFirst(11).dropLast().allSatisfy { ManyHubsStubURLProtocol.chainReads($0) == 0 },
            "the background checked no hub past the held one"
        )

        ManyHubsStubURLProtocol.release()
        await run.value
        XCTAssertTrue(hubs.allSatisfy { ManyHubsStubURLProtocol.chain($0).contains(Self.background) }, "every hub was topped up")
        XCTAssertEqual(
            ManyHubsStubURLProtocol.chain(last), Self.founded + ["user-1", Self.background],
            "the user's hub keeps its link ahead of the background's"
        )
        XCTAssertEqual(ManyHubsStubURLProtocol.conflicts, 0, "no append lost a head race")
    }

    func testInTheBackgroundsHubAUsersWriteQueuesBehindTheOneItemInFlightAndLandsNextInSequence() async throws {
        let hubs = try await found(8)
        let busy = hubs[5]
        let held = expectation(description: "the background's append in its hub reached the server")
        ManyHubsStubURLProtocol.hold(
            when: { method, path, bundle in method == "POST" && path == "/api/hubs/\(busy)/chain" && bundle == Self.background },
            onHeld: { held.fulfill() }
        )
        let runner = makeRunner()
        let signer = self.signer
        let run = Task { await runner.run(hubIds: hubs, signer: signer) }
        await fulfillment(of: [held], timeout: 30)
        let readsBefore = ManyHubsStubURLProtocol.chainReads(busy)

        let user = Task { try await self.userWrite(busy, "user-1") }
        // What must NOT happen can only be watched for a while. This window can only give a
        // false pass, never a false failure: a slow runner delays a write that wrongly ran beside
        // the item past the window, but it can never make a correctly queued write read or append
        // inside it. The order and conflict assertions below catch a write that did run beside it.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(ManyHubsStubURLProtocol.chainReads(busy), readsBefore, "the user's write ran beside the background's item")
        XCTAssertFalse(ManyHubsStubURLProtocol.arrived("POST /api/hubs/\(busy)/chain user-1"))

        ManyHubsStubURLProtocol.release()
        try await user.value
        await run.value
        XCTAssertEqual(
            ManyHubsStubURLProtocol.chain(busy), Self.founded + [Self.background, "user-1"],
            "the background's link first, the user's at the next seq"
        )
        XCTAssertEqual(ManyHubsStubURLProtocol.conflicts, 0, "the user's write decided on the head the background left")
        XCTAssertTrue(hubs.allSatisfy { ManyHubsStubURLProtocol.chain($0).contains(Self.background) })
    }

    func testMaintenanceStillFinishesWhileTheUserNeverStopsWritingAndEveryHubsAppendsStayInSequence() async throws {
        let hubs = try await found(6)
        let busyHubs = [hubs[1], hubs[4]]
        let started = expectation(description: "both of the user's loops have written")
        started.expectedFulfillmentCount = busyHubs.count
        let activity = UserActivity(firstWrite: started)
        // Two writes always outstanding, in hubs the background also maintains.
        let users = busyHubs.map { hub in
            Task {
                var n = 0
                while activity.acting {
                    n += 1
                    try await self.userWrite(hub, "user-\(n)")
                    activity.wrote(hub)
                }
            }
        }
        await fulfillment(of: [started], timeout: 30)

        let runner = makeRunner()
        await runner.run(hubIds: hubs, signer: signer)

        XCTAssertTrue(activity.acting, "the user was still acting when maintenance finished")
        activity.stop()
        for user in users { try await user.value }
        for hub in hubs {
            XCTAssertEqual(ManyHubsStubURLProtocol.chain(hub).filter { $0 == Self.background }.count, 1, "\(hub) was topped up once")
        }
        XCTAssertTrue(busyHubs.allSatisfy { activity.count($0) > 0 })
        // The server stores only head + 1: every append landed at the next seq, none lost a race.
        XCTAssertEqual(ManyHubsStubURLProtocol.conflicts, 0)
    }
}
