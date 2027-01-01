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
    private let hubContext: HubContext
    /// Hub authority chain (#2963): founding a hub, and verifying the chain on switch.
    private let hubChain: HubChainService?
    /// Told the hub list whenever this screen reads or adds to it, so the session follows a
    /// hub gained here (#4299).
    private let onHubsListed: @MainActor ([SharedHub]) -> Void
    private let feedbackGenerator = UINotificationFeedbackGenerator()

    // MARK: - State

    var hubs: [SharedHub] = []
    var isLoading: Bool = false
    var isSaving: Bool = false
    var isSwitching: Bool = false
    var error: Error?
    /// Hub IDs in which this device holds no group epoch yet — "waiting for an
    /// admin to finish setup" (#2961 Model 5, #1105). Not an error state:
    /// browsing these hubs works, only their sealed content cannot be opened
    /// until an admin's device grants this device's epochs. The list surfaces
    /// that inline per row.
    var hubKeysUnavailable: Set<String> = []
    /// Per hub this device is founding, how far its reader groups have got (#4000): the
    /// list shows it on the hub's row until the step ends.
    var foundingGroups: [String: GroupKeysService.FoundingGroupsProgress] = [:]
    var errorMessage: String? { error?.localizedDescription }
    var successMessage: String?
    /// What the hub that was alone kept when a hub was created, so their messages keep
    /// arriving (#3954). Shown once, then cleared. The server says it only to an instance
    /// administrator.
    var keptNotice: String?

    // MARK: - Init

    /// Primary init — uses protocol types so tests can inject mocks.
    init(
        apiService: any HubAPIServiceProtocol,
        hubContext: HubContext,
        hubChain: HubChainService? = nil,
        onHubsListed: @escaping @MainActor ([SharedHub]) -> Void = { _ in }
    ) {
        self.apiService = apiService
        self.hubContext = hubContext
        self.hubChain = hubChain
        self.onHubsListed = onHubsListed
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
            onHubsListed(hubs)

            // Verify every hub's chain, which loads its keyring (#2961). A hub this
            // device holds no epoch in is still listed and still selectable — only
            // its sealed content is unreadable, which the row says for itself.
            await refreshKeyrings(for: hubs)

            // If no active hub is set and there are hubs, select the first one
            if hubContext.activeHubId == nil, let first = hubs.first {
                await switchHub(to: first)
            }
        } catch {
            self.error = error
        }
    }

    // MARK: - Keyrings

    /// Verify each hub's chain — the one entry point, which adopts this device's
    /// grants — and record the hubs in which it holds no epoch. A chain that
    /// could not be checked never fails the load; that hub is recorded as
    /// unavailable, instead of disappearing into an empty `catch`.
    func refreshKeyrings(for hubs: [SharedHub]) async {
        guard let hubChain else { return }
        for hub in hubs {
            let held: Bool
            if case .verified? = try? await hubChain.load(hubId: hub.id) {
                held = !hubChain.groupKeys.heldEpochs(hubId: hub.id).isEmpty
            } else {
                held = false
            }
            if held {
                hubKeysUnavailable.remove(hub.id)
            } else {
                hubKeysUnavailable.insert(hub.id)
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

        // Verify the hub's authority chain in Rust on every switch (#2963). The
        // verdict gates sealing in that hub, and the verification loads its
        // keyring (#2961); a fetch failure keeps the last verdict.
        await refreshKeyrings(for: [hub])
    }

    /// Whether this device holds an epoch in this hub — whether its sealed content opens here.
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
    nonisolated static func deviceTimezone() -> String {
        let identifier = TimeZone.current.identifier
        return TimeZone.knownTimeZoneIdentifiers.contains(identifier) ? identifier : "UTC"
    }

    /// Re-read how far this device's founding of `hubId` has got with its reader groups.
    /// The hub list calls it on every chain-status notification for the hub.
    func refreshFoundingGroups(hubId: String) {
        foundingGroups[hubId] = hubChain?.groupKeys.pendingWork(hubId: hubId)?.foundingGroups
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
        timezone: String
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
            let founded = try await hubChain.foundHub(fields: fields)
            let response = try JSONDecoder().decode(AppHubResponse.self, from: Data(founded.created.utf8))
            hubs.append(response.hub)
            onHubsListed(hubs)
            successMessage = NSLocalizedString("hubs_created_success", comment: "Hub created successfully")
            keptNotice = (try? JSONDecoder().decode(HubWriteAssignments.self, from: Data(founded.created.utf8)))?
                .assignments?.kept.map { kept in
                    L10n.format(
                        "channel_assignments_kept_notice",
                        comment: "The first hub keeps these channels",
                        kept.channels.map(channelName).joined(separator: ", ")
                    )
                }
            feedbackGenerator.notificationOccurred(.success)
            // The sheet closes on this answer: the hub and its policies exist. Its reader
            // groups are created after, in a task of their own that outlives the sheet, and
            // their progress is shown on the hub's row (#4000). If the step stops,
            // `maintain-groups` finishes it.
            let hubId = founded.hubId
            Task { [weak self] in
                await hubChain.createFoundingGroups(hubId: hubId)
                self?.refreshFoundingGroups(hubId: hubId)
            }
            return true
        } catch {
            self.error = error
            feedbackGenerator.notificationOccurred(.error)
            return false
        }
    }
}

// MARK: - HubSlugDraft

/// The name and slug of a hub being created. The slug follows the name until the admin
/// writes their own (#2035).
struct HubSlugDraft: Equatable {
    var name = "" {
        didSet {
            if !slugWritten { slug = Self.slug(for: name) }
        }
    }
    private(set) var slug = ""
    private var slugWritten = false

    /// An edit made in the slug field. The field writing its own value back is not one.
    mutating func writeSlug(_ value: String) {
        guard value != slug else { return }
        slug = value
        slugWritten = true
    }

    /// A URL-safe slug from a hub name.
    static func slug(for name: String) -> String {
        name.lowercased()
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }
}

/// The part of a hub write that says what another hub kept (`hubWriteResponseSchema`). The
/// hub itself is decoded as `AppHubResponse`.
private struct HubWriteAssignments: Decodable {
    struct Moved: Decodable {
        let kept: HubKeptChannels?
    }
    let assignments: Moved?
}
