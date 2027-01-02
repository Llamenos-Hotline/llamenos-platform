import Foundation
import XCTest
@testable import Llamenos

/// A blasts server for the real `APIService`: it keeps what was created, and answers each
/// request with the shapes `apps/worker/routes/blasts.ts` returns.
private final class BlastServerURLProtocol: URLProtocol {
    /// Answer `method` on a path ending `suffix` with this status and error code.
    struct Refusal {
        let method: String
        let suffix: String
        let status: Int
        let code: String
    }

    struct Server {
        var blasts: [[String: Any]] = []
        var audience = 3
        var refusals: [Refusal] = []
        /// Do what is asked on a `"METHOD"` and path ending, but lose the answer.
        var lostAnswers: [(method: String, suffix: String)] = []
        /// Every request, as `"METHOD /path"`, and the body of each create.
        var seen: [String] = []
        var createBodies: [[String: Any]] = []
    }

    private static let lock = NSLock()
    private static var server = Server()

    static func change<T>(_ body: (inout Server) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body(&server)
    }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "blasts.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let method = request.httpMethod ?? "GET"
        let path = request.url?.path ?? ""
        let sent = Self.body(of: request)
        let isLost = Self.change { $0.lostAnswers.contains { $0.method == method && path.hasSuffix($0.suffix) } }
        let (status, answer) = Self.change { server -> (Int, [String: Any]) in
            server.seen.append("\(method) \(path)")
            if let refusal = server.refusals.first(where: { $0.method == method && path.hasSuffix($0.suffix) }) {
                return (refusal.status, ["error": "Refused", "code": refusal.code])
            }
            switch method {
            case "GET" where path.hasSuffix("/blasts/audience"):
                return (200, ["recipients": server.audience])
            case "GET" where path.hasSuffix("/blasts/subscribers/stats"):
                return (200, ["total": 5, "byChannel": ["sms": 5], "byStatus": ["active": 4, "paused": 1]])
            case "GET" where path.hasSuffix("/blasts"):
                return (200, ["blasts": server.blasts, "total": server.blasts.count, "page": 1, "limit": 50])
            case "POST" where path.hasSuffix("/blasts"):
                server.createBodies.append(sent)
                let scheduledAt = sent["scheduledAt"]
                var blast: [String: Any] = [
                    "id": "blast-\(server.blasts.count + 1)",
                    "name": sent["name"] ?? "",
                    "content": sent["content"] ?? [:],
                    "status": scheduledAt == nil ? "draft" : "scheduled",
                    "targetChannels": sent["channels"] ?? [],
                    "createdAt": "2027-01-01T10:00:00.000Z",
                    "updatedAt": "2027-01-01T10:00:00.000Z",
                ]
                blast["scheduledAt"] = scheduledAt
                server.blasts.insert(blast, at: 0)
                return (201, ["blast": blast])
            case "POST" where path.hasSuffix("/send"):
                let id = path.split(separator: "/").dropLast().last.map(String.init)
                guard let index = server.blasts.firstIndex(where: { $0["id"] as? String == id }) else {
                    return (404, ["error": "Blast not found"])
                }
                server.blasts[index]["status"] = "sending"
                return (200, ["blast": server.blasts[index]])
            default:
                return (404, ["error": "Not Found"])
            }
        }

        if isLost {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (try? JSONSerialization.data(withJSONObject: answer)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    /// `URLSession` hands a protocol the body as a stream.
    private static func body(of request: URLRequest) -> [String: Any] {
        guard let stream = request.httpBodyStream else { return [:] }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            guard read > 0 else { break }
            data.append(buffer, count: read)
        }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }
}

/// What the blasts screen sends, asks first, and says when it is refused (#4327).
@MainActor
final class BlastsViewModelTests: XCTestCase {

    private var hubContext = HubContext()
    private var queue: OfflineQueue?

    override func tearDown() async throws {
        queue?.clear()
        UserDefaults.standard.removeObject(forKey: "activeHubId")
    }

    private func makeViewModel() throws -> BlastsViewModel {
        BlastServerURLProtocol.change { $0 = .init() }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [BlastServerURLProtocol.self]
        hubContext = HubContext()
        hubContext.setActiveHub("hub-a")
        let api = APIService(
            cryptoService: CryptoService(),
            hubContext: hubContext,
            sessionConfiguration: configuration
        )
        try api.configure(hubURLString: "https://blasts.test")
        let queue = OfflineQueue(apiService: api)
        queue.clear()
        api.offlineQueue = queue
        self.queue = queue
        let names = ["hub-a": "Harbour Line", "hub-b": "Valley Line"]
        return BlastsViewModel(apiService: api) { names[$0] }
    }

    private var writes: [String] {
        BlastServerURLProtocol.change { $0.seen.filter { $0.hasPrefix("POST ") } }
    }

    /// Open the sheet, fill it in and tap Send Now — or Confirm Schedule, given a time.
    private func compose(_ viewModel: BlastsViewModel, scheduledAt: Date? = nil) async {
        viewModel.openCreateSheet()
        await ask(viewModel, scheduledAt: scheduledAt)
    }

    private func ask(_ viewModel: BlastsViewModel, scheduledAt: Date? = nil) async {
        await viewModel.requestSend(
            name: "Shift update", message: "Starts at six", channels: [.sms, .signal], scheduledAt: scheduledAt
        )
    }

    func testSendNowAsksWithTheAudienceSizeAndStoresNothingYet() async throws {
        let viewModel = try makeViewModel()

        await compose(viewModel)

        XCTAssertEqual(viewModel.confirmation?.recipients, 3)
        XCTAssertEqual(viewModel.confirmation?.channels, ["sms", "signal"])
        XCTAssertTrue(viewModel.confirmation?.message.contains("3") == true)
        XCTAssertTrue(viewModel.confirmation?.message.contains("Harbour Line") == true, "The confirmation names the hub")
        XCTAssertEqual(writes, [])
    }

    func testCancellingTheConfirmationSendsNothing() async throws {
        let viewModel = try makeViewModel()
        await compose(viewModel)

        viewModel.cancelSend()

        XCTAssertNil(viewModel.confirmation)
        XCTAssertEqual(writes, [])
        XCTAssertTrue(viewModel.showCreateSheet)
    }

    func testConfirmingCreatesThenSendsAndShowsTheBlastAsSending() async throws {
        let viewModel = try makeViewModel()
        await compose(viewModel)
        let pending = try XCTUnwrap(viewModel.confirmation)

        await viewModel.confirmSend(pending)

        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts", "POST /api/hubs/hub-a/blasts/blast-1/send"])
        XCTAssertEqual(viewModel.blasts.map(\.status), [.sending])
        XCTAssertEqual(viewModel.blasts.first?.messageBody, "Starts at six")
        XCTAssertNil(viewModel.actionError)
        XCTAssertFalse(viewModel.showCreateSheet)
    }

    /// The hub the audience was counted in is the hub that sends, whatever is browsed by then.
    func testAConfirmedSendGoesToTheHubItWasCountedIn() async throws {
        let viewModel = try makeViewModel()
        await compose(viewModel)
        let pending = try XCTUnwrap(viewModel.confirmation)

        hubContext.setActiveHub("hub-b")
        await viewModel.confirmSend(pending)

        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts", "POST /api/hubs/hub-a/blasts/blast-1/send"])
        XCTAssertEqual(viewModel.blasts.count, 0, "Another hub's blast is not listed under this one")
    }

    func testARefusedSendSaysWhyAndKeepsTheDraft() async throws {
        let viewModel = try makeViewModel()
        BlastServerURLProtocol.change { $0.refusals = [.init(method: "POST", suffix: "/send", status: 429, code: "blast_daily_limit")] }
        await compose(viewModel)
        let pending = try XCTUnwrap(viewModel.confirmation)

        await viewModel.confirmSend(pending)

        let reason = NSLocalizedString("blast_error_daily_limit", comment: "")
        XCTAssertEqual(viewModel.actionError, L10n.format("blast_not_sent_draft_kept", reason))
        XCTAssertEqual(viewModel.blasts.map(\.status), [.draft])
        XCTAssertFalse(viewModel.showCreateSheet)

        // SwiftUI reports the dismissal too, once the sheet is gone. That must not erase it.
        viewModel.closeCreateSheet()
        XCTAssertEqual(viewModel.actionError, L10n.format("blast_not_sent_draft_kept", reason))
    }

    /// Leaving a refusal behind in the sheet is not the same: the admin has read it there.
    func testClosingTheSheetDropsTheRefusalItShowed() async throws {
        let viewModel = try makeViewModel()
        BlastServerURLProtocol.change { $0.refusals = [.init(method: "POST", suffix: "/blasts", status: 400, code: "blast_schedule_past")] }
        await compose(viewModel, scheduledAt: Date())
        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))
        XCTAssertNotNil(viewModel.actionError)

        viewModel.closeCreateSheet()

        XCTAssertNil(viewModel.actionError)
    }

    /// A switch while composing: the sheet still writes to the hub it was opened in, and says so.
    func testAHubSwitchWhileComposingStillSendsToTheHubTheSheetWasOpenedIn() async throws {
        let viewModel = try makeViewModel()
        await viewModel.loadBlasts()
        viewModel.openCreateSheet()

        hubContext.setActiveHub("hub-b")
        await viewModel.refresh()
        await ask(viewModel)
        let pending = try XCTUnwrap(viewModel.confirmation)
        XCTAssertTrue(pending.message.contains("Harbour Line"), pending.message)
        XCTAssertFalse(pending.message.contains("Valley Line"), pending.message)
        await viewModel.confirmSend(pending)

        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts", "POST /api/hubs/hub-a/blasts/blast-1/send"])
        let counted = BlastServerURLProtocol.change { $0.seen.filter { $0.hasSuffix("/audience") } }
        XCTAssertEqual(counted, ["GET /api/hubs/hub-a/blasts/audience"])
    }

    func testAHubSwitchWhileComposingStillSchedulesInTheHubTheSheetWasOpenedIn() async throws {
        let viewModel = try makeViewModel()
        await viewModel.loadBlasts()
        viewModel.openCreateSheet()

        hubContext.setActiveHub("hub-b")
        await viewModel.refresh()
        await ask(viewModel, scheduledAt: Date(timeIntervalSince1970: 1_900_000_000))
        let pending = try XCTUnwrap(viewModel.confirmation)
        XCTAssertTrue(pending.message.contains("Harbour Line"), pending.message)
        await viewModel.confirmSend(pending)

        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts"])
    }

    /// The question is the sheet's, so a switch while it is up neither drops nor redirects it.
    func testAHubSwitchKeepsTheSheetsQuestion() async throws {
        let viewModel = try makeViewModel()
        await viewModel.loadBlasts()
        await compose(viewModel)

        hubContext.setActiveHub("hub-b")
        await viewModel.refresh()

        XCTAssertEqual(viewModel.confirmation?.hubId, "hub-a")
        XCTAssertTrue(viewModel.showCreateSheet)
    }

    func testAHubSwitchDropsAQuestionAboutADraftOfTheHubLeft() async throws {
        let viewModel = try makeViewModel()
        BlastServerURLProtocol.change { $0.refusals = [.init(method: "POST", suffix: "/send", status: 429, code: "blast_daily_limit")] }
        await compose(viewModel)
        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))
        await viewModel.requestSend(draft: try XCTUnwrap(viewModel.blasts.first))
        XCTAssertEqual(viewModel.confirmation?.hubId, "hub-a")

        hubContext.setActiveHub("hub-b")
        await viewModel.refresh()

        XCTAssertNil(viewModel.confirmation)
    }

    func testSchedulingAsksWithTheAudienceAndTheTimeAndStoresNothingYet() async throws {
        let viewModel = try makeViewModel()
        let time = Date(timeIntervalSince1970: 1_900_000_000)

        await compose(viewModel, scheduledAt: time)

        let pending = try XCTUnwrap(viewModel.confirmation)
        XCTAssertEqual(pending.recipients, 3)
        XCTAssertEqual(pending.title, NSLocalizedString("blast_schedule_confirm_title", comment: ""))
        XCTAssertTrue(pending.message.contains(time.formatted(date: .abbreviated, time: .shortened)), pending.message)
        XCTAssertEqual(writes, [])
    }

    func testAConfirmedScheduleIsOneCreateCallCarryingTheTime() async throws {
        let viewModel = try makeViewModel()
        let time = Date(timeIntervalSince1970: 1_900_000_000)
        await compose(viewModel, scheduledAt: time)

        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))

        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts"])
        let body = BlastServerURLProtocol.change { $0.createBodies.first }
        XCTAssertEqual((body?["scheduledAt"] as? String).flatMap(WireDate.parse), time)
        XCTAssertEqual(viewModel.blasts.map(\.status), [.scheduled])
        XCTAssertFalse(viewModel.showCreateSheet)
    }

    func testARefusedScheduleIsShownAndTheSheetStays() async throws {
        let viewModel = try makeViewModel()
        BlastServerURLProtocol.change { $0.refusals = [.init(method: "POST", suffix: "/blasts", status: 400, code: "blast_schedule_past")] }
        await compose(viewModel, scheduledAt: Date())

        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))

        XCTAssertEqual(viewModel.actionError, NSLocalizedString("blast_error_schedule_past", comment: ""))
        XCTAssertTrue(viewModel.showCreateSheet)
        XCTAssertEqual(viewModel.blasts.count, 0)
    }

    // MARK: - A lost answer

    /// The send reached the server and its answer was lost: nothing is queued to send it again,
    /// the list shows what the server holds, and the admin is not told it was not sent.
    func testASendWhoseAnswerIsLostIsNotQueuedAndIsSaidToBeUnknown() async throws {
        let viewModel = try makeViewModel()
        BlastServerURLProtocol.change { $0.lostAnswers = [(method: "POST", suffix: "/send")] }
        await compose(viewModel)

        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))

        XCTAssertEqual(queue?.pendingCount, 0)
        XCTAssertEqual(viewModel.actionError, NSLocalizedString("blast_outcome_unknown", comment: ""))
        XCTAssertEqual(viewModel.blasts.map(\.status), [.sending], "The list was read again")
        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts", "POST /api/hubs/hub-a/blasts/blast-1/send"])
    }

    /// The same for a scheduled create, where a second copy would be a second message.
    func testAScheduledCreateWhoseAnswerIsLostIsNotQueuedAndIsSaidToBeUnknown() async throws {
        let viewModel = try makeViewModel()
        BlastServerURLProtocol.change { $0.lostAnswers = [(method: "POST", suffix: "/blasts")] }
        await compose(viewModel, scheduledAt: Date(timeIntervalSince1970: 1_900_000_000))

        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))

        XCTAssertEqual(queue?.pendingCount, 0)
        XCTAssertEqual(viewModel.actionError, NSLocalizedString("blast_outcome_unknown", comment: ""))
        XCTAssertEqual(viewModel.blasts.map(\.status), [.scheduled], "The list was read again")
        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts"])

        // The filled-in form would invite a second copy, so it closes, and the list warns.
        XCTAssertFalse(viewModel.showCreateSheet)
        viewModel.closeCreateSheet()
        XCTAssertEqual(viewModel.actionError, NSLocalizedString("blast_outcome_unknown", comment: ""))
    }

    /// Send Now whose create got no answer never reached the send: it is a failure, not a maybe.
    func testASendNowWhoseCreateAnswerIsLostIsNotSent() async throws {
        let viewModel = try makeViewModel()
        BlastServerURLProtocol.change { $0.lostAnswers = [(method: "POST", suffix: "/blasts")] }
        await compose(viewModel)

        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))

        XCTAssertEqual(queue?.pendingCount, 0)
        XCTAssertEqual(viewModel.actionError, NSLocalizedString("errors_server_unavailable", comment: ""))
        XCTAssertTrue(viewModel.showCreateSheet, "Nothing was sent, so trying again is safe")
        XCTAssertEqual(writes, ["POST /api/hubs/hub-a/blasts"])
    }

    func testNoBlastWriteMayBeQueued() {
        for path in ["/blasts", "/blasts/b1/send", "/blasts/b1/schedule", "/blasts/b1/cancel", "/blasts/settings"] {
            XCTAssertFalse(OfflineQueue.isQueueable(path: "/api/hubs/hub-a" + path, method: "POST"), path)
        }
        XCTAssertTrue(OfflineQueue.isQueueable(path: "/api/hubs/hub-a/notes", method: "POST"))
    }

    func testSubscriberNumbersDecodeAsTheServerSendsThem() async throws {
        let viewModel = try makeViewModel()

        await viewModel.loadSubscriberStats()

        XCTAssertEqual(viewModel.subscriberStats?.total, 5)
        XCTAssertEqual(viewModel.subscriberStats?.byStatus["active"], 4)
        XCTAssertNil(viewModel.errorMessage)
    }

    func testAFailedReReadIsReportedWhileTheListStaysUp() async throws {
        let viewModel = try makeViewModel()
        await compose(viewModel, scheduledAt: .distantFuture)
        await viewModel.confirmSend(try XCTUnwrap(viewModel.confirmation))
        BlastServerURLProtocol.change { $0.refusals = [.init(method: "GET", suffix: "/blasts", status: 500, code: "boom")] }

        await viewModel.loadBlasts()

        XCTAssertNotNil(viewModel.errorMessage)
    }
}
