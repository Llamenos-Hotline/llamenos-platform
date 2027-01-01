import Foundation
import XCTest
@testable import Llamenos

// MARK: - HeldFailureURLProtocol

/// Holds the one request it gets, then fails it as a lost connection when told to.
/// Registered per-session (protocolClasses), never globally.
private final class HeldFailureURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var held: HeldFailureURLProtocol?

    static var isHolding: Bool { lock.withLock { held != nil } }

    static func failHeldRequest() {
        let request = lock.withLock { () -> HeldFailureURLProtocol? in
            defer { held = nil }
            return held
        }
        guard let request else { return }
        request.client?.urlProtocol(request, didFailWithError: URLError(.networkConnectionLost))
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.lock.withLock { Self.held = self } }
    override func stopLoading() {}
}

/// `@MainActor`: `OfflineQueue` is main-actor isolated (#1920 audit).
@MainActor
final class OfflineQueueTests: XCTestCase {

    private var queue: OfflineQueue!
    private var api: APIService!
    private var crypto: CryptoService!
    private var deviceKeys: EncryptedDeviceKeys!
    private let pin = "12345678"

    override func setUpWithError() throws {
        try super.setUpWithError()
        // The queue belongs to an identity, and is sealed by its device key.
        crypto = CryptoService()
        deviceKeys = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        let hubContext = HubContext()
        api = APIService(cryptoService: crypto, hubContext: hubContext)
        queue = OfflineQueue(apiService: api)
        // Start each test with an empty queue
        queue.clear()
    }

    override func tearDown() {
        queue.stopMonitoring()
        queue.clear()
        queue = nil
        api = nil
        crypto.lock()
        crypto = nil
        deviceKeys = nil
        super.tearDown()
    }

    // MARK: - A write that fails after its identity was removed (#4295)

    private static let hub = URL(string: "https://offline-queue.test")!

    /// Send a write that fails on the network only after `meanwhile` has run.
    private func failAWrite(after meanwhile: (APIService) -> Void) async {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [HeldFailureURLProtocol.self]
        let api = APIService(cryptoService: CryptoService(), hubContext: HubContext(), sessionConfiguration: config)
        api.configure(baseURL: Self.hub)
        api.offlineQueue = queue
        let write = Task {
            let _: [String: String] = try await api.request(method: "POST", path: "/api/hubs/1/notes", body: ["a": "b"])
        }
        let sent = await waitForCondition { HeldFailureURLProtocol.isHolding }
        XCTAssertTrue(sent, "the write is on its way")

        meanwhile(api)
        HeldFailureURLProtocol.failHeldRequest()

        if case .success = await write.result { XCTFail("the write must fail") }
    }

    func testAWriteThatFailsOnTheNetworkIsQueued() async {
        await failAWrite { _ in }

        XCTAssertEqual(queue.getQueue().map(\.path), ["/api/hubs/1/notes"])
    }

    /// Queued now, it would be replayed as the next identity, which may use the same hub.
    func testAWriteThatFailsAfterItsIdentityWasRemovedIsNotQueued() async {
        await failAWrite { api in
            api.configure(baseURL: nil)
            api.configure(baseURL: Self.hub)
        }

        XCTAssertEqual(queue.getQueue().map(\.path), [])
        XCTAssertEqual(queue.pendingCount, 0)
    }

    // MARK: - classifyOperation

    func testClassifyNoteCreate() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/notes", method: "POST"), .noteCreate)
    }

    func testClassifyNoteUpdate() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/notes/abc", method: "PATCH"), .noteUpdate)
    }

    func testClassifyMessageSend() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/messages", method: "POST"), .messageSend)
    }

    func testClassifyShiftToggle() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/shifts/my-status", method: "PATCH"), .shiftToggle)
    }

    func testClassifyReportCreate() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/reports", method: "POST"), .reportCreate)
    }

    func testClassifyReportMessage() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/reports/42/messages", method: "POST"), .reportMessage)
    }

    func testClassifyBanAdd() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/bans", method: "POST"), .banAdd)
    }

    func testClassifyBanRemove() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/hubs/1/bans/xyz", method: "DELETE"), .banRemove)
    }

    func testClassifyGenericFallback() {
        XCTAssertEqual(OfflineQueue.classifyOperation(path: "/api/unknown/path", method: "PUT"), .genericWrite)
    }

    // MARK: - isQueueableMethod

    func testQueueableMethods() {
        XCTAssertTrue(OfflineQueue.isQueueableMethod("POST"))
        XCTAssertTrue(OfflineQueue.isQueueableMethod("PUT"))
        XCTAssertTrue(OfflineQueue.isQueueableMethod("PATCH"))
        XCTAssertTrue(OfflineQueue.isQueueableMethod("DELETE"))
    }

    func testNonQueueableMethods() {
        XCTAssertFalse(OfflineQueue.isQueueableMethod("GET"))
        XCTAssertFalse(OfflineQueue.isQueueableMethod("HEAD"))
        XCTAssertFalse(OfflineQueue.isQueueableMethod("OPTIONS"))
    }

    func testQueueableMethodIsCaseInsensitive() {
        XCTAssertTrue(OfflineQueue.isQueueableMethod("post"))
        XCTAssertTrue(OfflineQueue.isQueueableMethod("Post"))
        XCTAssertFalse(OfflineQueue.isQueueableMethod("get"))
    }

    // MARK: - identity-class routes (#4083)

    func testTheQueueRefusesEveryIdentityRouteWhoeverEnqueuesIt() {
        for pattern in OfflineQueue.neverQueuedIdentityPaths {
            let route = pattern.replacingOccurrences(of: "*", with: "x") + "/more"
            for path in [route, "/api" + route, "/api/hubs/hub-1" + route] {
                XCTAssertNil(queue.enqueue(path: path, method: "POST", body: "{}"), path)
                XCTAssertFalse(OfflineQueue.isQueueable(path: path, method: "POST"), path)
            }
        }
        XCTAssertEqual(queue.pendingCount, 0)
    }

    func testIdentityRoutesMatchWholeSegments() {
        XCTAssertTrue(OfflineQueue.isIdentityPath("/api/users/abc/sigchain"))
        XCTAssertTrue(OfflineQueue.isIdentityPath("/api/puk/envelopes"))
        XCTAssertTrue(OfflineQueue.isIdentityPath("/api/hubs/h1/keys/headers/rewrap"))
        XCTAssertFalse(OfflineQueue.isIdentityPath("/api/users/abc"))
        XCTAssertFalse(OfflineQueue.isIdentityPath("/api/devicesx"))
        XCTAssertFalse(OfflineQueue.isIdentityPath("/api/hubs/h1/notes"))
        XCTAssertTrue(OfflineQueue.isQueueable(path: "/api/hubs/h1/notes", method: "POST"))
    }

    func testEveryKeyMaterialWriteOf4083IsHeldBackAndNotItsSiblings() {
        let held = [
            "/api/hubs", "/api/hubs/h1/chain", "/api/hubs/h1/conversations/c1/thread-keys",
            "/api/hubs/h1/conversations/c1/claim", "/api/hubs/h1/reports/r1/assignee-envelopes",
            "/api/hubs/h1/files/f1/share", "/api/hubs/h1/mls/commit", "/api/account/lockdown/complete",
        ]
        for path in held { XCTAssertTrue(OfflineQueue.isIdentityPath(path), path) }
        let queued = ["/api/hubs/h1/conversations/c1/messages", "/api/hubs/h1/reports/r1/messages", "/api/hubs/h1/reports", "/api/account"]
        for path in queued { XCTAssertFalse(OfflineQueue.isIdentityPath(path), path) }
    }

    // MARK: - real-time and irreversible routes (#4297, #4247)

    func testTheQueueRefusesEveryRealtimeAndIrreversibleRouteWhoeverEnqueuesIt() {
        for pattern in OfflineQueue.neverQueuedRealtimePaths + OfflineQueue.neverQueuedIrreversiblePaths {
            // A pattern ending in `$` names the route itself, and nothing below it.
            let exact = pattern.hasSuffix("$")
            let route = pattern.replacingOccurrences(of: "*", with: "x").replacingOccurrences(of: "$", with: "")
            XCTAssertEqual(OfflineQueue.isNeverQueued("/api" + route + "/more"), !exact, pattern)
            for path in [route, "/api/hubs/hub-1" + route, "/api" + route + "?hub=h1"] {
                XCTAssertNil(queue.enqueue(path: path, method: "POST", body: "{}"), path)
                XCTAssertFalse(OfflineQueue.isQueueable(path: path, method: "DELETE"), path)
            }
        }
        XCTAssertEqual(queue.pendingCount, 0)
    }

    func testCallActionsErasureAndDeviceWipeAreHeldBackAndNotTheirSiblings() {
        let held = [
            "/api/hubs/h1/calls/c1/answer", "/api/hubs/h1/calls/c1/hangup", "/api/hubs/h1/calls/c1/ban",
            "/api/hubs/h1/calls/c1/spam", "/api/hubs/h1/shifts/clock-in", "/api/hubs/h1/shifts/clock-out",
            "/api/hubs/h1/erasure/u1/wipe-device/d1", "/api/hubs/h1/erasure/u1", "/api/erasure/me/emergency", "/api/users/u1",
            "/api/hubs/h1/retention", "/api/hubs/h1/blasts/b1/send", "/api/hubs/h1/records/r1/notify-contacts",
            "/api/hubs/h1/settings/roles/role-1", "/api/hubs/h1/teams/t1/members", "/api/invites",
            "/api/hubs/h1/blasts", "/api/hubs/h1/records/r1/assign",
            "/api/hubs/h1/conversations/c1", "/api/hubs/h1/provider-setup/phone-numbers/provision",
            "/api/provider-setup/configure", "/api/provider-setup/a2p/brand", "/api/provider-setup/signal/register",
            "/api/hubs/h1/onboard/sub-account",
        ]
        for path in held { XCTAssertTrue(OfflineQueue.isNeverQueued(path), path) }
        let queued = [
            "/api/hubs/h1/notes", "/api/hubs/h1/bans", "/api/hubs/h1/shifts",
            "/api/hubs/h1/records/r1", "/api/hubs/h1/conversations/c1/messages",
        ]
        for path in queued { XCTAssertFalse(OfflineQueue.isNeverQueued(path), path) }
    }

    func testACallActionThatFailsOfflineFailsAtOnceAndIsNotQueued() async throws {
        let (offlineQueue, offlineAPI) = try makeQueue(answering: StatusURLProtocol.offline)
        offlineAPI.offlineQueue = offlineQueue

        for path in ["/api/hubs/h1/calls/c1/hangup", "/api/hubs/h1/erasure/u1/wipe-device/d1"] {
            do {
                let _: OkResponse = try await offlineAPI.request(method: "POST", path: path)
                XCTFail("\(path) did not reach the server")
            } catch APIError.networkError {}
        }
        XCTAssertEqual(offlineQueue.pendingCount, 0)

        // The same failure does queue an ordinary write.
        do {
            let _: OkResponse = try await offlineAPI.request(method: "POST", path: "/api/hubs/h1/notes", rawBody: Data("{}".utf8))
            XCTFail("the note did not reach the server")
        } catch APIError.networkError {}
        XCTAssertEqual(offlineQueue.getQueue().map(\.path), ["/api/hubs/h1/notes"])
    }

    // MARK: - The queue belongs to one identity (#4296)

    func testAnotherIdentityNeitherSeesNorReplaysWhatThisOneQueued() async throws {
        let (statusQueue, statusAPI) = try makeQueue(answering: 201)
        statusQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)

        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        await statusQueue.replay()

        XCTAssertEqual(StatusURLProtocol.requestCount(), 0, "nothing may be sent signed as someone else")
        XCTAssertEqual(statusQueue.pendingCount, 0)
        let relaunched = OfflineQueue(apiService: statusAPI)
        XCTAssertEqual(relaunched.pendingCount, 0)
        XCTAssertFalse(relaunched.isUnreadable, "another identity's queue is dropped, not reported as this one's")
        XCTAssertFalse(FileManager.default.fileExists(atPath: OfflineQueue.fileURL.path))
    }

    func testARefusedWriteIsNotShownToAnotherIdentity() async throws {
        let (refusingQueue, refusingAPI) = try makeQueue(answering: 403)
        refusingQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        await refusingQueue.replay()
        XCTAssertEqual(refusingQueue.rejected.count, 1)

        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        refusingQueue.startMonitoring()
        defer { refusingQueue.stopMonitoring() }

        XCTAssertTrue(refusingQueue.rejected.isEmpty)
        XCTAssertTrue(OfflineQueue(apiService: refusingAPI).rejected.isEmpty)
    }

    func testARequestIsNotSentSignedAsAnyoneButTheIdentityNamed() async throws {
        let (_, statusAPI) = try makeQueue(answering: 200)
        let author = try XCTUnwrap(crypto.signingPubkeyHex)
        _ = try await statusAPI.rawRequest(method: "POST", path: "/api/notes", body: nil, signedAs: author)
        XCTAssertEqual(StatusURLProtocol.requestCount(), 1)

        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin)
        await assertNotSent(statusAPI, signedAs: author)
        crypto.lock()
        await assertNotSent(statusAPI, signedAs: try XCTUnwrap(crypto.signingPubkeyHex))
        XCTAssertEqual(StatusURLProtocol.requestCount(), 1)
    }

    private func assertNotSent(_ api: APIService, signedAs identity: String) async {
        do {
            _ = try await api.rawRequest(method: "POST", path: "/api/notes", body: nil, signedAs: identity)
            XCTFail("the request went out")
        } catch {}
    }

    /// The write is in flight when the user logs out, and fails afterwards.
    func testAWriteThatFailsAfterLogoutIsNeverQueued() async throws {
        let gatedQueue = try await failAWrite { queue in
            queue.clear()
            self.crypto.lock()
        }
        XCTAssertEqual(gatedQueue.pendingCount, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: OfflineQueue.fileURL.path))
    }

    func testAWriteThatFailsAfterTheSameIdentitySignedInAgainIsNotQueued() async throws {
        let gatedQueue = try await failAWrite { queue in
            queue.clear()
            self.crypto.lock()
            _ = try self.crypto.unlockWithPin(data: self.deviceKeys, pin: self.pin)
        }
        XCTAssertEqual(gatedQueue.pendingCount, 0)
    }

    func testAWriteThatFailsAfterAnotherIdentitySignedInIsNotQueued() async throws {
        let gatedQueue = try await failAWrite { _ in
            _ = try self.crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: self.pin)
        }
        XCTAssertEqual(gatedQueue.pendingCount, 0)
    }

    /// A lock is not a logout: the write is held in memory, and saved and sendable at the unlock.
    func testAWriteThatFailsWhileLockedIsSavedAtTheNextUnlock() async throws {
        let gatedQueue = try await failAWrite { _ in self.crypto.lock() }
        XCTAssertEqual(gatedQueue.pendingCount, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: OfflineQueue.fileURL.path), "a locked app cannot seal it")

        _ = try crypto.unlockWithPin(data: deviceKeys, pin: pin)
        gatedQueue.startMonitoring()
        gatedQueue.stopMonitoring()

        XCTAssertEqual(OfflineQueue(apiService: api).getQueue().map(\.path), ["/api/notes"])
    }

    /// Send a note, run `meanwhile` while the request is out, then let the request fail.
    private func failAWrite(meanwhile: (OfflineQueue) throws -> Void) async throws -> OfflineQueue {
        let (gatedQueue, gatedAPI) = try makeGatedQueue(failingWith: URLError(.notConnectedToInternet))
        gatedAPI.offlineQueue = gatedQueue
        let write = Task {
            let _: OkResponse = try await gatedAPI.request(method: "POST", path: "/api/notes", rawBody: Data(#"{"n":1}"#.utf8))
        }
        let arrived = await Task.detached { GatedReplayURLProtocol.heldRequestArrived.wait(timeout: .now() + 10) }.value
        XCTAssertEqual(arrived, .success, "the write was never sent")
        let outcome = Result { try meanwhile(gatedQueue) }
        GatedReplayURLProtocol.releaseHeldRequest.signal()
        do {
            try await write.value
            XCTFail("the write was answered")
        } catch APIError.networkError {}
        try outcome.get()
        return gatedQueue
    }

    // MARK: - At rest (#4296)

    func testQueuedAndRefusedWritesAreSealedAndKeptOutOfBackups() async throws {
        let (refusingQueue, _) = try makeQueue(answering: 403)
        refusingQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"marker":"refused-marker"}"#)
        await refusingQueue.replay()
        refusingQueue.enqueue(path: "/api/messages", method: "POST", body: #"{"marker":"queued-marker"}"#)

        let saved = try Data(contentsOf: OfflineQueue.fileURL)
        let file = try XCTUnwrap(JSONSerialization.jsonObject(with: saved) as? [String: String])
        XCTAssertEqual(Set(file.keys), ["identity", "sealed"], "nothing else is saved in the clear")
        // The file holds the sealed bytes as base64, which hides the plaintext whether or not it
        // is sealed: what has to be unreadable is the bytes themselves.
        let sealed = try XCTUnwrap(Data(base64Encoded: XCTUnwrap(file["sealed"])))
        let opened = try crypto.openOfflineQueue(sealed)
        for plaintext in ["refused-marker", "queued-marker", "notes", "messages"] {
            XCTAssertNil(sealed.range(of: Data(plaintext.utf8)), "\(plaintext) is readable in the saved queue")
            XCTAssertNotNil(opened.range(of: Data(plaintext.utf8)), "\(plaintext) is not in the opened queue")
        }
        let onDisk = try FileManager.default.contentsOfDirectory(atPath: OfflineQueue.directory.path)
        XCTAssertEqual(onDisk, [OfflineQueue.fileURL.lastPathComponent], "nothing is written beside the sealed file")
        // A fresh URL: resource values are cached on the one the queue set them through.
        let directory = URL(fileURLWithPath: OfflineQueue.directory.path, isDirectory: true)
        XCTAssertEqual(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }

    func testAQueueThatWillNotOpenIsKeptAndReportedUntilItIsDiscarded() throws {
        queue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        var file = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: OfflineQueue.fileURL)) as? [String: Any])
        file["sealed"] = Data("not what this device sealed".utf8).base64EncodedString()
        let damaged = try JSONSerialization.data(withJSONObject: file)
        try damaged.write(to: OfflineQueue.fileURL)

        let relaunched = OfflineQueue(apiService: api)
        XCTAssertTrue(relaunched.isUnreadable)
        XCTAssertNil(relaunched.enqueue(path: "/api/notes", method: "POST", body: #"{"n":2}"#))
        XCTAssertEqual(relaunched.pendingCount, 0)
        XCTAssertEqual(try Data(contentsOf: OfflineQueue.fileURL), damaged, "what could not be read must not be written over")

        relaunched.clear()
        XCTAssertFalse(relaunched.isUnreadable)
        XCTAssertNotNil(relaunched.enqueue(path: "/api/notes", method: "POST", body: #"{"n":3}"#))
        XCTAssertEqual(OfflineQueue(apiService: api).pendingCount, 1)
    }

    func testASavedQueueIsReadAtTheUnlockWhenTheAppLaunchesLocked() throws {
        queue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        crypto.lock()
        let relaunched = OfflineQueue(apiService: api)
        XCTAssertEqual(relaunched.pendingCount, 0)
        XCTAssertFalse(relaunched.isUnreadable, "a locked app has not failed to open it")

        _ = try crypto.unlockWithPin(data: deviceKeys, pin: pin)
        relaunched.startMonitoring()
        relaunched.stopMonitoring()
        XCTAssertEqual(relaunched.pendingCount, 1)
    }

    func testTheUnsealedFilesOfAnEarlierBuildAreDeleted() throws {
        let appDirectory = OfflineQueue.directory.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: appDirectory, withIntermediateDirectories: true)
        let files = ["offline-queue.json", "offline-rejected.json"].map { appDirectory.appendingPathComponent($0) }
        for file in files { try Data("[]".utf8).write(to: file) }

        _ = OfflineQueue(apiService: api)

        for file in files { XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), file.lastPathComponent) }
    }

    // MARK: - enqueue / pendingCount

    func testEnqueueIncreasesPendingCount() {
        XCTAssertEqual(queue.pendingCount, 0)
        queue.enqueue(path: "/api/notes", method: "POST", body: nil)
        XCTAssertEqual(queue.pendingCount, 1)
        queue.enqueue(path: "/api/messages", method: "POST", body: "{}")
        XCTAssertEqual(queue.pendingCount, 2)
    }

    func testEnqueueReturnsUniqueIDs() {
        let id1 = queue.enqueue(path: "/api/notes", method: "POST", body: nil)!
        let id2 = queue.enqueue(path: "/api/notes", method: "POST", body: nil)!
        XCTAssertNotEqual(id1, id2)
    }

    func testEnqueueSetsCorrectFields() {
        let path = "/api/hubs/1/notes"
        let method = "POST"
        let body = #"{"encryptedContent":"abc"}"#
        queue.enqueue(path: path, method: method, body: body)

        let ops = queue.getQueue()
        XCTAssertEqual(ops.count, 1)
        let op = ops[0]
        XCTAssertEqual(op.path, path)
        XCTAssertEqual(op.method, method)
        XCTAssertEqual(op.body, body)
        XCTAssertEqual(op.attempts, 0)
        XCTAssertNil(op.lastError)
        XCTAssertEqual(op.type, .noteCreate)
        // queuedAt should be a valid ISO 8601 timestamp
        XCTAssertFalse(op.queuedAt.isEmpty)
    }

    // MARK: - remove

    func testRemoveByID() {
        let id = queue.enqueue(path: "/api/notes", method: "POST", body: nil)!
        queue.enqueue(path: "/api/messages", method: "POST", body: nil)
        XCTAssertEqual(queue.pendingCount, 2)

        queue.remove(id: id)

        XCTAssertEqual(queue.pendingCount, 1)
        XCTAssertFalse(queue.getQueue().contains { $0.id == id })
    }

    func testRemoveNonExistentIDIsNoOp() {
        queue.enqueue(path: "/api/notes", method: "POST", body: nil)
        queue.remove(id: "nonexistent-id")
        XCTAssertEqual(queue.pendingCount, 1)
    }

    // MARK: - clear

    func testClearEmptiesQueue() {
        queue.enqueue(path: "/api/notes", method: "POST", body: nil)
        queue.enqueue(path: "/api/messages", method: "POST", body: nil)
        queue.enqueue(path: "/api/reports", method: "POST", body: nil)
        XCTAssertEqual(queue.pendingCount, 3)

        queue.clear()

        XCTAssertEqual(queue.pendingCount, 0)
        XCTAssertTrue(queue.getQueue().isEmpty)
    }

    // MARK: - getQueue (snapshot)

    func testGetQueueReturnsFIFOOrder() {
        let id1 = queue.enqueue(path: "/api/notes", method: "POST", body: nil)!
        let id2 = queue.enqueue(path: "/api/messages", method: "POST", body: nil)!
        let id3 = queue.enqueue(path: "/api/reports", method: "POST", body: nil)!

        let ops = queue.getQueue()
        XCTAssertEqual(ops.map(\.id), [id1, id2, id3])
    }

    func testGetQueueReturnsCopy() {
        queue.enqueue(path: "/api/notes", method: "POST", body: nil)
        let snapshot = queue.getQueue()
        queue.clear()
        // snapshot is independent of queue state
        XCTAssertEqual(snapshot.count, 1)
        XCTAssertEqual(queue.pendingCount, 0)
    }

    // MARK: - Disk persistence

    func testQueueSurvivestReinit() {
        queue.enqueue(path: "/api/notes", method: "POST", body: #"{"content":"hello"}"#)
        queue.enqueue(path: "/api/messages", method: "POST", body: nil)

        // Create a new queue instance pointing to the same file
        let queue2 = OfflineQueue(apiService: api)
        XCTAssertEqual(queue2.pendingCount, 2)

        let ops = queue2.getQueue()
        XCTAssertEqual(ops[0].path, "/api/notes")
        XCTAssertEqual(ops[1].path, "/api/messages")

        // Clean up
        queue2.clear()
    }

    func testClearPurgesDiskState() {
        queue.enqueue(path: "/api/notes", method: "POST", body: nil)
        queue.clear()

        let queue2 = OfflineQueue(apiService: api)
        XCTAssertEqual(queue2.pendingCount, 0)
    }

    // MARK: - replay

    /// Logout and wipe call `clear()` on main while `replay()` is suspended on a request.
    /// `replay()` used to write each result back with `queue[i] = op` against indices it
    /// took before the first `await` — so a clear that landed mid-request trapped with an
    /// out-of-range index, and an operation the user had just cleared was still sent.
    func testClearDuringReplayNeitherTrapsNorSendsTheClearedOperations() async throws {
        let (gatedQueue, _) = try makeGatedQueue()

        gatedQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        gatedQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":2}"#)

        let replay = Task { await gatedQueue.replay() }
        let arrived = await Task.detached { GatedReplayURLProtocol.heldRequestArrived.wait(timeout: .now() + 10) }.value
        XCTAssertEqual(arrived, .success, "replay() never sent the first queued operation")

        // The user logs out while that request is in flight.
        gatedQueue.clear()
        GatedReplayURLProtocol.releaseHeldRequest.signal()
        await replay.value

        XCTAssertEqual(GatedReplayURLProtocol.requestCount(), 1, "an operation cleared before its turn must not be sent")
        XCTAssertTrue(gatedQueue.getQueue().isEmpty, "replay() must not resurrect operations cleared while it ran")
        XCTAssertEqual(gatedQueue.pendingCount, 0)
        XCTAssertFalse(gatedQueue.isReplaying)
    }

    /// The app can die during a replay: what the server applied by then must not be sent again.
    func testAnAppliedWriteIsGoneFromDiskBeforeTheNextOneIsSent() async throws {
        let (gatedQueue, gatedAPI) = try makeGatedQueue(answering: 201, holdingRequest: 2)
        gatedQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        let second = try XCTUnwrap(gatedQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":2}"#))

        let replay = Task { await gatedQueue.replay() }
        let arrived = await Task.detached { GatedReplayURLProtocol.heldRequestArrived.wait(timeout: .now() + 10) }.value
        XCTAssertEqual(arrived, .success, "the second write was never sent")
        // What a relaunch would find if the app died now.
        let relaunched = OfflineQueue(apiService: gatedAPI).getQueue().map(\.id)
        GatedReplayURLProtocol.releaseHeldRequest.signal()
        await replay.value

        XCTAssertEqual(relaunched, [second])
        XCTAssertEqual(gatedQueue.pendingCount, 0)
    }

    /// Another identity signs in while a replay is out: its key must not seal what this one queued.
    func testAReplayOvertakenByAnotherIdentityDoesNotSaveUnderItsKey() async throws {
        let (gatedQueue, _) = try makeGatedQueue(answering: 201)
        gatedQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        gatedQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":2}"#)
        let saved = try Data(contentsOf: OfflineQueue.fileURL)

        let replay = Task { await gatedQueue.replay() }
        let arrived = await Task.detached { GatedReplayURLProtocol.heldRequestArrived.wait(timeout: .now() + 10) }.value
        XCTAssertEqual(arrived, .success)
        let signIn = Result { try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: pin) }
        GatedReplayURLProtocol.releaseHeldRequest.signal()
        await replay.value
        _ = try signIn.get()

        XCTAssertEqual(GatedReplayURLProtocol.requestCount(), 1, "the second write must not be sent signed as someone else")
        XCTAssertEqual(try Data(contentsOf: OfflineQueue.fileURL), saved)
    }

    // MARK: - Permanent refusals (#2208)

    func testPermanentRefusalClassification() {
        for status in [400, 403, 404, 410, 413, 422] {
            XCTAssertTrue(APIError.isPermanentRefusal(status: status), "\(status) can never succeed on replay")
        }
        // A 409 was not applied either: the record changed under it (#4297).
        XCTAssertTrue(APIError.isPermanentRefusal(status: 409))
        // 401 may clear once the device is registered, 426 once the app is updated; 408/429 are
        // transient; 5xx is the server's problem, not the request's.
        for status in [200, 201, 401, 408, 426, 429, 500, 502, 503] {
            XCTAssertFalse(APIError.isPermanentRefusal(status: status), "\(status) must not be rejected")
        }
    }

    func testRefusedWriteLeavesTheQueueAfterTheFirstRefusalAndKeepsItsBody() async throws {
        let (refusingQueue, _) = try makeQueue(answering: 404)
        let body = #"{"encryptedContent":"abc"}"#
        let id = refusingQueue.enqueue(path: "/api/notes", method: "POST", body: body)!

        await refusingQueue.replay()

        XCTAssertEqual(StatusURLProtocol.requestCount(), 1)
        XCTAssertTrue(refusingQueue.getQueue().isEmpty, "a refused write must not stay queued as 'waiting to sync'")
        XCTAssertEqual(refusingQueue.pendingCount, 0)
        XCTAssertEqual(refusingQueue.rejected.map(\.id), [id])
        XCTAssertEqual(refusingQueue.rejected.first?.body, body, "the author's content must survive the refusal")
        XCTAssertEqual(refusingQueue.rejected.first?.rejectedStatus, 404)

        await refusingQueue.replay()
        XCTAssertEqual(StatusURLProtocol.requestCount(), 1, "a refused write must not be re-sent on the next replay")
        refusingQueue.clear()
    }

    func testAConflictIsKeptAndShownAsARefusedWrite() async throws {
        let (conflictingQueue, _) = try makeQueue(answering: 409)
        let body = #"{"encryptedContent":"edited-elsewhere"}"#
        let id = conflictingQueue.enqueue(path: "/api/notes/n1", method: "PATCH", body: body)!

        await conflictingQueue.replay()

        XCTAssertEqual(conflictingQueue.rejected.map(\.id), [id])
        XCTAssertEqual(conflictingQueue.rejected.first?.body, body)
        XCTAssertEqual(conflictingQueue.rejected.first?.rejectedStatus, 409)
        XCTAssertEqual(conflictingQueue.pendingCount, 0)
    }

    func testRejectedWritesSurviveRelaunchAndClearPurgesThem() async throws {
        let (refusingQueue, refusingAPI) = try makeQueue(answering: 403)
        refusingQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        await refusingQueue.replay()

        let relaunched = OfflineQueue(apiService: refusingAPI)
        XCTAssertEqual(relaunched.rejected.count, 1, "a refusal the author has not seen yet must outlive the app")
        XCTAssertEqual(relaunched.pendingCount, 0)

        relaunched.clear()
        XCTAssertTrue(relaunched.rejected.isEmpty)
        XCTAssertTrue(OfflineQueue(apiService: refusingAPI).rejected.isEmpty, "logout and wipe must purge rejected writes too")
    }

    func testDismissRejectedDiscardsOnlyThatWrite() async throws {
        let (refusingQueue, _) = try makeQueue(answering: 400)
        let first = refusingQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)!
        let second = refusingQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":2}"#)!
        await refusingQueue.replay()
        XCTAssertEqual(refusingQueue.rejected.map(\.id), [first, second])

        refusingQueue.dismissRejected(id: first)

        XCTAssertEqual(refusingQueue.rejected.map(\.id), [second])
        refusingQueue.clear()
    }

    func testRetryRejectedSendsTheSameContentAgain() async throws {
        let (refusingQueue, _) = try makeQueue(answering: 403)
        let body = #"{"encryptedContent":"keep-me"}"#
        let id = refusingQueue.enqueue(path: "/api/notes", method: "POST", body: body)!
        await refusingQueue.replay()
        XCTAssertEqual(StatusURLProtocol.requestCount(), 1)

        // The refusal was fixed (a permission was granted): the server now accepts it.
        StatusURLProtocol.status = 201
        refusingQueue.retryRejected(id: id)
        XCTAssertTrue(refusingQueue.rejected.isEmpty)
        XCTAssertEqual(refusingQueue.pendingCount, 1)

        await refusingQueue.replay()

        XCTAssertEqual(StatusURLProtocol.requestCount(), 2)
        XCTAssertEqual(StatusURLProtocol.lastBody(), body, "the retry must carry the author's original content")
        XCTAssertTrue(refusingQueue.getQueue().isEmpty)
        XCTAssertTrue(refusingQueue.rejected.isEmpty)
        refusingQueue.clear()
    }

    func testAWriteClearedWhileInFlightIsNotResurrectedAsRejected() async throws {
        let (gatedQueue, _) = try makeGatedQueue()

        gatedQueue.enqueue(path: "/api/notes", method: "POST", body: #"{"n":1}"#)
        let replay = Task { await gatedQueue.replay() }
        let arrived = await Task.detached { GatedReplayURLProtocol.heldRequestArrived.wait(timeout: .now() + 10) }.value
        XCTAssertEqual(arrived, .success)

        gatedQueue.clear()
        GatedReplayURLProtocol.releaseHeldRequest.signal()
        await replay.value

        XCTAssertTrue(gatedQueue.rejected.isEmpty, "a late 400 must not put a logged-out user's write back on disk")
    }

    // MARK: - Helpers

    /// A queue whose request number `held` is held until the test releases it. Every request
    /// fails with `error`, or is answered with `status`.
    private func makeGatedQueue(
        failingWith error: URLError? = nil, answering status: Int = 400, holdingRequest held: Int = 1
    ) throws -> (OfflineQueue, APIService) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatedReplayURLProtocol.self]
        let gatedAPI = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try gatedAPI.configure(hubURLString: "https://offline-queue.test")
        let gatedQueue = OfflineQueue(apiService: gatedAPI)
        gatedQueue.clear()
        GatedReplayURLProtocol.reset(failingWith: error, status: status, held: held)
        return (gatedQueue, gatedAPI)
    }

    /// A queue whose every request is answered with `status`.
    private func makeQueue(answering status: Int) throws -> (OfflineQueue, APIService) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StatusURLProtocol.self]
        let statusAPI = APIService(cryptoService: crypto, hubContext: HubContext(), sessionConfiguration: config)
        try statusAPI.configure(hubURLString: "https://offline-queue.test")
        let statusQueue = OfflineQueue(apiService: statusAPI)
        statusQueue.clear()
        StatusURLProtocol.reset(status: status)
        return (statusQueue, statusAPI)
    }
}

private extension OfflineQueue {
    /// Queue a write as whoever is signed in now, which is how `APIService` names its author.
    @discardableResult
    func enqueue(path: String, method: String, body: String?) -> String? {
        enqueue(path: path, method: method, body: body, author: author())
    }
}

// MARK: - StatusURLProtocol

/// Answers every request with a fixed status (or, for `offline`, no answer) and records how many arrived and the last
/// body. Registered per-session through `protocolClasses`, never globally.
private final class StatusURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var _status = 200
    private static var count = 0
    private static var _lastBody: String?

    /// The request fails as it does with no network.
    static let offline = 0

    static var status: Int {
        get { lock.withLock { _status } }
        set { lock.withLock { _status = newValue } }
    }

    static func reset(status: Int) {
        lock.withLock {
            _status = status
            count = 0
            _lastBody = nil
        }
    }

    static func requestCount() -> Int { lock.withLock { count } }
    static func lastBody() -> String? { lock.withLock { _lastBody } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = request.httpBody ?? request.httpBodyStream.map { stream -> Data in
            stream.open()
            defer { stream.close() }
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            return data
        }
        let code = Self.lock.withLock { () -> Int in
            Self.count += 1
            Self._lastBody = body.flatMap { String(data: $0, encoding: .utf8) }
            return Self._status
        }
        if code == Self.offline {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

// MARK: - GatedReplayURLProtocol

/// Holds one request (the first, unless told otherwise) until the test releases it. Answers 400 —
/// a permanent client error, which `replay()` moves to `rejected` (unless it was cleared
/// meanwhile) — or the status it was given, or fails with the network error it was given.
/// Registered per-session through `protocolClasses`, never globally.
private final class GatedReplayURLProtocol: URLProtocol {
    static let heldRequestArrived = DispatchSemaphore(value: 0)
    static let releaseHeldRequest = DispatchSemaphore(value: 0)
    private static let lock = NSLock()
    private static var count = 0

    private static var error: URLError?
    private static var status = 400
    private static var held = 1

    static func reset(failingWith error: URLError?, status: Int, held: Int) {
        lock.withLock {
            count = 0
            self.error = error
            self.status = status
            self.held = held
        }
    }

    static func requestCount() -> Int {
        lock.withLock { count }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let (isHeld, status) = Self.lock.withLock { () -> (Bool, Int) in
            Self.count += 1
            return (Self.count == Self.held, Self.status)
        }
        if isHeld {
            Self.heldRequestArrived.signal()
            Self.releaseHeldRequest.wait()
        }
        if let error = Self.lock.withLock({ Self.error }) {
            client?.urlProtocol(self, didFailWithError: error)
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
