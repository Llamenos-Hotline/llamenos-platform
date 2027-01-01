import Foundation
import XCTest
@testable import Llamenos

/// Reports the server accepts and other clients can open, and a triage queue that sends
/// only values the contract has (#4321, #4322, #4323, #2034).
@MainActor
final class ReportSubmissionTests: XCTestCase {

    private let testBaseURL = URL(string: "https://hub.example.org")!
    private let hubId = "hub-reports"

    override func setUp() {
        super.setUp()
        MockURLProtocol.reset()
        // The Rust FFI crypto state is process-global; start from a known state.
        CryptoService().lock()
    }

    override func tearDown() {
        MockURLProtocol.reset()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    // MARK: - What a report sends

    /// The title is the one part of a report the server can read, so nothing typed into a
    /// field may reach it — or any other part of the request outside the sealed content.
    func testNoAnswerOfATypedReportIsSentUnsealed() throws {
        let (crypto, authorPubkey, adminPubkey) = try makeAuthorAndAdminKeys()
        let answers = ["Jane Example, red jacket", "Corner of Fifth and Main"]
        let reportType = try reportType()

        let body = try ReportsViewModel.makeTypedReportBody(
            reportType: reportType,
            title: "  ",
            fieldValues: ["arrestee": .string(answers[0]), "location": .string(answers[1])],
            adminReaders: [adminPubkey],
            cryptoService: crypto
        )

        let sent = String(decoding: try APIService.makeWireEncoder().encode(body), as: UTF8.self)
        for answer in answers {
            XCTAssertFalse(sent.contains(answer), "an answer left the device unsealed: \(sent)")
        }
        XCTAssertTrue(body.title.hasPrefix(reportType.label), "an untitled report is named by its type: \(body.title)")
        XCTAssertEqual(body.reportTypeID, reportType.id)
        XCTAssertEqual(Set(body.readerEnvelopes.map(\.pubkey)), [authorPubkey, adminPubkey])

        let opened = try open(body, with: crypto)
        for answer in answers {
            XCTAssertTrue(opened.contains(answer), "the sealed content lost an answer: \(opened)")
        }
    }

    func testATypedReportKeepsTheTitleTheReporterTyped() throws {
        let (crypto, _, adminPubkey) = try makeAuthorAndAdminKeys()

        let body = try ReportsViewModel.makeTypedReportBody(
            reportType: try reportType(),
            title: " March on Saturday ",
            fieldValues: ["location": .string("Corner of Fifth and Main")],
            adminReaders: [adminPubkey],
            cryptoService: crypto
        )

        XCTAssertEqual(body.title, "March on Saturday")
    }

    /// A free-text report's content is a message: desktop, Android and the server's other
    /// readers open it as one, from `readerEnvelopes`.
    func testAFreeTextReportIsSealedAsAMessageForTheAuthorAndEveryAdmin() throws {
        let (crypto, authorPubkey, adminPubkey) = try makeAuthorAndAdminKeys()

        let body = try ReportsViewModel.makeReportBody(
            title: "Broken gate",
            category: nil,
            reportTypeId: nil,
            plaintext: "The gate on the north side is broken.",
            adminReaders: [adminPubkey],
            cryptoService: crypto
        )

        XCTAssertEqual(Set(body.readerEnvelopes.map(\.pubkey)), [authorPubkey, adminPubkey])
        XCTAssertEqual(try open(body, with: crypto), "The gate on the north side is broken.")
        XCTAssertNil(body.reportTypeID)
    }

    /// A report that cannot be sealed for the hub's admins is not sent, and says so.
    func testAReportThatCannotBeSealedThrowsAndSendsNothing() async throws {
        let (crypto, _, _) = try makeAuthorAndAdminKeys()
        // No hub chain service: sealing is stopped (#2963).
        let viewModel = ReportsViewModel(apiService: makeAPIService(cryptoService: crypto), cryptoService: crypto)

        do {
            try await viewModel.createReport(title: "Broken gate", category: nil, body: "text")
            XCTFail("a report that was not sent must not report success")
        } catch {
            XCTAssertEqual(MockURLProtocol.capturedRequests.filter { $0.httpMethod == "POST" }.count, 0)
        }
    }

    // MARK: - Report options

    func testReportTypesThatCannotBeLoadedAreReported() async throws {
        MockURLProtocol.requestHandler = { request in
            if request.url?.path.hasSuffix("/settings/cms/report-types") == true {
                return (500, Data(#"{"error":"boom"}"#.utf8))
            }
            return (200, Data(#"{"categories":["safety"]}"#.utf8))
        }
        let crypto = CryptoService()
        let viewModel = ReportsViewModel(apiService: makeAPIService(cryptoService: crypto), cryptoService: crypto)

        await viewModel.fetchFormOptions()

        XCTAssertNotNil(viewModel.formOptionsError)
        XCTAssertEqual(viewModel.categories, ["safety"])
    }

    /// Categories need a permission a reporter may not have; that hub simply offers none.
    func testRefusedCategoriesAreNotAnError() async throws {
        MockURLProtocol.requestHandler = { request in
            if request.url?.path.hasSuffix("/settings/cms/report-types") == true {
                return (200, Data(#"{"reportTypes":[]}"#.utf8))
            }
            return (403, Data(#"{"error":"Forbidden"}"#.utf8))
        }
        let crypto = CryptoService()
        let viewModel = ReportsViewModel(apiService: makeAPIService(cryptoService: crypto), cryptoService: crypto)

        await viewModel.fetchFormOptions()

        XCTAssertNil(viewModel.formOptionsError)
        XCTAssertEqual(viewModel.categories, [])
    }

    // MARK: - Triage

    func testEveryTriageFilterSendsAContractValue() async throws {
        MockURLProtocol.requestHandler = { _ in (200, Data(#"{"conversations":[],"total":0}"#.utf8)) }
        let crypto = CryptoService()
        let viewModel = TriageViewModel(apiService: makeAPIService(cryptoService: crypto), cryptoService: crypto)

        var sent: [String?] = []
        for filter in TriageStatusFilter.allCases {
            MockURLProtocol.capturedRequests = []
            await viewModel.filterByStatus(filter)
            let url = try XCTUnwrap(MockURLProtocol.capturedRequests.first?.url)
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
            sent.append(query?.first { $0.name == "conversionStatus" }?.value)
        }

        XCTAssertEqual(sent, [nil, "pending", "in_progress", "completed"])
    }

    func testOnlyCaseTypesThatAreNotArchivedAreOffered() async throws {
        let types = ProtocolFixtures.entityTypeListJSON([
            ProtocolFixtures.entityTypeJSON(id: "et-case", name: "arrest_case", category: "case"),
            ProtocolFixtures.entityTypeJSON(id: "et-event", name: "action", category: "event"),
        ])
        MockURLProtocol.requestHandler = { _ in (200, Data(types.utf8)) }
        let crypto = CryptoService()
        let viewModel = TriageViewModel(apiService: makeAPIService(cryptoService: crypto), cryptoService: crypto)

        let offered = try await viewModel.fetchCaseTypes()

        XCTAssertEqual(offered.map(\.id), ["et-case"])
    }

    func testConvertingSendsTheChosenCaseType() async throws {
        MockURLProtocol.requestHandler = { _ in (201, Data("{}".utf8)) }
        let crypto = CryptoService()
        let viewModel = TriageViewModel(apiService: makeAPIService(cryptoService: crypto), cryptoService: crypto)

        try await viewModel.convertToCase(report: try report(), entityTypeId: "et-case")

        XCTAssertEqual(
            MockURLProtocol.capturedRequests.map { $0.url?.path ?? "?" },
            ["/api/hubs/\(hubId)/records/convert-from-report"]
        )
        let sent = try XCTUnwrap(MockURLProtocol.capturedBodies.first)
        let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: sent) as? [String: Any])
        XCTAssertEqual(json["entityTypeId"] as? String, "et-case")
        XCTAssertEqual(json["reportId"] as? String, "report-1")
    }

    func testARefusedConversionThrows() async throws {
        MockURLProtocol.requestHandler = { _ in (403, Data(#"{"error":"Forbidden"}"#.utf8)) }
        let crypto = CryptoService()
        let viewModel = TriageViewModel(apiService: makeAPIService(cryptoService: crypto), cryptoService: crypto)

        do {
            try await viewModel.convertToCase(report: try report(), entityTypeId: "et-case")
            XCTFail("a refused conversion must not report success")
        } catch {}
    }

    // MARK: - Helpers

    /// The admin's keys first, then the author's, so the process-global FFI state holds
    /// the author's private key while a real admin pubkey is still there to seal to.
    private func makeAuthorAndAdminKeys() throws -> (CryptoService, author: String, admin: String) {
        let adminService = CryptoService()
        _ = try adminService.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        let adminPubkey = try XCTUnwrap(adminService.encryptionPubkeyHex)

        let authorService = CryptoService()
        _ = try authorService.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        let authorPubkey = try XCTUnwrap(authorService.encryptionPubkeyHex)

        XCTAssertNotEqual(adminPubkey, authorPubkey)
        return (authorService, authorPubkey, adminPubkey)
    }

    private func makeAPIService(cryptoService: CryptoService) -> APIService {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        let hubContext = HubContext()
        hubContext.setActiveHub(hubId)
        let apiService = APIService(
            cryptoService: cryptoService,
            hubContext: hubContext,
            sessionConfiguration: config
        )
        apiService.configure(baseURL: testBaseURL)
        return apiService
    }

    private func open(_ body: CreateReportBody, with crypto: CryptoService) throws -> String {
        try crypto.decryptMessage(
            encryptedContent: body.encryptedContent,
            readerEnvelopes: body.readerEnvelopes.map { RecipientEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey) }
        )
    }

    private func reportType() throws -> CMSReportTypeListResponseReportType {
        try APIService.makeResponseDecoder().decode(CMSReportTypeListResponseReportType.self, from: Data(#"""
        {"id":"type-1","hubId":"hub-reports","name":"field_report","label":"Field Report",
         "labelPlural":"Field Reports","description":"","category":"report","fields":[],"statuses":[],
         "defaultStatus":"open","closedStatuses":[],"numberingEnabled":false,
         "allowFileAttachments":true,"allowCaseConversion":true,"mobileOptimized":true,
         "isArchived":false,"isSystem":false,"createdAt":"2027-01-01T00:00:00.000Z",
         "updatedAt":"2027-01-01T00:00:00.000Z"}
        """#.utf8))
    }

    private func report() throws -> ReportConversation {
        try APIService.makeResponseDecoder().decode(ReportConversation.self, from: Data(#"""
        {"id":"report-1","channelType":"web","contactIdentifierHash":"aa","status":"waiting",
         "createdAt":"2027-01-01T00:00:00.000Z","updatedAt":"2027-01-01T00:00:00.000Z",
         "messageCount":0,"metadata":{"type":"report","conversionStatus":"pending"}}
        """#.utf8))
    }
}
