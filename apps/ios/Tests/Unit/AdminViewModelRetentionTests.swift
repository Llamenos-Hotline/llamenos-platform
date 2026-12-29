import Foundation
import XCTest
@testable import Llamenos

/// The retention screen (#3507, #2240). It called the hub-less `GET /api/retention`, which the
/// worker answers with `400 "Hub context required"`, and read and sent `categories` where the
/// route's schemas (`retentionSettingsResponseSchema`, `updateRetentionBodySchema`) use
/// `settings`. The generated `RetentionSettingsResponse` / `UpdateRetentionBody` carry that shape.
@MainActor
final class AdminViewModelRetentionTests: XCTestCase {

    private let testBaseURL = URL(string: "https://hub.example.org")!
    private let hubId = "hub-1"

    private static func settingsJSON(_ rows: [(String, Int)]) -> Data {
        let items = rows.map {
            #"{"hubId":"hub-1","category":"\#($0.0)","retentionDays":\#($0.1),"updatedAt":"2026-11-01T00:00:00.000Z","updatedBy":"aa"}"#
        }
        return Data(#"{"settings":[\#(items.joined(separator: ","))]}"#.utf8)
    }

    override func tearDown() {
        MockURLProtocol.reset()
        super.tearDown()
    }

    func testLoadReadsTheActiveHubsSettingsFromTheHubPath() async {
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { _ in (200, Self.settingsJSON([("notes", 90), ("audit_log", 365)])) }
        let (viewModel, hubContext) = makeViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        await viewModel.loadRetentionSettings()

        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(MockURLProtocol.capturedRequests.map { $0.url?.path }, ["/api/hubs/\(hubId)/retention"])
        XCTAssertEqual(MockURLProtocol.capturedRequests.first?.httpMethod, "GET")
        XCTAssertEqual(viewModel.retentionSettings.map(\.category), ["notes", "audit_log"])
        XCTAssertEqual(viewModel.retentionSettings.map(\.retentionDays), [90, 365])
    }

    func testSaveSendsSettingsToTheHubPathAndShowsWhatTheHubThenHolds() async throws {
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { request in
            request.httpMethod == "PATCH"
                ? (200, Self.settingsJSON([("notes", 120), ("audit_log", 365)]))
                : (200, Self.settingsJSON([("notes", 90), ("audit_log", 365)]))
        }
        let (viewModel, hubContext) = makeViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }
        await viewModel.loadRetentionSettings()

        viewModel.retentionSettings[0].retentionDays = 120
        await viewModel.saveRetentionSettings()

        XCTAssertNil(viewModel.errorMessage)
        let index = try XCTUnwrap(MockURLProtocol.capturedRequests.firstIndex { $0.httpMethod == "PATCH" })
        XCTAssertEqual(MockURLProtocol.capturedRequests[index].url?.path, "/api/hubs/\(hubId)/retention")
        let body = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: MockURLProtocol.capturedBodies[index]) as? [String: Any]
        )
        // updateRetentionBodySchema reads `settings` and nothing else.
        XCTAssertEqual(Set(body.keys), ["settings"], "got \(body)")
        let sent = try XCTUnwrap(body["settings"] as? [[String: Any]])
        XCTAssertEqual(sent.compactMap { $0["category"] as? String }, ["notes", "audit_log"])
        XCTAssertEqual(sent.compactMap { $0["retentionDays"] as? Int }, [120, 365])
        XCTAssertEqual(viewModel.retentionSettings.map(\.retentionDays), [120, 365])
    }

    func testARejectedLoadIsAnErrorNotAnEmptyList() async {
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { _ in (400, Data(#"{"error":"Hub context required"}"#.utf8)) }
        let (viewModel, hubContext) = makeViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        await viewModel.loadRetentionSettings()

        XCTAssertNotNil(viewModel.errorMessage, "the failure reaches the screen")
        XCTAssertFalse(viewModel.isLoadingRetention)
        XCTAssertTrue(viewModel.retentionSettings.isEmpty)
    }

    func testARejectedSaveIsAnError() async {
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { request in
            request.httpMethod == "PATCH"
                ? (400, Data(#"{"error":"below the platform floor"}"#.utf8))
                : (200, Self.settingsJSON([("notes", 90)]))
        }
        let (viewModel, hubContext) = makeViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }
        await viewModel.loadRetentionSettings()

        viewModel.retentionSettings[0].retentionDays = 1
        await viewModel.saveRetentionSettings()

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertNil(viewModel.successMessage)
        XCTAssertFalse(viewModel.isSavingRetention)
    }

    private func makeViewModel() -> (AdminViewModel, HubContext) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let hubContext = HubContext()
        let cryptoService = CryptoService()
        let apiService = APIService(
            cryptoService: cryptoService,
            hubContext: hubContext,
            sessionConfiguration: config
        )
        apiService.configure(baseURL: testBaseURL)
        return (AdminViewModel(apiService: apiService, cryptoService: cryptoService), hubContext)
    }
}
