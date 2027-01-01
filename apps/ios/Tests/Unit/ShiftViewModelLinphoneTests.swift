import Foundation
import Testing
@testable import Llamenos

// MARK: - MockLinphoneService

/// Test double for LinphoneServiceProtocol that records registration calls without
/// touching any real SIP or Linphone state.
final class MockLinphoneService: LinphoneServiceProtocol {
    private(set) var registeredHubIds: [String] = []
    private(set) var unregisteredHubIds: [String] = []
    var shouldThrowOnRegister: Bool = false
    var identitySession = 0

    func registerHubAccount(hubId: String, sipParams: SipTokenResponse) throws {
        if shouldThrowOnRegister {
            throw LinphoneError.accountRegistrationFailed("mock error")
        }
        registeredHubIds.append(hubId)
    }

    func unregisterHubAccount(hubId: String) {
        unregisteredHubIds.append(hubId)
    }

    func handleVoipPush(pushRef: String, hubId: String) {
        // Not exercised in ShiftsViewModel tests
    }
}

// MARK: - ClockInStubURLProtocol

/// A server that accepts a clock-in and issues a SIP token, running `beforeToken` first.
/// Registered per-session (protocolClasses), never globally.
private final class ClockInStubURLProtocol: URLProtocol {
    static var token = Data()
    static var beforeToken: @MainActor () -> Void = {}

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        if path == "/api/telephony/sip-token" {
            DispatchQueue.main.sync { MainActor.assumeIsolated { Self.beforeToken() } }
            answer(200, Self.token)
        } else if path.hasSuffix("/clock-in") {
            answer(200, Data(#"{"ok":true}"#.utf8))
        } else {
            answer(404, Data("{}".utf8))
        }
    }

    private func answer(_ status: Int, _ body: Data) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

// MARK: - ShiftViewModelLinphoneTests

/// Tests that ShiftsViewModel correctly integrates with LinphoneService on clock in/out.
/// Uses MockLinphoneService to verify SIP registration calls without network or Linphone Core.
/// `.serialized`: the clock-in tests share `ClockInStubURLProtocol`'s static state.
@MainActor
@Suite(.serialized)
struct ShiftViewModelLinphoneTests {

    // Creates a ShiftsViewModel wired with the given mock, using a stub APIService and HubContext.
    private func makeViewModel(
        mock: MockLinphoneService,
        hubId: String? = "hub-uuid-001",
        sessionConfiguration: URLSessionConfiguration = .default
    ) -> (ShiftsViewModel, HubContext) {
        let hubContext = HubContext()
        if let hubId {
            hubContext.setActiveHub(hubId)
        }
        let crypto = CryptoService()
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: sessionConfiguration)
        api.configure(baseURL: URL(string: "https://shift-start.test"))
        let vm = ShiftsViewModel(
            apiService: api,
            cryptoService: crypto,
            hubContext: hubContext,
            linphoneService: mock,
            shiftClockService: ShiftClockService(apiService: api)
        )
        return (vm, hubContext)
    }

    @Test func shiftStartRegistersLinphoneAccountForHub() async throws {
        let mock = MockLinphoneService()
        let (vm, _) = makeViewModel(mock: mock)
        // From the server's recorded bytes. This test used to build
        // `SipTokenResponse(username:domain:password:transport:expiry:)` in Swift and
        // passed for the whole life of a model that could not decode a single real
        // response (#1659) — see `SipTokenFixture`.
        await vm.onShiftStarted(hubId: "hub-uuid-001", sipParams: try SipTokenFixture.token())
        #expect(mock.registeredHubIds == ["hub-uuid-001"])
        #expect(vm.sipRegistrationError == nil)
    }

    /// Clock in against a server that answers, running `beforeToken` while the SIP token is on its way.
    private func clockIn(_ mock: MockLinphoneService, beforeToken: @escaping @MainActor () -> Void) async throws {
        ClockInStubURLProtocol.token = try SipTokenFixture.bytes("sipTokenWithTurn")
        ClockInStubURLProtocol.beforeToken = beforeToken
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ClockInStubURLProtocol.self]
        let (vm, _) = makeViewModel(mock: mock, sessionConfiguration: config)
        await vm.clockIn()
    }

    @Test func clockingInRegistersTheHubWithTheTokenTheServerIssued() async throws {
        let mock = MockLinphoneService()
        try await clockIn(mock) {}
        #expect(mock.registeredHubIds == ["hub-uuid-001"])
    }

    /// #4295: the Core already runs for the next identity, which would be rung for both.
    @Test func aTokenForAnIdentityRemovedMeanwhileIsNotRegistered() async throws {
        let mock = MockLinphoneService()
        try await clockIn(mock) { mock.identitySession += 1 }
        #expect(mock.registeredHubIds.isEmpty)
    }

    @Test func shiftEndUnregistersLinphoneAccountForHub() {
        let mock = MockLinphoneService()
        let (vm, _) = makeViewModel(mock: mock)
        vm.onShiftEnded(hubId: "hub-uuid-001")
        #expect(mock.unregisteredHubIds == ["hub-uuid-001"])
    }

    @Test func multipleHubsRegisteredAndUnregisteredIndependently() async throws {
        let mock = MockLinphoneService()
        let (vm, _) = makeViewModel(mock: mock)
        let params = try SipTokenFixture.token()
        await vm.onShiftStarted(hubId: "hub-aaa", sipParams: params)
        await vm.onShiftStarted(hubId: "hub-bbb", sipParams: params)
        vm.onShiftEnded(hubId: "hub-aaa")
        #expect(mock.registeredHubIds == ["hub-aaa", "hub-bbb"])
        #expect(mock.unregisteredHubIds == ["hub-aaa"])
    }

    @Test func shiftStartRecordsARegistrationFailureInsteadOfDiscardingIt() async throws {
        // This test used to assert the opposite — that the error is swallowed — and that
        // is exactly how a volunteer ends up on shift, shown as clocked in, and
        // unreachable. `registerHubAccount` now refuses an unencryptable media leg and an
        // unverifiable TLS chain, so the refusal has to survive to somewhere observable.
        let mock = MockLinphoneService()
        mock.shouldThrowOnRegister = true
        let (vm, _) = makeViewModel(mock: mock)

        // Still does not throw: clock-in itself succeeded, and the shift stands.
        await vm.onShiftStarted(hubId: "hub-uuid-001", sipParams: try SipTokenFixture.token())

        #expect(mock.registeredHubIds.isEmpty)
        #expect(vm.sipRegistrationError != nil, "a volunteer who cannot be rung must not look registered")
    }

    @Test func aSucceedingRegistrationClearsAPreviousFailure() async throws {
        let mock = MockLinphoneService()
        mock.shouldThrowOnRegister = true
        let (vm, _) = makeViewModel(mock: mock)
        let params = try SipTokenFixture.token()
        await vm.onShiftStarted(hubId: "hub-uuid-001", sipParams: params)
        #expect(vm.sipRegistrationError != nil)

        mock.shouldThrowOnRegister = false
        await vm.onShiftStarted(hubId: "hub-uuid-001", sipParams: params)
        #expect(vm.sipRegistrationError == nil, "a stale failure would keep reporting a working shift as broken")
    }
}
