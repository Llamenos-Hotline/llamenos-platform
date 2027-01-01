import Foundation
import XCTest
@testable import Llamenos

/// Every destructive admin call takes a `DeletionConfirmed`, and the one it takes must be the
/// one minted for that action on that row (#2540, #2575).
///
/// What the compiler already guarantees — there is no argument-less form of `removeBan`,
/// `removePlatformBan`, `deleteField`, `deleteReportCategory`, `deleteShift`, `deleteOverride` or
/// `deleteRingGroup`, and `DeletionConfirmed.init` is `fileprivate` to the file whose alert
/// button mints it — is not retested here. What is tested is the runtime half: a confirmation
/// minted for another row, or for another action, sends nothing; and the one minted for the
/// action sends exactly the request the confirmation dialog's copy describes.
///
/// Earlier defects this file pins (#2542): the platform-ban row confirmed, then ran the hub-ban
/// removal (`DELETE /api/bans/:id`), so the platform ban stayed; and the custom-field swipe
/// action deleted at once.
@MainActor
final class AdminViewModelDeleteConfirmationTests: XCTestCase {

    private let testBaseURL = URL(string: "https://hub.example.org")!
    private let hubId = "hub-1"

    override func tearDown() {
        MockURLProtocol.reset()
        super.tearDown()
    }

    // MARK: - Platform ban

    func testConfirmedPlatformBanRemovalCallsThePlatformRouteNotTheHubRoute() async throws {
        stubAnyRequest()
        let (viewModel, _) = makeAdminViewModel()

        await viewModel.removePlatformBan(
            id: "pban-1", confirmed: .mintedForTesting(.platformBan, "pban-1")
        )

        let deletes = MockURLProtocol.capturedRequests.filter { $0.httpMethod == "DELETE" }
        XCTAssertEqual(deletes.count, 1, "exactly one removal is sent")
        XCTAssertEqual(deletes.first?.url?.path, "/api/admin/bans/pban-1")
        XCTAssertNil(viewModel.errorMessage)
    }

    // MARK: - Hub ban

    func testConfirmedBanRemovalIsScopedToTheActiveHub() async throws {
        stubAnyRequest()
        let (viewModel, hubContext) = makeAdminViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        let handle = String(repeating: "a", count: 64)
        await viewModel.removeBan(id: handle, confirmed: .mintedForTesting(.ban, handle))

        let deletes = MockURLProtocol.capturedRequests.filter { $0.httpMethod == "DELETE" }
        XCTAssertEqual(deletes.map { $0.url?.path }, ["/api/hubs/\(hubId)/bans/\(handle)"])
    }

    // MARK: - Custom field

    func testConfirmedCustomFieldDeletionRemovesItAndSavesTheDefinitions() async throws {
        stubAnyRequest()
        MockURLProtocol.requestHandler = { request in
            guard request.httpMethod == "GET" else { return (200, Data(#"{"ok":true}"#.utf8)) }
            let rows = ["keep", "drop"].map { name in
                #"{"id":"\#(name)","name":"\#(name)","label":"\#(name)","type":"text","required":false,"order":0,"# +
                    #""context":"call-notes","visibleToUsers":true,"editableByUsers":true,"createdAt":"2026-01-01T00:00:00Z"}"#
            }
            return (200, Data(#"{"fields":[\#(rows.joined(separator: ","))]}"#.utf8))
        }
        let (viewModel, _) = makeAdminViewModel()
        viewModel.customFields = [Self.field("keep"), Self.field("drop")]

        await viewModel.deleteField(name: "drop", confirmed: .mintedForTesting(.customField, "drop"))

        XCTAssertEqual(viewModel.customFields.map(\.name), ["keep"])
        let puts = MockURLProtocol.capturedRequests.filter { $0.httpMethod == "PUT" }
        XCTAssertEqual(puts.count, 1)
        XCTAssertEqual(puts.first?.url?.path, "/api/settings/custom-fields")
    }

    // MARK: - Report category

    func testConfirmedReportCategoryArchiveCallsTheCategoryRoute() async throws {
        stubAnyRequest()
        let (viewModel, _) = makeAdminViewModel()

        await viewModel.deleteReportCategory(
            id: "cat-1", confirmed: .mintedForTesting(.reportCategory, "cat-1")
        )

        let deletes = MockURLProtocol.capturedRequests.filter { $0.httpMethod == "DELETE" }
        XCTAssertEqual(deletes.map { $0.url?.path }, ["/api/settings/report-types/cat-1"])
    }

    // MARK: - Shift override and ring group

    func testConfirmedOverrideAndRingGroupDeletionsCallTheirHubScopedRoutes() async throws {
        stubAnyRequest()
        let (viewModel, hubContext) = makeShiftViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        await viewModel.deleteOverride(id: "ov-1", confirmed: .mintedForTesting(.shiftOverride, "ov-1"))
        await viewModel.deleteRingGroup(id: "rg-1", confirmed: .mintedForTesting(.ringGroup, "rg-1"))

        let deletes = MockURLProtocol.capturedRequests.filter { $0.httpMethod == "DELETE" }
        XCTAssertEqual(deletes.map { $0.url?.path }, [
            "/api/hubs/\(hubId)/shifts/overrides/ov-1",
            "/api/hubs/\(hubId)/ring-groups/rg-1",
        ])
    }

    // MARK: - A confirmation cannot be spent elsewhere

    func testAConfirmationForAnotherRowOrAnotherActionSendsNothing() async throws {
        stubAnyRequest()
        let (viewModel, adminHub) = makeAdminViewModel()
        adminHub.setActiveHub(hubId)
        defer { adminHub.clearActiveHub() }
        viewModel.customFields = [Self.field("keep")]

        // Another row of the same action.
        await viewModel.removeBan(id: "ban-b", confirmed: .mintedForTesting(.ban, "ban-a"))
        XCTAssertEqual(viewModel.errorMessage, DeletionConfirmed.mismatchMessage)
        viewModel.errorMessage = nil
        // Another action on the same row: a platform ban's confirmation cannot lift a hub ban.
        await viewModel.removeBan(id: "ban-a", confirmed: .mintedForTesting(.platformBan, "ban-a"))
        XCTAssertEqual(viewModel.errorMessage, DeletionConfirmed.mismatchMessage)
        viewModel.errorMessage = nil
        await viewModel.removePlatformBan(id: "p", confirmed: .mintedForTesting(.ban, "p"))
        XCTAssertEqual(viewModel.errorMessage, DeletionConfirmed.mismatchMessage)
        viewModel.errorMessage = nil
        await viewModel.deleteField(name: "keep", confirmed: .mintedForTesting(.reportCategory, "keep"))
        XCTAssertEqual(viewModel.errorMessage, DeletionConfirmed.mismatchMessage)
        XCTAssertEqual(viewModel.customFields.map(\.name), ["keep"], "a refused deletion removes nothing locally")
        viewModel.errorMessage = nil
        await viewModel.deleteReportCategory(id: "c", confirmed: .mintedForTesting(.customField, "c"))
        XCTAssertEqual(viewModel.errorMessage, DeletionConfirmed.mismatchMessage)

        let (shifts, _) = makeShiftViewModel()
        await shifts.deleteOverride(id: "ov", confirmed: .mintedForTesting(.ringGroup, "ov"))
        XCTAssertEqual(shifts.errorMessage, DeletionConfirmed.mismatchMessage)
        shifts.errorMessage = nil
        await shifts.deleteRingGroup(id: "rg", confirmed: .mintedForTesting(.shiftOverride, "rg"))
        XCTAssertEqual(shifts.errorMessage, DeletionConfirmed.mismatchMessage)

        XCTAssertTrue(
            MockURLProtocol.capturedRequests.isEmpty,
            "a refused deletion must not reach the server: \(MockURLProtocol.capturedRequests.compactMap { $0.url?.path })"
        )
    }

    // MARK: - Copy

    /// Each action names its own consequence (the #2543 / #2583 copy) rather than a generic
    /// "delete this item?": the title, the consequence and the button must all resolve.
    func testEveryDeletionHasItsOwnResolvedCopy() {
        for action in AdminDeletion.allCases {
            let keys = action.copyKeys
            for key in [keys.title, keys.message, keys.confirm] {
                XCTAssertNotEqual(
                    NSLocalizedString(key, comment: ""), key,
                    "\(action) copy key \(key) has no string"
                )
            }
        }
        let messages = AdminDeletion.allCases.map(\.message)
        XCTAssertEqual(Set(messages).count, messages.count, "no two deletions share one generic consequence")
    }

    func testBanRemovalsStateTheConsequenceOfReleasingTheCaller() {
        XCTAssertEqual(
            AdminDeletion.ban.message, NSLocalizedString("ban_list_remove_confirm_message", comment: "")
        )
        XCTAssertEqual(
            AdminDeletion.platformBan.message,
            NSLocalizedString("platform_bans_remove_confirm_message", comment: "")
        )
        XCTAssertEqual(
            AdminDeletion.customField.message, NSLocalizedString("custom_fields_delete_confirm", comment: "")
        )
    }

    // MARK: - Helpers

    private func stubAnyRequest() {
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { request in
            if request.httpMethod == "GET" {
                return (200, Data(#"{"bans":[],"reentries":[],"total":0,"reportTypes":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }
    }

    private static func field(_ name: String) -> CustomFieldsBodyField {
        CustomFieldsBodyField(
            context: "call-notes", label: name, name: name,
            options: nil, order: 0, fieldRequired: false,
            type: .text, visibleToUsers: true
        )
    }

    private func makeAPIService(hubContext: HubContext) -> (APIService, CryptoService) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let cryptoService = CryptoService()
        let apiService = APIService(
            cryptoService: cryptoService,
            hubContext: hubContext,
            sessionConfiguration: config
        )
        apiService.configure(baseURL: testBaseURL)
        return (apiService, cryptoService)
    }

    private func makeAdminViewModel() -> (AdminViewModel, HubContext) {
        let hubContext = HubContext()
        let (apiService, cryptoService) = makeAPIService(hubContext: hubContext)
        return (AdminViewModel(apiService: apiService, cryptoService: cryptoService), hubContext)
    }

    private func makeShiftViewModel() -> (ShiftAdminViewModel, HubContext) {
        let hubContext = HubContext()
        let (apiService, cryptoService) = makeAPIService(hubContext: hubContext)
        return (
            ShiftAdminViewModel(apiService: apiService, cryptoService: cryptoService, hubContext: hubContext),
            hubContext
        )
    }
}
