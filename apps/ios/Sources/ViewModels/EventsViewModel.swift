import Foundation
import UIKit

// MARK: - EventsViewModel

/// View model for the Events screen. Loads events (CMS records with category='event'),
/// handles pagination, search, and detail selection.
///
/// Main-actor isolated for the same reason as `CaseManagementViewModel` (#1918):
/// SwiftUI reads every property here on the main thread, and without the isolation
/// each `async` method ran on the global executor and wrote `@Observable` state from a
/// GCD worker. Thread Sanitizer reports `loadInitial()` writing `loadState` on a worker
/// while the main thread reads it; `decryptEventDetails` filling `decryptedDetails`
/// while `EventListView` reads it through `decryptedTitle(for:)` is the same
/// dictionary pattern that crashed the Cases screen. Network calls still suspend off
/// the main thread inside `APIService`; only the state changes are pinned here.
@MainActor
@Observable
final class EventsViewModel {
    private let apiService: APIService
    private let cryptoService: CryptoService

    // MARK: - State

    var events: [EventListResponseEvent] = []
    var totalEvents: Int = 0
    var currentPage: Int = 1
    let pageSize: Int = 50

    var selectedEvent: EventListResponseEvent?
    var selectedEntityType: EntityType?

    /// Entity types with category='event' only.
    var eventEntityTypes: [EntityType] = []

    /// All entity types (for reference).
    var allEntityTypes: [EntityType] = []

    /// Where the screen is in establishing what it can show. Starts `.loading`, and
    /// `loadInitial()` always settles it on one of the other three — a failed request
    /// is `.failed`, never mistaken for "case management is off".
    var loadState: EventListLoadState = .loading

    /// Why the last events fetch failed, while there are no events to show instead.
    /// Cleared by the next successful fetch.
    var eventsLoadError: String?

    /// The hub `loadInitial()` established the screen for: its entity types are that hub's.
    private var loadedHubId: String?

    /// Decrypted event details keyed by event ID.
    var decryptedDetails: [String: DecryptedEventDetails] = [:]

    // Loading states
    var isLoading: Bool = false
    var isLoadingDetail: Bool = false
    var isSaving: Bool = false

    // Linked data for detail view
    var linkedCases: [CaseEventListResponseLink] = []
    var linkedReports: [ReportEventListResponseLink] = []
    var subEvents: [EventListResponseEvent] = []
    var isLoadingLinks: Bool = false

    var errorMessage: String?
    var searchQuery: String = ""

    // MARK: - Computed

    /// Whether New Event can be offered: case management is on for the hub and it has
    /// at least one event entity type to create an event of.
    var canCreateEvent: Bool {
        loadState == .ready && !eventEntityTypes.isEmpty
    }

    var hasMorePages: Bool {
        totalEvents > currentPage * pageSize
    }

    var totalPages: Int {
        max(1, Int(ceil(Double(totalEvents) / Double(pageSize))))
    }

    func entityType(for id: String) -> EntityType? {
        allEntityTypes.first { $0.id == id }
    }

    /// The event's status, read from its sealed details: the server holds none (#2779).
    func statusDef(for event: EventListResponseEvent) -> SharedStatus? {
        guard let status = decryptedDetails[event.id]?.status else { return nil }
        return entityType(for: event.entityTypeID)?.statuses.first { $0.value == status }
    }

    func decryptedTitle(for eventId: String) -> String? {
        decryptedDetails[eventId]?.title
    }

    /// The event's location, read from the sealed details. The server never receives it
    /// in the clear (#1683): `locationApproximate` is a cleartext column, and a location
    /// is implicating data.
    func decryptedLocation(for eventId: String) -> String? {
        decryptedDetails[eventId]?.location
    }

    // MARK: - Init

    init(apiService: APIService, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    // MARK: - Initial Load

    /// Establish what the screen can show: whether case management is on for the hub,
    /// and its entity types. Settles `loadState` on `.ready`, `.disabled` or `.failed`,
    /// then loads the first page of events when ready.
    ///
    /// The two requests are independent — the entity-types route is not gated on case
    /// management being on — so they run concurrently.
    func loadInitial() async {
        loadState = .loading
        loadedHubId = activeHubId
        currentPage = 1
        allEntityTypes = []
        eventEntityTypes = []
        // Rows already held may be another hub's, or a hub's that has since been lost (#2478).
        events = []
        totalEvents = 0
        eventsLoadError = nil

        // Each request resolves its hub path as its own argument, so with no hub active
        // neither sends anything (#4183): `activeHubPath` throws before `request` is
        // called, and `fetchEntityTypes()` throws the same way. The unscoped entity-types
        // route, which answers every hub's types, is never asked.
        async let enabledRequest: CaseManagementEnabledResponse = apiService.request(
            method: "GET", path: try apiService.activeHubPath("/api/settings/cms/case-management")
        )
        async let typesRequest: EntityTypeListResponse = apiService.fetchEntityTypes()

        let enabled: Bool
        do {
            enabled = try await enabledRequest.enabled
        } catch {
            // A superseded load must not overwrite the state its replacement is
            // establishing.
            guard !Task.isCancelled else { return }
            // No hub is a failure here too: settling `.ready` would draw "No Events",
            // which says something about a hub nobody asked (#4183).
            loadState = .failed(error.localizedDescription)
            return
        }
        guard !Task.isCancelled else { return }
        guard enabled else {
            // Entity types are irrelevant to a hub without case management; the
            // pending request is cancelled when this scope exits.
            loadState = .disabled
            return
        }

        do {
            let response = try await typesRequest
            guard !Task.isCancelled else { return }
            allEntityTypes = response.entityTypes.filter { !$0.isArchived }
            eventEntityTypes = allEntityTypes.filter { $0.category == .event }
        } catch {
            guard !Task.isCancelled else { return }
            loadState = .failed(error.localizedDescription)
            return
        }

        loadState = .ready
        await loadEvents()
    }

    /// Entry point for the screen's `.task`, which re-runs every time the screen
    /// reappears — e.g. coming back from an event's detail. A screen that is already
    /// ready refreshes its current page in place rather than dropping back to the
    /// loading state and losing the list it is showing.
    func loadOnAppear() async {
        if isReadyForActiveHub {
            await loadEvents()
        } else {
            await loadInitial()
        }
    }

    private var activeHubId: String? {
        try? apiService.activeHubIdOrThrow()
    }

    /// Ready, for the hub that is still the one browsed. After a switch the entity types
    /// are another hub's; after a loss, fetching in place would find nothing to ask and
    /// draw "No Events". Both establish the screen again.
    private var isReadyForActiveHub: Bool {
        loadState == .ready && loadedHubId != nil && loadedHubId == activeHubId
    }

    // MARK: - Load Events

    /// Fetch events with current pagination.
    func loadEvents() async {
        guard !eventEntityTypes.isEmpty else {
            isLoading = false
            return
        }

        isLoading = true
        defer { isLoading = false }
        let hubId = activeHubId

        do {
            let response: EventListResponse = try await apiService.request(
                method: "GET",
                path: try apiService.activeHubPath("/api/events") + "?page=\(currentPage)&limit=\(pageSize)"
            )
            // A hub switched away from while this was in flight must not fill the list.
            guard hubId == activeHubId else { return }
            events = response.events
            totalEvents = Int(response.total)
            eventsLoadError = nil

            // Decrypt details for display
            await decryptEventDetails(response.events)
        } catch {
            guard !Task.isCancelled else { return }
            // No hub to browse is an empty list, not a failure to load one (#2405, #2461).
            if APIError.isNoHub(error) {
                events = []
                totalEvents = 0
                eventsLoadError = nil
                return
            }
            errorMessage = error.localizedDescription
            eventsLoadError = error.localizedDescription
        }
    }

    // MARK: - Refresh

    /// Refresh the event list. A screen that never became ready retries its readiness
    /// load rather than fetching events it has no entity types for.
    func refresh() async {
        guard isReadyForActiveHub else {
            await loadInitial()
            return
        }
        currentPage = 1
        await loadEvents()
    }

    // MARK: - Selection

    func selectEvent(_ event: EventListResponseEvent) async {
        selectedEvent = event
        selectedEntityType = entityType(for: event.entityTypeID)
        await loadLinkedData(for: event)
    }

    func clearSelection() {
        selectedEvent = nil
        selectedEntityType = nil
        linkedCases = []
        linkedReports = []
        subEvents = []
    }

    // MARK: - Linked Data

    private func loadLinkedData(for event: EventListResponseEvent) async {
        isLoadingLinks = true
        defer { isLoadingLinks = false }

        // Load linked records (cases)
        do {
            let response: CaseEventListResponse = try await apiService.request(
                method: "GET", path: try apiService.activeHubPath("/api/events/\(event.id)/records")
            )
            linkedCases = response.links
        } catch {
            linkedCases = []
        }

        // Load linked reports
        do {
            let response: ReportEventListResponse = try await apiService.request(
                method: "GET", path: try apiService.activeHubPath("/api/events/\(event.id)/reports")
            )
            linkedReports = response.links
        } catch {
            linkedReports = []
        }

        // Load sub-events
        do {
            let response: EventListResponse = try await apiService.request(
                method: "GET",
                path: try apiService.activeHubPath("/api/events/\(event.id)/subevents")
            )
            subEvents = response.events
        } catch {
            subEvents = []
        }
    }

    // MARK: - Decryption

    /// Decrypt event details for display (title, description).
    private func decryptEventDetails(_ events: [EventListResponseEvent]) async {
        guard cryptoService.isUnlocked, let ourPubkey = cryptoService.pubkey else { return }

        for event in events {
            if decryptedDetails[event.id] != nil { continue }

            let encrypted = event.encryptedDetails
            let envelopes = event.detailEnvelopes
            guard !envelopes.isEmpty else { continue }

            // Rust picks this device's envelope; none of ours means not a reader.
            guard envelopes.contains(where: { $0.pubkey == ourPubkey }) else { continue }

            do {
                // The generated list item carries `SharedAdminEnvelope`s; the message
                // reader takes the same three fields as `RecipientEnvelope`s.
                let plaintext = try cryptoService.decryptMessage(
                    encryptedContent: encrypted,
                    readerEnvelopes: envelopes.map { RecipientEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey) }
                )
                if let data = plaintext.data(using: .utf8),
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    let details = DecryptedEventDetails(
                        title: json["title"] as? String ?? json["name"] as? String,
                        description: json["description"] as? String,
                        location: json["location"] as? String,
                        status: json["status"] as? String
                    )
                    decryptedDetails[event.id] = details
                }
            } catch {
                // Decryption failed — skip
            }
        }
    }

    // MARK: - Create Event

    /// Create a new event. Returns true on success.
    ///
    /// - Parameter adminPubkeys: X25519 admin decryption pubkeys that must also
    ///   be able to read the event details. The event route stores
    ///   `detailEnvelopes` verbatim (`CasesService.createEvent`) and never adds
    ///   readers of its own, so every reader has to be wrapped for here or
    ///   admin accountability access is lost — see
    ///   `docs/security/CRYPTO_ARCHITECTURE.md`.
    func createEvent(
        entityTypeId: String,
        title: String,
        description: String?,
        startDate: Date,
        endDate: Date?,
        location: String?,
        adminPubkeys: [String]
    ) async -> Bool {
        isSaving = true
        defer { isSaving = false }
        errorMessage = nil

        guard let entityType = entityType(for: entityTypeId) else {
            errorMessage = NSLocalizedString("events_load_error", comment: "Failed to load events")
            return false
        }

        // Build plaintext details JSON. The status is sealed here and nowhere else: the
        // server never receives it (#2779).
        var detailsDict: [String: Any] = ["title": title, "status": entityType.defaultStatus]
        if let desc = description, !desc.isEmpty {
            detailsDict["description"] = desc
        }
        if let loc = location, !loc.isEmpty {
            detailsDict["location"] = loc
        }

        guard let detailsData = try? JSONSerialization.data(withJSONObject: detailsDict),
              let detailsString = String(data: detailsData, encoding: .utf8) else {
            errorMessage = NSLocalizedString("events_encode_error", comment: "Failed to encode event details")
            return false
        }

        // Encrypt the details for the author and every admin reader.
        let encryptedContent: String
        let envelopes: [SharedAdminEnvelope]
        do {
            let result = try cryptoService.encryptMessage(
                plaintext: detailsString,
                readerPubkeys: adminPubkeys
            )
            encryptedContent = result.encryptedContent
            envelopes = result.envelopes.map { env in
                SharedAdminEnvelope(
                    ct: env.ct,
                    enc: env.enc,
                    pubkey: env.pubkey
                )
            }
        } catch {
            errorMessage = error.localizedDescription
            return false
        }

        let isoFormatter = ISO8601DateFormatter()
        isoFormatter.formatOptions = [.withInternetDateTime]

        // The server requires eventTypeHash (the entity type's id; registered as known
        // debt, #2191). It receives no status.
        let body = CreateEventBody(
            blindIndexes: [:],
            detailEnvelopes: envelopes,
            encryptedDetails: encryptedContent,
            endDate: endDate.map { isoFormatter.string(from: $0) },
            entityTypeID: entityTypeId,
            eventTypeHash: entityType.id,
            // The location travels only inside `encryptedDetails`. The server stores
            // `locationApproximate` as a plaintext column, so nothing is sent there and the
            // precision says so (an omitted precision defaults to `neighborhood`) (#1683).
            locationApproximate: nil,
            locationPrecision: .none,
            parentEventID: nil,
            startDate: isoFormatter.string(from: startDate)
        )

        do {
            // `wireBody:` and not `body:` — `createEventBodySchema` requires
            // camelCase keys (`entityTypeId`, `detailEnvelopes`, `encryptedDetails`),
            // which the default encoder's `.convertToSnakeCase` would rewrite into
            // keys the route validator rejects.
            let _: ProtocolEvent = try await apiService.request(
                method: "POST", path: try apiService.activeHubPath("/api/events"), wireBody: body
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            await loadEvents()
            return true
        } catch {
            errorMessage = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            return false
        }
    }

    // MARK: - Pagination

    func nextPage() async {
        guard hasMorePages else { return }
        currentPage += 1
        await loadEvents()
    }

    func previousPage() async {
        guard currentPage > 1 else { return }
        currentPage -= 1
        await loadEvents()
    }
}

// MARK: - EventListLoadState

/// What the Events screen has established about the active hub. Each case renders a
/// distinct, identifiable view in `EventListView`, so a user — and a UI test — can
/// tell a screen that is still loading from one whose load failed and one where case
/// management is simply off.
enum EventListLoadState: Equatable, Sendable {
    /// The case-management status or entity types have not answered yet.
    case loading
    /// The hub answered that case management is off.
    case disabled
    /// Case management is on and the hub's entity types are loaded.
    case ready
    /// A required request failed; carries the error to show.
    case failed(String)
}

// MARK: - DecryptedEventDetails

struct DecryptedEventDetails {
    let title: String?
    let description: String?
    let location: String?
    /// The status VALUE (the entity type's `statuses[].value`), sealed with the details.
    let status: String?
}
