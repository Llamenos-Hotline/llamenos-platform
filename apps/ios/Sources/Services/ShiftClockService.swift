import Foundation

// MARK: - ShiftClockService

/// The volunteer's shift state per hub, as the server holds it, plus clock-in / clock-out, and
/// this device's SIP registration for every hub clocked in to.
///
/// Nothing here is a local notion of "on shift". Every hub's state is the server's
/// `GET /api/hubs/{hubId}/shifts/my-status` (`MyStatusResponse`: scheduled-now `onShift`,
/// `clockedIn`, `clockedInAt`), and `ShiftReadiness` combines that with the break flag the
/// same way the ring set does. The previous in-memory `hubId → Date` dictionary was set on
/// a successful clock-in and never loaded, so a relaunch showed "Off Shift" for a volunteer
/// the server was still ringing, while the dashboard — reading the scheduled-only `onShift`
/// — showed "On Shift" for one it was not (#2204, iOS counterpart of #2108).
///
/// The backend keys clock state by (pubkey, hubId) and reads the hub from the
/// `/api/hubs/{hubId}/shifts/...` path. Every call here names its hub explicitly and
/// never goes through `APIService.hp(_:)`: `hp` falls back to the unscoped path when no
/// hub is active, and on the unscoped path the backend resolves the hub to `""` —
/// recording a clock-in that no hub's `/shifts/active` roster can see (#1241, the same
/// defect Android's `ShiftClockRepository` fixed in #1216).
///
/// State is held per member hub — rings come from all of them — so switching the active
/// hub (browsing context) never loses or alters the state of any other hub.
///
/// ## Keeping a clock-in alive (#2885)
///
/// The server stops ringing a clock-in whose heartbeat stopped, and a heartbeat does not revive
/// it (`docs/protocol/PROTOCOL.md`, "Clock-in, heartbeat and who rings"). ``holdClockIns()``
/// beats every hub this user is clocked into, active or not, while the app is unlocked and the
/// process is running.
///
/// A suspended app is **allowed to let the clock-in lapse**: a phone nobody is holding must not
/// be rung, nor keep the hub's fallback group from being tried. No background task, silent push
/// or audio session exists to prevent suspension. The next return to the foreground reads the
/// server's state back, so the screen says the shift ended instead of claiming it is live.
///
/// ## Being reachable while clocked in
///
/// A clock-in that is beaten counts as available, which also keeps the fallback group from being
/// tried. So every hub beaten is also registered for in-app calls, however the clock-in was
/// learnt of: the Clock In button, or a relaunch that found it on the server.
/// ``holdClockIns()`` tries again at each interval, and ``unreachableHubIds`` names the hubs it
/// could not register, for the screens to say so.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class ShiftClockService {
    /// `ACTIVE_SHIFT_HEARTBEAT_INTERVAL_MS` in `packages/shared/active-shift-liveness.ts`.
    static let heartbeatInterval: Duration = .milliseconds(30_000)

    private let apiService: APIService
    private let linphoneService: any LinphoneServiceProtocol
    private let interval: Duration

    /// hubId → the server's answer for this user in that hub. A hub whose request failed
    /// has no entry: unknown is shown as unknown, never as the last answer.
    private(set) var statuses: [String: MyStatusResponse] = [:]

    /// Whether the server has this user on break (`GET /api/auth/me` → `onBreak`), or nil when
    /// it has not answered. Global, not per hub: a break excludes the user from ringing everywhere.
    private(set) var onBreak: Bool?

    /// The hubs heartbeats are sent to. A hub whose status request failed stays in it: an
    /// unanswered question is not a clock-out.
    private(set) var clockedInHubIds: Set<String> = []

    /// The clocked-in hubs whose calls cannot ring this device although the volunteer takes
    /// calls in the app: no SIP account could be set up. Tried again at every interval.
    private(set) var unreachableHubIds: Set<String> = []

    /// How the volunteer takes calls, as last answered. Nil until it has been.
    private var callPreference: SharedCallPreference?

    /// Hubs that refused a heartbeat. Shown as clocked out and not beaten again until the server
    /// reports no clock-in there, or the user clocks in again.
    private var refusedHubIds: Set<String> = []

    /// Bumped by every clock-in/out and break change, so an answer to an older question
    /// cannot undo it.
    private var revisions: [String: Int] = [:]
    private var breakRevision = 0

    /// Bumped by `reset()`.
    private var generation = 0

    init(
        apiService: APIService,
        linphoneService: any LinphoneServiceProtocol,
        heartbeatInterval: Duration = ShiftClockService.heartbeatInterval
    ) {
        self.apiService = apiService
        self.linphoneService = linphoneService
        self.interval = heartbeatInterval
    }

    // MARK: - Reading state

    /// The readiness the server implies for `hubId`, or nil when it has not answered.
    func readiness(for hubId: String) -> ShiftReadiness? {
        statuses[hubId].map { ShiftReadiness(status: $0, onBreak: onBreak == true) }
    }

    /// The most informative readiness across `hubIds`, or nil when no hub has answered.
    func readiness(across hubIds: [String]) -> ShiftReadiness? {
        ShiftReadiness.best(of: hubIds.compactMap(readiness(for:)))
    }

    /// Whether the server holds an active-shift row for this user in `hubId`. This — not
    /// readiness — decides whether the screen offers Clock In or Clock Out.
    func isClockedIn(to hubId: String) -> Bool {
        statuses[hubId]?.clockedIn ?? false
    }

    /// When the server says this user clocked in to `hubId`.
    func clockedInAt(for hubId: String) -> Date? {
        statuses[hubId]?.clockedInAt.flatMap(DateFormatting.parseISO)
    }

    /// The earliest clock-in among the hubs in `hubIds` that are ringing this user.
    func readySince(across hubIds: [String]) -> Date? {
        hubIds
            .filter { readiness(for: $0)?.isRingTarget == true }
            .compactMap(clockedInAt(for:))
            .min()
    }

    // MARK: - Loading

    /// Ask the server for the state of every hub in `hubIds` (and the break flag).
    ///
    /// A hub that does not answer loses its entry, so the screen shows "unknown" rather
    /// than a stale answer the server may no longer hold. Returns the first failure, for
    /// callers that surface one; the others are not lost to the user, only to the return.
    @discardableResult
    func refresh(hubIds: [String]) async -> Error? {
        let asked = revisions
        let askedGeneration = generation
        let askedBreak = breakRevision
        async let me: AuthMeResponse? = fetchMe()
        let answers = await withTaskGroup(of: (hubId: String, result: Result<MyStatusResponse, Error>).self) { group in
            for hubId in hubIds {
                group.addTask { [apiService] in
                    (hubId, await Self.fetchStatus(apiService: apiService, hubId: hubId))
                }
            }
            var collected: [(hubId: String, result: Result<MyStatusResponse, Error>)] = []
            for await answer in group { collected.append(answer) }
            return collected
        }
        let breakAnswer = await me?.onBreak
        // A cancelled request is not the server failing to answer, and an answer that arrived
        // before a `reset()` is about an identity that is gone.
        guard !Task.isCancelled, generation == askedGeneration else { return CancellationError() }
        if let breakAnswer, breakRevision == askedBreak { onBreak = breakAnswer }

        var firstFailure: Error?
        for answer in answers where revisions[answer.hubId] == asked[answer.hubId] {
            switch answer.result {
            case .success(let status):
                if status.clockedIn, refusedHubIds.contains(answer.hubId) {
                    // The server still holds the row, but takes no heartbeat for it.
                    statuses[answer.hubId] = status.clockedOut
                } else {
                    statuses[answer.hubId] = status
                    if status.clockedIn {
                        clockedInHubIds.insert(answer.hubId)
                    } else {
                        refusedHubIds.remove(answer.hubId)
                        endClockIn(answer.hubId)
                    }
                }
            case .failure(let error):
                statuses[answer.hubId] = nil
                firstFailure = firstFailure ?? error
                if case APIError.requestFailed(let code, _) = error, code == 403 || code == 404 {
                    endClockIn(answer.hubId)
                }
            }
        }
        return firstFailure
    }

    /// Forget everything — on logout or wipe, so the next user never sees this one's state.
    func reset() {
        generation += 1
        statuses = [:]
        onBreak = nil
        clockedInHubIds = []
        refusedHubIds = []
        unreachableHubIds = []
        callPreference = nil
    }

    // MARK: - Heartbeat

    /// Beat every clock-in until the calling task is cancelled: read the member hubs' state,
    /// beat at once (so a relaunch mid-shift re-asserts its clock-in), then once per interval.
    /// Each round also registers the clocked-in hubs that have no SIP account.
    ///
    /// Reads the member hubs directly rather than through `HubMembershipService`, which also
    /// chooses the active hub — nothing running on a timer may do that.
    func holdClockIns() async {
        var synced = false
        while !Task.isCancelled {
            if !synced { synced = await syncMemberHubs() }
            await sendHeartbeats()
            await registerForCalls()
            try? await Task.sleep(for: interval)
        }
    }

    /// One heartbeat to every hub in ``clockedInHubIds``. A 404 (not clocked in, or already
    /// stale) and a 403 are final; anything else is tried again at the next interval. Sent
    /// through `rawRequest`, which never queues: a heartbeat replayed later would assert a
    /// moment that has passed.
    func sendHeartbeats() async {
        let sent = revisions
        let refused = await withTaskGroup(of: String?.self) { group in
            for hubId in clockedInHubIds {
                group.addTask { [apiService] in
                    let answer = try? await apiService.rawRequest(
                        method: "POST",
                        path: APIService.hubPath(hubId, "/api/shifts/heartbeat"),
                        body: nil
                    )
                    return answer?.0 == 403 || answer?.0 == 404 ? hubId : nil
                }
            }
            var collected: [String] = []
            for await hubId in group.compactMap({ $0 }) { collected.append(hubId) }
            return collected
        }
        let lost = refused.filter { revisions[$0] == sent[$0] }
        guard !lost.isEmpty else { return }
        for hubId in lost {
            refusedHubIds.insert(hubId)
            // At once, not when the read below answers: it may fail, or never be applied. An
            // answer to an older read must not bring the clock-in back either.
            revisions[hubId, default: 0] += 1
            statuses[hubId] = statuses[hubId]?.clockedOut
            endClockIn(hubId)
        }
        await refresh(hubIds: lost)
    }

    /// Read every member hub's clock state. False when any of it went unanswered, to be asked again.
    private func syncMemberHubs() async -> Bool {
        guard let response: HubsListResponse = try? await apiService.request(method: "GET", path: "/api/hubs") else {
            return false
        }
        let hubIds = response.hubs.map(\.id)
        for hubId in clockedInHubIds.subtracting(hubIds) {
            statuses[hubId] = nil
            endClockIn(hubId)
        }
        return await refresh(hubIds: hubIds) == nil
    }

    /// The clock-in to `hubId` is over, however it ended: stop beating it and taking its calls.
    private func endClockIn(_ hubId: String) {
        guard clockedInHubIds.remove(hubId) != nil else { return }
        unreachableHubIds.remove(hubId)
        linphoneService.unregisterHubAccount(hubId: hubId)
    }

    // MARK: - In-app calls

    /// Register every clocked-in hub that has no SIP account. Asks nothing when there is none.
    ///
    /// Never throws: the clock-in stands either way. A volunteer who takes calls by phone only
    /// needs no account; for anyone else a failure leaves the hub in ``unreachableHubIds``.
    private func registerForCalls() async {
        guard !unregisteredHubIds.isEmpty else { return }
        // A credential or a failure that arrives after the identity was removed is not the next
        // one's: the Core already runs for it, and would ring this device for both (#4295).
        let identity = linphoneService.identitySession
        let preference = await fetchMe()?.callPreference
        guard identity == linphoneService.identitySession, !Task.isCancelled else { return }
        callPreference = preference ?? callPreference
        if callPreference == .phone {
            unreachableHubIds = []
            return
        }
        do {
            let credential = try await apiService.getSipToken()
            guard identity == linphoneService.identitySession else { return }
            // Read again: a hub may have been clocked out of meanwhile.
            for hubId in unregisteredHubIds {
                try linphoneService.registerHubAccount(hubId: hubId, sipParams: credential)
            }
        } catch {
            guard identity == linphoneService.identitySession, !Task.isCancelled else { return }
        }
        unreachableHubIds = unregisteredHubIds
    }

    private var unregisteredHubIds: Set<String> {
        clockedInHubIds.filter { !linphoneService.isRegistered(hubId: $0) }
    }

    // MARK: - Break

    /// Start or end a break, then read back what the server holds.
    func setOnBreak(_ value: Bool) async throws {
        let _: OkResponse = try await apiService.request(
            method: "PATCH",
            path: "/api/auth/me/availability",
            body: AvailabilityBody(onBreak: value)
        )
        breakRevision += 1
        onBreak = await fetchMe()?.onBreak ?? value
    }

    // MARK: - Clock in / out

    /// Clock in to `hubId`, read back what the server now holds, and register the hub for in-app
    /// calls. Clocking in again is idempotent server-side and keeps the original start.
    func clockIn(hubId: String) async throws {
        let _: OkResponse = try await apiService.request(
            method: "POST",
            path: APIService.hubPath(hubId, "/api/shifts/clock-in")
        )
        revisions[hubId, default: 0] += 1
        refusedHubIds.remove(hubId)
        clockedInHubIds.insert(hubId)
        await refresh(hubIds: [hubId])
        await registerForCalls()
    }

    /// Clock out of `hubId`, then read back what the server now holds. The backend answers
    /// 404 when it holds no active shift for this user in the hub — the requested end state
    /// already holds, so that is success.
    func clockOut(hubId: String) async throws {
        do {
            let _: OkResponse = try await apiService.request(
                method: "POST",
                path: APIService.hubPath(hubId, "/api/shifts/clock-out")
            )
        } catch APIError.requestFailed(let statusCode, _) where statusCode == 404 {
            // Already clocked out server-side — the end state the caller asked for.
        }
        revisions[hubId, default: 0] += 1
        endClockIn(hubId)
        await refresh(hubIds: [hubId])
    }

    // MARK: - Private

    private nonisolated static func fetchStatus(apiService: APIService, hubId: String) async -> Result<MyStatusResponse, Error> {
        do {
            let status: MyStatusResponse = try await apiService.request(
                method: "GET",
                path: APIService.hubPath(hubId, "/api/shifts/my-status")
            )
            return .success(status)
        } catch {
            return .failure(error)
        }
    }

    private func fetchMe() async -> AuthMeResponse? {
        try? await apiService.request(method: "GET", path: "/api/auth/me")
    }
}

private extension MyStatusResponse {
    /// The same answer for a clock-in this device no longer holds.
    var clockedOut: MyStatusResponse {
        MyStatusResponse(
            clockedIn: false, clockedInAt: nil, currentShift: currentShift, nextShift: nextShift, onShift: onShift
        )
    }
}
