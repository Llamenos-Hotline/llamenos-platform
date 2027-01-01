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

    /// `cmsReportTypeListResponseSchema`, with one type of `hub`.
    private nonisolated static func reportTypes(hub: String) -> String {
        #"{"reportTypes":[{"id":"type-\#(hub)","hubId":"\#(hub)","name":"incident","label":"Incident","# +
            #""labelPlural":"Incidents","description":"","category":"report","fields":[],"statuses":[],"# +
            #""defaultStatus":"open","closedStatuses":[],"numberingEnabled":false,"allowFileAttachments":true,"# +
            #""allowCaseConversion":true,"mobileOptimized":true,"isArchived":false,"isSystem":false,"# +
            #""createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}]}"#
    }
}
