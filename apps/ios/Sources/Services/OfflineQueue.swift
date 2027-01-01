import Foundation
import os

// MARK: - QueuedOperationType

/// Types of write operations that can be queued for offline replay.
enum QueuedOperationType: String, Codable, Sendable {
    case noteCreate = "note:create"
    case noteUpdate = "note:update"
    case messageSend = "message:send"
    case shiftToggle = "shift:toggle"
    case reportCreate = "report:create"
    case reportMessage = "report:message"
    case banAdd = "ban:add"
    case banRemove = "ban:remove"
    case genericWrite = "generic:write"
}

// MARK: - QueuedOperation

/// A write operation persisted for later replay when the network is available.
struct QueuedOperation: Codable, Identifiable, Sendable {
    let id: String
    let type: QueuedOperationType
    /// API path (e.g., "/api/notes")
    let path: String
    /// HTTP method (POST, PUT, PATCH, DELETE)
    let method: String
    /// JSON-serialized request body, or nil for bodyless requests
    let body: String?
    /// ISO 8601 timestamp when the operation was queued
    let queuedAt: String
    /// Number of replay attempts so far
    var attempts: Int
    /// Last error message from a failed replay attempt
    var lastError: String?
    /// The HTTP status of the server's permanent refusal, once it has given one. Set only
    /// on operations in `OfflineQueue.rejected`.
    var rejectedStatus: Int?
    /// The signing pubkey of the identity that queued the write (#4296). A replay signs with
    /// whoever is signed in then, so a write is only ever sent, or shown, for its own identity.
    let identity: String
}

// MARK: - QueueAuthor

/// Who a write is made as, read before its request is sent (`OfflineQueue.author()`), so a
/// request that fails later is queued for that identity's session or not at all (#4296).
struct QueueAuthor: Equatable, Sendable {
    let identity: String
    /// The session the request was sent in: `OfflineQueue.clear()` (logout, wipe) ends it.
    fileprivate let session: Int
}

// MARK: - OfflineQueue

/// Persists write operations when the network is unavailable and replays them
/// in FIFO order on reconnect with exponential backoff.
///
/// The queue belongs to one identity (#4296). Each operation names the identity that queued it
/// and is replayed, shown and kept for that identity only; a write whose request fails after a
/// logout or a wipe is not added.
///
/// At rest the queue and the refused writes are one file, sealed by the crate under a key derived
/// from the device key (`CryptoService.sealOfflineQueue`, as on desktop), in a directory left out
/// of backups. It can be read and written only while the app is unlocked: a write that fails
/// while it is locked is held in memory and saved at the next unlock. A file that is this
/// identity's own and will not open is kept and reported (`isUnreadable`), and nothing new is
/// queued until the user discards it, so an unread queue is never written over.
///
/// Usage:
/// - Wire into APIService: when a write request fails with a network error, call `enqueue(...)`
/// - The queue replays automatically when connectivity is restored
/// - UI observes `pendingCount` to show a banner, and `rejected` to tell the author a
///   queued write was refused
///
/// A write the server refuses for good (a 4xx that is not 401/408/426/429) is taken out of
/// the replay queue after the FIRST refusal and kept in `rejected`, body intact, until the
/// author retries or dismisses it. Replaying it on every launch hid the loss behind an
/// "operation waiting to sync" banner (#2208); deleting it would lose what they wrote.
///
/// `@MainActor` (#1920 audit): `OfflineBanner` renders `pendingCount` / `isReplaying` on main
/// and `replay()` was already main-actor, but `enqueue` ran synchronously inside
/// `APIService`'s network-error path on the global executor — appending to `queue` while
/// `replay()` iterated it across suspension points. `APIService` now `await`s the enqueue,
/// so every mutation of `queue` happens on one actor.
@MainActor
@Observable
final class OfflineQueue {

    // MARK: - Constants

    private static let baseRetryDelay: TimeInterval = 1.0
    private static let maxRetryDelay: TimeInterval = 60.0
    private static let logger = Logger(subsystem: "org.llamenos.hotline", category: "OfflineQueue")
    /// The unsealed files an earlier build wrote. They name no identity, so they are nobody's to
    /// replay, and they are deleted on sight.
    private static let unsealedFileNames = ["offline-queue.json", "offline-rejected.json"]

    // MARK: - Observable State

    /// Number of operations waiting to be replayed.
    private(set) var pendingCount: Int = 0

    /// Whether the queue is currently replaying operations.
    private(set) var isReplaying: Bool = false

    /// Writes the server refused permanently, oldest first. They are no longer replayed;
    /// the author decides whether to `retryRejected(id:)` or `dismissRejected(id:)`.
    private(set) var rejected: [QueuedOperation] = []

    /// This identity has a saved queue that will not open. It is left as it is, and nothing new
    /// is queued, until the user discards it (`clear()`).
    private(set) var isUnreadable = false

    // MARK: - Private State

    private var queue: [QueuedOperation] = []
    /// The identity `queue` and `rejected` belong to; nil until one is known.
    private var owner: String?
    /// Whether `owner`'s saved queue has been read into memory. Until it has, nothing is written:
    /// a write would replace operations this run has not seen.
    private var isLoaded = false
    /// Memory holds a change the file does not: it was made while locked, or the save failed.
    private var hasUnsavedChanges = false
    /// Counts the sessions `clear()` has ended, so a request of an ended one cannot queue itself.
    private var session = 0
    /// A rejected operation was put back while a replay was running; replay once more
    /// when it finishes, since the running pass iterates a snapshot that lacks it.
    private var replayAgain = false
    private let apiService: APIService
    private var networkMonitor: NetworkMonitorService?
    private var connectivityTask: Task<Void, Never>?

    // MARK: - Init

    init(apiService: APIService) {
        self.apiService = apiService
        for name in Self.unsealedFileNames {
            try? FileManager.default.removeItem(at: Self.appDirectory.appendingPathComponent(name))
        }
        bind()
    }

    // MARK: - Network Monitoring

    /// Start observing network connectivity. Call once after services are ready.
    /// When connectivity is restored and the queue is non-empty, replay is triggered.
    func startMonitoring() {
        // Called once the app is unlocked, which is when the saved queue can be read.
        bind()
        let monitor = NetworkMonitorService()
        self.networkMonitor = monitor
        monitor.start()

        connectivityTask?.cancel()
        connectivityTask = Task { [weak self] in
            for await isConnected in monitor.changes {
                guard !Task.isCancelled else { break }
                if isConnected {
                    await self?.replay()
                }
            }
        }
    }

    /// Stop monitoring connectivity.
    func stopMonitoring() {
        connectivityTask?.cancel()
        connectivityTask = nil
        networkMonitor?.stop()
        networkMonitor = nil
    }

    // MARK: - Enqueue

    /// Who a request made now is made as, or nil while the app is locked or logged out: such a
    /// request goes out unsigned, so it is nobody's to replay.
    func author() -> QueueAuthor? {
        guard apiService.canSign, let identity = apiService.signingIdentity else { return nil }
        return QueueAuthor(identity: identity, session: session)
    }

    /// Add a write operation to the queue for later replay.
    ///
    /// - Parameters:
    ///   - path: API path (e.g., "/api/notes")
    ///   - method: HTTP method (POST, PUT, PATCH, DELETE)
    ///   - body: JSON-serialized request body, or nil
    ///   - author: who the request was made as (`author()` read before it was sent)
    /// - Returns: The queued operation ID, or nil when the write was not queued: it is one no
    ///   offline queue may hold (`isNeverQueued`), whoever asks; its author has logged out, been
    ///   wiped or been replaced since; or the saved queue cannot be read (`isUnreadable`).
    @discardableResult
    func enqueue(path: String, method: String, body: String?, author: QueueAuthor?) -> String? {
        // The app may have locked since the request was sent; only its session has to be the same.
        guard !Self.isNeverQueued(path), let author,
              author.session == session, author.identity == apiService.signingIdentity else { return nil }
        bind()
        guard !isUnreadable else { return nil }
        let op = QueuedOperation(
            id: UUID().uuidString,
            type: Self.classifyOperation(path: path, method: method),
            path: path,
            method: method,
            body: body,
            queuedAt: ISO8601DateFormatter().string(from: Date()),
            attempts: 0,
            lastError: nil,
            identity: author.identity
        )
        queue.append(op)
        pendingCount = queue.count
        saveToDisk()
        return op.id
    }

    // MARK: - Replay

    /// Attempt to replay all queued operations in FIFO order.
    ///
    /// Operations are removed on success (HTTP 2xx), and the removal is saved before the next
    /// request: an app that dies mid-pass must not send an applied write again.
    /// A permanent client error (4xx except 401/408/426/429) moves the operation to
    /// `rejected` straight away — the server will answer the same way every time. A 409 is one
    /// of them (#4297): it says the write was not applied, and its author has to know.
    /// 401, 408, 426, 429, server errors (5xx) and network errors cause retry with
    /// exponential backoff: a later replay can succeed.
    ///
    /// Only while unlocked: a locked app cannot sign, and every request would be refused for that.
    func replay() async {
        bind()
        guard !isReplaying, apiService.canSign, !queue.isEmpty else { return }

        isReplaying = true

        // Iterate a snapshot and write results back by id: `clear()` (logout, wipe) and
        // `remove(id:)` can run while this is suspended on a request, so indices taken
        // before the first `await` are not valid after it (#1920 audit).
        for var op in queue {
            // Cleared or removed while an earlier operation was in flight — never send it.
            guard queue.contains(where: { $0.id == op.id }) else { continue }
            // A never-queued write stored by an earlier build is dropped, never sent: its
            // author was told it failed, and its moment has passed.
            if Self.isNeverQueued(op.path) {
                remove(id: op.id)
                continue
            }

            do {
                let (statusCode, _) = try await executeRequest(op)

                if (200...299).contains(statusCode) {
                    remove(id: op.id)
                } else if APIError.isPermanentRefusal(status: statusCode) {
                    // Refused for good — stop replaying it and tell the author.
                    op.attempts += 1
                    op.lastError = "HTTP \(statusCode)"
                    op.rejectedStatus = statusCode
                    reject(op)
                } else {
                    // Server error / auth / rate limit — retry with backoff
                    op.attempts += 1
                    op.lastError = "HTTP \(statusCode)"
                    storeReplayResult(op)
                    let delay = min(
                        Self.baseRetryDelay * pow(2.0, Double(op.attempts)),
                        Self.maxRetryDelay
                    )
                    try? await Task.sleep(for: .seconds(delay))
                }
            } catch {
                // Network error, or the app locked or changed hands before this one was
                // signed — stop processing, retry when online and unlocked
                op.attempts += 1
                op.lastError = error.localizedDescription
                storeReplayResult(op)
                break
            }
        }

        // The attempt counts; what was applied or refused is saved already.
        saveToDisk()
        isReplaying = false

        if replayAgain {
            replayAgain = false
            await replay()
        }
    }

    /// Move a refused operation from the replay queue to `rejected`, unless it was
    /// cleared or removed while its request was in flight (logout and wipe must not be
    /// undone by a late response).
    private func reject(_ op: QueuedOperation) {
        guard queue.contains(where: { $0.id == op.id }) else { return }
        queue.removeAll { $0.id == op.id }
        rejected.append(op)
        pendingCount = queue.count
        saveToDisk()
    }

    /// Put a rejected operation back at the end of the replay queue, for an author who
    /// expects the refusal to have been fixed (a permission granted, a record restored).
    /// Replays at once if online; a refusal moves it straight back to `rejected`.
    func retryRejected(id: String) {
        guard let index = rejected.firstIndex(where: { $0.id == id }) else { return }
        var op = rejected.remove(at: index)
        op.attempts = 0
        op.lastError = nil
        op.rejectedStatus = nil
        queue.append(op)
        pendingCount = queue.count
        saveToDisk()
        if isReplaying {
            replayAgain = true
        } else {
            Task { await replay() }
        }
    }

    /// Discard a rejected operation the author has seen and does not want to retry.
    func dismissRejected(id: String) {
        rejected.removeAll { $0.id == id }
        saveToDisk()
    }

    /// Record a replayed operation's new attempt state, if it is still queued.
    private func storeReplayResult(_ op: QueuedOperation) {
        guard let index = queue.firstIndex(where: { $0.id == op.id }) else { return }
        queue[index] = op
    }

    // MARK: - Remove / Clear

    /// Remove a single operation from the queue.
    func remove(id: String) {
        queue.removeAll { $0.id == id }
        pendingCount = queue.count
        saveToDisk()
    }

    /// Forget every write, queued or refused, in memory and on disk, a saved queue that will not
    /// open included. Logout and wipe call it, and so does a user discarding an unreadable queue.
    ///
    /// It ends the session: a request still in flight that fails afterwards is not queued, even if
    /// the same identity has signed in again by then (#4296).
    func clear() {
        session += 1
        queue.removeAll()
        rejected.removeAll()
        pendingCount = 0
        isUnreadable = false
        deleteFile()
        // Nothing is saved now, so there is nothing left to read for whoever is signed in.
        owner = apiService.signingIdentity
        isLoaded = true
    }

    /// Current queue snapshot for UI display.
    func getQueue() -> [QueuedOperation] {
        return queue
    }

    // MARK: - Request Execution

    /// Execute a queued operation against the API. Returns (statusCode, responseBody).
    ///
    /// Signed as the identity that queued it, or not sent at all.
    ///
    /// Delegates to `APIService.rawRequest` so the replayed request carries the same
    /// Ed25519 auth token and cert-pinning URLSession as a live request. Using
    /// `URLSession.shared` here would bypass both, causing 401s on every replay.
    private func executeRequest(_ op: QueuedOperation) async throws -> (Int, String) {
        return try await apiService.rawRequest(method: op.method, path: op.path, body: op.body, signedAs: op.identity)
    }

    // MARK: - Classification

    /// Classify an API path + method into a queue operation type.
    nonisolated static func classifyOperation(path: String, method: String) -> QueuedOperationType {
        if path.contains("/notes") && method.uppercased() == "POST" { return .noteCreate }
        if path.contains("/notes/") && method.uppercased() == "PATCH" { return .noteUpdate }
        // Check report-messages before generic messages (more specific pattern first)
        if path.contains("/reports/") && path.contains("/messages") && method.uppercased() == "POST" { return .reportMessage }
        if path.contains("/messages") && method.uppercased() == "POST" { return .messageSend }
        if path.contains("/shifts/my-status") || path.contains("/shifts/clock") { return .shiftToggle }
        if path.contains("/reports") && method.uppercased() == "POST" { return .reportCreate }
        if path.contains("/bans") && method.uppercased() == "POST" { return .banAdd }
        if path.contains("/bans/") && method.uppercased() == "DELETE" { return .banRemove }
        return .genericWrite
    }

    /// Whether an HTTP method is a write operation eligible for queueing.
    nonisolated static func isQueueableMethod(_ method: String) -> Bool {
        let upper = method.uppercased()
        return upper == "POST" || upper == "PUT" || upper == "PATCH" || upper == "DELETE"
    }

    /// Routes no offline queue may ever hold (#4083): identity, sigchain, PUK, device, session,
    /// provisioning, recovery and lockdown writes, and every write of key material: hub keys
    /// (grants, re-wraps), the hub chain (and a hub's creation, which carries its genesis), conversation
    /// thread keys (minted, rekeyed, re-wrapped by a claim), report assignee envelopes, file shares
    /// and MLS messages. Each is a step of a protocol whose next step reads the server's state right after it — a sigchain link is
    /// signed over the head it extends, a PUK envelope is stored before the chain claims its
    /// seed — so a copy replayed later runs out of order with the steps after it. Such a request
    /// fails instead, and the step that sent it is retried from the server's current state.
    ///
    /// This list and the two below are mirrored, entry for entry, from desktop
    /// (`src/client/lib/offline-queue.ts`) and Android `OfflineQueue`;
    /// `tests/offline-queue-identity-paths.test.ts` fails when the three clients drift.
    nonisolated static let neverQueuedIdentityPaths: [String] = [
        "/auth",
        "/webauthn",
        "/invites/redeem",
        "/provision",
        "/users/*/sigchain",
        "/puk",
        "/devices",
        "/admin/devices",
        "/sessions",
        "/recovery-group",
        "/keys",
        "/hubs",
        "/chain",
        "/conversations/*/thread-keys",
        "/conversations/*/claim",
        "/reports/*/assignee-envelopes",
        "/files/*/share",
        "/mls",
        "/account/lockdown",
    ]

    /// Real-time actions, which mean something only at the moment they are made (#4297):
    /// everything on a live call (answer, hang up, ban, report spam), clocking in and out, and the
    /// heartbeat that says "still here, now". Replayed after a reconnect, a clock-in would ring a
    /// volunteer who has left, and a clock-out would end a shift started since. Setup steps and
    /// file uploads are here too: each is a sequence that resumes from the server's state.
    nonisolated static let neverQueuedRealtimePaths: [String] = [
        "/calls",
        "/telephony",
        "/shifts/clock-in",
        "/shifts/clock-out",
        "/shifts/heartbeat",
        "/setup",
        "/uploads",
        "/files",
    ]

    /// Writes that cannot be taken back (#4247). Each was reported to its author as failed, so they
    /// may have decided against it, or done it again, by the time a copy is replayed: account
    /// erasure, its configuration and wiping a device (`/erasure`); account writes, because deleting
    /// one runs the same erasure and an old edit would give back access taken away since (`/users`,
    /// `/volunteers`); retention, because a late copy would put a shorter window back and the next
    /// purge would delete what the hub was told it keeps (#3507); merging records or contacts, and
    /// emptying a firehose buffer; anything that sends to people outside the hub, who get it whenever
    /// it runs (every blast write, since creating one with a date schedules it, Signal retries,
    /// notifying a record's contacts); roles, team members, invites, pending members and who a
    /// record, report or conversation is assigned to, where an old copy would give back access taken
    /// away since (`/conversations/*$` is the update that reassigns, releases, closes or reopens a
    /// thread; the messages below it stay queueable); and setting up a provider or a hub's channels
    /// (`/provider-setup`, `/onboard`), which buys phone numbers, registers with carriers and Signal,
    /// and creates a sub-account each time it runs.
    nonisolated static let neverQueuedIrreversiblePaths: [String] = [
        "/erasure",
        "/users",
        "/volunteers",
        "/retention",
        "/records/merge",
        "/directory/merge",
        "/firehose/*/buffer",
        "/blasts",
        "/messaging/signal/queue/retry",
        "/records/*/notify-contacts",
        "/settings/roles",
        "/teams/*/members",
        "/invites",
        "/pending-members",
        "/records/*/assign",
        "/records/*/unassign",
        "/reports/*/assign",
        "/conversations/*$",
        "/provider-setup",
        "/onboard",
    ]

    /// Whether `path`'s route starts with one of `patterns`. Each entry is matched segment by
    /// segment against the start of the route, with the query, `/api` and a `/hubs/<id>` scope in
    /// front of a route below it removed; `*` matches any one segment, and a trailing `$` holds
    /// back the route itself but nothing below it. So `/hubs` holds back the hub writes
    /// themselves, and `/chain` is a hub's chain.
    private nonisolated static func matchesAny(_ path: String, _ patterns: [String]) -> Bool {
        var route = path.components(separatedBy: "?").first ?? path
        let api = "/api"
        if route == api || route.hasPrefix(api + "/") { route = String(route.dropFirst(api.count)) }
        var segments = route.split(separator: "/").map(String.init)
        if segments.count >= 3, segments[0] == "hubs" { segments.removeFirst(2) }
        return patterns.contains { pattern in
            let exact = pattern.hasSuffix("$")
            let want = (exact ? String(pattern.dropLast()) : pattern).split(separator: "/").map(String.init)
            guard exact ? want.count == segments.count : want.count <= segments.count else { return false }
            return zip(want, segments).allSatisfy { part, segment in part == "*" || part == segment }
        }
    }

    /// Whether `path` is an identity-class route (`neverQueuedIdentityPaths`).
    nonisolated static func isIdentityPath(_ path: String) -> Bool {
        matchesAny(path, neverQueuedIdentityPaths)
    }

    /// Whether `path` is on one of the three never-queue lists: a write to it fails at once.
    nonisolated static func isNeverQueued(_ path: String) -> Bool {
        isIdentityPath(path)
            || matchesAny(path, neverQueuedRealtimePaths)
            || matchesAny(path, neverQueuedIrreversiblePaths)
    }

    /// Whether a write to `path` with `method` may be held for replay.
    nonisolated static func isQueueable(path: String, method: String) -> Bool {
        isQueueableMethod(method) && !isNeverQueued(path)
    }

    // MARK: - Persistence

    /// What the file holds once opened.
    private struct SavedQueue: Codable {
        var queue: [QueuedOperation]
        var rejected: [QueuedOperation]
    }

    /// The file itself: whose queue it is, so another identity's is told apart from this one's
    /// own that will not open, and the sealed `SavedQueue`.
    private struct SealedFile: Codable {
        let identity: String
        let sealed: Data
    }

    private static var appDirectory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("llamenos", isDirectory: true)
    }

    /// The queue's own directory, left out of backups as a whole: an atomic write replaces the
    /// file, and would drop an exclusion set on the file itself. Internal for tests.
    static var directory: URL { appDirectory.appendingPathComponent("offline-queue", isDirectory: true) }
    /// Internal for tests.
    static var fileURL: URL { directory.appendingPathComponent("queue.sealed", isDirectory: false) }

    /// Point the queue at the identity signed in now, and read its saved queue once the app is
    /// unlocked. What another identity queued is dropped, in memory and on disk, never shown or
    /// replayed (#4296). Does nothing while no identity is known.
    private func bind() {
        guard let identity = apiService.signingIdentity else { return }
        if owner != identity {
            owner = identity
            isLoaded = false
            isUnreadable = false
            hasUnsavedChanges = false
            queue.removeAll()
            rejected.removeAll()
            pendingCount = 0
        }
        guard apiService.canSign, !isUnreadable else { return }
        if !isLoaded {
            load(for: identity)
        } else if hasUnsavedChanges {
            saveToDisk()
        }
    }

    /// Read `identity`'s saved queue ahead of anything queued since, while locked.
    private func load(for identity: String) {
        let data: Data
        do {
            data = try Data(contentsOf: Self.fileURL)
        } catch CocoaError.fileReadNoSuchFile {
            isLoaded = true
            if !queue.isEmpty { saveToDisk() }
            return
        } catch {
            // Not readable just now, which says nothing about what it holds: the next use tries again.
            Self.logger.error("The saved offline queue could not be read: \(error.localizedDescription, privacy: .public)")
            return
        }
        let file = try? JSONDecoder().decode(SealedFile.self, from: data)
        if let file, file.identity != identity {
            deleteFile()
            isLoaded = true
            if !queue.isEmpty { saveToDisk() }
            return
        }
        guard let file,
              let opened = try? apiService.openOfflineQueue(file.sealed),
              let saved = try? JSONDecoder().decode(SavedQueue.self, from: opened) else {
            // A lock landing between the check and the open is not a damaged file.
            guard apiService.canSign else { return }
            Self.logger.error("The saved offline queue does not open")
            isUnreadable = true
            return
        }
        isLoaded = true
        let queuedWhileLocked = !queue.isEmpty
        queue = saved.queue + queue
        rejected = saved.rejected + rejected
        pendingCount = queue.count
        if queuedWhileLocked { saveToDisk() }
    }

    /// Save the queue, sealed. While the app is locked, or the saved queue has not been read, the
    /// change stays in memory and is saved by the next change or unlock. Another identity may have
    /// signed in during a replay: its key must not seal what this one queued.
    private func saveToDisk() {
        guard let owner, isLoaded, !isUnreadable else { return }
        if queue.isEmpty && rejected.isEmpty {
            deleteFile()
            return
        }
        guard apiService.canSign, apiService.signingIdentity == owner else {
            hasUnsavedChanges = true
            return
        }
        do {
            let plaintext = try JSONEncoder().encode(SavedQueue(queue: queue, rejected: rejected))
            let file = SealedFile(identity: owner, sealed: try apiService.sealOfflineQueue(plaintext))
            var directory = Self.directory
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var excluded = URLResourceValues()
            excluded.isExcludedFromBackup = true
            try directory.setResourceValues(excluded)
            try JSONEncoder().encode(file).write(to: Self.fileURL, options: [.atomic, .completeFileProtection])
            hasUnsavedChanges = false
        } catch {
            hasUnsavedChanges = true
            Self.logger.error("The offline queue could not be saved: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func deleteFile() {
        hasUnsavedChanges = false
        try? FileManager.default.removeItem(at: Self.fileURL)
    }
}

// MARK: - NetworkMonitorService (NWPathMonitor wrapper)

import Network

/// Lightweight NWPathMonitor wrapper for observing connectivity changes.
/// Used internally by OfflineQueue; not a general-purpose network monitor.
private final class NetworkMonitorService: @unchecked Sendable {
    private let monitor = NWPathMonitor()
    private let monitorQueue = DispatchQueue(label: "org.llamenos.network-monitor")

    /// Current connectivity state (true = reachable).
    private(set) var isConnected: Bool = true

    /// AsyncStream that yields `true` when the path becomes reachable and
    /// `false` when it becomes unreachable. Consumers drive replay on reconnect
    /// without any polling.
    private let _continuation: AsyncStream<Bool>.Continuation
    let changes: AsyncStream<Bool>

    init() {
        (changes, _continuation) = AsyncStream<Bool>.makeStream()
    }

    func start() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let connected = path.status == .satisfied
            self.isConnected = connected
            self._continuation.yield(connected)
        }
        monitor.start(queue: monitorQueue)
    }

    func stop() {
        _continuation.finish()
        monitor.cancel()
    }
}
