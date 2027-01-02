import Foundation
import XCTest
@testable import Llamenos

/// A case's timeline, contacts and evidence never show a failed read as an empty list, and a
/// failed action on the case says so (#4310).
@MainActor
final class CaseDetailLoadTests: XCTestCase {

    override func setUp() {
        super.setUp()
        MockURLProtocol.reset()
        CryptoService().lock()
    }

    override func tearDown() {
        MockURLProtocol.reset()
        CryptoService().lock()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    private static let refused = (status: 403, body: #"{"error":"Forbidden"}"#)

    private func makeViewModel(crypto: CryptoService = CryptoService()) throws -> CaseManagementViewModel {
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        let hubContext = HubContext()
        hubContext.setActiveHub(CaseServer.hubId)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockURLProtocol.self]
        let api = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: configuration)
        try api.configure(hubURLString: "https://case-detail.test")
        return CaseManagementViewModel(apiService: api, cryptoService: crypto)
    }

    func testAFailedTimelineIsNotAnEmptyOne() async throws {
        let viewModel = try makeViewModel()
        let record = try CaseServer.record()
        var answers = CaseServer.Answers()
        answers.interactions = Self.refused
        CaseServer.serve(answers)

        await viewModel.loadInteractions(for: record)

        assertFailed(viewModel.timeline.phase(for: record.id))

        CaseServer.serve(CaseServer.Answers())
        await viewModel.loadInteractions(for: record)

        XCTAssertEqual(viewModel.timeline.phase(for: record.id), .empty)
    }

    func testFailedContactsAreNotNoContacts() async throws {
        let viewModel = try makeViewModel()
        let record = try CaseServer.record()
        var answers = CaseServer.Answers()
        answers.contacts = Self.refused
        CaseServer.serve(answers)

        await viewModel.loadContacts(for: record)

        assertFailed(viewModel.contacts.phase(for: record.id))

        CaseServer.serve(CaseServer.Answers())
        await viewModel.loadContacts(for: record)

        XCTAssertEqual(viewModel.contacts.phase(for: record.id), .empty)
    }

    func testFailedEvidenceIsNotNoEvidence() async throws {
        let viewModel = try makeViewModel()
        let record = try CaseServer.record()
        var answers = CaseServer.Answers()
        answers.evidence = Self.refused
        CaseServer.serve(answers)

        await viewModel.loadEvidence(for: record)

        assertFailed(viewModel.evidence.phase(for: record.id))

        CaseServer.serve(CaseServer.Answers())
        await viewModel.loadEvidence(for: record)

        XCTAssertEqual(viewModel.evidence.phase(for: record.id), .empty)
    }

    func testAFailedReReadKeepsTheRowsAndSaysItFailed() async throws {
        let viewModel = try makeViewModel()
        let record = try CaseServer.record()
        var answers = CaseServer.Answers()
        answers.contacts = (200, #"{"contacts":[{"caseId":"rec-1","contactId":"c-1","role":"caller","addedAt":"2026-03-15T10:00:00.000Z","addedBy":"x"}]}"#)
        CaseServer.serve(answers)
        await viewModel.loadContacts(for: record)
        answers.contacts = Self.refused
        CaseServer.serve(answers)

        await viewModel.loadContacts(for: record)

        XCTAssertEqual(viewModel.contacts.phase(for: record.id), .content)
        XCTAssertEqual(viewModel.contacts.rows.map(\.contactId), ["c-1"])
        XCTAssertNotNil(viewModel.contacts.load.failure)
    }

    /// One case's rows are never shown under another, including while the other's are read
    /// and after that read fails.
    func testAnotherCasesRowsAreNeverShown() async throws {
        let viewModel = try makeViewModel()
        var answers = CaseServer.Answers()
        answers.contacts = (200, #"{"contacts":[{"caseId":"rec-1","contactId":"c-1","role":"caller","addedAt":"2026-03-15T10:00:00.000Z","addedBy":"x"}]}"#)
        CaseServer.serve(answers)
        await viewModel.loadContacts(for: try CaseServer.record())
        let other = try CaseServer.record(id: "rec-2")

        XCTAssertEqual(viewModel.contacts.phase(for: other.id), .loading, "nothing has been read for it yet")

        await viewModel.loadContacts(for: other)

        assertFailed(viewModel.contacts.phase(for: other.id))
        XCTAssertTrue(viewModel.contacts.rows.isEmpty)
    }

    func testAFailedAssignmentIsReported() async throws {
        let crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        let viewModel = try makeViewModel(crypto: crypto)
        var answers = CaseServer.Answers()
        answers.assign = 403
        CaseServer.serve(answers)

        await viewModel.assignToMe(record: try CaseServer.record())
        XCTAssertNotNil(viewModel.errorMessage)

        viewModel.errorMessage = nil
        await viewModel.unassignFromMe(record: try CaseServer.record())
        XCTAssertNotNil(viewModel.errorMessage)
    }

    /// A status change that cannot learn who reads the case is refused, and says so.
    func testAFailedStatusChangeIsReported() async throws {
        let crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        let viewModel = try makeViewModel(crypto: crypto)
        CaseServer.serve(CaseServer.Answers())
        viewModel.decryptedSummaries[CaseServer.recordId] = DecryptedSummary(
            title: "t", description: nil, status: "open", severity: nil, plaintext: #"{"title":"t","status":"open"}"#
        )

        await viewModel.updateStatus(record: try CaseServer.record(), newStatus: "closed")

        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertTrue(MockURLProtocol.capturedRequests.allSatisfy { $0.httpMethod == "GET" })
    }

    private func assertFailed(_ phase: ListPhase, file: StaticString = #filePath, line: UInt = #line) {
        guard case .failed = phase else {
            return XCTFail("showed \(phase) after a failed read", file: file, line: line)
        }
    }
}
