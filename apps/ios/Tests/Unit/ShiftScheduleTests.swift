import Foundation
import XCTest
@testable import Llamenos

/// The shift editor's model and the requests it sends (#2206).
final class ShiftDraftTests: XCTestCase {

    private let shift = Shift(
        createdAt: "2026-01-01T00:00:00.000Z",
        days: [1, 3],
        encryptedName: "Evenings",
        endTime: "23:00",
        id: "shift-1",
        ringGroupID: "rg-1",
        startTime: "18:00",
        userPubkeys: ["bb", "aa"]
    )

    func testCreateBodyTrimsTheNameAndOrdersDaysAndRoster() {
        var draft = ShiftDraft()
        draft.name = "  Nights \n"
        draft.days = [6, 0, 2]
        draft.userPubkeys = ["bb", "aa"]

        let body = draft.createBody(id: "id-1")

        XCTAssertEqual(body.encryptedName, "Nights")
        XCTAssertEqual(body.days, [0, 2, 6])
        XCTAssertEqual(body.userPubkeys, ["aa", "bb"])
        XCTAssertEqual([body.id, body.startTime, body.endTime], ["id-1", "09:00", "17:00"])
        XCTAssertNil(body.ringGroupID)
    }

    func testAShiftNeedsANameAndADayButMayRunAroundTheClock() {
        var draft = ShiftDraft()
        draft.name = "   "
        XCTAssertFalse(draft.canSave, "a blank name")
        draft.name = "All day"
        draft.days = []
        XCTAssertFalse(draft.canSave, "no weekday")
        draft.days = [0]
        draft.startTime = "00:00"
        draft.endTime = "00:00"
        XCTAssertTrue(draft.canSave, "start == end is the 24-hour shift")
    }

    func testAnUntouchedDraftSendsNothing() {
        XCTAssertNil(ShiftDraft(shift).updateBody(from: shift))
    }

    func testUpdateBodyCarriesOnlyWhatChanged() throws {
        var draft = ShiftDraft(shift)
        draft.startTime = "19:30"

        let body = try XCTUnwrap(draft.updateBody(from: shift))

        XCTAssertEqual(body.startTime, "19:30")
        XCTAssertNil(body.encryptedName)
        XCTAssertNil(body.endTime)
        XCTAssertNil(body.days)
        XCTAssertNil(body.userPubkeys, "an untouched roster must not be written back")
        XCTAssertNil(body.ringGroupID, "the editor never changes the ring group")
    }

    func testRemovingEveryVolunteerSendsAnEmptyRosterNotAnOmittedOne() throws {
        var draft = ShiftDraft(shift)
        draft.userPubkeys = []

        let body = try XCTUnwrap(draft.updateBody(from: shift))

        XCTAssertEqual(body.userPubkeys, [])
    }

    /// Every minute of the day survives the trip through the picker's `Date`.
    func testEveryWireTimeRoundTripsThroughThePickerDate() {
        for hour in 0..<24 {
            for minute in 0..<60 {
                let time = String(format: "%02d:%02d", hour, minute)
                let date = DateFormatting.wireTime(from: time)
                XCTAssertEqual(date.map(DateFormatting.wireTimeString(from:)), time)
            }
        }
    }
}

/// What saving and deleting actually put on the wire, and where.
@MainActor
final class ShiftScheduleRequestTests: XCTestCase {

    private let hubId = "hub-1"
    private let shift = Shift(
        createdAt: "2026-01-01T00:00:00.000Z",
        days: [1],
        encryptedName: "Days",
        endTime: "17:00",
        id: "shift-1",
        ringGroupID: nil,
        startTime: "09:00",
        userPubkeys: []
    )

    override func tearDown() {
        MockURLProtocol.reset()
        super.tearDown()
    }

    func testCreateAndEditAreSentToTheActiveHub() async throws {
        let (viewModel, hubContext) = makeViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        var draft = ShiftDraft()
        draft.name = "Nights"
        let created = await viewModel.saveShift(draft, editing: nil)
        var edit = ShiftDraft(shift)
        edit.name = "Renamed"
        let edited = await viewModel.saveShift(edit, editing: shift)

        XCTAssertTrue(created)
        XCTAssertTrue(edited)
        XCTAssertEqual(writes, [
            "POST /api/hubs/hub-1/shifts",
            "PATCH /api/hubs/hub-1/shifts/shift-1",
        ])
    }

    func testSavingAnUntouchedShiftWritesNothing() async {
        let (viewModel, hubContext) = makeViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        let saved = await viewModel.saveShift(ShiftDraft(shift), editing: shift)

        XCTAssertTrue(saved)
        XCTAssertEqual(writes, [])
    }

    func testARefusedSaveIsReportedAndKeepsTheFormOpen() async {
        let (viewModel, hubContext) = makeViewModel(status: 403)
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        var draft = ShiftDraft()
        draft.name = "Nights"
        let saved = await viewModel.saveShift(draft, editing: nil)

        XCTAssertFalse(saved)
        XCTAssertNotNil(viewModel.errorMessage)
    }

    func testAShiftDeletionNeedsItsOwnConfirmation() async {
        let (viewModel, hubContext) = makeViewModel()
        hubContext.setActiveHub(hubId)
        defer { hubContext.clearActiveHub() }

        await viewModel.deleteShift(id: "shift-1", confirmed: .mintedForTesting(.shiftOverride, "shift-1"))
        XCTAssertEqual(viewModel.errorMessage, DeletionConfirmed.mismatchMessage)
        XCTAssertEqual(writes, [])

        await viewModel.deleteShift(id: "shift-1", confirmed: .mintedForTesting(.shift, "shift-1"))
        XCTAssertEqual(writes, ["DELETE /api/hubs/hub-1/shifts/shift-1"])
    }

    // MARK: - Helpers

    /// Method and path of every request that changes something.
    private var writes: [String] {
        MockURLProtocol.capturedRequests
            .filter { $0.httpMethod != "GET" }
            .map { "\($0.httpMethod ?? "") \($0.url?.path ?? "")" }
    }

    private func makeViewModel(status: Int = 200) -> (ShiftAdminViewModel, HubContext) {
        MockURLProtocol.reset()
        MockURLProtocol.requestHandler = { request in
            if request.httpMethod == "GET" {
                return (200, Data(#"{"shifts":[]}"#.utf8))
            }
            return (status, Data(#"{"ok":true}"#.utf8))
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let hubContext = HubContext()
        hubContext.clearActiveHub()
        let cryptoService = CryptoService()
        let api = APIService(cryptoService: cryptoService, hubContext: hubContext, sessionConfiguration: config)
        api.configure(baseURL: URL(string: "https://hub.example.org")!)
        return (
            ShiftAdminViewModel(apiService: api, cryptoService: cryptoService, hubContext: hubContext),
            hubContext
        )
    }
}
