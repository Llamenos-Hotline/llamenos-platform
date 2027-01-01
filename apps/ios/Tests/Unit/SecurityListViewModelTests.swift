import Foundation
import XCTest
@testable import Llamenos

/// The devices, sessions and security history screens never show a failed read as an
/// account with nothing in it (#4310).
@MainActor
final class SecurityListViewModelTests: XCTestCase {

    override func tearDown() {
        MockURLProtocol.reset()
        super.tearDown()
    }

    func testDevicesSayAFailedReadAndOnlyASuccessfulOneSaysNone() async throws {
        try await assertFailedThenEmpty(
            SecurityListViewModel<SharedDevice>.devices(makeAPI()), path: "/api/devices", emptyBody: #"{"devices":[]}"#
        )
    }

    func testSessionsSayAFailedReadAndOnlyASuccessfulOneSaysNone() async throws {
        try await assertFailedThenEmpty(
            SecurityListViewModel<Session>.sessions(makeAPI()), path: "/api/sessions", emptyBody: #"{"sessions":[]}"#
        )
    }

    func testSecurityHistorySaysAFailedReadAndOnlyASuccessfulOneSaysNone() async throws {
        try await assertFailedThenEmpty(
            SecurityListViewModel<SecurityEventListResponseEvent>.events(makeAPI()), path: "/api/security-events", emptyBody: #"{"events":[],"total":0}"#
        )
    }

    private func assertFailedThenEmpty<Row>(
        _ viewModel: SecurityListViewModel<Row>, path: String, emptyBody: String,
        file: StaticString = #filePath, line: UInt = #line
    ) async throws {
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { _ in (403, Data(#"{"error":"Forbidden"}"#.utf8)) }

        await viewModel.reload()

        guard case .failed = viewModel.phase else {
            return XCTFail("showed \(viewModel.phase) after a failed read", file: file, line: line)
        }

        MockURLProtocol.requestHandler = { _ in (200, Data(emptyBody.utf8)) }
        await viewModel.reload()

        XCTAssertEqual(viewModel.phase, .empty, file: file, line: line)
        XCTAssertEqual(
            MockURLProtocol.capturedRequests.map { $0.url?.path }, [path, path], file: file, line: line
        )
    }

    private func makeAPI() throws -> APIService {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let api = APIService(
            cryptoService: CryptoService(),
            hubContext: HubContext(),
            sessionConfiguration: config
        )
        try api.configure(hubURLString: "https://security-lists.test")
        return api
    }
}
