import Foundation
import XCTest
@testable import Llamenos

/// A server that mounts only what `apps/worker/app.ts` mounts for contacts:
/// `GET /api/contacts` (paginated summaries) and `GET /api/contacts/:hash`
/// (`{notes, conversations}`), each also under `/api/hubs/:hubId`. Anything
/// else answers 404, exactly as the real router does, and is recorded.
private final class ContactsStubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var responses: [String: String] = [:]
    private static var seen: [String] = []
    private static var holds: [String: () -> Void] = [:]
    private static var held: [String: () -> Void] = [:]

    /// Keys are `"METHOD /path"` or `"METHOD /path?query"`; the query form wins.
    static func reset(responses: [String: String]) {
        lock.lock()
        defer { lock.unlock() }
        self.responses = responses
        seen = []
        holds = [:]
        held = [:]
    }

    /// Leave `request` unanswered until ``release(_:)``; `onArrival` runs once it is in flight.
    static func hold(_ request: String, onArrival: @escaping () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        holds[request] = onArrival
    }

    /// Answer the held `request` now.
    static func release(_ request: String) {
        lock.lock()
        let answer = held.removeValue(forKey: request)
        lock.unlock()
        answer?()
    }

    /// Every request the client made, as `"METHOD /path?query"`.
    static func requests() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return seen
    }

    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.host == "contacts.test"
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let method = request.httpMethod ?? "GET"
        let path = request.url?.path ?? ""
        let query = request.url?.query.map { "?\($0)" } ?? ""
        let key = "\(method) \(path)\(query)"
        Self.lock.lock()
        Self.seen.append(key)
        let body = Self.responses[key] ?? Self.responses["\(method) \(path)"]
        let onArrival = Self.holds.removeValue(forKey: key)
        if onArrival != nil { Self.held[key] = { self.answer(body) } }
        Self.lock.unlock()

        if let onArrival { onArrival() } else { answer(body) }
    }

    private func answer(_ body: String?) {
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: body == nil ? 404 : 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((body ?? #"{"error":"Not Found"}"#).utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@MainActor
final class ContactsViewModelTests: XCTestCase {
    private let hubId = "hub-contacts-001"

    private func makeAPI(responses: [String: String], hubContext: HubContext = HubContext()) throws -> APIService {
        ContactsStubURLProtocol.reset(responses: responses)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ContactsStubURLProtocol.self]
        hubContext.setActiveHub(hubId)
        addTeardownBlock { UserDefaults.standard.removeObject(forKey: "activeHubId") }
        let api = APIService(
            cryptoService: CryptoService(),
            hubContext: hubContext,
            sessionConfiguration: configuration
        )
        try api.configure(hubURLString: "https://contacts.test")
        return api
    }

    private func summaryJSON(_ hash: String, notes: Int = 0, conversations: Int = 0) -> String {
        #"""
        {"contactHash":"\#(hash)","firstSeen":"2026-01-01T00:00:00.000Z","lastSeen":"2026-02-01T00:00:00.000Z","callCount":4,"conversationCount":\#(conversations),"noteCount":\#(notes),"reportCount":1}
        """#
    }

    private func summary(_ hash: String, notes: Int = 0, conversations: Int = 0) throws -> SharedContactTimelineListResponseContact {
        try JSONDecoder().decode(
            SharedContactTimelineListResponseContact.self,
            from: Data(summaryJSON(hash, notes: notes, conversations: conversations).utf8)
        )
    }

    // MARK: - Hub switch

    /// Another hub's contacts are gone even when the new hub's list cannot be read (#4309).
    func testSwitchingHubDropsThePreviousHubsContacts() async throws {
        ContactsStubURLProtocol.reset(responses: [
            "GET /api/hubs/\(hubId)/contacts": #"{"contacts":[\#(summaryJSON("aaaa1111"))],"total":1}"#,
        ])
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ContactsStubURLProtocol.self]
        let hubContext = HubContext()
        hubContext.setActiveHub(hubId)
        addTeardownBlock { UserDefaults.standard.removeObject(forKey: "activeHubId") }
        let api = APIService(
            cryptoService: CryptoService(), hubContext: hubContext, sessionConfiguration: configuration
        )
        try api.configure(hubURLString: "https://contacts.test")
        let viewModel = ContactsViewModel(apiService: api)
        await viewModel.loadContacts()
        XCTAssertEqual(viewModel.contacts.map(\.contactHash), ["aaaa1111"])

        hubContext.setActiveHub("hub-other")
        await viewModel.loadContacts()

        XCTAssertTrue(viewModel.contacts.isEmpty)
        XCTAssertNotNil(viewModel.errorMessage)
    }

    /// Hub A's second page, answered after hub B's list is on screen, is not added to it (#4347).
    func testAPageAnsweredAfterAHubChangeIsNotAddedToTheNextHubsList() async throws {
        let page2 = "GET /api/hubs/\(hubId)/contacts?page=2&limit=50"
        let hubContext = HubContext()
        let viewModel = ContactsViewModel(apiService: try makeAPI(responses: [
            "GET /api/hubs/\(hubId)/contacts?page=1&limit=50": #"{"contacts":[\#(summaryJSON("aaaa1111"))],"total":2}"#,
            page2: #"{"contacts":[\#(summaryJSON("aaaa2222"))],"total":2}"#,
            "GET /api/hubs/hub-other/contacts?page=1&limit=50": #"{"contacts":[\#(summaryJSON("bbbb1111"))],"total":1}"#,
        ], hubContext: hubContext))
        await viewModel.loadContacts()

        try await answeredAfterSwitching(hubContext, page2, viewModel) { await viewModel.loadMore() }

        XCTAssertEqual(viewModel.contacts.map(\.contactHash), ["bbbb1111"])
        XCTAssertEqual(viewModel.total, 1)
        XCTAssertFalse(viewModel.isLoading)
    }

    /// A search of hub A, answered after hub B's list is on screen, neither replaces that list
    /// nor goes on to read hub B's pages as its own (#4347).
    func testASearchAnsweredAfterAHubChangeLeavesTheNextHubsList() async throws {
        let searched = "GET /api/hubs/\(hubId)/contacts?page=1&limit=200"
        let hubContext = HubContext()
        let viewModel = ContactsViewModel(apiService: try makeAPI(responses: [
            searched: #"{"contacts":[\#(summaryJSON("aaaa1111"))],"total":2}"#,
            "GET /api/hubs/hub-other/contacts?page=1&limit=50": #"{"contacts":[\#(summaryJSON("bbbb1111"))],"total":1}"#,
            "GET /api/hubs/hub-other/contacts?page=2&limit=200": #"{"contacts":[\#(summaryJSON("bbbb2222"))],"total":2}"#,
        ], hubContext: hubContext))

        try await answeredAfterSwitching(hubContext, searched, viewModel) { await viewModel.search() }

        XCTAssertEqual(viewModel.contacts.map(\.contactHash), ["bbbb1111"])
        XCTAssertEqual(viewModel.total, 1)
        XCTAssertFalse(viewModel.isLoading)
        XCTAssertNil(viewModel.errorMessage)
        XCTAssertEqual(ContactsStubURLProtocol.requests(), [
            searched, "GET /api/hubs/hub-other/contacts?page=1&limit=50",
        ])
    }

    /// Reaching the end of hub A's rows once hub B is browsed asks for no page of hub B.
    func testNoPageIsAskedForUnderAnotherHubsRows() async throws {
        let hubContext = HubContext()
        let viewModel = ContactsViewModel(apiService: try makeAPI(responses: [
            "GET /api/hubs/\(hubId)/contacts": #"{"contacts":[\#(summaryJSON("aaaa1111"))],"total":2}"#,
        ], hubContext: hubContext))
        await viewModel.loadContacts()

        hubContext.setActiveHub("hub-other")
        await viewModel.loadMore()

        XCTAssertEqual(ContactsStubURLProtocol.requests(), ["GET /api/hubs/\(hubId)/contacts?page=1&limit=50"])
    }

    /// Runs `read`, and while `request` is unanswered switches hub and loads that hub's list.
    private func answeredAfterSwitching(
        _ hubContext: HubContext, _ request: String, _ viewModel: ContactsViewModel,
        read: @escaping @MainActor () async -> Void
    ) async throws {
        let inFlight = expectation(description: "the request is in flight")
        ContactsStubURLProtocol.hold(request) { inFlight.fulfill() }
        let reading = Task { await read() }
        await fulfillment(of: [inFlight], timeout: 10)

        hubContext.setActiveHub("hub-other")
        await viewModel.loadContacts()
        XCTAssertEqual(viewModel.contacts.map(\.contactHash), ["bbbb1111"])

        ContactsStubURLProtocol.release(request)
        await reading.value
    }

    // MARK: - Search

    /// There is no contact search route. The search must find a contact whose
    /// row is on the SECOND page of the list, call only the list route, and not
    /// list a conversation-only contact twice though the server repeats it on
    /// every page.
    func testSearchReadsEveryPageOfTheListAndNeverCallsASearchRoute() async throws {
        let conversationOnly = summaryJSON("cccc0000", conversations: 2)
        let page1 = #"{"contacts":[\#(summaryJSON("aaaa1111", notes: 1)),\#(conversationOnly)],"total":3}"#
        let page2 = #"{"contacts":[\#(summaryJSON("bbbb2222", notes: 1)),\#(conversationOnly)],"total":3}"#
        let api = try makeAPI(responses: [
            "GET /api/hubs/\(hubId)/contacts?page=1&limit=200": page1,
            "GET /api/hubs/\(hubId)/contacts?page=2&limit=200": page2,
        ])
        let viewModel = ContactsViewModel(apiService: api)
        viewModel.searchQuery = "bbbb"

        await viewModel.search()

        XCTAssertNil(viewModel.errorMessage, "Search over a mounted list route must not fail")
        XCTAssertEqual(viewModel.contacts.map(\.contactHash), ["bbbb2222"],
                       "A contact on page 2 is found by the start of the hash the row displays")
        XCTAssertEqual(viewModel.total, 1)
        XCTAssertEqual(
            ContactsStubURLProtocol.requests(),
            [
                "GET /api/hubs/\(hubId)/contacts?page=1&limit=200",
                "GET /api/hubs/\(hubId)/contacts?page=2&limit=200",
            ],
            "Search must read the mounted list route page by page and nothing else — " +
                "`/contacts/search` is shadowed by `/contacts/:hash` and answers 200 for a contact named \"search\""
        )
    }

    func testSearchWithNoMatchEmptiesTheListRatherThanKeepingStaleRows() async throws {
        let page = #"{"contacts":[\#(summaryJSON("aaaa1111"))],"total":1}"#
        let api = try makeAPI(responses: ["GET /api/hubs/\(hubId)/contacts?page=1&limit=200": page])
        let viewModel = ContactsViewModel(apiService: api)
        viewModel.contacts = [try summary("stale0000")]
        viewModel.searchQuery = "9999"

        await viewModel.search()

        XCTAssertTrue(viewModel.contacts.isEmpty, "A search that matches nothing shows nothing")
        XCTAssertEqual(viewModel.total, 0)
    }

    func testSearchSurfacesAFailedListRequest() async throws {
        let api = try makeAPI(responses: [:])
        let viewModel = ContactsViewModel(apiService: api)
        viewModel.searchQuery = "aaaa"

        await viewModel.search()

        XCTAssertNotNil(viewModel.errorMessage, "An unreachable list must be reported, not shown as 'no results'")
    }

    /// The server keeps no part of the number (#2182), so the start of the hash
    /// is all a query can name. The `beef`, `ef99` and `***dead` negatives below
    /// all matched under the previous substring-plus-last-four-plus-mask matcher,
    /// so this fails against it and pins the new contract.
    func testSummaryMatchesOnlyTheStartOfTheHash() throws {
        let row = try summary("deadbeef99")
        XCTAssertTrue(row.matches("dead"))
        XCTAssertTrue(row.matches("DEADBEEF"), "Hash match is case-insensitive")
        XCTAssertTrue(row.matches("  dead  "), "Surrounding whitespace is ignored")
        XCTAssertTrue(row.matches("  "), "An empty query matches everything")
        XCTAssertFalse(row.matches("beef"), "A fragment from inside the hash is not a match (prefix only)")
        XCTAssertFalse(row.matches("ef99"), "The tail of the hash is not a match: there is no last4 to search")
        XCTAssertFalse(row.matches("***dead"), "The mask is not stripped: the displayed form is no longer a last4 mask")
        XCTAssertFalse(row.matches("0000"))
    }

    // MARK: - Detail

    /// `GET /api/contacts/:hash` answers `{notes, conversations}`. The profile
    /// is the list row plus that activity — the old decode asked for a
    /// `contact` key the server never sends and so always failed.
    func testDetailLoadsTheMountedActivityRouteAndCountsItsRows() async throws {
        let hash = "aaaa1111"
        // Full note and conversation rows: the response decodes them as the typed
        // `SharedNote` / `SharedConversation` the list routes answer, not as raw objects.
        let note = { (id: String) in
            #"{"id":"\#(id)","authorPubkey":"aa","encryptedContent":"00","createdAt":"2026-10-01T09:00:00.000Z","updatedAt":"2026-10-01T09:00:00.000Z"}"#
        }
        let conversation = #"{"id":"c1","channelType":"sms","contactIdentifierHash":"\#(hash)","messageCount":2,"status":"closed","createdAt":"2026-10-20T10:00:00.000Z","updatedAt":"2026-10-20T10:05:00.000Z"}"#
        let activity = #"{"notes":[\#(note("n1")),\#(note("n2")),\#(note("n3"))],"conversations":[\#(conversation)]}"#
        let api = try makeAPI(responses: ["GET /api/hubs/\(hubId)/contacts/\(hash)": activity])
        let row = try summary(hash, notes: 99, conversations: 99)
        let viewModel = ContactDetailViewModel(apiService: api, summary: row)

        await viewModel.loadContact()

        XCTAssertNil(viewModel.errorMessage, "The activity route is mounted; loading the profile must succeed")
        let contact = try XCTUnwrap(viewModel.contact, "The profile is built once the activity arrives")
        XCTAssertEqual(contact.noteCount, 3, "Counts come from what the server returned, not the stale row")
        XCTAssertEqual(contact.conversationCount, 1)
        XCTAssertEqual(contact.callCount, 4, "Calls and reports are not in the activity response; the row's counts stand")
        XCTAssertEqual(contact.reportCount, 1)
        XCTAssertNil(contact.contactType, "The server holds no contact type for a hashed contact; none is invented")
        XCTAssertEqual(ContactsStubURLProtocol.requests(), ["GET /api/hubs/\(hubId)/contacts/\(hash)"])
    }

    func testDetailReportsAnUnmountedRouteInsteadOfRenderingAnEmptyProfile() async throws {
        let api = try makeAPI(responses: [:])
        let viewModel = ContactDetailViewModel(apiService: api, summary: try summary("aaaa1111"))

        await viewModel.loadContact()

        XCTAssertNil(viewModel.contact, "No response, no profile")
        XCTAssertNotNil(viewModel.errorMessage, "The failure is shown, not swallowed")
    }
}
