import Foundation
import Testing
@testable import Llamenos

// MARK: - MockLinphoneService

/// Test double for LinphoneServiceProtocol that records registration calls without
/// touching any real SIP or Linphone state.
final class MockLinphoneService: LinphoneServiceProtocol {
    private(set) var registeredHubIds: [String] = []
    private(set) var unregisteredHubIds: [String] = []
    /// The hubs that have an account now.
    private(set) var heldHubIds: Set<String> = []
    var shouldThrowOnRegister: Bool = false
    var identitySession = 0

    func registerHubAccount(hubId: String, sipParams: SipTokenResponse) throws {
        if shouldThrowOnRegister {
            throw LinphoneError.accountRegistrationFailed("mock error")
        }
        registeredHubIds.append(hubId)
        heldHubIds.insert(hubId)
    }

    func unregisterHubAccount(hubId: String) {
        unregisteredHubIds.append(hubId)
        heldHubIds.remove(hubId)
    }

    func isRegistered(hubId: String) -> Bool { heldHubIds.contains(hubId) }

    func handleVoipPush(pushRef: String, hubId: String) {
        // Not exercised here
    }
}

// MARK: - ClockStubURLProtocol

/// A server that holds clock-ins for two hubs and issues SIP tokens.
/// Registered per-session (protocolClasses), never globally.
private final class ClockStubURLProtocol: URLProtocol {
    struct Server {
        var clockedIn: Set<String> = []
        var callPreference = "browser"
        var tokenStatus = 200
        var token = Data()
        var holdsToken = false
        var requests: [String] = []
    }

    private static let lock = NSLock()
    private static var server = Server()
    private static var held: ClockStubURLProtocol?
    /// Runs while the SIP token is on its way.
    static var beforeToken: @MainActor () -> Void = {}

    static func reset(_ server: Server) {
        lock.withLock {
            self.server = server
            held = nil
        }
        beforeToken = {}
    }

    static func update(_ change: (inout Server) -> Void) { lock.withLock { change(&server) } }
    static var requests: [String] { lock.withLock { server.requests } }
    static var isHoldingToken: Bool { lock.withLock { held != nil } }

    static func releaseToken() {
        let (request, token) = lock.withLock { () -> (ClockStubURLProtocol?, Data) in
            defer { held = nil }
            return (held, server.token)
        }
        request?.answer(200, token)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        // /api/hubs/{hubId}/shifts/...
        let parts = path.split(separator: "/").map(String.init)
        let hubId = parts.count > 2 ? parts[2] : ""
        let server = Self.lock.withLock { () -> Server in
            Self.server.requests.append("\(request.httpMethod ?? "GET") \(path)")
            if path.hasSuffix("/clock-in") { Self.server.clockedIn.insert(hubId) }
            if path.hasSuffix("/clock-out") { Self.server.clockedIn.remove(hubId) }
            if path == "/api/telephony/sip-token", Self.server.holdsToken { Self.held = self }
            return Self.server
        }

        switch path {
        case "/api/telephony/sip-token":
            if server.holdsToken { return }
            DispatchQueue.main.sync { MainActor.assumeIsolated { Self.beforeToken() } }
            answer(server.tokenStatus, server.tokenStatus == 200 ? server.token : Data(#"{"error":"no"}"#.utf8))
        case "/api/auth/me":
            answer(200, Data(#"{"pubkey":"ab","roles":[],"onBreak":false,"callPreference":"\#(server.callPreference)"}"#.utf8))
        case "/api/hubs":
            let hubs = ["hub-A", "hub-B", "hub-C"].map {
                #"{"id":"\#($0)","name":"n","slug":"s","status":"active","timezone":"UTC","createdAt":"2026-01-01T00:00:00.000Z","createdBy":"aa","updatedAt":"2026-01-01T00:00:00.000Z"}"#
            }.joined(separator: ",")
            answer(200, Data(#"{"hubs":[\#(hubs)]}"#.utf8))
        case _ where path.hasSuffix("/my-status"):
            let clockedIn = server.clockedIn.contains(hubId)
            let at = clockedIn ? #""2026-10-20T09:30:00.000Z""# : "null"
            answer(200, Data(#"{"onShift":true,"clockedIn":\#(clockedIn),"clockedInAt":\#(at),"currentShift":null,"nextShift":null}"#.utf8))
        case _ where path.hasSuffix("/heartbeat"):
            answer(server.clockedIn.contains(hubId) ? 200 : 404, Data(#"{"ok":true}"#.utf8))
        default:
            answer(200, Data(#"{"ok":true}"#.utf8))
        }
    }

    private func answer(_ status: Int, _ body: Data) {
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

// MARK: - ShiftViewModelLinphoneTests

/// A volunteer who is clocked in can be rung in the app: clocking in, a relaunch that finds a
/// clock-in, and a retry all register the hub, and every way a clock-in ends unregisters it.
/// `.serialized`: the tests share `ClockStubURLProtocol`'s static state.
@MainActor
@Suite(.serialized)
struct ShiftViewModelLinphoneTests {
    private let mock = MockLinphoneService()
    private let hubContext = HubContext()
    private let service: ShiftClockService
    private let vm: ShiftsViewModel

    init() throws {
        ClockStubURLProtocol.reset(.init(token: try SipTokenFixture.bytes("sipTokenWithTurn")))
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ClockStubURLProtocol.self]
        let crypto = CryptoService()
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: config)
        api.configure(baseURL: URL(string: "https://shift-start.test"))
        hubContext.setActiveHub("hub-A")
        // Short, so a test sees the next round; what it waits for is the outcome, not the time.
        service = ShiftClockService(apiService: api, linphoneService: mock, heartbeatInterval: .milliseconds(20))
        vm = ShiftsViewModel(apiService: api, cryptoService: crypto, hubContext: hubContext, shiftClockService: service)
    }

    /// Run what the unlocked app runs, until `condition` holds.
    private func holdClockIns(until condition: @MainActor () -> Bool) async -> Bool {
        let loop = Task { await service.holdClockIns() }
        let held = await waitForCondition(timeout: 10, condition)
        loop.cancel()
        await loop.value
        return held
    }

    private var tokenRequests: Int {
        ClockStubURLProtocol.requests.filter { $0 == "GET /api/telephony/sip-token" }.count
    }

    // MARK: - The Clock In button

    @Test func clockingInRegistersTheHubWithTheTokenTheServerIssued() async {
        await vm.clockIn()

        #expect(mock.registeredHubIds == ["hub-A"])
        #expect(!vm.inAppCallsUnavailable)
    }

    @Test func clockingOutUnregistersThatHubOnly() async {
        await vm.clockIn()
        hubContext.setActiveHub("hub-B")
        await vm.clockIn()

        await vm.clockOut()

        #expect(mock.unregisteredHubIds == ["hub-B"])
        #expect(mock.heldHubIds == ["hub-A"])
    }

    @Test func aFailedRegistrationIsReportedAndTheShiftStands() async {
        mock.shouldThrowOnRegister = true

        await vm.clockIn()

        #expect(vm.errorMessage == nil)
        #expect(vm.isClockedIn)
        #expect(vm.inAppCallsUnavailable, "a volunteer who cannot be rung must be told")

        mock.shouldThrowOnRegister = false
        await vm.clockIn()
        #expect(!vm.inAppCallsUnavailable, "a stale failure would keep reporting a working shift as broken")
    }

    /// #4295: the Core already runs for the next identity, which would be rung for both.
    @Test func aTokenForAnIdentityRemovedMeanwhileIsNotRegistered() async {
        ClockStubURLProtocol.beforeToken = { [mock] in mock.identitySession += 1 }

        await vm.clockIn()

        #expect(tokenRequests == 1)
        #expect(mock.registeredHubIds.isEmpty)
        #expect(service.unreachableHubIds.isEmpty, "nor is its failure the next identity's")
    }

    @Test func aHubClockedOutOfWhileItsTokenIsOnItsWayIsNotRegistered() async {
        ClockStubURLProtocol.update { $0.holdsToken = true }
        let clockIn = Task { await vm.clockIn() }
        #expect(await waitForCondition { ClockStubURLProtocol.isHoldingToken })

        try? await service.clockOut(hubId: "hub-A")
        ClockStubURLProtocol.releaseToken()
        await clockIn.value

        #expect(mock.registeredHubIds.isEmpty)
        #expect(service.unreachableHubIds.isEmpty)
    }

    // MARK: - A relaunch mid-shift (#4355 review)

    /// The server still holds the clock-ins; the new process has no SIP account. Beating without
    /// registering would count the volunteer as available and never ring them.
    @Test func aRelaunchRegistersEveryHubTheServerHasClockedIn() async {
        ClockStubURLProtocol.update { $0.clockedIn = ["hub-A", "hub-B"] }

        #expect(await holdClockIns { mock.heldHubIds == ["hub-A", "hub-B"] })

        #expect(mock.registeredHubIds.sorted() == ["hub-A", "hub-B"], "once each, and not the hub not clocked in to")
        #expect(!ClockStubURLProtocol.requests.contains { $0.hasSuffix("/clock-in") })
        #expect(hubContext.activeHubId == "hub-A", "nothing on a timer chooses the active hub")
    }

    @Test func aRelaunchThatCannotRegisterSaysSoAndTriesAgain() async {
        ClockStubURLProtocol.update {
            $0.clockedIn = ["hub-A"]
            $0.tokenStatus = 503
        }
        #expect(await holdClockIns { vm.inAppCallsUnavailable && tokenRequests > 1 }, "told, and asked again")
        #expect(mock.registeredHubIds.isEmpty)

        ClockStubURLProtocol.update { $0.tokenStatus = 200 }
        #expect(await holdClockIns { mock.heldHubIds == ["hub-A"] })
        #expect(!vm.inAppCallsUnavailable)
    }

    @Test func aRelaunchRegistersNothingForAnIdentityRemovedMeanwhile() async {
        ClockStubURLProtocol.update { $0.clockedIn = ["hub-A"] }
        ClockStubURLProtocol.beforeToken = { [mock] in mock.identitySession += 1 }

        #expect(await holdClockIns { tokenRequests > 1 }, "the first token was answered, then the next round asked")

        #expect(mock.registeredHubIds.isEmpty)
        #expect(service.unreachableHubIds.isEmpty)
    }

    /// The server refuses a phone-only volunteer a credential and rings their phone: nothing is wrong.
    @Test func aVolunteerWhoTakesCallsByPhoneOnlyIsNotToldAnythingIsWrong() async {
        ClockStubURLProtocol.update {
            $0.clockedIn = ["hub-A"]
            $0.callPreference = "phone"
            $0.tokenStatus = 400
        }
        func beats() -> Int { ClockStubURLProtocol.requests.filter { $0.hasSuffix("/heartbeat") }.count }

        #expect(await holdClockIns { beats() > 2 })
        #expect(tokenRequests == 0)
        #expect(!vm.inAppCallsUnavailable)

        // Changed in Settings mid-shift: the next round registers.
        ClockStubURLProtocol.update {
            $0.callPreference = "both"
            $0.tokenStatus = 200
        }
        #expect(await holdClockIns { mock.heldHubIds == ["hub-A"] })
    }

    @Test func aClockInLostOnOneHubLeavesTheOthersRegistered() async {
        ClockStubURLProtocol.update { $0.clockedIn = ["hub-A", "hub-B"] }
        #expect(await holdClockIns { mock.heldHubIds == ["hub-A", "hub-B"] })

        ClockStubURLProtocol.update { $0.clockedIn = ["hub-B"] }
        await service.sendHeartbeats()

        #expect(mock.unregisteredHubIds == ["hub-A"])
        #expect(mock.heldHubIds == ["hub-B"])
    }
}
