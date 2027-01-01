import Foundation
import XCTest
@testable import Llamenos

// MARK: - MembershipStubURLProtocol

/// Serves canned responses keyed by request path, recording every request.
/// Registered per-session (protocolClasses), never globally, so no other suite's
/// traffic can reach it.
private final class MembershipStubURLProtocol: URLProtocol {
    static var responses: [String: String] = [:]
    static var requestedPaths: [String] = []
    private static let lock = NSLock()

    static func reset(_ responses: [String: String]) {
        lock.lock(); defer { lock.unlock() }
        self.responses = responses
        requestedPaths = []
    }

    static func paths() -> [String] {
        lock.lock(); defer { lock.unlock() }
        return requestedPaths
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        Self.lock.lock()
        Self.requestedPaths.append("\(request.httpMethod ?? "GET") \(path)")
        let body = Self.responses[path]
        Self.lock.unlock()

        let status = body == nil ? 404 : 200
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((body ?? #"{"error":"Not Found"}"#).utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

// MARK: - FailingHubListAPI

/// API mock whose hub-list request always fails.
private final class FailingHubListAPI: HubAPIServiceProtocol {
    func hp(_ path: String) -> String { path }
    func activeHubPath(_ path: String) throws -> String { throw APIError.noActiveHub }
    func request<T: Decodable>(method: String, path: String, body: (any Encodable)?) async throws -> T {
        throw URLError(.cannotConnectToHost)
    }
}

// MARK: - HeldHubListAPI

/// API mock that answers the hub-list request only once released.
private final class HeldHubListAPI: HubAPIServiceProtocol {
    let asked = AsyncStream<Void>.makeStream()
    let release = AsyncStream<Void>.makeStream()

    func hp(_ path: String) -> String { path }
    func activeHubPath(_ path: String) throws -> String { throw APIError.noActiveHub }
    func request<T: Decodable>(method: String, path: String, body: (any Encodable)?) async throws -> T {
        asked.continuation.yield()
        for await _ in release.stream { break }
        return try APIService.makeResponseDecoder().decode(T.self, from: Data(hubListJSON(["hub-A"]).utf8))
    }
}

// MARK: - Helpers

private func makeMemberHub(id: String) -> SharedHub {
    SharedHub(
        createdAt: "2026-01-01T00:00:00Z",
        createdBy: "pub001",
        description: nil,
        id: id,
        name: "Hub \(id)",
        phoneNumber: nil,
        phoneNumbers: nil,
        slug: "hub-\(id)",
        status: .active,
        timezone: "UTC",
        updatedAt: "2026-01-01T00:00:00Z"
    )
}

/// Hub-list JSON the real APIService decodes into HubsListResponse.
private func hubListJSON(_ ids: [String], timezones: [String: String] = [:]) -> String {
    let hubs = ids.map { id in
        #"{"createdAt":"2026-01-01T00:00:00Z","createdBy":"pub001","description":null,"id":"\#(id)","name":"Hub \#(id)","phoneNumber":null,"slug":"hub-\#(id)","status":"active","timezone":"\#(timezones[id] ?? "UTC")","updatedAt":"2026-01-01T00:00:00Z"}"#
    }.joined(separator: ",")
    return #"{"hubs":[\#(hubs)]}"#
}

// MARK: - HubMembershipServiceTests

/// #1720: the session — not a settings screen — must load the user's hubs.
///
/// Until this issue the ONLY `GET /api/hubs` call site was
/// `HubManagementViewModel.loadHubs` (Settings → Hubs), so a user who never
/// opened it had no active hub and no hub keys. These tests pin two halves:
///
///   - behaviour: `HubMembershipService.loadMembership` fetches the list over
///     the real APIService request path, reconciles the active hub against
///     membership (mirroring Android's HubRepository.loadInitialHub, #1340);
///   - wiring: `AppState.didUnlock` / `didCompleteOnboarding` schedule the load
///     (via the DEBUG `loadMemberHubsHandlerForTesting` seam).
///
/// Each fails with the loader removed: the behaviour tests get no requests, the
/// wiring tests get no seam call.
@MainActor
final class HubMembershipServiceTests: XCTestCase {

    override func setUp() {
        super.setUp()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
    }

    override func tearDown() {
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    private func makeStubbedAPI() throws -> APIService {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MembershipStubURLProtocol.self]
        let api = APIService(
            cryptoService: CryptoService(),
            hubContext: HubContext(),
            sessionConfiguration: config
        )
        try api.configure(hubURLString: "https://hub-membership.test")
        return api
    }

    // MARK: - Behaviour (scenario-named)

    /// Scenario: "Hub keys load for every member hub when the session starts".
    /// Drives the REAL APIService request path against the stub: with the loader
    /// call removed, no request is ever made. Key material is not loaded here —
    /// the keyring follows each member hub's chain verification (#2961) — so
    /// the membership load asks for no hub key at all.
    func testMembershipLoadsEveryMemberHubWhenTheSessionStarts() async throws {
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": hubListJSON(["hub-001", "hub-002", "hub-003"]),
        ])

        let ctx = HubContext()
        let service = HubMembershipService(apiService: api, hubContext: ctx)

        let loaded = await service.loadMembership()

        XCTAssertTrue(loaded, "Membership load should succeed against a 200 hub list")
        XCTAssertEqual(service.memberHubs.map(\.id), ["hub-001", "hub-002", "hub-003"])
        XCTAssertTrue(service.hasLoaded)
        XCTAssertEqual(ctx.activeHubId, "hub-001", "No persisted choice → first member hub becomes active")
        XCTAssertTrue(
            MembershipStubURLProtocol.paths().contains("GET /api/hubs"),
            "The membership load must GET /api/hubs. Requests: \(MembershipStubURLProtocol.paths())"
        )
        XCTAssertFalse(
            MembershipStubURLProtocol.paths().contains { $0.hasSuffix("/key") },
            "No client fetches a hub key: the hub key is gone (#2961). Requests: \(MembershipStubURLProtocol.paths())"
        )
    }

    /// Scenario: "A stale active hub is replaced on session restore".
    /// The persisted hub the user is no longer a member of must not survive —
    /// that is the #1708 failure shape (hub-scoped requests 403 against a
    /// foreign hub).
    func testAStaleActiveHubIsReplacedOnSessionRestore() async throws {
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": hubListJSON(["hub-A", "hub-B"]),
        ])

        let ctx = HubContext()
        ctx.setActiveHub("hub-departed")
        let service = HubMembershipService(
            apiService: api, hubContext: ctx
        )

        let loaded = await service.loadMembership()

        XCTAssertTrue(loaded)
        XCTAssertEqual(
            ctx.activeHubId, "hub-A",
            "A persisted hub that is no longer a membership must be replaced with a current one"
        )
    }

    // MARK: - Behaviour (supporting)

    /// A persisted hub the user still belongs to is the user's choice — the
    /// session load must never hijack browsing context.
    func testMembershipLoadKeepsPersistedHubThatIsStillAMembership() async throws {
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": hubListJSON(["hub-A", "hub-B"]),
        ])

        let ctx = HubContext()
        ctx.setActiveHub("hub-B")
        let service = HubMembershipService(
            apiService: api, hubContext: ctx
        )

        let loaded = await service.loadMembership()

        XCTAssertTrue(loaded)
        XCTAssertEqual(ctx.activeHubId, "hub-B")
    }

    /// A user who belongs to no hub has no active hub — keeping the stale one
    /// would aim every hub-scoped request at a hub they cannot use.
    func testMembershipLoadClearsActiveHubWhenMembershipIsEmpty() async throws {
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": #"{"hubs":[]}"#,
        ])

        let ctx = HubContext()
        ctx.setActiveHub("hub-departed")
        let service = HubMembershipService(
            apiService: api, hubContext: ctx
        )

        let loaded = await service.loadMembership()

        XCTAssertTrue(loaded)
        XCTAssertNil(ctx.activeHubId)
        XCTAssertTrue(service.memberHubs.isEmpty)
    }

    /// A failed load (offline at unlock, server down) must leave the persisted
    /// active hub and the previous snapshot untouched — the next unlock retries.
    func testMembershipLoadFailureLeavesSessionStateUntouched() async {
        let ctx = HubContext()
        ctx.setActiveHub("hub-kept")
        let service = HubMembershipService(
            apiService: FailingHubListAPI(), hubContext: ctx
        )

        let loaded = await service.loadMembership()

        XCTAssertFalse(loaded)
        XCTAssertEqual(ctx.activeHubId, "hub-kept")
        XCTAssertFalse(service.hasLoaded)
        XCTAssertTrue(service.memberHubs.isEmpty)
    }

    /// A failed hub-list fetch is recorded on the HubContext, so a session with no active
    /// hub can tell "the hub could not be asked" from "a member of no hub" (#2478).
    func testMembershipLoadFailureIsRecordedForHubOwnedReads() async {
        let ctx = HubContext()
        let service = HubMembershipService(
            apiService: FailingHubListAPI(), hubContext: ctx
        )

        await service.loadMembership()

        XCTAssertEqual(
            (ctx.membershipFailure as? URLError)?.code, .cannotConnectToHost,
            "The fetch's own failure is what a hub-owned screen must report"
        )
    }

    /// The next successful load clears it: membership is known again.
    func testMembershipLoadSuccessClearsARecordedFailure() async throws {
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": hubListJSON([]),
        ])
        let ctx = HubContext()
        ctx.recordMembershipLoad(failure: URLError(.cannotConnectToHost))
        let service = HubMembershipService(
            apiService: api, hubContext: ctx
        )

        let loaded = await service.loadMembership()

        XCTAssertTrue(loaded)
        XCTAssertNil(ctx.membershipFailure, "A fetched list of no hubs is membership of none, not a failure")
        XCTAssertNil(ctx.activeHubId)
    }

    /// No hub URL is no hub to ask — "no hub", not a failure to report.
    func testMembershipLoadWithNoHubURLRecordsNoFailure() async {
        let ctx = HubContext()
        let api = APIService(cryptoService: CryptoService(), hubContext: ctx)
        XCTAssertNil(api.baseURL, "precondition: no hub URL configured")
        let service = HubMembershipService(
            apiService: api, hubContext: ctx
        )

        let loaded = await service.loadMembership()

        XCTAssertFalse(loaded)
        XCTAssertNil(ctx.membershipFailure)
    }

    /// Logout ends the session the failure belonged to.
    func testResetClearsARecordedMembershipFailure() {
        let ctx = HubContext()
        ctx.recordMembershipLoad(failure: URLError(.cannotConnectToHost))
        let service = HubMembershipService(
            apiService: FailingHubListAPI(), hubContext: ctx
        )

        service.reset()

        XCTAssertNil(ctx.membershipFailure)
    }

    /// Logout resets the snapshot so a stale list cannot leak into the next session.
    func testResetClearsMembershipSnapshot() async throws {
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": hubListJSON(["hub-A"]),
        ])
        let service = HubMembershipService(
            apiService: api, hubContext: HubContext()
        )

        let loaded = await service.loadMembership()
        XCTAssertTrue(loaded)
        XCTAssertTrue(service.hasLoaded)

        service.reset()

        XCTAssertFalse(service.hasLoaded)
        XCTAssertTrue(service.memberHubs.isEmpty)
    }

    /// The identity was removed while its hub list was on the way: the answer must not name its
    /// hubs, nor make one active, for whoever signs in next (#4295).
    func testAHubListThatArrivesAfterTheSessionEndedIsDropped() async throws {
        let ctx = HubContext()
        let api = HeldHubListAPI()
        let service = HubMembershipService(apiService: api, hubContext: ctx)
        let load = Task { await service.loadMembership() }
        for await _ in api.asked.stream { break }

        service.reset()
        api.release.continuation.yield()

        let loaded = await load.value
        XCTAssertFalse(loaded)
        XCTAssertFalse(service.hasLoaded)
        XCTAssertTrue(service.memberHubs.isEmpty)
        XCTAssertNil(ctx.activeHubId)
    }

    // MARK: - Hub time zone (#2625)

    /// A zone that is never the device's, so a read from `TimeZone.current` cannot pass.
    private static var zoneOtherThanTheDevices: String {
        TimeZone.current.identifier == "Pacific/Kiritimati" ? "Pacific/Pago_Pago" : "Pacific/Kiritimati"
    }

    /// Scenario: "A hub in a zone other than the device's shows the hub's zone".
    /// Fails if `activeHubTimezone` is read from the device (`TimeZone.current`) instead of
    /// the hub's own record.
    func testAHubInAZoneOtherThanTheDevicesShowsTheHubsZone() async throws {
        let hubZone = Self.zoneOtherThanTheDevices
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": hubListJSON(["hub-A", "hub-B"], timezones: ["hub-A": hubZone, "hub-B": "UTC"]),
        ])
        let ctx = HubContext()
        ctx.setActiveHub("hub-A")
        let service = HubMembershipService(
            apiService: api, hubContext: ctx
        )

        XCTAssertNil(service.activeHubTimezone, "No zone is known before the hub list has loaded")

        let loaded = await service.loadMembership()
        XCTAssertTrue(loaded)

        XCTAssertEqual(service.activeHubTimezone, hubZone)
        XCTAssertNotEqual(service.activeHubTimezone, TimeZone.current.identifier)
        let note = HubTimezoneNote.text(timezone: service.activeHubTimezone)
        XCTAssertTrue(
            note?.contains(hubZone) == true,
            "The shift screens' note must name the hub's zone. Got: \(note ?? "nil")"
        )
        XCTAssertFalse(
            note?.contains(TimeZone.current.identifier) == true,
            "The note must not name the device's zone"
        )
    }

    /// The zone follows the hub being browsed — switching hubs switches the zone.
    func testTheShiftTimeZoneNoteFollowsTheActiveHub() async throws {
        let hubZone = Self.zoneOtherThanTheDevices
        let api = try makeStubbedAPI()
        MembershipStubURLProtocol.reset([
            "/api/hubs": hubListJSON(["hub-A", "hub-B"], timezones: ["hub-A": hubZone, "hub-B": "UTC"]),
        ])
        let ctx = HubContext()
        ctx.setActiveHub("hub-A")
        let service = HubMembershipService(
            apiService: api, hubContext: ctx
        )
        _ = await service.loadMembership()
        XCTAssertEqual(service.activeHubTimezone, hubZone)

        ctx.setActiveHub("hub-B")
        XCTAssertEqual(service.activeHubTimezone, "UTC")

        ctx.clearActiveHub()
        XCTAssertNil(service.activeHubTimezone, "No active hub, no zone — never the device's")
    }

    /// The note is omitted, not guessed, when the hub's zone is unknown.
    func testTheShiftTimeZoneNoteIsOmittedWithoutAHubZone() {
        XCTAssertNil(HubTimezoneNote.text(timezone: nil))
        XCTAssertNil(HubTimezoneNote.text(timezone: ""))
        XCTAssertEqual(
            HubTimezoneNote.text(timezone: "America/New_York")?.contains("America/New_York"), true
        )
    }

    // MARK: - Wiring (scenario-named)

    /// Scenario: "Unlocking the app loads member hubs". Fails when the
    /// `loadMemberHubs()` call is removed from `didUnlock`.
    func testUnlockingTheAppLoadsMemberHubs() {
        let appState = AppState(hubContext: HubContext())
        var fired = false
        appState.loadMemberHubsHandlerForTesting = { fired = true }

        appState.didUnlock()

        XCTAssertTrue(fired, "didUnlock must schedule the membership load (#1720)")
        XCTAssertEqual(appState.authStatus, .unlocked)
    }

    /// Scenario: "Completing onboarding loads member hubs". Fails when the
    /// `loadMemberHubs()` call is removed from `didCompleteOnboarding`.
    func testCompletingOnboardingLoadsMemberHubs() {
        let appState = AppState(hubContext: HubContext())
        var fired = false
        appState.loadMemberHubsHandlerForTesting = { fired = true }

        appState.didCompleteOnboarding()

        XCTAssertTrue(fired, "didCompleteOnboarding must schedule the membership load (#1720)")
        XCTAssertEqual(appState.authStatus, .unlocked)
    }
}
