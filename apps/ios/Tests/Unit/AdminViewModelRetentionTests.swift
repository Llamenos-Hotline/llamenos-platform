import Foundation
import XCTest
@testable import Llamenos

/// The retention screen (#3507, #2240). It called the hub-less `GET /api/retention`, which the
/// worker answers with `400 "Hub context required"`, and read and sent `categories` where the
/// route's schemas (`retentionSettingsResponseSchema`, `updateRetentionBodySchema`) use
/// `settings`. The generated `RetentionSettingsResponse` / `UpdateRetentionBody` carry that shape.
///
/// The fake holds what a hub really holds (a row for every category) and refuses what
/// `RetentionService.upsertSettings` refuses: `security` and `devices`, which only the platform
/// operator sets, and a window below the platform floor. Either fails the whole request.
@MainActor
final class AdminViewModelRetentionTests: XCTestCase {
    private let cryptoService = CryptoService()

    private let offered = [
        "audit_log", "bans", "broadcasts", "call_records", "identities",
        "messages", "notes", "records", "scheduling",
    ]

    override func setUp() {
        super.setUp()
        RetentionServerURLProtocol.reset()
    }

    override func tearDown() {
        RetentionServerURLProtocol.release()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    func testLoadShowsEveryCategoryAHubAdminCanSetFromTheHubPath() async throws {
        let (viewModel, _) = try makeViewModel()

        await viewModel.loadRetentionSettings()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(RetentionServerURLProtocol.requests, ["GET /api/hubs/hub-1/retention"])
        XCTAssertEqual(viewModel.retentionSettings.map(\.id), offered)
        XCTAssertEqual(days(viewModel, "notes"), "730")
        XCTAssertFalse(viewModel.canSaveRetention, "nothing is changed yet")
    }

    func testSaveSendsOnlyTheChangedCategoriesSoAnotherAdminsChangeSurvives() async throws {
        let (viewModel, _) = try makeViewModel()
        await viewModel.loadRetentionSettings()
        // Another admin shortens the bans window after this screen loaded.
        RetentionServerURLProtocol.set("hub-1", "bans", 60)

        type(viewModel, "notes", "120")
        XCTAssertTrue(viewModel.canSaveRetention)
        await viewModel.saveRetentionSettings()

        XCTAssertNil(viewModel.errorMessage)
        let sent = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(RetentionServerURLProtocol.patchBodies.first)) as? [String: Any]
        )
        // updateRetentionBodySchema reads `settings` and nothing else.
        XCTAssertEqual(Set(sent.keys), ["settings"], "got \(sent)")
        let settings = try XCTUnwrap(sent["settings"] as? [[String: Any]])
        XCTAssertEqual(settings.compactMap { $0["category"] as? String }, ["notes"])
        XCTAssertEqual(settings.compactMap { $0["retentionDays"] as? Int }, [120])
        XCTAssertEqual(RetentionServerURLProtocol.days("hub-1", "bans"), 60)
        XCTAssertEqual(days(viewModel, "bans"), "60", "the screen shows what the hub now holds")
        XCTAssertFalse(viewModel.canSaveRetention)
    }

    func testAReloadReplacesWhatTheFieldsShow() async throws {
        let (viewModel, _) = try makeViewModel()
        await viewModel.loadRetentionSettings()
        RetentionServerURLProtocol.set("hub-1", "notes", 31)

        await viewModel.loadRetentionSettings()

        XCTAssertEqual(days(viewModel, "notes"), "31")
    }

    func testAnEmptyOrNonNumericFieldBlocksTheSave() async throws {
        let (viewModel, _) = try makeViewModel()
        await viewModel.loadRetentionSettings()
        type(viewModel, "notes", "120")

        for text in ["", "9o", "1.5"] {
            type(viewModel, "bans", text)
            XCTAssertFalse(viewModel.canSaveRetention, "'\(text)' is not a number of days")
            await viewModel.saveRetentionSettings()
            XCTAssertEqual(days(viewModel, "bans"), text, "what was typed stays on screen")
        }

        XCTAssertTrue(RetentionServerURLProtocol.patchBodies.isEmpty)
    }

    func testANumberTypedInTheRegionsOwnDigitsIsANumber() async throws {
        let (viewModel, _) = try makeViewModel()
        await viewModel.loadRetentionSettings()

        type(viewModel, "notes", "١٢٠")
        await viewModel.saveRetentionSettings()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(RetentionServerURLProtocol.days("hub-1", "notes"), 120)
    }

    func testRowsAreNeverSavedToAHubTheyWereNotReadFor() async throws {
        let (viewModel, hubContext) = try makeViewModel()
        await viewModel.loadRetentionSettings()
        type(viewModel, "notes", "30")

        // The hub has moved but the screen has not reloaded yet.
        hubContext.setActiveHub("hub-2")
        XCTAssertFalse(viewModel.canSaveRetention)
        await viewModel.saveRetentionSettings()
        XCTAssertTrue(RetentionServerURLProtocol.patchBodies.isEmpty)

        await viewModel.loadRetentionSettings()
        XCTAssertEqual(days(viewModel, "notes"), "45")
        XCTAssertFalse(viewModel.canSaveRetention, "hub 1's unsaved edit is gone")
    }

    func testALoadStillInFlightForTheFirstHubDoesNotLandOnTheSecond() async throws {
        let (viewModel, hubContext) = try makeViewModel()
        RetentionServerURLProtocol.hold("GET /api/hubs/hub-1/retention")
        let first = Task { await viewModel.loadRetentionSettings() }
        let held = await waitForCondition { RetentionServerURLProtocol.isHolding }
        XCTAssertTrue(held)
        XCTAssertFalse(viewModel.canSaveRetention, "nothing can be saved while loading")

        hubContext.setActiveHub("hub-2")
        await viewModel.loadRetentionSettings()
        RetentionServerURLProtocol.release()
        await first.value

        XCTAssertEqual(days(viewModel, "notes"), "45")
        XCTAssertEqual(viewModel.retentionHubId, "hub-2")
        XCTAssertFalse(viewModel.isLoadingRetention)
        XCTAssertNil(viewModel.errorMessage)
    }

    func testASaveStillInFlightForTheFirstHubDoesNotLandOnTheSecond() async throws {
        let (viewModel, hubContext) = try makeViewModel()
        await viewModel.loadRetentionSettings()
        type(viewModel, "notes", "30")
        RetentionServerURLProtocol.hold("PATCH /api/hubs/hub-1/retention")
        let save = Task { await viewModel.saveRetentionSettings() }
        let held = await waitForCondition { RetentionServerURLProtocol.isHolding }
        XCTAssertTrue(held)

        hubContext.setActiveHub("hub-2")
        await viewModel.loadRetentionSettings()
        RetentionServerURLProtocol.release()
        await save.value

        XCTAssertEqual(days(viewModel, "notes"), "45")
        XCTAssertFalse(viewModel.isSavingRetention)
        XCTAssertNil(viewModel.successMessage, "hub 1's outcome is not shown over hub 2")
        XCTAssertEqual(RetentionServerURLProtocol.days("hub-2", "notes"), 45)
    }

    func testARejectedLoadIsAnErrorNotAnEmptyList() async throws {
        let (viewModel, hubContext) = try makeViewModel()
        hubContext.setActiveHub("hub-unknown")

        await viewModel.loadRetentionSettings()

        XCTAssertNotNil(viewModel.errorMessage, "the failure reaches the screen")
        XCTAssertFalse(viewModel.isLoadingRetention)
        XCTAssertTrue(viewModel.retentionSettings.isEmpty)
    }

    func testARejectedSaveIsAnErrorAndKeepsWhatWasTyped() async throws {
        let (viewModel, _) = try makeViewModel()
        await viewModel.loadRetentionSettings()

        type(viewModel, "audit_log", "365")
        await viewModel.saveRetentionSettings()

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertNil(viewModel.successMessage)
        XCTAssertFalse(viewModel.isSavingRetention)
        XCTAssertEqual(days(viewModel, "audit_log"), "365")
        XCTAssertEqual(RetentionServerURLProtocol.days("hub-1", "audit_log"), 730)
    }

    func testASaveWhoseAnswerIsLostIsNotQueuedAndTheScreenReadsTheHub() async throws {
        let (viewModel, apiService, queue) = try makeViewModelWithQueue()
        defer { queue.clear() }
        await viewModel.loadRetentionSettings()
        RetentionServerURLProtocol.lose("PATCH")

        type(viewModel, "notes", "30")
        await viewModel.saveRetentionSettings()

        // A queued copy would be replayed over whatever is saved next, and the purge would follow it.
        XCTAssertEqual(queue.getQueue().map(\.path), [])
        XCTAssertNotNil(viewModel.errorMessage, "the failure reaches the screen")
        XCTAssertNil(viewModel.successMessage)
        XCTAssertFalse(viewModel.isSavingRetention)
        XCTAssertEqual(RetentionServerURLProtocol.days("hub-1", "notes"), 30, "the write did arrive")
        XCTAssertEqual(days(viewModel, "notes"), "30")
        type(viewModel, "notes", "730")
        XCTAssertTrue(viewModel.canSaveRetention, "the old window can be put back")

        // The network failures here are ones that queue: an ordinary write is held.
        RetentionServerURLProtocol.lose("POST")
        do {
            try await apiService.request(method: "POST", path: "/api/hubs/hub-1/notes")
            XCTFail("the answer was lost")
        } catch {}
        XCTAssertEqual(queue.getQueue().map(\.path), ["/api/hubs/hub-1/notes"])
    }

    func testASaveThatFailsWithAServerErrorReadsWhatTheHubHolds() async throws {
        let (viewModel, _, queue) = try makeViewModelWithQueue()
        defer { queue.clear() }
        await viewModel.loadRetentionSettings()
        // A gateway can time out after the app behind it committed the write.
        RetentionServerURLProtocol.answerPatches(with: 504)

        type(viewModel, "notes", "30")
        await viewModel.saveRetentionSettings()

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertEqual(days(viewModel, "notes"), "30")
        XCTAssertFalse(viewModel.canSaveRetention, "30 is what the hub holds")
        XCTAssertEqual(queue.getQueue().map(\.path), [])
    }

    func testWhenTheHubCannotBeReadAfterAFailedSaveNoRowsAreLeftToSave() async throws {
        let (viewModel, _, queue) = try makeViewModelWithQueue()
        defer { queue.clear() }
        await viewModel.loadRetentionSettings()
        RetentionServerURLProtocol.lose("PATCH")
        RetentionServerURLProtocol.lose("GET")

        type(viewModel, "notes", "30")
        await viewModel.saveRetentionSettings()

        XCTAssertTrue(viewModel.retentionSettings.isEmpty)
        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertFalse(viewModel.isSavingRetention)
        XCTAssertFalse(viewModel.canSaveRetention)
        XCTAssertEqual(queue.getQueue().map(\.path), [])
    }

    func testTheReadAfterAFailedSaveDoesNotLandOnTheNextHub() async throws {
        let (viewModel, hubContext) = try makeViewModel()
        await viewModel.loadRetentionSettings()
        type(viewModel, "notes", "30")
        RetentionServerURLProtocol.lose("PATCH")
        RetentionServerURLProtocol.hold("GET /api/hubs/hub-1/retention")
        let save = Task { await viewModel.saveRetentionSettings() }
        let held = await waitForCondition { RetentionServerURLProtocol.isHolding }
        XCTAssertTrue(held)

        hubContext.setActiveHub("hub-2")
        await viewModel.loadRetentionSettings()
        RetentionServerURLProtocol.release()
        await save.value

        XCTAssertEqual(days(viewModel, "notes"), "45")
        XCTAssertEqual(viewModel.retentionHubId, "hub-2")
        XCTAssertNil(viewModel.errorMessage)
    }

    func testFieldsCannotBeEditedWhileASaveIsOut() async throws {
        let (viewModel, _) = try makeViewModel()
        await viewModel.loadRetentionSettings()
        XCTAssertTrue(viewModel.canEditRetention)
        type(viewModel, "notes", "30")
        RetentionServerURLProtocol.hold("PATCH /api/hubs/hub-1/retention")
        let save = Task { await viewModel.saveRetentionSettings() }
        let held = await waitForCondition { RetentionServerURLProtocol.isHolding }
        XCTAssertTrue(held)

        XCTAssertFalse(viewModel.canEditRetention, "the answer replaces the rows")

        RetentionServerURLProtocol.release()
        await save.value
        XCTAssertTrue(viewModel.canEditRetention)
    }

    private func days(_ viewModel: AdminViewModel, _ category: String) -> String? {
        viewModel.retentionSettings.first { $0.id == category }?.daysText
    }

    private func type(_ viewModel: AdminViewModel, _ category: String, _ text: String) {
        guard let index = viewModel.retentionSettings.firstIndex(where: { $0.id == category }) else {
            return XCTFail("no row for \(category)")
        }
        viewModel.retentionSettings[index].daysText = text
    }

    private func makeViewModel() throws -> (AdminViewModel, HubContext) {
        let (viewModel, hubContext, _) = try makeViewModelAndService()
        return (viewModel, hubContext)
    }

    /// The view model, and the app's real offline queue behind the API service it uses, unlocked:
    /// the queue holds nothing for a locked app (#4296).
    private func makeViewModelWithQueue() throws -> (AdminViewModel, APIService, OfflineQueue) {
        _ = try cryptoService.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        addTeardownBlock { [cryptoService] in cryptoService.lock() }
        let (viewModel, _, apiService) = try makeViewModelAndService()
        let queue = OfflineQueue(apiService: apiService)
        queue.clear()
        apiService.offlineQueue = queue
        return (viewModel, apiService, queue)
    }

    private func makeViewModelAndService() throws -> (AdminViewModel, HubContext, APIService) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RetentionServerURLProtocol.self]
        let hubContext = HubContext()
        hubContext.setActiveHub("hub-1")
        let apiService = APIService(
            cryptoService: cryptoService,
            hubContext: hubContext,
            sessionConfiguration: config
        )
        try apiService.configure(hubURLString: "https://\(RetentionServerURLProtocol.host)")
        return (AdminViewModel(apiService: apiService, cryptoService: cryptoService), hubContext, apiService)
    }
}

// MARK: - RetentionServerURLProtocol

/// The worker's hub retention route over two hubs. One request can be held until released,
/// without blocking the loading thread the other requests need.
/// Registered per-session through `protocolClasses`, never globally.
private final class RetentionServerURLProtocol: URLProtocol {
    static let host = "retention.test"

    /// `RETENTION_STARTING_LIMITS`' defaults.
    private static let seeded = [
        "call_records": 365, "notes": 730, "messages": 180, "audit_log": 730,
        "records": 730, "identities": 180, "bans": 365, "broadcasts": 30,
        "security": 90, "devices": 90, "scheduling": 365,
    ]

    private static let lock = NSLock()
    private static var hubs: [String: [String: Int]] = [:]
    private static var seen: [String] = []
    private static var bodies: [Data] = []
    private static var holding: String?
    private static var held: (() -> Void)?
    /// Methods whose answer never reaches the app: the server acts, then the connection drops.
    private static var lost: Set<String> = []
    private static var patchStatus: Int?

    static func reset() {
        lock.withLock {
            hubs = ["hub-1": seeded, "hub-2": seeded.merging(["notes": 45]) { _, new in new }]
            seen = []
            bodies = []
            holding = nil
            held = nil
            lost = []
            patchStatus = nil
        }
    }

    static func lose(_ method: String) { lock.withLock { _ = lost.insert(method) } }

    /// Every PATCH is applied and then answered with `status`.
    static func answerPatches(with status: Int) { lock.withLock { patchStatus = status } }

    static var requests: [String] { lock.withLock { seen } }
    static var patchBodies: [Data] { lock.withLock { bodies } }
    static var isHolding: Bool { lock.withLock { held != nil } }

    static func days(_ hub: String, _ category: String) -> Int? { lock.withLock { hubs[hub]?[category] } }
    static func set(_ hub: String, _ category: String, _ days: Int) { lock.withLock { hubs[hub]?[category] = days } }

    /// Hold the next `METHOD /path`.
    static func hold(_ request: String) { lock.withLock { holding = request } }

    static func release() {
        let respond = lock.withLock { () -> (() -> Void)? in
            defer { held = nil }
            return held
        }
        respond?()
    }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == host }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let method = request.httpMethod ?? "GET"
        let path = request.url?.path ?? ""
        let key = "\(method) \(path)"
        let body = Self.body(of: request)
        let hold = Self.lock.withLock { () -> Bool in
            Self.seen.append(key)
            if method == "PATCH" { Self.bodies.append(body) }
            guard Self.holding == key else { return false }
            Self.holding = nil
            Self.held = { self.respond(method: method, path: path, body: body) }
            return true
        }
        if !hold { respond(method: method, path: path, body: body) }
    }

    private func respond(method: String, path: String, body: Data) {
        let (status, data, isLost) = Self.lock.withLock { () -> (Int, Data, Bool) in
            let (status, data) = Self.answer(method: method, path: path, body: body)
            let override = method == "PATCH" ? Self.patchStatus : nil
            return (override ?? status, data, Self.lost.contains(method))
        }
        if isLost {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    /// Called with `lock` held.
    private static func answer(method: String, path: String, body: Data) -> (Int, Data) {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count == 4, parts[0] == "api", parts[1] == "hubs", parts[3] == "retention",
              var rows = hubs[parts[2]] else {
            return (400, Data(#"{"error":"Hub context required"}"#.utf8))
        }
        let hub = parts[2]
        if method == "PATCH" {
            let sent = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["settings"] as? [[String: Any]]
            guard let sent, !sent.isEmpty else { return (400, Data(#"{"error":"Invalid body"}"#.utf8)) }
            for setting in sent {
                guard let category = setting["category"] as? String, let days = setting["retentionDays"] as? Int,
                      category != "security", category != "devices",
                      days >= (category == "audit_log" ? 730 : 30) else {
                    return (400, Data(#"{"error":"refused"}"#.utf8))
                }
                rows[category] = days
            }
            hubs[hub] = rows
        }
        let items = rows.map {
            #"{"hubId":"\#(hub)","category":"\#($0.key)","retentionDays":\#($0.value),"updatedAt":"2026-11-01T00:00:00.000Z","updatedBy":"aa"}"#
        }
        return (200, Data(#"{"settings":[\#(items.joined(separator: ","))]}"#.utf8))
    }

    private static func body(of request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let size = 4096
        var buffer = [UInt8](repeating: 0, count: size)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: size)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}
