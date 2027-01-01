import Foundation

// MARK: - ContactsViewModel

/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class ContactsViewModel {
    private let apiService: APIService

    var contacts: [SharedContactTimelineListResponseContact] = []
    var total: Int = 0
    var currentPage: Int = 1
    var searchQuery: String = ""
    var isLoading = false
    var errorMessage: String?

    /// Available contact types from the entity schema for filtering.
    var contactTypes: [String] = []

    /// Currently selected contact type filter (nil = all types).
    var selectedContactType: String?

    var hasMore: Bool { contacts.count < total }

    /// Filtered contacts based on selected contact type.
    var filteredContacts: [SharedContactTimelineListResponseContact] {
        contacts
    }

    /// The hub the rows were read from: another hub's are never shown under this one (#4309).
    private var loadedHubId: String?

    /// One read of the list. Only the newest may write it, and only while its hub is browsed.
    private struct ListRead {
        let hubId: String?
        let generation: Int
    }

    @ObservationIgnored private var generation = 0

    init(apiService: APIService) {
        self.apiService = apiService
    }

    /// Starts a read, dropping the rows of any other hub first.
    private func beginRead() -> ListRead {
        let hubId = apiService.activeHubId
        if hubId != loadedHubId {
            loadedHubId = hubId
            contacts = []
            total = 0
            currentPage = 1
        }
        generation += 1
        isLoading = true
        errorMessage = nil
        return ListRead(hubId: hubId, generation: generation)
    }

    /// Whether `read` may still write the list. When not, the read that replaced it, or the
    /// reload a hub change starts, owns the list and the spinner.
    private func isCurrent(_ read: ListRead) -> Bool {
        read.generation == generation && read.hubId == apiService.activeHubId
    }

    // MARK: - Load Contacts

    func loadContacts() async {
        if isLoading, apiService.activeHubId == loadedHubId { return }
        let listRead = beginRead()

        do {
            var path = "/api/contacts?page=1&limit=50"
            if let contactType = selectedContactType {
                let encoded = contactType.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? contactType
                path += "&contactType=\(encoded)"
            }
            // No hub is no contacts — never the last hub's (#2461, #2478).
            let read = try await apiService.getHubOwned(path, as: ContactTimelineListResponse.self)
            guard isCurrent(listRead) else { return }
            contacts = read.rows(\.contacts)
            total = read.response.map { Int($0.total) } ?? 0
            currentPage = 1
        } catch {
            guard isCurrent(listRead) else { return }
            if contacts.isEmpty {
                errorMessage = error.localizedDescription
            }
        }

        isLoading = false
    }

    // MARK: - Load More (Pagination)

    func loadMore() async {
        // The next page of what is on screen: never the browsed hub's page under another's rows.
        guard hasMore, !isLoading, apiService.activeHubId == loadedHubId else { return }
        let listRead = beginRead()

        let nextPage = currentPage + 1
        do {
            var path = try apiService.activeHubPath("/api/contacts") + "?page=\(nextPage)&limit=50"
            if let contactType = selectedContactType {
                let encoded = contactType.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? contactType
                path += "&contactType=\(encoded)"
            }
            let response: ContactTimelineListResponse = try await apiService.request(
                method: "GET",
                path: path
            )
            guard isCurrent(listRead) else { return }
            contacts.append(contentsOf: response.contacts)
            total = Int(response.total)
            currentPage = nextPage
        } catch {
            // Silently fail for pagination
            guard isCurrent(listRead) else { return }
        }

        isLoading = false
    }

    // MARK: - Search

    /// Search the contact list by identifier.
    ///
    /// The server mounts no contact search: `GET /api/contacts/search` is not a
    /// route, and its path falls into `GET /api/contacts/:hash`, which answers
    /// 200 for a contact whose hash is the word "search" (#2002). A contact is
    /// held only as a hash, which is in every list row, so the search reads the
    /// whole list and matches the start of the hash here.
    func search() async {
        let listRead = beginRead()

        do {
            let all = try await fetchAllContacts(for: listRead)
            guard isCurrent(listRead) else { return }
            let matched = all.filter { $0.matches(searchQuery) }
            contacts = matched
            total = matched.count
            currentPage = 1
        } catch {
            guard isCurrent(listRead) else { return }
            if contacts.isEmpty {
                errorMessage = error.localizedDescription
            }
        }

        isLoading = false
    }

    /// Every contact the server lists, page by page, until it has them all.
    ///
    /// Each contact once: the server appends the contacts known only from
    /// conversations to every page of the list, so pages overlap.
    /// Stops once `listRead` is out of date, so one search never mixes two hubs' pages.
    private func fetchAllContacts(for listRead: ListRead) async throws -> [SharedContactTimelineListResponseContact] {
        let pageSize = 200
        var all: [SharedContactTimelineListResponseContact] = []
        var seen = Set<String>()
        var page = 1
        while true {
            var path = "/api/contacts?page=\(page)&limit=\(pageSize)"
            if let contactType = selectedContactType {
                let encoded = contactType.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? contactType
                path += "&contactType=\(encoded)"
            }
            // No hub is no contacts — the search matches nothing (#2461, #2478).
            guard let response = try await apiService.getHubOwned(path, as: ContactTimelineListResponse.self).response else {
                return []
            }
            guard isCurrent(listRead) else { throw CancellationError() }
            let fresh = response.contacts.filter { seen.insert($0.contactHash).inserted }
            all.append(contentsOf: fresh)
            if fresh.isEmpty || Double(all.count) >= response.total { return all }
            page += 1
        }
    }

    // MARK: - Filter by Contact Type

    func filterByContactType(_ contactType: String?) async {
        selectedContactType = contactType
        contacts = []
        total = 0
        currentPage = 1
        if searchQuery.isEmpty {
            await loadContacts()
        } else {
            await search()
        }
    }

    // MARK: - Refresh

    func refresh() async {
        searchQuery = ""
        selectedContactType = nil
        await loadContacts()
    }
}

// MARK: - ContactDetailViewModel

/// ViewModel for contact profile detail, including linked cases and relationships.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class ContactDetailViewModel {
    private let apiService: APIService
    let summary: SharedContactTimelineListResponseContact
    var contactHash: String { summary.contactHash }

    var contact: ContactDetail?
    var relationships: [AppContactRelationship] = []
    var isLoading = false
    var isLoadingRelationships = false
    var errorMessage: String?

    init(apiService: APIService, summary: SharedContactTimelineListResponseContact) {
        self.apiService = apiService
        self.summary = summary
    }

    // MARK: - Load Contact Detail

    /// `GET /api/contacts/:hash` returns the contact's activity —
    /// `{notes, conversations}` — not a profile, so the profile is the list row
    /// plus that activity.
    func loadContact() async {
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil

        do {
            let activity: ContactTimelineDetailResponse = try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/contacts/\(contactHash)")
            )
            contact = ContactDetail(summary: summary, activity: activity)
        } catch {
            errorMessage = error.localizedDescription
        }

        isLoading = false
    }

    // MARK: - Load Relationships

    func loadRelationships() async {
        guard !isLoadingRelationships else { return }
        isLoadingRelationships = true

        do {
            let response: AppContactRelationshipsResponse = try await apiService.request(
                method: "GET",
                path: apiService.hp("/api/directory/\(contactHash)/relationships")
            )
            relationships = response.relationships
        } catch {
            // Relationships are optional — silently fail
        }

        isLoadingRelationships = false
    }

    // MARK: - Load All

    func loadAll() async {
        async let contactResult: Void = loadContact()
        async let relationshipsResult: Void = loadRelationships()
        await contactResult
        await relationshipsResult
    }

    func refresh() async {
        await loadAll()
    }
}

// MARK: - ContactTimelineViewModel

/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class ContactTimelineViewModel {
    private let apiService: APIService
    let contactHash: String

    var events: [ContactTimelineEvent] = []
    var total: Int = 0
    var isLoading = false
    var errorMessage: String?

    init(apiService: APIService, contactHash: String) {
        self.apiService = apiService
        self.contactHash = contactHash
    }

    func loadTimeline() async {
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil

        do {
            let response: ContactTimelineResponse = try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/contacts/\(contactHash)")
            )
            events = response.events
            total = Int(response.total)
        } catch {
            if events.isEmpty {
                errorMessage = error.localizedDescription
            }
        }

        isLoading = false
    }

    func refresh() async {
        await loadTimeline()
    }
}
