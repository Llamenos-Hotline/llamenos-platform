import Foundation
import XCTest
@testable import Llamenos

/// The triage queue names its rows by the browsed hub's report types, never another's (#4347).
@MainActor
final class TriageHubScopeTests: XCTestCase {

    override func tearDown() {
        MockURLProtocol.reset()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    func testReportTypesAnsweredAfterAHubChangeAreNotShown() async throws {
        let hubContext = HubContext()
        hubContext.setActiveHub("hub-a")
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { request in
            let path = request.url?.path ?? ""
            guard path.hasSuffix("/settings/cms/report-types") else {
                return (200, Data(#"{"conversations":[],"total":0}"#.utf8))
            }
            let hub = path.split(separator: "/")[2]
            // Hub B's types are still being read when the user goes back to hub A.
            if hub == "hub-b" { hubContext.setActiveHub("hub-a") }
            return (200, Data(Self.reportTypes(hub: String(hub)).utf8))
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let cryptoService = CryptoService()
        let apiService = APIService(
            cryptoService: cryptoService, hubContext: hubContext, sessionConfiguration: config
        )
        try apiService.configure(hubURLString: "https://triage-hub-scope.test")
        let viewModel = TriageViewModel(apiService: apiService, cryptoService: cryptoService)

        await viewModel.loadReports()
        XCTAssertEqual(viewModel.reportTypes.map(\.hubID), ["hub-a"])

        hubContext.setActiveHub("hub-b")
        await viewModel.loadReports()

        XCTAssertEqual(viewModel.reportTypes.map(\.hubID), [], "neither hub A's old types nor hub B's late ones")
    }

    /// A filter read that ends after a hub switch leaves the new hub's queue loading, not empty.
    func testAFilterReadEndingAfterAHubChangeLeavesTheNewHubsReadLoading() async throws {
        let hubContext = HubContext()
        hubContext.setActiveHub("hub-a")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [HeldQueueStubURLProtocol.self]
        let cryptoService = CryptoService()
        let apiService = APIService(
            cryptoService: cryptoService, hubContext: hubContext, sessionConfiguration: config
        )
        try apiService.configure(hubURLString: "https://triage-hub-scope.test")
        let viewModel = TriageViewModel(apiService: apiService, cryptoService: cryptoService)
        HeldQueueStubURLProtocol.reset()
        await viewModel.loadReports()

        let filterArrived = expectation(description: "hub A's filtered queue is being read")
        HeldQueueStubURLProtocol.hold("/hubs/hub-a/reports") { filterArrived.fulfill() }
        let filter = Task { await viewModel.filterByStatus(.all) }
        await fulfillment(of: [filterArrived], timeout: 5)

        hubContext.setActiveHub("hub-b")
        let reloadArrived = expectation(description: "hub B's queue is being read")
        HeldQueueStubURLProtocol.hold("/hubs/hub-b/reports") { reloadArrived.fulfill() }
        let reload = Task { await viewModel.loadReports() }
        await fulfillment(of: [reloadArrived], timeout: 5)

        HeldQueueStubURLProtocol.release("/hubs/hub-a/reports")
        await filter.value
        XCTAssertTrue(viewModel.isLoading, "hub B's queue is still being read")

        HeldQueueStubURLProtocol.release("/hubs/hub-b/reports")
        await reload.value
        XCTAssertFalse(viewModel.isLoading)
    }

    /// `cmsReportTypeListResponseSchema`, with one type of `hub`.
    private nonisolated static func reportTypes(hub: String) -> String {
        #"{"reportTypes":[{"id":"type-\#(hub)","hubId":"\#(hub)","name":"incident","label":"Incident","# +
            #""labelPlural":"Incidents","description":"","category":"report","fields":[],"statuses":[],"# +
            #""defaultStatus":"open","closedStatuses":[],"numberingEnabled":false,"allowFileAttachments":true,"# +
            #""allowCaseConversion":true,"mobileOptimized":true,"isArchived":false,"isSystem":false,"# +
            #""createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}]}"#
    }
}

// MARK: - HeldQueueStubURLProtocol

/// Answers every request with an empty list, except one held until the test releases it.
private final class HeldQueueStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var holds: [String: () -> Void] = [:]
    private static var held: [String: () -> Void] = [:]

    static func reset() {
        lock.lock()
        defer { lock.unlock() }
        holds = [:]
        held = [:]
    }

    /// Leave the next request whose path ends in `suffix` unanswered until ``release(_:)``;
    /// `onArrival` runs once it is in flight.
    static func hold(_ suffix: String, onArrival: @escaping () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        holds[suffix] = onArrival
    }

    static func release(_ suffix: String) {
        lock.lock()
        let answer = held.removeValue(forKey: suffix)
        lock.unlock()
        answer?()
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        Self.lock.lock()
        let suffix = Self.holds.keys.first { path.hasSuffix($0) }
        let onArrival = suffix.flatMap { Self.holds.removeValue(forKey: $0) }
        if let suffix { Self.held[suffix] = { self.answer() } }
        Self.lock.unlock()

        if let onArrival { onArrival() } else { answer() }
    }

    private func answer() {
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"conversations":[],"total":0,"reportTypes":[]}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
