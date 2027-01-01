import XCTest
import Foundation
@testable import Llamenos

// MARK: - StubHubListAPI

/// Answers the hub-list request with the hubs it was given, or fails it.
private final class StubHubListAPI: HubAPIServiceProtocol {
    /// Nil fails the request.
    var hubIds: [String]?
    /// Runs while the request is in flight.
    var whileLoading: (@MainActor () -> Void)?

    init(_ hubIds: [String]?) { self.hubIds = hubIds }

    func hp(_ path: String) -> String { path }
    func activeHubPath(_ path: String) throws -> String { throw APIError.noActiveHub }
    func request<T: Decodable>(method: String, path: String, body: (any Encodable)?) async throws -> T {
        await whileLoading?()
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

    /// Follow what `router` holds, as the tab view does.
    private func follow(_ router: Router, api: StubHubListAPI) async -> FollowedDeepLink? {
        await router.followPendingDeepLink(
            hubContext: hubContext,
            membership: HubMembershipService(apiService: api, hubContext: hubContext)
        )
    }

    /// A router holding a tap or link that has not been followed yet.
    private func routerHolding(_ link: DeepLink, hubId: String? = nil) -> Router {
        let router = Router()
        router.open(link, hubId: hubId)
        return router
    }

    func testFollowingATapSwitchesToAHubTheUserBelongsTo() async {
        let router = routerHolding(.conversations(id: "c-1"), hubId: "hub-B")

        let followed = await follow(router, api: StubHubListAPI(["hub-A", "hub-B"]))

        XCTAssertEqual(followed, .link(.conversations(id: "c-1")))
        XCTAssertEqual(hubContext.activeHubId, "hub-B")
        XCTAssertNil(router.pendingDeepLink)
    }

    func testATapNamingAnotherHubKeepsTheHubAndDropsItsItem() async {
        let followed = await follow(
            routerHolding(.conversations(id: "c-1"), hubId: "hub-C"), api: StubHubListAPI(["hub-A", "hub-B"])
        )

        XCTAssertEqual(followed, .link(.conversations(id: nil)))
        XCTAssertEqual(hubContext.activeHubId, "hub-A")
    }

    /// Membership that cannot be confirmed is not membership, and it is not "not a member"
    /// either: the hub stays, and the tap can be tried again with its item.
    func testAHubListThatCannotBeLoadedKeepsTheHubAndTheTapForARetry() async {
        let api = StubHubListAPI(nil)
        let router = routerHolding(.notes(id: "n-1"), hubId: "hub-B")
        let tap = PendingDeepLink(link: .notes(id: "n-1"), hubId: "hub-B")

        let followed = await follow(router, api: api)

        XCTAssertEqual(followed, .hubUnconfirmed(tap))
        XCTAssertEqual(hubContext.activeHubId, "hub-A")
        XCTAssertNil(router.pendingDeepLink)

        api.hubIds = ["hub-A", "hub-B"]
        router.open(tap.link, hubId: tap.hubId)
        let retried = await follow(router, api: api)

        XCTAssertEqual(retried, .link(.notes(id: "n-1")))
        XCTAssertEqual(hubContext.activeHubId, "hub-B")
    }

    /// The newest tap wins: one that arrives while the hub list loads replaces the older.
    func testATapDuringTheHubListLoadWins() async {
        let api = StubHubListAPI(["hub-A", "hub-B"])
        let router = routerHolding(.conversations(id: "c-1"), hubId: "hub-B")
        api.whileLoading = { router.open(.incidents) }

        let followed = await follow(router, api: api)

        XCTAssertNil(followed, "The older tap is dropped")
        XCTAssertEqual(hubContext.activeHubId, "hub-A")
        let newer = await follow(router, api: api)
        XCTAssertEqual(newer, .link(.incidents))
    }

    func testALinkNeverChangesTheHub() async {
        let followed = await follow(routerHolding(.cases(id: "r-1")), api: StubHubListAPI(["hub-B"]))

        XCTAssertEqual(followed, .link(.cases(id: "r-1")))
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
