import Foundation
import UIKit

// MARK: - EventsViewModel

/// View model for the Events screen.
///
/// An event is a case record whose entity type has category `event` — the same rows desktop
/// and Android read and write, sealed the same way (the record's summary tier, whose label
/// and AAD the crypto crate chooses). A sub-event is a child record of its parent event.
///
/// Main-actor isolated for the same reason as `CaseManagementViewModel` (#1918):
/// SwiftUI reads every property here on the main thread, and without the isolation
/// each `async` method ran on the global executor and wrote `@Observable` state from a
/// GCD worker. Network calls still suspend off the main thread inside `APIService`;
/// only the state changes are pinned here.
@MainActor
@Observable
final class EventsViewModel {
    private let apiService: APIService
    private let cryptoService: CryptoService

    // MARK: - State

    var events: [SharedRecordListResponseRecord] = []
    var totalEvents: Int = 0
    var currentPage: Int = 1
    let pageSize: Int = 50

    /// The event whose detail is shown; the links below are its own.
    private(set) var selectedEvent: SharedRecordListResponseRecord?

    /// Every entity type of the hub, archived ones too: an existing event keeps its type.
    var allEntityTypes: [EntityType] = []

    /// Entity types a new event can be created of.
    var eventEntityTypes: [EntityType] = []

    /// Where the screen is in establishing what it can show. Starts `.loading`, and
    /// `loadInitial()` always settles it on one of the other three — a failed request
    /// is `.failed`, never mistaken for "case management is off".
    var loadState: EventListLoadState = .loading

    /// Why the last events fetch failed. Cleared by the next successful fetch.
    var eventsLoadError: String?

    /// The hub `loadInitial()` established the screen for: its entity types are that hub's.
    private var loadedHubId: String?

    /// Opened summaries keyed by record id — events, sub-events and linked cases.
    var summaries: [String: DecryptedSummary] = [:]

    var isLoading: Bool = false
    var isSaving: Bool = false

    // Links of `selectedEvent`. Each request has its own state, so a failed load is never
    // drawn as "no sub-events" (#4310).
    var subEvents: [SharedRecordListResponseRecord] = []
    var linkedCases: [SharedRecordListResponseRecord] = []
    var linkedReports: [ReportEventListResponseLink] = []
    /// Sub-events and linked cases: both are the event's child records.
    var childrenState: EventLinksState = .loading
    var reportsState: EventLinksState = .loading

    /// Why the last action (create, status change) did not happen.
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

    /// The entity types whose records are events.
    private var listedEntityTypes: [EntityType] {
        allEntityTypes.filter { $0.category == .event }
    }

    func entityType(for id: String) -> EntityType? {
        allEntityTypes.first { $0.id == id }
    }

    /// The event's status, read from its sealed summary: the server holds none (#2779).
    func statusDef(for event: SharedRecordListResponseRecord) -> SharedStatus? {
        guard let status = summaries[event.id]?.status else { return nil }
        return entityType(for: event.entityTypeID)?.statuses.first { $0.value == status }
    }

    /// The newest copy of `event` this screen holds (a status change replaces the record).
    func latest(_ event: SharedRecordListResponseRecord) -> SharedRecordListResponseRecord {
        if let selectedEvent, selectedEvent.id == event.id { return selectedEvent }
        return events.first { $0.id == event.id } ?? event
    }

    /// The title from the sealed summary, else what the server can name the record by.
    func displayTitle(for record: SharedRecordListResponseRecord) -> String {
        summaries[record.id]?.title ?? record.caseNumber ?? String(record.id.prefix(8))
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
        summaries = [:]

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
            allEntityTypes = response.entityTypes
            eventEntityTypes = listedEntityTypes.filter { !$0.isArchived }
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

    /// Fetch the current page of events. Returns `false` when it did not arrive; the rows
    /// already held stay, and `eventsLoadError` says why.
    @discardableResult
    func loadEvents() async -> Bool {
        guard !listedEntityTypes.isEmpty else {
            isLoading = false
            return true
        }

        isLoading = true
        defer { isLoading = false }
        let hubId = activeHubId

        do {
            let page = try await fetchPage(hubId: try apiService.activeHubIdOrThrow())
            // A hub switched away from while this was in flight must not fill the list.
            guard hubId == activeHubId else { return false }
            events = page.records
            totalEvents = page.total
            eventsLoadError = nil
            openSummaries(page.records)
            return true
        } catch {
            guard !Task.isCancelled, hubId == activeHubId else { return false }
            // No hub to browse is an empty list, not a failure to load one (#2405, #2461).
            if APIError.isNoHub(error) {
                events = []
                totalEvents = 0
                eventsLoadError = nil
                return true
            }
            eventsLoadError = error.localizedDescription
            return false
        }
    }

    /// The current page, newest first. The records route filters by one entity type at a
    /// time, so with several event types each one's newest records are read up to the end of
    /// this page, merged and paged here.
    private func fetchPage(hubId: String) async throws -> (records: [SharedRecordListResponseRecord], total: Int) {
        let types = listedEntityTypes
        if types.count == 1 {
            let response = try await fetchRecords(
                hubId: hubId, query: "entityTypeId=\(types[0].id)", page: currentPage, limit: pageSize
            )
            return (response.records, Int(response.total))
        }

        var merged: [SharedRecordListResponseRecord] = []
        var total = 0
        for type in types {
            let newest = try await fetchAllRecords(
                hubId: hubId, query: "entityTypeId=\(type.id)", atMost: currentPage * pageSize
            )
            merged += newest.records
            total += newest.total
        }
        merged.sort { $0.updatedAt > $1.updatedAt }
        return (CaseTriage.page(of: merged, page: currentPage, pageSize: pageSize), total)
    }

    private func fetchRecords(hubId: String, query: String, page: Int, limit: Int) async throws -> RecordListResponse {
        try await apiService.request(
            method: "GET",
            path: APIService.hubPath(hubId, "/api/records") + "?\(query)&page=\(page)&limit=\(limit)"
        )
    }

    /// Records matching `query`, read page by page until `atMost` are held or none are left.
    private func fetchAllRecords(
        hubId: String, query: String, atMost: Int
    ) async throws -> (records: [SharedRecordListResponseRecord], total: Int) {
        var records: [SharedRecordListResponseRecord] = []
        var total = 0
        var page = 1
        while records.count < atMost {
            let response = try await fetchRecords(hubId: hubId, query: query, page: page, limit: CaseTriage.batchSize)
            records += response.records
            total = Int(response.total)
            guard response.hasMore else { break }
            page += 1
        }
        return (records, total)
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

    func selectEvent(_ event: SharedRecordListResponseRecord) async {
        let current = latest(event)
        if selectedEvent?.id != event.id {
            subEvents = []
            linkedCases = []
            linkedReports = []
            childrenState = .loading
            reportsState = .loading
            errorMessage = nil
        }
        selectedEvent = current
        if summaries[current.id] == nil { openSummaries([current]) }

        async let children: Void = loadChildren(of: current)
        async let reports: Void = loadReports(of: current)
        _ = await (children, reports)
    }

    // MARK: - Linked Data

    /// Load the event's child records: its sub-events and the cases linked under it.
    func loadChildren(of event: SharedRecordListResponseRecord) async {
        guard selectedEvent?.id == event.id else { return }
        if childrenState != .loaded { childrenState = .loading }

        do {
            let children = try await fetchAllRecords(
                hubId: event.hubID, query: "parentRecordId=\(event.id)", atMost: CaseTriage.scanLimit
            ).records
            guard selectedEvent?.id == event.id else { return }
            openSummaries(children)
            subEvents = children.filter { entityType(for: $0.entityTypeID)?.category == .event }
            linkedCases = children.filter { entityType(for: $0.entityTypeID)?.category != .event }
            childrenState = .loaded
        } catch {
            guard !Task.isCancelled, selectedEvent?.id == event.id else { return }
            childrenState = .failed(error.localizedDescription)
        }
    }

    func loadReports(of event: SharedRecordListResponseRecord) async {
        guard selectedEvent?.id == event.id else { return }
        if reportsState != .loaded { reportsState = .loading }

        do {
            let response: ReportEventListResponse = try await apiService.request(
                method: "GET", path: APIService.hubPath(event.hubID, "/api/events/\(event.id)/reports")
            )
            guard selectedEvent?.id == event.id else { return }
            linkedReports = response.links
            reportsState = .loaded
        } catch {
            guard !Task.isCancelled, selectedEvent?.id == event.id else { return }
            reportsState = .failed(error.localizedDescription)
        }
    }

    // MARK: - Decryption

    /// Open each record's summary. Opened again on every load: another device may have
    /// re-sealed it since.
    private func openSummaries(_ records: [SharedRecordListResponseRecord]) {
        for record in records {
            summaries[record.id] = DecryptedSummary.open(record, cryptoService: cryptoService)
        }
    }

    // MARK: - Create Event

    /// Create an event, under `parent` when it is a sub-event. Returns true on success.
    ///
    /// The title, description, dates, place and status are sealed into the record's summary
    /// for this device, every hub admin and whoever the server names as a reader of the
    /// entity type; the server receives none of them in the clear.
    func createEvent(
        entityTypeId: String,
        title: String,
        description: String?,
        startDate: Date,
        endDate: Date?,
        location: String?,
        parent: SharedRecordListResponseRecord? = nil
    ) async -> Bool {
        isSaving = true
        defer { isSaving = false }
        errorMessage = nil

        guard let entityType = entityType(for: entityTypeId) else {
            errorMessage = NSLocalizedString("events_load_error", comment: "Failed to load events")
            return false
        }

        let isoFormatter = ISO8601DateFormatter()
        isoFormatter.formatOptions = [.withInternetDateTime]

        do {
            guard let account = cryptoService.accountPubkey else { throw CryptoServiceError.noKeyLoaded }
            let hubId = try parent?.hubID ?? apiService.activeHubIdOrThrow()
            let sealed = try await SealedCaseSummary.seal(
                title: title,
                description: description ?? "",
                entityType: entityType,
                assignedTo: [account],
                startDate: isoFormatter.string(from: startDate),
                endDate: endDate.map { isoFormatter.string(from: $0) },
                location: location.flatMap { $0.isEmpty ? nil : $0 },
                hubId: hubId,
                apiService: apiService,
                cryptoService: cryptoService
            )

            // `wireBody:` and not `body:` — `createRecordBodySchema` is strict and camelCase.
            let _: SharedRecordListResponseRecord = try await apiService.request(
                method: "POST",
                path: APIService.hubPath(hubId, "/api/records"),
                wireBody: CreateRecordBody(
                    assignedTo: [account.hex],
                    blindIndexes: [:],
                    contactLinks: nil,
                    encryptedFields: nil,
                    encryptedPII: nil,
                    encryptedSummary: sealed.encryptedContent,
                    entityTypeID: entityType.id,
                    fieldEnvelopes: nil,
                    parentRecordID: parent?.id,
                    piiEnvelopes: nil,
                    summaryEnvelopes: sealed.envelopes.map {
                        SharedAdminEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey)
                    }
                )
            )
        } catch {
            errorMessage = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            return false
        }

        UINotificationFeedbackGenerator().notificationOccurred(.success)
        await loadEvents()
        if let parent { await loadChildren(of: parent) }
        return true
    }

    // MARK: - Status

    /// Change an event's status. Returns true once the server holds the re-sealed summary.
    @discardableResult
    func updateStatus(of event: SharedRecordListResponseRecord, to newStatus: String) async -> Bool {
        isSaving = true
        defer { isSaving = false }
        errorMessage = nil

        guard let current = summaries[event.id] else {
            errorMessage = NSLocalizedString("events_status_error", comment: "Failed to update status")
            return false
        }

        do {
            let updated = try await RecordStatusChange.apply(
                newStatus: newStatus,
                to: event.id,
                inHub: event.hubID,
                current: current,
                apiService: apiService,
                cryptoService: cryptoService
            )
            openSummaries([updated])
            if let index = events.firstIndex(where: { $0.id == updated.id }) { events[index] = updated }
            if selectedEvent?.id == updated.id { selectedEvent = updated }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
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
        // A page that did not arrive is not the page being shown.
        if !(await loadEvents()) { currentPage -= 1 }
    }

    func previousPage() async {
        guard currentPage > 1 else { return }
        currentPage -= 1
        if !(await loadEvents()) { currentPage += 1 }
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

// MARK: - EventLinksState

/// One of the detail screen's link requests: still out, answered, or failed.
enum EventLinksState: Equatable, Sendable {
    case loading
    case loaded
    case failed(String)
}
