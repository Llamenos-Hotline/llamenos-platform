import Foundation
import UIKit

// MARK: - HubManagementViewModel

/// View model for hub listing, creation, and switching.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class HubManagementViewModel {
    private let apiService: any HubAPIServiceProtocol
    private let cryptoService: any HubCryptoServiceProtocol
    private let hubContext: HubContext
    /// Hub authority chain (#2963): founding a hub, and verifying the chain on switch.
    private let hubChain: HubChainService?
    private let feedbackGenerator = UINotificationFeedbackGenerator()

    // MARK: - State

    var hubs: [SharedHub] = []
    var isLoading: Bool = false
    var isSaving: Bool = false
    var isSwitching: Bool = false
    var error: Error?
    /// Hub IDs whose key envelope could not be fetched or unwrapped.
    /// Not an error state: browsing these hubs works, only their encrypted
    /// content cannot be decrypted. The list surfaces that inline per row.
    var hubKeysUnavailable: Set<String> = []
    var errorMessage: String? { error?.localizedDescription }
    var successMessage: String?

    // MARK: - Init

    /// Primary init — uses protocol types so tests can inject mocks.
    init(
        apiService: any HubAPIServiceProtocol,
        cryptoService: any HubCryptoServiceProtocol,
        hubContext: HubContext,
        hubChain: HubChainService? = nil
    ) {
        self.apiService = apiService
        self.cryptoService = cryptoService
        self.hubContext = hubContext
        self.hubChain = hubChain
        feedbackGenerator.prepare()
    }

    // MARK: - Data Loading

    /// Fetch all hubs the user belongs to.
    /// Uses the global /api/hubs path (not hub-prefixed — this is a cross-hub listing).
    func loadHubs() async {
        isLoading = true
        defer { isLoading = false }
        error = nil

        do {
            let response: HubsListResponse = try await apiService.request(
                method: "GET", path: "/api/hubs", body: nil
            )
            hubs = response.hubs

            // Eager-load hub keys for all hubs in parallel. A hub whose key cannot
            // be fetched is still listed and still selectable — only its encrypted
            // content is unreadable, which the row says for itself.
            await eagerLoadHubKeys(for: hubs)

            // If no active hub is set and there are hubs, select the first one
            if hubContext.activeHubId == nil, let first = hubs.first {
                await switchHub(to: first)
            }
        } catch {
            self.error = error
        }
    }

    // MARK: - Eager Hub Key Loading

    /// Pre-fetch and cache hub keys for all hubs in the background.
    /// Runs fetches in parallel. A failure never fails the load — it is recorded
    /// in `hubKeysUnavailable` so the list can say which hubs cannot be decrypted,
    /// instead of disappearing into an empty `catch`.
    func eagerLoadHubKeys(for hubs: [SharedHub]) async {
        let results = await withTaskGroup(of: (String, Bool).self) { group -> [(String, Bool)] in
            for hub in hubs where !cryptoService.hasHubKey(hubId: hub.id) {
                group.addTask { [apiService, cryptoService] in
                    do {
                        let envelope = try await apiService.getHubKey(hub.id)
                        try cryptoService.loadHubKey(hubId: hub.id, envelope: envelope)
                        return (hub.id, true)
                    } catch {
                        #if DEBUG
                        print("[HubKeys] No key for hub \(hub.id): \(error.localizedDescription)")
                        #endif
                        return (hub.id, false)
                    }
                }
            }
            var collected: [(String, Bool)] = []
            for await result in group { collected.append(result) }
            return collected
        }

        for (hubId, loaded) in results {
            if loaded {
                hubKeysUnavailable.remove(hubId)
            } else {
                hubKeysUnavailable.insert(hubId)
            }
        }
    }

    // MARK: - Hub Switching

    /// Switch the active hub.
    ///
    /// The active hub is *browsing context*, and nothing more — CLAUDE.md's
    /// multi-hub routing axiom puts it plainly: "The active hub controls browsing
    /// context only." A hub key is a *decryption* credential, so gating the switch
    /// on having one conflates authorisation to browse with the ability to read
    /// encrypted content. Desktop has never conflated them
    /// (`src/client/lib/config.tsx`, `setActiveHub` switches with no hub key), and
    /// no client creates or distributes hub keys at all yet (#1042) — so the gate
    /// made every switch on iOS fail with a 404 and leave the user stuck in
    /// whichever hub became active first (#1262).
    ///
    /// The context therefore switches first and unconditionally. The key fetch
    /// follows and cannot undo it: a missing key is recorded in
    /// `hubKeysUnavailable` and shown inline on the row, not raised as a blocking
    /// alert. Operations that genuinely need the key to decrypt fail with their
    /// own error at the point of use.
    ///
    /// Reached only from the hub list — a row tap, or `loadHubs` picking a first
    /// hub when none is active yet. Background push handling must never switch
    /// the active hub (see `AppDelegate`, which puts `hubId` in the notification's
    /// userInfo for the *tap* handler instead).
    func switchHub(to hub: SharedHub) async {
        guard hubContext.activeHubId != hub.id else { return }
        isSwitching = true
        error = nil
        defer { isSwitching = false }

        hubContext.setActiveHub(hub.id)
        feedbackGenerator.notificationOccurred(.success)

        await eagerLoadHubKeys(for: [hub])
        // Verify the hub's authority chain in Rust on every switch (#2963). The
        // verdict gates sealing in that hub; a fetch failure keeps the last one.
        if let hubChain { _ = try? await hubChain.load(hubId: hub.id) }
    }

    /// Whether this hub's encrypted content can be decrypted on this device.
    func hasKey(_ hub: SharedHub) -> Bool {
        !hubKeysUnavailable.contains(hub.id)
    }

    /// Check if a hub is the currently active one. Compares by UUID, not slug.
    func isActive(_ hub: SharedHub) -> Bool {
        hub.id == hubContext.activeHubId
    }

    // MARK: - Hub Creation

    /// The IANA zone this device is set to — what a new hub's shift schedule is
    /// written in until the admin picks another one in the create form. Falls back
    /// to the server's own default when the device reports a zone the server's
    /// IANA validation would refuse (e.g. a fixed-offset "GMT+5:30").
    static func deviceTimezone() -> String {
        let identifier = TimeZone.current.identifier
        return TimeZone.knownTimeZoneIdentifiers.contains(identifier) ? identifier : "UTC"
    }

    /// Create a new hub.
    ///
    /// `timezone` is the zone the hub's shift schedule is written in. The create form
    /// starts on the device's zone and lets the admin change it.
    func createHub(
        name: String,
        slug: String?,
        description: String?,
        phoneNumber: String?,
        timezone: String = HubManagementViewModel.deviceTimezone()
    ) async -> Bool {
        isSaving = true
        defer { isSaving = false }
        error = nil

        var fields: [String: Any] = [
            "name": name.trimmingCharacters(in: .whitespacesAndNewlines),
            "timezone": timezone,
        ]
        if let description = description?.trimmingCharacters(in: .whitespacesAndNewlines), !description.isEmpty {
            fields["description"] = description
        }
        if let phoneNumber = phoneNumber?.trimmingCharacters(in: .whitespacesAndNewlines), !phoneNumber.isEmpty {
            fields["phoneNumber"] = phoneNumber
        }
        if let slug = slug?.trimmingCharacters(in: .whitespacesAndNewlines), !slug.isEmpty {
            fields["slug"] = slug
        }

        do {
            // This device signs the hub's genesis — its founding link (#2963) —
            // and then commits the founder bundles' permissions.
            // No chain service, no hub: a hub is never created without its genesis.
            guard let hubChain else { throw HubChainService.ChainError.sealingStopped(hubId: "new") }
            let created = try await hubChain.foundHub(fields: fields)
            let response = try JSONDecoder().decode(AppHubResponse.self, from: Data(created.utf8))
            hubs.append(response.hub)
            successMessage = NSLocalizedString("hubs_created_success", comment: "Hub created successfully")
            feedbackGenerator.notificationOccurred(.success)
            return true
        } catch {
            self.error = error
            feedbackGenerator.notificationOccurred(.error)
            return false
        }
    }
}
