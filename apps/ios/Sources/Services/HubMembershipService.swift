import Foundation
import os

// MARK: - HubMembershipService

/// Session-level loader for the user's hub memberships (#1720).
///
/// Until #1720 the ONLY call site that fetched `GET /api/hubs` was
/// `HubManagementViewModel.loadHubs`, reached from Settings → Hubs and nowhere
/// else — not sign-in, not PIN unlock, not session restore. A user who never
/// opened that screen had:
///
///   - no active hub: `ShiftsViewModel.clockIn` refused with "No hub selected"
///     and every hub-scoped read fell back to the unscoped path, which the
///     server resolves to hub "" (the #1241 failure shape); and
///   - no member hubs to load keys for: the keyring follows each member hub's
///     chain verification (#2961), which the admin-job runner runs over this
///     list once it is loaded.
///
/// The relay path did NOT share the defect — `WebSocketService` subscribes from
/// the server-authoritative membership in its `authenticated` reply — but the
/// multi-hub routing axiom's browsing/decryption side had no membership set to
/// work from until a settings screen was visited.
///
/// Active-hub reconciliation mirrors Android's `HubRepository.loadInitialHub`
/// (#1340): keep the persisted choice while it is still a membership; otherwise
/// select the first hub; clear a stale choice when the user belongs to none.
/// This is browsing context only, and every call site is a session-establishment
/// path (unlock, onboarding completion, test-harness registration) — background
/// push handling never goes through here.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class HubMembershipService {
    private let apiService: any HubAPIServiceProtocol
    private let hubContext: HubContext
    private let logger = Logger(subsystem: "org.llamenos.hotline", category: "HubMembership")

    // MARK: - State

    /// Hubs the server listed for this user on the last successful load.
    /// Empty before the first load and after `reset()`.
    private(set) var memberHubs: [SharedHub] = []

    /// Whether at least one load has succeeded since launch or the last reset.
    private(set) var hasLoaded: Bool = false

    /// Hubs this user redeemed an invite into and no admin device has signed them into yet
    /// (#3133), from the last successful `refreshPendingHubs()`.
    private(set) var pendingHubs: [PendingHub] = []

    /// A hub left `pendingHubs` and the membership has not been re-read since.
    @ObservationIgnored private var admissionAwaitsLoad = false

    /// Told every hub list a load applies.
    @ObservationIgnored var onLoad: (@MainActor ([SharedHub]) -> Void)?

    /// The IANA zone of the hub being browsed, from the hub's own record (#2625).
    ///
    /// A shift's `startTime`/`endTime`/`days` are wall-clock values in THIS zone, not the
    /// device's, so every screen that shows or collects one says which zone it means. Nil
    /// until the membership list has loaded or when no hub is active — never a guess from
    /// `TimeZone.current`, which would be wrong exactly when it matters (a volunteer
    /// travelling, or a hub in another city).
    var activeHubTimezone: String? {
        guard let activeId = hubContext.activeHubId else { return nil }
        return memberHubs.first(where: { $0.id == activeId })?.timezone
    }

    /// Counts ended sessions, so a hub list asked for in one is never applied after it.
    @ObservationIgnored private var session = 0

    // MARK: - Init

    init(
        apiService: any HubAPIServiceProtocol,
        hubContext: HubContext
    ) {
        self.apiService = apiService
        self.hubContext = hubContext
    }

    // MARK: - Loading

    /// Fetch the user's hubs from the authenticated API and make the session
    /// hub-aware: reconcile the active hub against current membership, so the
    /// keyring can follow every member hub's chain without visiting
    /// Settings → Hubs first.
    ///
    /// Non-fatal on failure: a network error at unlock leaves the persisted
    /// active hub and the previous membership snapshot untouched, and the next
    /// unlock (or a visit to Settings → Hubs) retries. The failure is recorded on
    /// `HubContext`, so with no active hub a hub-owned screen reports it rather than
    /// settling on an empty list as if the user belonged to no hub (#2478).
    ///
    /// - Returns: true when the hub list was fetched and applied.
    @discardableResult
    func loadMembership() async -> Bool {
        let mine = session
        let hubs: [SharedHub]
        do {
            let response: HubsListResponse = try await apiService.request(
                method: "GET", path: "/api/hubs", body: nil
            )
            hubs = response.hubs
        } catch {
            logger.warning("Hub membership load failed: \(error.localizedDescription, privacy: .public)")
            // A load the session cancelled (logout, or a newer load) failed nothing. With
            // no hub URL there is no hub to ask, which is "no hub", not a failure.
            if !Task.isCancelled && mine == session && !APIError.isNoHub(error) {
                hubContext.recordMembershipLoad(failure: error)
            }
            return false
        }

        // A session that has since ended never gets this answer: a logout cancels the load
        // `AppState` started, and `reset()` outdates one a screen asked for.
        guard !Task.isCancelled, mine == session else { return false }

        memberHubs = hubs
        hasLoaded = true
        admissionAwaitsLoad = false
        hubContext.recordMembershipLoad(failure: nil)
        reconcileActiveHub(hubs: hubs)
        onLoad?(hubs)
        return true
    }

    /// Ask which hubs still wait for an admin's device. A failed request changes nothing.
    ///
    /// - Returns: true while a hub that was waiting no longer is — confirmed (or turned
    ///   away) — and the membership has not been re-read since, so the caller reloads it.
    func refreshPendingHubs() async -> Bool {
        let mine = session
        let response: MyPendingHubsResponse
        do {
            response = try await apiService.request(method: "GET", path: "/api/hubs/pending", body: nil)
        } catch {
            logger.warning("Pending hub check failed: \(error.localizedDescription, privacy: .public)")
            return admissionAwaitsLoad
        }
        guard !Task.isCancelled, mine == session else { return false }
        let waiting = Set(response.pending.map(\.hubID))
        if pendingHubs.contains(where: { !waiting.contains($0.hubID) }) { admissionAwaitsLoad = true }
        pendingHubs = response.pending
        return admissionAwaitsLoad
    }

    /// Forget the membership snapshot. Called on logout so a stale list never
    /// leaks into the next session.
    func reset() {
        session += 1
        memberHubs = []
        hasLoaded = false
        pendingHubs = []
        admissionAwaitsLoad = false
        hubContext.recordMembershipLoad(failure: nil)
    }

    // MARK: - Active Hub Reconciliation

    /// Keep the persisted active hub while it is still a membership; otherwise
    /// take the first hub; clear the choice when the user belongs to none.
    private func reconcileActiveHub(hubs: [SharedHub]) {
        if let current = hubContext.activeHubId, hubs.contains(where: { $0.id == current }) {
            return
        }
        if let first = hubs.first {
            hubContext.setActiveHub(first.id)
        } else {
            hubContext.clearActiveHub()
        }
    }
}
