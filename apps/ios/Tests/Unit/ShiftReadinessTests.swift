import Foundation
import XCTest
@testable import Llamenos

// MARK: - ShiftStubURLProtocol

/// Serves canned `(status, body)` pairs keyed by `METHOD path`, and records every request.
/// Private to this file so it never shares static state with other suites' stubs.
private final class ShiftStubURLProtocol: URLProtocol {
    static var responses: [String: (Int, String)] = [:]
    static var requested: [String] = []
    static var bodies: [String: String] = [:]
    /// Runs while a request is on its way, before it is answered.
    static var beforeAnswer: (() -> Void)?
    /// The key whose next request is left unanswered until `release`, and that request.
    private static var holding: String?
    private static var held: ShiftStubURLProtocol?
    private static let lock = NSLock()

    static func hold(_ key: String) { lock.withLock { holding = key } }
    static var isHolding: Bool { lock.withLock { held != nil } }

    static func release(_ response: (Int, String)) {
        let request = lock.withLock { () -> ShiftStubURLProtocol? in
            defer { held = nil }
            return held
        }
        request?.answer(response)
    }

    static func reset(_ responses: [String: (Int, String)]) {
        lock.lock(); defer { lock.unlock() }
        holding = nil
        held = nil
        self.responses = responses
        requested = []
        bodies = [:]
    }

    static func set(_ key: String, _ response: (Int, String)) {
        lock.lock(); defer { lock.unlock() }
        responses[key] = response
    }

    static func body(_ key: String) -> String? {
        lock.lock(); defer { lock.unlock() }
        return bodies[key]
    }

    /// URLSession hands a protocol the body as a stream.
    private static func read(_ stream: InputStream?) -> String? {
        guard let stream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return String(data: data, encoding: .utf8)
    }

    static func requests() -> [String] {
        lock.lock(); defer { lock.unlock() }
        return requested
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let key = "\(request.httpMethod ?? "GET") \(request.url?.path ?? "")"
        Self.lock.lock()
        Self.requested.append(key)
        Self.bodies[key] = request.httpBody.map { String(decoding: $0, as: UTF8.self) } ?? Self.read(request.httpBodyStream)
        let canned = Self.responses[key]
        let hold = Self.holding == key
        if hold {
            Self.holding = nil
            Self.held = self
        }
        Self.lock.unlock()
        if hold { return }

        Self.beforeAnswer?()
        answer(canned ?? (404, #"{"error":"Not Found"}"#))
    }

    private func answer(_ canned: (Int, String)) {
        let (status, body) = canned
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

// MARK: - ShiftReadinessTests

/// #2204: iOS showed a shift state the server does not hold, in both directions —
/// "On Shift" for a volunteer who was only scheduled (and therefore not rung), and
/// "Off Shift" after a relaunch for one who was still clocked in (and still rung).
///
/// The stub bodies are the shape `GET /shifts/my-status` returns
/// (`myStatusResponseSchema`: `onShift` = scheduled now, `clockedIn`, `clockedInAt`).
@MainActor
final class ShiftReadinessTests: XCTestCase {

    private let clockedInAt = "2026-10-20T09:30:00.000Z"

    override func tearDown() {
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    // MARK: - Fixtures

    private func status(onShift: Bool, clockedIn: Bool) -> String {
        let at = clockedIn ? "\"\(clockedInAt)\"" : "null"
        return #"{"onShift":\#(onShift),"clockedIn":\#(clockedIn),"clockedInAt":\#(at),"currentShift":null,"nextShift":null}"#
    }

    private func me(onBreak: Bool) -> String {
        #"{"pubkey":"abababababababababababababababababababababababababababababababab","roles":[],"onBreak":\#(onBreak)}"#
    }

    private func makeService(
        _ responses: [String: (Int, String)]
    ) throws -> (ShiftClockService, APIService) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ShiftStubURLProtocol.self]
        let api = APIService(cryptoService: CryptoService(), hubContext: HubContext(), sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub.example.org")
        ShiftStubURLProtocol.reset(responses)
        return (ShiftClockService(apiService: api, linphoneService: MockLinphoneService()), api)
    }

    private func myStatus(_ hubId: String) -> String { "GET /api/hubs/\(hubId)/shifts/my-status" }

    // MARK: - An answer for a removed identity

    /// #4295: the next identity may use the same hub, and would be shown as on shift in it.
    func testAnAnswerForARemovedIdentityIsDropped() async throws {
        let (service, api) = try makeService([myStatus("hub-A"): (200, status(onShift: true, clockedIn: true))])
        ShiftStubURLProtocol.beforeAnswer = {
            api.configure(baseURL: nil)
            api.configure(baseURL: URL(string: "https://hub.example.org"))
        }
        defer { ShiftStubURLProtocol.beforeAnswer = nil }

        await service.refresh(hubIds: ["hub-A"])

        XCTAssertNil(service.readiness(for: "hub-A"))
    }

    func testAResetDuringARefreshDropsWhatItWasAbout() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: true)),
        ])
        ShiftStubURLProtocol.beforeAnswer = {
            DispatchQueue.main.sync { MainActor.assumeIsolated { service.reset() } }
        }
        defer { ShiftStubURLProtocol.beforeAnswer = nil }

        await service.refresh(hubIds: ["hub-A"])

        XCTAssertNil(service.readiness(for: "hub-A"))
        XCTAssertNil(service.onBreak)
        XCTAssertTrue(service.clockedInHubIds.isEmpty)
    }

    // MARK: - The readiness matrix (mirrors src/client/lib/call-readiness.ts)

    func testReadinessCombinesScheduleClockAndBreakTheWayTheRingSetDoes() {
        func readiness(onShift: Bool, clockedIn: Bool, onBreak: Bool = false) -> ShiftReadiness {
            ShiftReadiness(
                status: MyStatusResponse(clockedIn: clockedIn, clockedInAt: nil, currentShift: nil, nextShift: nil, onShift: onShift),
                onBreak: onBreak
            )
        }
        XCTAssertEqual(readiness(onShift: true, clockedIn: true), .ready)
        XCTAssertEqual(readiness(onShift: true, clockedIn: false), .notClockedIn, "scheduled only is not rung")
        XCTAssertEqual(readiness(onShift: false, clockedIn: true), .unscheduled, "clocked in only is not rung")
        XCTAssertEqual(readiness(onShift: false, clockedIn: false), .offShift)
        for onShift in [true, false] {
            for clockedIn in [true, false] {
                XCTAssertEqual(readiness(onShift: onShift, clockedIn: clockedIn, onBreak: true), .onBreak, "a break beats everything")
            }
        }
    }

    func testBestOfPrefersTheStateClosestToBeingRung() {
        XCTAssertEqual(ShiftReadiness.best(of: [.offShift, .notClockedIn, .ready]), .ready)
        XCTAssertEqual(ShiftReadiness.best(of: [.offShift, .unscheduled]), .unscheduled)
        XCTAssertNil(ShiftReadiness.best(of: []))
    }

    // MARK: - Scheduled-only is not "On Shift"

    func testAScheduledButNotClockedInVolunteerIsNotARingTarget() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: false)),
            "GET /api/auth/me": (200, me(onBreak: false)),
        ])
        await service.refresh(hubIds: ["hub-A"])

        XCTAssertEqual(service.readiness(for: "hub-A"), .notClockedIn)
        XCTAssertEqual(service.readiness(for: "hub-A")?.isRingTarget, false,
                       "the server's ring set is scheduled ∩ clocked in; scheduled alone rings nobody")
        XCTAssertFalse(service.isClockedIn(to: "hub-A"), "the screen must still offer Clock In")
    }

    // MARK: - Survives a restart

    func testAFreshServiceReadsAnExistingClockInFromTheServer() async throws {
        // A relaunch constructs a new service. The old in-memory dictionary came back empty and
        // the Shifts screen said "Off Shift / Clock In" for a volunteer the server still rang.
        let responses = [
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: false)),
        ]
        let (relaunched, _) = try makeService(responses)
        XCTAssertNil(relaunched.readiness(for: "hub-A"), "nothing is known before the server answers")

        await relaunched.refresh(hubIds: ["hub-A"])

        XCTAssertTrue(relaunched.isClockedIn(to: "hub-A"))
        XCTAssertEqual(relaunched.readiness(for: "hub-A"), .ready)
        XCTAssertEqual(relaunched.clockedInAt(for: "hub-A"), DateFormatting.parseISO(clockedInAt))
    }

    // MARK: - Break

    func testABreakMeansNotRungWhateverTheShiftSays() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: true)),
        ])
        await service.refresh(hubIds: ["hub-A"])
        XCTAssertEqual(service.readiness(for: "hub-A"), .onBreak)
        XCTAssertEqual(service.readiness(for: "hub-A")?.isRingTarget, false)
    }

    // MARK: - Per hub

    func testReadinessIsPerMemberHubAndRingsComeFromAnyOfThem() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: false)),
            myStatus("hub-B"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: false)),
        ])
        await service.refresh(hubIds: ["hub-A", "hub-B"])

        XCTAssertEqual(service.readiness(for: "hub-A"), .notClockedIn)
        XCTAssertEqual(service.readiness(for: "hub-B"), .ready)
        XCTAssertEqual(service.readiness(across: ["hub-A", "hub-B"]), .ready,
                       "being rung on hub B is being rung, whichever hub is browsed")
        XCTAssertEqual(service.readySince(across: ["hub-A", "hub-B"]), DateFormatting.parseISO(clockedInAt))
        XCTAssertNil(service.readySince(across: ["hub-A"]), "no timer for a hub that is not ringing")
    }

    // MARK: - Unknown is not stale

    func testAHubThatStopsAnsweringLosesItsStateInsteadOfKeepingTheLastOne() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: false)),
        ])
        await service.refresh(hubIds: ["hub-A"])
        XCTAssertEqual(service.readiness(for: "hub-A"), .ready)

        ShiftStubURLProtocol.set(myStatus("hub-A"), (500, #"{"error":"boom"}"#))
        let failure = await service.refresh(hubIds: ["hub-A"])

        XCTAssertNotNil(failure, "the failure is reported to the caller")
        XCTAssertNil(service.readiness(for: "hub-A"), "an unanswered hub must not keep claiming the last answer")
    }

    // MARK: - Clock in / out read back the server

    func testClockInShowsWhatTheServerNowHolds() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: false, clockedIn: false)),
            "GET /api/auth/me": (200, me(onBreak: false)),
            "POST /api/hubs/hub-A/shifts/clock-in": (200, #"{"ok":true}"#),
        ])
        await service.refresh(hubIds: ["hub-A"])
        XCTAssertFalse(service.isClockedIn(to: "hub-A"))

        ShiftStubURLProtocol.set(myStatus("hub-A"), (200, status(onShift: false, clockedIn: true)))
        try await service.clockIn(hubId: "hub-A")

        XCTAssertTrue(service.isClockedIn(to: "hub-A"))
        XCTAssertEqual(service.readiness(for: "hub-A"), .unscheduled,
                       "clocked in with no covering shift: the server will not ring this volunteer")
    }

    func testClockOutWhenTheServerHoldsNoShiftIsSuccess() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: false, clockedIn: false)),
            "GET /api/auth/me": (200, me(onBreak: false)),
            "POST /api/hubs/hub-A/shifts/clock-out": (404, #"{"error":"No active shift"}"#),
        ])
        try await service.clockOut(hubId: "hub-A")
        XCTAssertFalse(service.isClockedIn(to: "hub-A"))
        XCTAssertEqual(service.readiness(for: "hub-A"), .offShift)
    }

    func testResetForgetsTheStateOfTheUserWhoLeft() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: true)),
        ])
        await service.refresh(hubIds: ["hub-A"])
        service.reset()
        XCTAssertNil(service.readiness(for: "hub-A"))
        XCTAssertNil(service.onBreak)
        XCTAssertEqual(service.clockedInHubIds, [], "the next user's device beats nothing of this one's")
    }

    // MARK: - Heartbeat (#2885)

    private func heartbeat(_ hubId: String) -> String { "POST /api/hubs/\(hubId)/shifts/heartbeat" }

    private var heartbeats: [String] { ShiftStubURLProtocol.requests().filter { $0.hasSuffix("/shifts/heartbeat") } }

    private let ok = #"{"ok":true}"#

    func testTheIntervalIsTheOneTheServersStaleWindowIsBuiltOn() throws {
        let contract = URL(fileURLWithPath: #filePath)
            .appendingPathComponent("../../../../../packages/shared/active-shift-liveness.ts")
            .standardized
        let source = try String(contentsOf: contract, encoding: .utf8)
        XCTAssertTrue(source.contains("ACTIVE_SHIFT_HEARTBEAT_INTERVAL_MS = 30_000"))
        XCTAssertEqual(ShiftClockService.heartbeatInterval, .seconds(30))
    }

    func testEveryClockedInHubIsBeatenNotOnlyTheBrowsedOne() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            myStatus("hub-B"): (200, status(onShift: false, clockedIn: true)),
            myStatus("hub-C"): (200, status(onShift: true, clockedIn: false)),
            heartbeat("hub-A"): (200, ok),
            heartbeat("hub-B"): (200, ok),
        ])
        await service.refresh(hubIds: ["hub-A", "hub-B", "hub-C"])

        await service.sendHeartbeats()

        XCTAssertEqual(heartbeats.sorted(), [heartbeat("hub-A"), heartbeat("hub-B")])
    }

    func testARefusedHeartbeatEndsThatClockInAndIsNotRetried() async throws {
        for code in [404, 403] {
            let calls = MockLinphoneService()
            let (_, api) = try makeService([
                myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
                myStatus("hub-B"): (200, status(onShift: true, clockedIn: true)),
                heartbeat("hub-A"): (code, #"{"error":"no"}"#),
                heartbeat("hub-B"): (200, ok),
            ])
            let service = ShiftClockService(apiService: api, linphoneService: calls)
            await service.refresh(hubIds: ["hub-A", "hub-B"])

            await service.sendHeartbeats()
            await service.sendHeartbeats()

            XCTAssertEqual(calls.unregisteredHubIds, ["hub-A"], "\(code)")
            XCTAssertEqual(service.clockedInHubIds, ["hub-B"], "\(code)")
            XCTAssertEqual(heartbeats.filter { $0 == heartbeat("hub-A") }.count, 1, "\(code) is final")
        }
    }

    /// #4355 review: a 403 takes the permission to beat, not the server's row, so the status read
    /// after it still says clocked in, or fails.
    func testARefusedHeartbeatNeverLeavesTheScreenShowingAnActiveShift() async throws {
        for after in [(200, status(onShift: true, clockedIn: true)), (500, #"{"error":"boom"}"#)] {
            let (service, _) = try makeService([
                myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
                heartbeat("hub-A"): (403, #"{"error":"no"}"#),
            ])
            await service.refresh(hubIds: ["hub-A"])
            XCTAssertTrue(service.isClockedIn(to: "hub-A"))
            ShiftStubURLProtocol.set(myStatus("hub-A"), after)

            await service.sendHeartbeats()

            XCTAssertFalse(service.isClockedIn(to: "hub-A"), "\(after.0)")
            XCTAssertNil(service.clockedInAt(for: "hub-A"), "\(after.0)")
            XCTAssertNotEqual(service.readiness(for: "hub-A"), .ready, "\(after.0)")

            await service.refresh(hubIds: ["hub-A"])
            XCTAssertFalse(service.isClockedIn(to: "hub-A"), "a later read does not bring it back")
        }
    }

    /// The screen asked before the refusal, and its answer lands after it.
    func testAnAnswerToAReadOlderThanTheRefusalIsDropped() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            heartbeat("hub-A"): (404, #"{"error":"no"}"#),
        ])
        await service.refresh(hubIds: ["hub-A"])
        ShiftStubURLProtocol.hold(myStatus("hub-A"))
        let older = Task { await service.refresh(hubIds: ["hub-A"]) }
        let asked = await waitForCondition { ShiftStubURLProtocol.isHolding }
        XCTAssertTrue(asked, "the older read was never sent")
        ShiftStubURLProtocol.set(myStatus("hub-A"), (200, status(onShift: true, clockedIn: false)))

        await service.sendHeartbeats()
        ShiftStubURLProtocol.release((200, status(onShift: true, clockedIn: true)))
        _ = await older.value

        XCTAssertFalse(service.isClockedIn(to: "hub-A"))
        XCTAssertEqual(service.clockedInHubIds, [])
    }

    func testAHeartbeatThatGetsNoVerdictIsSentAgain() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            heartbeat("hub-A"): (500, #"{"error":"boom"}"#),
        ])
        await service.refresh(hubIds: ["hub-A"])

        await service.sendHeartbeats()
        await service.sendHeartbeats()

        XCTAssertEqual(heartbeats, [heartbeat("hub-A"), heartbeat("hub-A")])
        XCTAssertEqual(service.clockedInHubIds, ["hub-A"])
    }

    func testClockingInStartsTheHeartbeatAndClockingOutEndsIt() async throws {
        let calls = MockLinphoneService()
        let (_, api) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            "POST /api/hubs/hub-A/shifts/clock-in": (200, ok),
            "POST /api/hubs/hub-A/shifts/clock-out": (200, ok),
            heartbeat("hub-A"): (200, ok),
        ])
        let service = ShiftClockService(apiService: api, linphoneService: calls)

        try await service.clockIn(hubId: "hub-A")
        await service.sendHeartbeats()
        ShiftStubURLProtocol.set(myStatus("hub-A"), (200, status(onShift: true, clockedIn: false)))
        try await service.clockOut(hubId: "hub-A")
        await service.sendHeartbeats()

        XCTAssertEqual(heartbeats, [heartbeat("hub-A")])
        XCTAssertEqual(calls.unregisteredHubIds, ["hub-A"])
    }

    func testAnUnansweredStatusReadDoesNotStopTheHeartbeat() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            heartbeat("hub-A"): (200, ok),
        ])
        await service.refresh(hubIds: ["hub-A"])
        ShiftStubURLProtocol.set(myStatus("hub-A"), (500, #"{"error":"boom"}"#))
        await service.refresh(hubIds: ["hub-A"])

        await service.sendHeartbeats()

        XCTAssertEqual(heartbeats, [heartbeat("hub-A")])
    }

    /// A relaunch mid-shift: nothing is known until the member hubs are asked, and the beat
    /// follows at once rather than an interval later.
    func testHoldingClockInsReadsEveryMemberHubAndBeatsAtOnceWithoutChoosingAHub() async throws {
        let hubs = ["hub-A", "hub-B"].map {
            #"{"id":"\#($0)","name":"n","slug":"s","status":"active","timezone":"UTC","createdAt":"2026-01-01T00:00:00.000Z","createdBy":"aa","updatedAt":"2026-01-01T00:00:00.000Z"}"#
        }.joined(separator: ",")
        let hubContext = HubContext()
        hubContext.clearActiveHub()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ShiftStubURLProtocol.self]
        let api = APIService(cryptoService: CryptoService(), hubContext: hubContext, sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub.example.org")
        ShiftStubURLProtocol.reset([
            "GET /api/hubs": (200, #"{"hubs":[\#(hubs)]}"#),
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: false)),
            myStatus("hub-B"): (200, status(onShift: true, clockedIn: true)),
            heartbeat("hub-B"): (200, ok),
        ])
        // An interval no test waits for: the first beat cannot be a timer firing.
        let service = ShiftClockService(apiService: api, linphoneService: MockLinphoneService(), heartbeatInterval: .seconds(3600))

        let beaten = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in !ShiftStubURLProtocol.requests().filter { $0.hasSuffix("/heartbeat") }.isEmpty },
            object: nil
        )
        let loop = Task { await service.holdClockIns() }
        await fulfillment(of: [beaten], timeout: 10)
        loop.cancel()
        await loop.value

        XCTAssertEqual(heartbeats, [heartbeat("hub-B")])
        XCTAssertNil(hubContext.activeHubId, "a background read never chooses the active hub")
    }

    // MARK: - Taking a break (#4304)

    func testStartingAndEndingABreakShowsTheServersAnswer() async throws {
        let (service, _) = try makeService([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: false)),
            "PATCH /api/auth/me/availability": (200, ok),
        ])
        await service.refresh(hubIds: ["hub-A"])

        ShiftStubURLProtocol.set("GET /api/auth/me", (200, me(onBreak: true)))
        try await service.setOnBreak(true)
        XCTAssertEqual(ShiftStubURLProtocol.body("PATCH /api/auth/me/availability"), #"{"onBreak":true}"#)
        XCTAssertEqual(service.readiness(for: "hub-A"), .onBreak)

        ShiftStubURLProtocol.set("GET /api/auth/me", (200, me(onBreak: false)))
        try await service.setOnBreak(false)
        XCTAssertEqual(service.readiness(for: "hub-A"), .ready)
    }

    func testARefusedBreakChangesNothing() async throws {
        let (service, _) = try makeService([
            "GET /api/auth/me": (200, me(onBreak: false)),
            "PATCH /api/auth/me/availability": (500, #"{"error":"boom"}"#),
        ])
        await service.refresh(hubIds: [])

        do {
            try await service.setOnBreak(true)
            XCTFail("a refused break must be reported")
        } catch {}
        XCTAssertEqual(service.onBreak, false)
    }

    // MARK: - Join and leave requests (#4305)

    func testAVolunteerOnAShiftAsksToLeaveItAndOneWhoIsNotAsksToJoin() async throws {
        let crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        defer { _ = crypto.lock() }
        let me = try XCTUnwrap(crypto.signingPubkeyHex)

        let hubContext = HubContext()
        hubContext.setActiveHub("hub-A")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ShiftStubURLProtocol.self]
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub.example.org")
        let requests = "POST /api/hubs/hub-A/shifts/requests"
        ShiftStubURLProtocol.reset([
            requests: (200, #"{"id":"r1","hubId":"hub-A","shiftId":"s1","userPubkey":"\#(me)","type":"leave","status":"pending","createdAt":"2026-01-01T00:00:00.000Z","reviewedBy":null,"reviewedAt":null}"#),
        ])
        let vm = ShiftsViewModel(
            apiService: api,
            cryptoService: crypto,
            hubContext: hubContext,
            shiftClockService: ShiftClockService(apiService: api, linphoneService: MockLinphoneService())
        )
        func shift(_ userPubkeys: [String]) -> Shift {
            Shift(
                createdAt: "2026-01-01T00:00:00.000Z", createdBy: nil, days: [1], encryptedName: "Days",
                endTime: "17:00", id: "s1", ringGroupID: nil, startTime: "09:00", userPubkeys: userPubkeys
            )
        }

        XCTAssertEqual(vm.requestType(for: shift(["someone-else"])), .join)
        XCTAssertEqual(vm.requestType(for: shift([me])), .leave)

        await vm.submitRequest(for: shift([me]))

        XCTAssertNil(vm.errorMessage)
        let sent = try XCTUnwrap(ShiftStubURLProtocol.body(requests))
        XCTAssertTrue(sent.contains(#""type":"leave""#), sent)
        XCTAssertTrue(vm.isRequestPending(for: shift([me])))
        XCTAssertFalse(
            vm.isRequestPending(for: shift([])),
            "once approved and off the shift, asking to join again is offered"
        )
    }

    // MARK: - Dashboard

    func testTheDashboardReadsTheSameStateAcrossEveryMemberHub() async throws {
        let ctx = HubContext()
        ctx.setActiveHub("hub-A")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ShiftStubURLProtocol.self]
        let api = APIService(cryptoService: CryptoService(), hubContext: ctx, sessionConfiguration: config)
        try api.configure(hubURLString: "https://hub.example.org")
        ShiftStubURLProtocol.reset([
            myStatus("hub-A"): (200, status(onShift: true, clockedIn: false)),
            myStatus("hub-B"): (200, status(onShift: true, clockedIn: true)),
            "GET /api/auth/me": (200, me(onBreak: false)),
            "GET /api/hubs/hub-A/calls/active": (200, #"{"calls":[]}"#),
            "GET /api/hubs/hub-B/calls/active": (200, #"{"calls":[]}"#),
            "GET /api/hubs/hub-A/notes": (200, #"{"notes":[],"total":0,"page":1,"limit":3}"#),
        ])
        let ws = WebSocketService(cryptoService: CryptoService())
        ws.receiveServerMessageForTesting(#"{"type":"authenticated","hubs":["hub-A","hub-B","global"]}"#)
        let service = ShiftClockService(apiService: api, linphoneService: MockLinphoneService())
        let vm = DashboardViewModel(
            apiService: api,
            cryptoService: CryptoService(),
            webSocketService: ws,
            hubContext: ctx,
            shiftClockService: service
        )
        XCTAssertNil(vm.readiness, "unknown until the server answers — not defaulted to a shift state")

        await vm.loadDashboard()

        XCTAssertEqual(vm.readiness, .ready, "hub B rings this volunteer even though hub A is the one browsed")
        XCTAssertEqual(vm.shiftStartedAt, DateFormatting.parseISO(clockedInAt))
        XCTAssertTrue(ShiftStubURLProtocol.requests().contains(myStatus("hub-B")),
                      "shift state is read from every member hub. Requests: \(ShiftStubURLProtocol.requests())")
        vm.stopEventListener()
    }
}
