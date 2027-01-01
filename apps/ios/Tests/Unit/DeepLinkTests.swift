import XCTest
import Foundation
@testable import Llamenos

// MARK: - StubHubListAPI

/// Answers the hub-list request with the hubs it was given, or fails it.
private final class StubHubListAPI: HubAPIServiceProtocol {
    /// Nil fails the request.
    let hubIds: [String]?

    init(_ hubIds: [String]?) { self.hubIds = hubIds }

    func hp(_ path: String) -> String { path }
    func activeHubPath(_ path: String) throws -> String { throw APIError.noActiveHub }
    func request<T: Decodable>(method: String, path: String, body: (any Encodable)?) async throws -> T {
        guard let hubIds else { throw URLError(.cannotConnectToHost) }
        let hubs = hubIds.map { id in
            #"{"createdAt":"2026-01-01T00:00:00Z","createdBy":"pub001","description":null,"id":"\#(id)","name":"Hub","phoneNumber":null,"slug":"\#(id)","status":"active","timezone":"UTC","updatedAt":"2026-01-01T00:00:00Z"}"#
        }.joined(separator: ",")
        return try APIService.makeResponseDecoder().decode(T.self, from: Data(#"{"hubs":[\#(hubs)]}"#.utf8))
    }
}

// MARK: - DeepLinkTests

/// #4301: where links and taps lead, and when a tap may change the active hub.
@MainActor
final class DeepLinkTests: XCTestCase {

    private var hubContext: HubContext!

    override func setUp() {
        super.setUp()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        hubContext = HubContext()
        hubContext.setActiveHub("hub-A")
    }

    override func tearDown() {
        UserDefaults.standard.removeObject(forKey: "activeHubId")
        super.tearDown()
    }

    private func link(_ string: String) throws -> DeepLink? {
        DeepLink(url: try XCTUnwrap(URL(string: string)))
    }

    // MARK: - Links

    func testEveryLinkOpensItsTabAndItem() throws {
        let cases: [(url: String, destination: DeepLink, tab: Tab, screen: Bool)] = [
            ("llamenos://notes/n-1", .notes(id: "n-1"), .notes, true),
            ("llamenos://notes", .notes(id: nil), .notes, false),
            ("llamenos://cases/r-1", .cases(id: "r-1"), .cases, true),
            ("llamenos://conversations/c-1", .conversations(id: "c-1"), .conversations, true),
            ("llamenos://conversations/", .conversations(id: nil), .conversations, false),
            ("llamenos://reports/p-1", .reports(id: "p-1"), .dashboard, true),
            ("llamenos://reports", .reports(id: nil), .dashboard, true),
            ("llamenos://calls/k-1", .calls(id: "k-1"), .dashboard, true),
            ("llamenos://settings", .settings, .settings, false),
            ("llamenos://admin", .admin, .settings, true),
        ]
        for (url, destination, tab, screen) in cases {
            let parsed = try XCTUnwrap(try link(url), url)
            XCTAssertEqual(parsed, destination, url)
            XCTAssertEqual(parsed.tab, tab, url)
            XCTAssertEqual(parsed.presentsScreen, screen, url)
        }
    }

    func testOtherURLsAreNotScreens() throws {
        for url in ["llamenos://hub-invite?code=x", "llamenos://oauth/callback", "llamenos://nothing", "https://notes/n-1"] {
            XCTAssertNil(try link(url), url)
        }
    }

    /// An id goes into a request path and a link can come from anywhere.
    func testAnIdThatIsNotOnePlainPathSegmentIsNoId() throws {
        for url in ["llamenos://calls/..", "llamenos://calls/%2E%2E", "llamenos://calls/a%2Fb",
                    "llamenos://calls/a%3Fx=1", "llamenos://calls/a%20b", "llamenos://calls/a%23b",
                    "llamenos://calls/a/b"] {
            XCTAssertEqual(try link(url), .calls(id: nil), url)
        }
        XCTAssertEqual(
            DeepLink(notificationType: "message", entityId: "../../admin"),
            .conversations(id: nil)
        )
    }

    func testEveryNotificationTypeHasADestination() {
        let cases: [String: DeepLink] = [
            "incoming_call": .dashboard,
            "call": .calls(id: "x"),
            "voicemail": .calls(id: "x"),
            "message": .conversations(id: "x"),
            "conversation": .conversations(id: "x"),
            "assignment": .conversations(id: "x"),
            "shift_reminder": .shifts,
            "note": .notes(id: "x"),
            "report": .reports(id: "x"),
            "case": .cases(id: "x"),
        ]
        for (type, destination) in cases {
            XCTAssertEqual(DeepLink(notificationType: type, entityId: "x"), destination, type)
        }
        XCTAssertNil(DeepLink(notificationType: "totally_new_type", entityId: "x"))
    }

    // MARK: - The hub a tap named

    private func follow(
        _ pending: PendingDeepLink, memberOf hubIds: [String]?
    ) async -> DeepLink {
        await pending.follow(
            hubContext: hubContext,
            membership: HubMembershipService(apiService: StubHubListAPI(hubIds), hubContext: hubContext)
        )
    }

    func testFollowingATapSwitchesToAHubTheUserBelongsTo() async {
        let opened = await follow(
            PendingDeepLink(link: .conversations(id: "c-1"), hubId: "hub-B"), memberOf: ["hub-A", "hub-B"]
        )

        XCTAssertEqual(opened, .conversations(id: "c-1"))
        XCTAssertEqual(hubContext.activeHubId, "hub-B")
    }

    func testATapNamingAnotherHubKeepsTheHubAndDropsItsItem() async {
        let opened = await follow(
            PendingDeepLink(link: .conversations(id: "c-1"), hubId: "hub-C"), memberOf: ["hub-A", "hub-B"]
        )

        XCTAssertEqual(opened, .conversations(id: nil))
        XCTAssertEqual(hubContext.activeHubId, "hub-A")
    }

    /// Membership that cannot be confirmed is not membership.
    func testATapIsNotFollowedIntoAHubWhenTheHubListCannotBeLoaded() async {
        let opened = await follow(PendingDeepLink(link: .notes(id: "n-1"), hubId: "hub-B"), memberOf: nil)

        XCTAssertEqual(opened, .notes(id: nil))
        XCTAssertEqual(hubContext.activeHubId, "hub-A")
    }

    func testALinkNeverChangesTheHub() async {
        let opened = await follow(PendingDeepLink(link: .cases(id: "r-1")), memberOf: ["hub-B"])

        XCTAssertEqual(opened, .cases(id: "r-1"))
        XCTAssertEqual(hubContext.activeHubId, "hub-A")
    }

    // MARK: - Held while locked

    func testADestinationIsKeptThroughALockAndDroppedWithTheIdentity() {
        let router = Router()
        router.open(.cases(id: "r-1"))

        router.resetForAuthStatus(.locked)
        router.resetForAuthStatus(.unlocked)
        XCTAssertEqual(router.pendingDeepLink, PendingDeepLink(link: .cases(id: "r-1")))

        router.resetForAuthStatus(.unauthenticated)
        XCTAssertNil(router.pendingDeepLink)
    }
}
