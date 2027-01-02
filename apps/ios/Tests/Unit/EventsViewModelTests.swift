import Foundation
import XCTest
@testable import Llamenos

/// Events are case records whose entity type has category `event`: sealed into the record's
/// summary, the way desktop and Android write them (#3468), with a status that can change and
/// sub-events filed under their parent (#4330), and load failures that never look like empty
/// lists (#4310).
@MainActor
final class EventsViewModelTests: XCTestCase {

    private let server = EventsServer()
    private var hubId: String { VerifiedHubFixture.hubId }
    /// `APIService.hubChain` is weak, as `AppState` owns the service; the test owns it here.
    private var hubChain: HubChainService?

    private var crypto = CryptoService()
    private var author = ""
    private var account = ""
    private var adminReader = ""
    private var hubContext = HubContext()

    override func setUp() async throws {
        try await super.setUp()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        KeychainService().delete(key: KeychainKey.hubChainAnchors)
        // The Rust FFI crypto state is process-global: the admin's keypair is generated
        // first, so the state ends up holding the author's.
        CryptoService().lock()
        let admin = CryptoService()
        _ = try admin.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        adminReader = try XCTUnwrap(admin.encryptionPubkeyHex)
        crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        author = try XCTUnwrap(crypto.encryptionPubkeyHex)
        account = try XCTUnwrap(crypto.signingPubkeyHex)
        server.adminReader = adminReader
        EventsServerURLProtocol.server = server
    }

    override func tearDown() async throws {
        EventsServerURLProtocol.server = nil
        hubChain = nil
        KeychainService().delete(key: KeychainKey.hubChainAnchors)
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        CryptoService().lock()
        try await super.tearDown()
    }

    // MARK: - Reading and writing like the other clients

    func testAnEventIsCreatedAsASealedRecordAndNothingGoesToTheEventsTable() async throws {
        let viewModel = try await loadedViewModel()

        let created = await viewModel.createEvent(
            entityTypeId: "et-event",
            title: "community meeting",
            description: "bring water",
            startDate: Date(timeIntervalSince1970: 1_800_000_000),
            endDate: Date(timeIntervalSince1970: 1_800_003_600),
            location: "north entrance"
        )

        XCTAssertTrue(created, viewModel.errorMessage ?? "")
        let post = try XCTUnwrap(server.writes.first)
        XCTAssertEqual(server.writes.count, 1)
        XCTAssertEqual(post.method, "POST")
        XCTAssertEqual(post.path, "/api/hubs/\(hubId)/records")
        XCTAssertEqual(post.body["entityTypeId"] as? String, "et-event")
        XCTAssertEqual(post.body["assignedTo"] as? [String], [account])
        XCTAssertNil(post.body["parentRecordId"])
        XCTAssertFalse(
            server.paths.contains { $0 == "/api/hubs/\(hubId)/events" },
            "the events table holds what no other client reads"
        )
        for clear in ["title", "description", "location", "startDate", "endDate", "status"] {
            XCTAssertNil(post.body[clear], "\(clear) must travel only inside the sealed summary")
        }

        XCTAssertEqual(
            Set(try envelopePubkeys(post.body["summaryEnvelopes"])), [author, adminReader],
            "the author and every hub admin read the event; the server adds no reader"
        )
        let summary = try openSummary(post.body)
        XCTAssertEqual(summary["title"] as? String, "community meeting")
        XCTAssertEqual(summary["description"] as? String, "bring water")
        XCTAssertEqual(summary["status"] as? String, "open")
        XCTAssertEqual(summary["location"] as? String, "north entrance")
        XCTAssertEqual(summary["startDate"] as? String, "2027-01-15T08:00:00Z")
        XCTAssertEqual(summary["endDate"] as? String, "2027-01-15T09:00:00Z")

        XCTAssertEqual(viewModel.events.map { viewModel.displayTitle(for: $0) }, ["community meeting"])
    }

    /// The other clients seal a title and status and no dates: that is an event too.
    func testAnEventAnotherClientWroteIsListedAndOpened() async throws {
        try server.seed(id: "evt-desktop", type: "et-event", summary: #"{"title":"Vigil","status":"closed"}"#, crypto: crypto)

        let viewModel = try await loadedViewModel()

        let event = try XCTUnwrap(viewModel.events.first)
        XCTAssertEqual(viewModel.displayTitle(for: event), "Vigil")
        XCTAssertEqual(viewModel.statusDef(for: event)?.label, "Closed")
        XCTAssertNil(viewModel.summaries[event.id]?.startDate)
        XCTAssertEqual(viewModel.totalEvents, 1)
    }

    func testEventsOfEveryEventTypeAreListedNewestFirst() async throws {
        server.secondEventType = true
        try server.seed(id: "evt-old", type: "et-event", summary: #"{"title":"old","status":"open"}"#, crypto: crypto, updatedAt: "2026-01-01T00:00:00Z")
        try server.seed(id: "evt-new", type: "et-rally", summary: #"{"title":"new","status":"open"}"#, crypto: crypto, updatedAt: "2026-03-01T00:00:00Z")
        try server.seed(id: "case-1", type: "et-case", summary: #"{"title":"a case","status":"open"}"#, crypto: crypto)

        let viewModel = try await loadedViewModel()

        XCTAssertEqual(viewModel.events.map(\.id), ["evt-new", "evt-old"])
        XCTAssertEqual(viewModel.totalEvents, 2)
    }

    // MARK: - Sub-events

    func testASubEventIsFiledUnderItsParentAndListedThere() async throws {
        try server.seed(id: "evt-parent", type: "et-event", summary: #"{"title":"march","status":"open"}"#, crypto: crypto)
        try server.seed(id: "case-1", type: "et-case", summary: #"{"title":"arrest","status":"open"}"#, crypto: crypto, parent: "evt-parent")
        let viewModel = try await loadedViewModel()
        let parent = try XCTUnwrap(viewModel.events.first { $0.id == "evt-parent" })
        await viewModel.selectEvent(parent)
        XCTAssertTrue(viewModel.subEvents.isEmpty, "precondition")

        let created = await viewModel.createEvent(
            entityTypeId: "et-event",
            title: "rest stop",
            description: nil,
            startDate: Date(timeIntervalSince1970: 1_800_000_000),
            endDate: nil,
            location: nil,
            parent: parent
        )

        XCTAssertTrue(created, viewModel.errorMessage ?? "")
        XCTAssertEqual(server.writes.last?.body["parentRecordId"] as? String, "evt-parent")
        XCTAssertEqual(viewModel.subEvents.map { viewModel.displayTitle(for: $0) }, ["rest stop"])
        XCTAssertEqual(viewModel.linkedCases.map(\.id), ["case-1"], "a case under the event is not a sub-event")
    }

    // MARK: - Status

    func testAStatusChangeResealsTheSummaryAndKeepsWhatItDoesNotRead() async throws {
        try server.seed(
            id: "evt-1", type: "et-event",
            summary: #"{"title":"march","status":"open","startDate":"2026-05-01T10:00:00Z","fromAnotherClient":"kept"}"#,
            crypto: crypto
        )
        let viewModel = try await loadedViewModel()
        let event = try XCTUnwrap(viewModel.events.first)
        await viewModel.selectEvent(event)

        let changed = await viewModel.updateStatus(of: event, to: "closed")

        XCTAssertTrue(changed, viewModel.errorMessage ?? "")
        let patch = try XCTUnwrap(server.writes.first)
        XCTAssertEqual(patch.method, "PATCH")
        XCTAssertEqual(patch.path, "/api/hubs/\(hubId)/records/evt-1")
        XCTAssertNil(patch.body["status"], "the server holds no status")
        XCTAssertEqual(patch.body["statusChangeTypeHash"] as? String, CaseTriage.statusChangeType)
        XCTAssertNotNil(patch.body["statusChangeContent"])
        let summary = try openSummary(patch.body)
        XCTAssertEqual(summary["status"] as? String, "closed")
        XCTAssertEqual(summary["title"] as? String, "march")
        XCTAssertEqual(summary["startDate"] as? String, "2026-05-01T10:00:00Z")
        XCTAssertEqual(summary["fromAnotherClient"] as? String, "kept")
        XCTAssertEqual(viewModel.statusDef(for: viewModel.latest(event))?.value, "closed")
        XCTAssertEqual(viewModel.statusDef(for: try XCTUnwrap(viewModel.events.first))?.value, "closed")
    }

    func testAFailedStatusChangeSaysSoAndKeepsTheOldStatus() async throws {
        try server.seed(id: "evt-1", type: "et-event", summary: #"{"title":"march","status":"open"}"#, crypto: crypto)
        let viewModel = try await loadedViewModel()
        let event = try XCTUnwrap(viewModel.events.first)
        server.failing = { method, _ in method == "PATCH" }

        let changed = await viewModel.updateStatus(of: event, to: "closed")

        XCTAssertFalse(changed)
        XCTAssertNotNil(viewModel.errorMessage)
        XCTAssertEqual(viewModel.statusDef(for: event)?.value, "open")
    }

    // MARK: - Failed loads are not empty lists

    func testAFailedListLoadIsNotAnEmptyList() async throws {
        try server.seed(id: "evt-1", type: "et-event", summary: #"{"title":"march","status":"open"}"#, crypto: crypto)
        server.failing = { _, url in url.path.hasSuffix("/records") }

        let viewModel = try await loadedViewModel()

        XCTAssertTrue(viewModel.events.isEmpty)
        XCTAssertNotNil(viewModel.eventsLoadError, "the screen draws this, not \"No Events\"")

        server.failing = { _, _ in false }
        await viewModel.loadEvents()

        XCTAssertNil(viewModel.eventsLoadError)
        XCTAssertEqual(viewModel.events.map(\.id), ["evt-1"])
    }

    func testAFailedSubEventLoadIsNotNoSubEventsAndCanBeRetried() async throws {
        try server.seed(id: "evt-1", type: "et-event", summary: #"{"title":"march","status":"open"}"#, crypto: crypto)
        try server.seed(id: "evt-2", type: "et-event", summary: #"{"title":"stop","status":"open"}"#, crypto: crypto, parent: "evt-1")
        let viewModel = try await loadedViewModel()
        let event = try XCTUnwrap(viewModel.events.first { $0.id == "evt-1" })
        server.failing = { _, url in url.query?.contains("parentRecordId=") == true }

        await viewModel.selectEvent(event)

        guard case .failed = viewModel.childrenState else {
            return XCTFail("a failed request read as \(viewModel.childrenState)")
        }
        XCTAssertEqual(viewModel.reportsState, .loaded, "the other request answered")

        server.failing = { _, _ in false }
        await viewModel.loadChildren(of: event)

        XCTAssertEqual(viewModel.childrenState, .loaded)
        XCTAssertEqual(viewModel.subEvents.map(\.id), ["evt-2"])
    }

    func testAFailedReportLoadIsNotNoReports() async throws {
        try server.seed(id: "evt-1", type: "et-event", summary: #"{"title":"march","status":"open"}"#, crypto: crypto)
        let viewModel = try await loadedViewModel()
        server.failing = { _, url in url.path.hasSuffix("/reports") }

        await viewModel.selectEvent(try XCTUnwrap(viewModel.events.first))

        guard case .failed = viewModel.reportsState else {
            return XCTFail("a failed request read as \(viewModel.reportsState)")
        }
        XCTAssertEqual(viewModel.childrenState, .loaded)
    }

    // MARK: - No active hub

    /// The user is removed from the hub, or logs out, with the create sheet already open.
    func testCreatingAnEventWithNoActiveHubSaysSoAndSendsNothing() async throws {
        let viewModel = try await loadedViewModel()
        hubContext.clearActiveHub()

        let created = await viewModel.createEvent(
            entityTypeId: "et-event",
            title: "community meeting",
            description: nil,
            startDate: Date(timeIntervalSince1970: 1_800_000_000),
            endDate: nil,
            location: nil
        )

        XCTAssertFalse(created, "an event that was not saved must not report success")
        XCTAssertTrue(server.writes.isEmpty, "with no hub there is no hub-owned path to write to")
        XCTAssertEqual(viewModel.errorMessage, APIError.noActiveHub.errorDescription)
    }

    // MARK: - Helpers

    private func loadedViewModel() async throws -> EventsViewModel {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [EventsServerURLProtocol.self]
        hubContext = HubContext()
        hubContext.setActiveHub(hubId)
        let apiService = APIService(cryptoService: crypto, hubContext: hubContext, sessionConfiguration: config)
        try apiService.configure(hubURLString: "https://events.test")
        let chain = HubChainService(apiService: apiService, cryptoService: crypto, keychainService: KeychainService())
        apiService.hubChain = chain
        hubChain = chain

        let viewModel = EventsViewModel(apiService: apiService, cryptoService: crypto)
        await viewModel.loadInitial()
        XCTAssertEqual(viewModel.loadState, .ready)
        return viewModel
    }

    private func openSummary(_ body: [String: Any]) throws -> [String: Any] {
        let envelopes = try XCTUnwrap(body["summaryEnvelopes"] as? [[String: String]])
        let plaintext = try crypto.openCase(
            purpose: .summary,
            encryptedContent: try XCTUnwrap(body["encryptedSummary"] as? String),
            envelopes: envelopes.map { RecipientEnvelope(ct: $0["ct"] ?? "", enc: $0["enc"] ?? "", pubkey: $0["pubkey"] ?? "") }
        )
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(plaintext.utf8)) as? [String: Any])
    }

    private func envelopePubkeys(_ value: Any?) throws -> [String] {
        try XCTUnwrap(value as? [[String: String]]).compactMap { $0["pubkey"] }
    }
}

// MARK: - EventsServer

/// The routes the Events screen uses, over an in-memory record list, as
/// `apps/worker/routes/records.ts` answers them.
private final class EventsServer: @unchecked Sendable {
    struct Write {
        let method: String
        let path: String
        let body: [String: Any]
    }

    private let lock = NSLock()
    private var records: [[String: Any]] = []
    private var seenPaths: [String] = []
    private var seenWrites: [Write] = []
    private var created = 0

    var adminReader = ""
    var secondEventType = false
    var failing: (String, URL) -> Bool = { _, _ in false }

    var paths: [String] { lock.withLock { seenPaths } }
    var writes: [Write] { lock.withLock { seenWrites } }

    @MainActor
    func seed(
        id: String,
        type: String,
        summary: String,
        crypto: CryptoService,
        parent: String? = nil,
        updatedAt: String = "2026-02-01T00:00:00Z"
    ) throws {
        let sealed = try crypto.sealCase(purpose: .summary, plaintext: summary, readerPubkeys: [])
        var fields: [String: Any] = [
            "entityTypeId": type,
            "encryptedSummary": sealed.encryptedContent,
            "summaryEnvelopes": sealed.envelopes.map { ["pubkey": $0.pubkey, "enc": $0.enc, "ct": $0.ct] },
        ]
        if let parent { fields["parentRecordId"] = parent }
        lock.withLock { records.append(Self.record(id: id, fields: fields, updatedAt: updatedAt)) }
    }

    private static func record(id: String, fields: [String: Any], updatedAt: String) -> [String: Any] {
        var record: [String: Any] = [
            "id": id,
            "hubId": VerifiedHubFixture.hubId,
            "assignedTo": [String](),
            "blindIndexes": [String: String](),
            "contactCount": 0,
            "fileCount": 0,
            "interactionCount": 0,
            "reportCount": 0,
            "eventIds": [String](),
            "reportIds": [String](),
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": updatedAt,
            "createdBy": "creator",
        ]
        record.merge(fields) { _, new in new }
        return record
    }

    func answer(_ request: URLRequest, body: Data?) -> (Int, Data) {
        lock.lock()
        defer { lock.unlock() }
        guard let url = request.url else { return (400, Data()) }
        let method = request.httpMethod ?? "GET"
        let path = url.path
        seenPaths.append(path)
        if failing(method, url) { return (500, Data(#"{"error":"Internal Server Error"}"#.utf8)) }

        let hub = "/api/hubs/\(VerifiedHubFixture.hubId)"
        let sent = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { query.first { $0.name == name }?.value }

        if path == "\(hub)/settings/cms/case-management" { return json(["enabled": true]) }
        if path == "\(hub)/settings/cms/entity-types" { return (200, Data(entityTypes.utf8)) }
        if path == "\(hub)/readers" {
            return json(["hubId": VerifiedHubFixture.hubId, "purpose": "admin", "recipients": [adminReader]])
        }
        if path == "\(hub)/chain" { return json(["links": VerifiedHubFixture.links, "hasMore": false]) }
        if path.hasSuffix("/sigchain") {
            let parts = path.split(separator: "/")
            let links = VerifiedHubFixture.userChain(String(parts[parts.count - 2]))
            return json(["links": links.map(servedSigchainRecord)])
        }
        if path.hasSuffix("/identity/members") { return json(["members": [Any]()]) }
        if path.hasSuffix("/envelope-recipients") {
            return json(["summary": [String](), "fields": [String](), "pii": [String]()])
        }
        if path.hasSuffix("/reports") { return json(["links": [Any]()]) }

        if path == "\(hub)/records", method == "GET" {
            let matching = records.filter { record in
                if let type = value("entityTypeId"), record["entityTypeId"] as? String != type { return false }
                if let parent = value("parentRecordId"), record["parentRecordId"] as? String != parent { return false }
                return true
            }.sorted { ($0["updatedAt"] as? String ?? "") > ($1["updatedAt"] as? String ?? "") }
            let page = Int(value("page") ?? "1") ?? 1
            let limit = Int(value("limit") ?? "50") ?? 50
            let offset = (page - 1) * limit
            return json([
                "records": Array(matching.dropFirst(offset).prefix(limit)),
                "total": matching.count, "page": page, "limit": limit,
                "hasMore": offset + limit < matching.count,
            ])
        }
        if path == "\(hub)/records", method == "POST" {
            seenWrites.append(Write(method: method, path: path, body: sent))
            created += 1
            let record = Self.record(id: "created-\(created)", fields: sent, updatedAt: "2026-04-01T00:00:00Z")
            records.append(record)
            return json(record, status: 201)
        }
        if method == "PATCH", let index = records.firstIndex(where: { path == "\(hub)/records/\($0["id"] ?? "")" }) {
            seenWrites.append(Write(method: method, path: path, body: sent))
            for key in ["encryptedSummary", "summaryEnvelopes"] {
                if let value = sent[key] { records[index][key] = value }
            }
            return json(records[index])
        }
        return (404, Data(#"{"error":"Not Found"}"#.utf8))
    }

    private var entityTypes: String {
        var types = [
            Self.entityType(id: "et-event", category: "event"),
            Self.entityType(id: "et-case", category: "case"),
        ]
        if secondEventType { types.append(Self.entityType(id: "et-rally", category: "event")) }
        return ProtocolFixtures.entityTypeListJSON(types)
    }

    private static func entityType(id: String, category: String) -> String {
        ProtocolFixtures.entityTypeJSON(
            id: id, name: id, category: category,
            statuses: #"[{"label":"Open","order":0,"value":"open"},{"label":"Closed","order":1,"value":"closed"}]"#
        )
    }

    private func json(_ object: Any, status: Int = 200) -> (Int, Data) {
        (status, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }
}

// MARK: - EventsServerURLProtocol

private final class EventsServerURLProtocol: URLProtocol {
    static var server: EventsServer?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = request.httpBody
        if body == nil, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                guard read > 0 else { break }
                data.append(buffer, count: read)
            }
            body = data
        }
        guard let server = Self.server, let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let (status, data) = server.answer(request, body: body)
        let response = HTTPURLResponse(
            url: url, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
