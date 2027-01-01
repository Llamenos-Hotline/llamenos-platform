import CryptoKit
import Foundation
import XCTest
@testable import Llamenos

// MARK: - LiveEventsStubURLProtocol

/// Serves canned responses keyed by request path, recording every request. Registered per
/// session (protocolClasses), never globally.
private final class LiveEventsStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var responses: [String: String] = [:]
    private static var requested: [String] = []
    private static var holding: String?
    private static var held: [LiveEventsStubURLProtocol] = []

    static func reset(_ responses: [String: String]) {
        lock.withLock { self.responses = responses; requested = []; holding = nil; held = [] }
    }

    /// Answer nothing for `path` until `release()`.
    static func hold(_ path: String) {
        lock.withLock { holding = path }
    }

    static var isHolding: Bool { lock.withLock { !held.isEmpty } }

    static func release() {
        let waiting = lock.withLock { () -> [LiveEventsStubURLProtocol] in
            defer { holding = nil; held = [] }
            return held
        }
        waiting.forEach { $0.answer() }
    }

    static func set(_ path: String, _ body: String) {
        lock.withLock { responses[path] = body }
    }

    static func count(_ request: String) -> Int {
        lock.withLock { requested.filter { $0 == request }.count }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        let isHeld = Self.lock.withLock { () -> Bool in
            Self.requested.append("\(method) \(path)")
            if Self.holding == path { Self.held.append(self) }
            return Self.holding == path
        }
        if !isHeld { answer() }
    }

    private func answer() {
        let body = Self.lock.withLock { Self.responses[request.url?.path ?? ""] }
        let response = HTTPURLResponse(
            url: request.url!, statusCode: body == nil ? 404 : 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((body ?? #"{"error":"Not Found"}"#).utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

// MARK: - SealedRelay

/// A hub's event key for one UTC day, and frames sealed under it as the server seals them
/// (`packages/crypto/src/events.rs`). Opened by the real Rust keyring.
private struct SealedRelay {
    let hubId: String
    let epoch: Int
    let key = SymmetricKey(size: .bits256)

    var keyHex: String { key.withUnsafeBytes { Data($0) }.map { String(format: "%02x", $0) }.joined() }

    var serverKey: ServerEventKey { ServerEventKey(hubId: hubId, epoch: UInt64(epoch), keyHex: keyHex) }

    var keyJSON: String { #"{"hubId":"\#(hubId)","epoch":\#(epoch),"keyHex":"\#(keyHex)"}"# }

    /// The wire frame carrying `content`, sealed for `kind`.
    func frame(_ content: String, kind: Int = 1000) throws -> String {
        var aad = Data()
        func lengthPrefixed(_ text: String) {
            let bytes = Data(text.utf8)
            withUnsafeBytes(of: UInt16(bytes.count).bigEndian) { aad.append(contentsOf: $0) }
            aad.append(bytes)
        }
        lengthPrefixed(CryptoLabels.LABEL_HUB_EVENT_EPOCH)
        lengthPrefixed(hubId)
        withUnsafeBytes(of: UInt32(kind).bigEndian) { aad.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt64(epoch).bigEndian) { aad.append(contentsOf: $0) }

        var padded = Data()
        withUnsafeBytes(of: UInt32(content.utf8.count).littleEndian) { padded.append(contentsOf: $0) }
        padded.append(Data(content.utf8))
        padded.append(Data(count: 512 - padded.count))

        let sealed = try XCTUnwrap(AES.GCM.seal(padded, using: key, authenticating: aad).combined)
        let payload = sealed.map { String(format: "%02x", $0) }.joined()
        return #"{"type":"event","v":1,"hubId":"\#(hubId)","kind":\#(kind),"epoch":\#(epoch),"payload":"\#(payload)","ts":0,"sig":""}"#
    }
}

private let ring = #"{"type":"call:ring","callId":"CA-1"}"#

/// The events a relay client delivered, collected as a consumer of its stream.
@MainActor
private final class Delivered {
    private(set) var events: [AttributedHubEvent] = []
    private var task: Task<Void, Never>?

    /// Returns once subscribed: an event with no subscriber is dropped.
    static func collect(from ws: WebSocketService) async -> Delivered {
        let delivered = Delivered()
        let before = ws.attributedListenerCountForTesting
        delivered.task = Task { [weak delivered] in
            for await event in ws.attributedEvents {
                delivered?.events.append(event)
            }
        }
        let subscribed = await waitForCondition { ws.attributedListenerCountForTesting > before }
        XCTAssertTrue(subscribed)
        return delivered
    }

    func stop() { task?.cancel() }
}

// MARK: - LiveHubEventsTests

/// Events keep arriving on a session left open: past UTC midnight, when the event keys
/// change (#4298), and from a hub gained while the app is open (#4299).
@MainActor
final class LiveHubEventsTests: XCTestCase {

    private let hubA = UUID().uuidString.lowercased()
    private let hubB = UUID().uuidString.lowercased()

    override func tearDown() {
        mobileClearServerEventKeys()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    /// An unlocked app whose API is the stub.
    private func unlockedApp() throws -> AppState {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LiveEventsStubURLProtocol.self]
        let state = AppState(hubContext: HubContext(), sessionConfiguration: config)
        _ = try state.cryptoService.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        try state.apiService.configure(hubURLString: "https://live-events.test")
        return state
    }

    private func authMe(_ keys: [SealedRelay], permissions: [String] = []) -> String {
        let granted = permissions.map { "\"\($0)\"" }.joined(separator: ",")
        return #"{"pubkey":"ab","roles":[],"permissions":[\#(granted)],"serverEventKeys":[\#(keys.map(\.keyJSON).joined(separator: ","))]}"#
    }

    private func hubList(_ ids: [String]) -> String {
        let hubs = ids.map { id in
            #"{"createdAt":"2026-01-01T00:00:00Z","createdBy":"pub001","description":null,"id":"\#(id)","name":"Hub","phoneNumber":null,"slug":"hub","status":"active","timezone":"UTC","updatedAt":"2026-01-01T00:00:00Z"}"#
        }.joined(separator: ",")
        return #"{"hubs":[\#(hubs)]}"#
    }

    private func pendingList(_ ids: [String]) -> String {
        let pending = ids.map { id in
            #"{"anchor":{"hash":"\#(String(repeating: "2", count: 64))","hub":"\#(id)","seq":1},"bundles":["role-volunteer"],"createdAt":"2026-01-01T00:00:00Z","hubId":"\#(id)","hubName":"Hub"}"#
        }.joined(separator: ",")
        return #"{"pending":[\#(pending)]}"#
    }

    private func subscribedHubs(_ messages: [String]) -> Set<String> {
        Set(messages.compactMap { text in
            let message = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
            return message?["type"] as? String == "subscribe" ? message?["hubId"] as? String : nil
        })
    }

    // MARK: - The day changes (#4298)

    func testRingsUnderTheNextDaysKeyArriveAfterOneKeyRefetch() async throws {
        let state = try unlockedApp()
        let today = SealedRelay(hubId: hubA, epoch: 20_000)
        let tomorrow = SealedRelay(hubId: hubA, epoch: 20_001)
        try state.cryptoService.setServerEventKeys([today.serverKey])
        LiveEventsStubURLProtocol.reset(["/api/auth/me": authMe([tomorrow, today])])

        let ws = state.webSocketService
        ws.receiveServerMessageForTesting(#"{"type":"authenticated","hubs":["\#(hubA)"]}"#)
        let delivered = await Delivered.collect(from: ws)
        defer { delivered.stop() }

        ws.receiveServerMessageForTesting(try tomorrow.frame(ring))
        ws.receiveServerMessageForTesting(try tomorrow.frame(#"{"type":"presence:summary"}"#, kind: 20000))

        let arrived = await waitForCondition { delivered.events.count == 2 }
        XCTAssertTrue(arrived, "Delivered: \(delivered.events.map(\.event))")
        XCTAssertEqual(delivered.events.map(\.event), [.callRing, .presenceSummary])
        XCTAssertEqual(delivered.events.first?.hubId, hubA)
        XCTAssertEqual(LiveEventsStubURLProtocol.count("GET /api/auth/me"), 1, "A burst asks for the keys once")
    }

    func testAKeyAnswerThatLandsAfterALockStoresNothing() async throws {
        let state = try unlockedApp()
        let tomorrow = SealedRelay(hubId: hubA, epoch: 20_001)
        LiveEventsStubURLProtocol.reset(["/api/auth/me": authMe([tomorrow])])
        LiveEventsStubURLProtocol.hold("/api/auth/me")
        let refresh = try XCTUnwrap(state.webSocketService.refreshEventKeys)

        let stored = Task { await refresh() }
        let asked = await waitForCondition { LiveEventsStubURLProtocol.isHolding }
        XCTAssertTrue(asked)
        state.lockApp()
        LiveEventsStubURLProtocol.release()

        let didStore = await stored.value
        XCTAssertFalse(didStore)
        XCTAssertFalse(state.cryptoService.isUnlocked)
    }

    func testAFrameThatFailsUnderAHeldKeyAsksForNothing() async throws {
        let crypto = CryptoService()
        let held = SealedRelay(hubId: hubA, epoch: 20_000)
        // Sealed under another key for the same hub and day: a key is held, and does not open it.
        let forged = SealedRelay(hubId: hubA, epoch: 20_000)
        try crypto.setServerEventKeys([held.serverKey])

        let ws = WebSocketService(cryptoService: crypto)
        var requests = 0
        ws.refreshEventKeys = { requests += 1; return false }
        let delivered = await Delivered.collect(from: ws)
        defer { delivered.stop() }

        ws.receiveServerMessageForTesting(try forged.frame(ring))
        ws.receiveServerMessageForTesting(try held.frame(ring))

        let arrived = await waitForCondition { delivered.events.count == 1 }
        XCTAssertTrue(arrived)
        // Give a request, had one been started, the turns it needs to run.
        for _ in 0..<1_000 { await Task.yield() }
        XCTAssertEqual(requests, 0)
    }

    func testKeyRequestsAreSpacedByTheInterval() async throws {
        let crypto = CryptoService()
        try crypto.setServerEventKeys([SealedRelay(hubId: hubA, epoch: 20_000).serverKey])
        let interval = Duration.milliseconds(300)
        let ws = WebSocketService(cryptoService: crypto, eventKeyRefreshInterval: interval)
        var asked: [ContinuousClock.Instant] = []
        let next = SealedRelay(hubId: hubA, epoch: 20_001)
        // The first answer lacks the day's key; the second has it.
        ws.refreshEventKeys = {
            asked.append(.now)
            if asked.count == 2 { try? crypto.setServerEventKeys([next.serverKey]) }
            return true
        }
        let delivered = await Delivered.collect(from: ws)
        defer { delivered.stop() }

        ws.receiveServerMessageForTesting(try next.frame(ring))
        let first = await waitForCondition { asked.count == 1 }
        XCTAssertTrue(first)
        ws.receiveServerMessageForTesting(try next.frame(ring))

        let arrived = await waitForCondition { delivered.events.count == 1 }
        XCTAssertTrue(arrived, "The frame kept through the interval opens after the second request")
        XCTAssertEqual(asked.count, 2)
        XCTAssertGreaterThanOrEqual(asked[1] - asked[0], interval)
    }

    // MARK: - A hub gained while the app is open (#4299)

    func testAPendingMemberApprovedWithTheAppOpenIsRung() async throws {
        let state = try unlockedApp()
        let joined = SealedRelay(hubId: hubB, epoch: 20_000)
        LiveEventsStubURLProtocol.reset([
            "/api/hubs/pending": pendingList([hubB]),
            "/api/hubs": hubList([]),
            "/api/auth/me": authMe([]),
        ])

        let ws = state.webSocketService
        var sent: [String] = []
        ws.outboundMessageObserver = { sent.append($0) }
        ws.subscribeToMemberHubs(kinds: AppState.relayEventKinds)
        // A pending member is a member of no hub yet.
        ws.receiveServerMessageForTesting(#"{"type":"authenticated","hubs":[]}"#)
        let delivered = await Delivered.collect(from: ws)
        defer { delivered.stop() }

        await state.refreshPendingAccess()
        XCTAssertEqual(state.hubMembershipService.pendingHubs.map(\.hubID), [hubB])
        XCTAssertEqual(LiveEventsStubURLProtocol.count("GET /api/hubs"), 0, "Still waiting: nothing to reload")

        // An admin's device confirms them.
        LiveEventsStubURLProtocol.set("/api/hubs/pending", pendingList([]))
        LiveEventsStubURLProtocol.set("/api/hubs", hubList([hubB]))
        LiveEventsStubURLProtocol.set("/api/auth/me", authMe([joined], permissions: ["calls:answer"]))
        await state.refreshPendingAccess()
        XCTAssertTrue(state.hubMembershipService.pendingHubs.isEmpty)

        let subscribed = await waitForCondition { self.subscribedHubs(sent).contains(self.hubB) }
        XCTAssertTrue(subscribed, "The open socket subscribes the new hub. Sent: \(sent)")
        let reloaded = await waitForCondition { state.hasPermission("calls:answer") }
        XCTAssertTrue(reloaded, "Approval reloads permissions")
        XCTAssertEqual(state.hubMembershipService.memberHubs.map(\.id), [hubB])

        let kinds = AppState.relayEventKinds.map(String.init).joined(separator: ",")
        ws.receiveServerMessageForTesting(#"{"type":"subscribed","hubId":"\#(hubB)","kinds":[\#(kinds)]}"#)
        XCTAssertEqual(ws.memberHubIds, [hubB])
        XCTAssertEqual(ws.receivingHubIds, [hubB])
        XCTAssertEqual(ws.connectionState, .connected)

        ws.receiveServerMessageForTesting(try joined.frame(ring))
        let rung = await waitForCondition { !delivered.events.isEmpty }
        XCTAssertTrue(rung)
        XCTAssertEqual(delivered.events.first?.event, .callRing)
        XCTAssertEqual(delivered.events.first?.hubId, hubB)
    }

    func testAHubListedOnTheHubsScreenIsSubscribedWithoutSwitchingToIt() async throws {
        let state = try unlockedApp()
        state.hubContext.setActiveHub(hubA)
        LiveEventsStubURLProtocol.reset([
            "/api/hubs": hubList([hubA, hubB]),
            "/api/auth/me": authMe([]),
        ])

        let ws = state.webSocketService
        var sent: [String] = []
        ws.outboundMessageObserver = { sent.append($0) }
        ws.subscribeToMemberHubs(kinds: AppState.relayEventKinds)
        ws.receiveServerMessageForTesting(#"{"type":"authenticated","hubs":["\#(hubA)"]}"#)
        sent.removeAll()

        let viewModel = HubManagementViewModel(
            apiService: state.apiService,
            hubContext: state.hubContext,
            onHubsListed: { state.hubsListed($0) }
        )
        await viewModel.loadHubs()

        let subscribed = await waitForCondition { self.subscribedHubs(sent).contains(self.hubB) }
        XCTAssertTrue(subscribed, "Sent: \(sent)")
        XCTAssertFalse(subscribedHubs(sent).contains(hubA), "Already subscribed")
        XCTAssertEqual(state.hubContext.activeHubId, hubA)
        XCTAssertEqual(ws.memberHubIds, [hubA], "Counted as received only once the server admits it")
    }

    func testAListedHubTheServerRefusesDoesNotHoldReadiness() {
        let ws = WebSocketService(cryptoService: CryptoService())
        ws.subscribeToMemberHubs(kinds: [1000])
        ws.receiveServerMessageForTesting(#"{"type":"authenticated","hubs":["\#(hubA)"]}"#)
        ws.receiveServerMessageForTesting(#"{"type":"subscribed","hubId":"\#(hubA)","kinds":[1000]}"#)

        // An instance administrator's hub list names hubs they are no member of.
        ws.syncMemberHubs([hubA, hubB])
        ws.receiveServerMessageForTesting(#"{"type":"error","code":"not_member","message":"Not a member"}"#)

        XCTAssertEqual(ws.memberHubIds, [hubA])
        XCTAssertEqual(ws.connectionState, .connected)
    }

    // MARK: - New hub form (#2035)

    func testTheSlugFollowsTheNameUntilTheAdminWritesOne() {
        var draft = HubSlugDraft()
        for end in 1..."Harbor Watch".count {
            draft.name = String("Harbor Watch".prefix(end))
            // The field writes its value back as the name changes.
            draft.writeSlug(draft.slug)
        }
        XCTAssertEqual(draft.slug, "harbor-watch")

        draft.writeSlug("harbor")
        draft.name = "Harbor Watch North"
        XCTAssertEqual(draft.slug, "harbor")
    }
}
