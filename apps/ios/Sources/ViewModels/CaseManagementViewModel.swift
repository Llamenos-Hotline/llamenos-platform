import Foundation
import UIKit

// MARK: - CaseManagementViewModel

/// View model for CMS case management. Fetches entity types, records, interactions,
/// contacts, and evidence from the API. Handles status changes, comments, assignment,
/// summary decryption, and field decryption.
///
/// Main-actor isolated. SwiftUI reads every property here from the main thread, so every
/// write must happen there too. Without the isolation each `async` method ran on the
/// global executor (Swift 5.9 semantics for a nonisolated async function), and the view
/// raced its own model: Thread Sanitizer reports `loadRecords()` writing `isLoading` on a
/// GCD worker while `CaseListView.body` reads it, a hosted CI runner crashed reading
/// `decryptedSummaries` mid-write (`-[__NSTaggedDate objectForKey:]` in
/// `decryptedTitle(for:)`), and a write landing while the body was being evaluated was
/// never observed at all — which is how New Case stayed disabled for 15s after both of
/// its loads had answered in under a second. Network calls still suspend off the main
/// thread inside `APIService`; only the state changes are pinned here.
@MainActor
@Observable
final class CaseManagementViewModel {
    private let apiService: APIService
    private let cryptoService: CryptoService

    // MARK: - Public State

    /// Where the screen is in establishing what it can show. Starts `.loading`, and
    /// `loadInitial()` always settles it on one of the other three — a failed request
    /// is `.failed`, never mistaken for "case management is off".
    var loadState: CaseListLoadState = .loading

    /// Entity type definitions from the template.
    var entityTypes: [EntityType] = []

    /// Why the last records fetch failed, while there are no records to show instead.
    /// Cleared by the next successful fetch.
    var recordsLoadError: String?

    /// Case records from the current query.
    var records: [SharedRecordListResponseRecord] = []

    /// Total record count for pagination.
    var totalRecords: Int = 0

    /// A status filter is active and its scan stopped at `CaseTriage.scanLimit` with candidates
    /// left, so the list is matches among the newest records only. The screen says so, and an
    /// empty list says it too: it must not read as "none".
    var filterScanBounded: Bool = false

    /// Currently selected record for the detail panel.
    var selectedRecord: SharedRecordListResponseRecord?

    /// Currently selected entity type for the detail panel.
    var selectedEntityType: EntityType?

    /// Active detail tab.
    var activeTab: DetailTab = .details

    /// Interactions (timeline) for the selected record.
    /// Uses the generated `Interaction` type from protocol codegen (list endpoint response).
    var interactions: [Interaction] = []

    /// Contacts linked to the selected record.
    var contacts: [RecordContactLink] = []

    /// Evidence items for the selected record.
    /// Uses the generated `Evidence` type from protocol codegen.
    var evidence: [Evidence] = []

    // Filters
    var entityTypeFilter: String? = nil
    var statusFilter: String? = nil
    var currentPage: Int = 1
    let pageSize: Int = 50

    // EP06-A4: cross-hub and display type
    var crossHubEnabled: Bool = false
    var displayType: CaseDisplayType = .table

    // Loading states
    var isLoading: Bool = false
    var isLoadingDetail: Bool = false
    var isLoadingInteractions: Bool = false
    var isLoadingContacts: Bool = false
    var isLoadingEvidence: Bool = false
    var isActionInProgress: Bool = false

    /// Error message from last failed operation.
    var errorMessage: String?

    /// Whether the status sheet is shown.
    var showStatusSheet: Bool = false

    /// Whether the comment sheet is shown.
    var showCommentSheet: Bool = false

    /// Whether the create case sheet is shown.
    var showCreateSheet: Bool = false

    // MARK: - Summary & Field Decryption

    /// Decrypted summaries keyed by record ID. Contains title/description extracted from JSON.
    var decryptedSummaries: [String: DecryptedSummary] = [:]

    /// Decrypted field values for the currently selected record.
    var decryptedFieldValues: [String: String] = [:]

    /// Whether field decryption is in progress.
    var isDecryptingFields: Bool = false

    // MARK: - Timeline Sort

    /// Sort order for the timeline. Default is newest first.
    var timelineSortNewestFirst: Bool = true

    /// Sorted interactions based on the current sort order.
    var sortedInteractions: [Interaction] {
        if timelineSortNewestFirst {
            return interactions.sorted { $0.createdAt > $1.createdAt }
        } else {
            return interactions.sorted { $0.createdAt < $1.createdAt }
        }
    }

    // MARK: - Computed

    /// Whether New Case can be offered. Both halves are genuine requirements, not an
    /// artefact of load order: case management must be on for the hub (the server
    /// refuses records otherwise), and creating a case means choosing one of the hub's
    /// entity types — the sheet's type picker, the record's `entityTypeId` and its
    /// default status all come from them. Records are NOT required, so a failed records
    /// fetch leaves New Case available.
    var canCreateCase: Bool {
        loadState == .ready && !entityTypes.isEmpty
    }

    /// What the Cases tab renders, derived from the model's facts alone and from
    /// nothing the view reads separately. The view used to pick the empty state's
    /// message and its New Case button by reading `entityTypes` itself next to the
    /// branch that chose the empty state, so the two could disagree about the same
    /// moment; now one value carries both, and the toolbar's New Case button and the
    /// empty state's button share `canCreateCase`.
    var screen: CaseListScreen {
        switch loadState {
        case .loading:
            return .loading
        case .disabled:
            return .disabled
        case .failed(let message):
            return .failed(message)
        case .ready:
            if isLoading && records.isEmpty {
                return .loading
            }
            if records.isEmpty, let recordsError = recordsLoadError {
                // Without this, a failed fetch rendered as "No cases yet".
                return .failed(recordsError)
            }
            if records.isEmpty && entityTypeFilter == nil && statusFilter == nil {
                return .empty(canCreate: canCreateCase)
            }
            return .list
        }
    }

    /// All unique statuses across entity types (for filter dropdown).
    var allStatuses: [SharedStatus] {
        var seen = Set<String>()
        var result: [SharedStatus] = []
        for et in entityTypes {
            for s in et.statuses where !seen.contains(s.value) {
                seen.insert(s.value)
                result.append(s)
            }
        }
        return result
    }

    /// Whether more pages exist.
    var hasMorePages: Bool {
        totalRecords > currentPage * pageSize
    }

    /// Total pages for pagination display.
    var totalPages: Int {
        max(1, Int(ceil(Double(totalRecords) / Double(pageSize))))
    }

    /// Entity type for a given ID.
    func entityType(for id: String) -> EntityType? {
        entityTypes.first { $0.id == id }
    }

    /// Status definition for a record, read from its sealed summary: the server holds none
    /// (#2779). Nil while the summary is unread or when this device cannot open it.
    func statusDef(for record: SharedRecordListResponseRecord) -> SharedStatus? {
        guard let status = decryptedSummaries[record.id]?.status else { return nil }
        return entityType(for: record.entityTypeID)?.statuses.first { $0.value == status }
    }

    /// Severity definition for a record, read from its sealed summary.
    func severityDef(for record: SharedRecordListResponseRecord) -> SharedStatus? {
        guard let severity = decryptedSummaries[record.id]?.severity else { return nil }
        return entityType(for: record.entityTypeID)?.severities?.first { $0.value == severity }
    }

    /// Record id → status label, for the calendar and timeline rows.
    var statusLabelByRecord: [String: String] {
        var labels: [String: String] = [:]
        for record in records {
            if let label = statusDef(for: record)?.label ?? decryptedSummaries[record.id]?.status {
                labels[record.id] = label
            }
        }
        return labels
    }

    /// Decrypted title for a record, if available.
    func decryptedTitle(for recordId: String) -> String? {
        decryptedSummaries[recordId]?.title
    }

    // MARK: - Load Ordering

    /// Which `loadInitial()` call is current. A superseded call (the hub changed and
    /// `.task(id:)` started another) may still be suspended on a request when it is
    /// cancelled, and a request that had already answered resumes without throwing.
    /// Cancellation alone therefore cannot stop it from writing, so every write after
    /// an `await` checks that its call is still the latest one.
    private var initialLoadEpoch = 0

    /// The same for `loadRecords()`, which filters, pages and refreshes also call.
    private var recordsLoadEpoch = 0

    // MARK: - Init

    init(apiService: APIService, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    // MARK: - Data Loading

    /// Establish what the screen can show: whether case management is on for the hub,
    /// and its entity types. Settles `loadState` on `.ready`, `.disabled` or `.failed`,
    /// then loads the first page of records when ready.
    ///
    /// The two requests are independent — the entity-types route is not gated on case
    /// management being on — so they run concurrently, and readiness costs one round
    /// trip rather than two.
    func loadInitial() async {
        initialLoadEpoch += 1
        let epoch = initialLoadEpoch
        loadState = .loading
        entityTypes = []
        // Rows already held may be another hub's, or a hub's that has since been lost (#2478).
        records = []
        totalRecords = 0
        recordsLoadError = nil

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
            // A superseded load (the hub changed and `.task(id:)` restarted it) must not
            // overwrite the state its replacement is establishing.
            guard isCurrentInitialLoad(epoch) else { return }
            // No hub is a failure here too: settling `.ready` would draw "No cases yet",
            // which says something about a hub nobody asked (#1918, #4183).
            loadState = .failed(error.localizedDescription)
            return
        }
        guard isCurrentInitialLoad(epoch) else { return }
        guard enabled else {
            // Entity types are irrelevant to a hub without case management; the
            // pending request is cancelled when this scope exits.
            loadState = .disabled
            return
        }

        do {
            let response = try await typesRequest
            guard isCurrentInitialLoad(epoch) else { return }
            entityTypes = response.entityTypes.filter { !$0.isArchived }
        } catch {
            guard isCurrentInitialLoad(epoch) else { return }
            loadState = .failed(error.localizedDescription)
            return
        }

        loadState = .ready
        await loadRecords()
    }

    /// Whether `epoch` is still the latest `loadInitial()` and its task is live.
    private func isCurrentInitialLoad(_ epoch: Int) -> Bool {
        epoch == initialLoadEpoch && !Task.isCancelled
    }

    /// Fetch records with current filters.
    func loadRecords() async {
        recordsLoadEpoch += 1
        let epoch = recordsLoadEpoch
        isLoading = true
        // Only the latest call clears the flag: a superseded one finishing late
        // must not report "done" while its replacement is still fetching.
        defer { if epoch == recordsLoadEpoch { isLoading = false } }

        // No hub to browse is an empty list, not a failure to load one (#2405, #2461).
        guard let base = try? apiService.activeHubPath("/api/records") else {
            records = []
            totalRecords = 0
            recordsLoadError = nil
            return
        }
        // The status lives in the sealed summary, so a status filter is applied on this device.
        if let wanted = statusFilter {
            await loadFilteredRecords(status: wanted, epoch: epoch)
            return
        }
        filterScanBounded = false

        var path = base + "?page=\(currentPage)&limit=\(pageSize)"
        if let etFilter = entityTypeFilter {
            path += "&entityTypeId=\(etFilter)"
        }
        if crossHubEnabled {
            path += "&crossHub=true"
        }

        do {
            let response: RecordListResponse = try await apiService.request(
                method: "GET", path: path
            )
            guard epoch == recordsLoadEpoch, !Task.isCancelled else { return }
            records = response.records
            totalRecords = Int(response.total)
            recordsLoadError = nil

            // Decrypt summaries for all loaded records
            await decryptRecordSummaries(response.records)
        } catch {
            guard epoch == recordsLoadEpoch, !Task.isCancelled else { return }
            errorMessage = error.localizedDescription
            recordsLoadError = error.localizedDescription
        }
    }

    /// Fetch the candidates the server can filter on (hub, entity type), open each summary and
    /// keep the records whose status is `wanted`, up to `CaseTriage.scanLimit` records. The
    /// matches are paged locally and `totalRecords` is the size of the local result.
    private func loadFilteredRecords(status wanted: String, epoch: Int) async {
        // Resolved here, not passed in, so the API-contract guard can follow the path to a mounted route.
        guard let base = try? apiService.activeHubPath("/api/records") else {
            records = []
            totalRecords = 0
            recordsLoadError = nil
            return
        }
        var query = "limit=\(CaseTriage.batchSize)"
        if let etFilter = entityTypeFilter {
            query += "&entityTypeId=\(etFilter)"
        }
        if crossHubEnabled {
            query += "&crossHub=true"
        }

        var matches: [SharedRecordListResponseRecord] = []
        var scanned = 0
        var page = 1
        var bounded = false

        do {
            while true {
                let response: RecordListResponse = try await apiService.request(
                    method: "GET", path: base + "?page=\(page)&" + query
                )
                guard epoch == recordsLoadEpoch, !Task.isCancelled else { return }

                let room = CaseTriage.scanLimit - scanned
                let taken = Array(response.records.prefix(room))
                await decryptRecordSummaries(taken)
                matches += taken.filter { decryptedSummaries[$0.id]?.status == wanted }
                scanned += taken.count

                if scanned >= CaseTriage.scanLimit {
                    bounded = taken.count < response.records.count || response.hasMore
                    break
                }
                if !response.hasMore { break }
                page += 1
            }
            filterScanBounded = bounded
            totalRecords = matches.count
            records = CaseTriage.page(of: matches, page: currentPage, pageSize: pageSize)
            recordsLoadError = nil
        } catch {
            guard epoch == recordsLoadEpoch, !Task.isCancelled else { return }
            errorMessage = error.localizedDescription
            recordsLoadError = error.localizedDescription
        }
    }

    /// Select a record and load its detail data.
    func selectRecord(_ record: SharedRecordListResponseRecord) async {
        selectedRecord = record
        selectedEntityType = entityType(for: record.entityTypeID)
        activeTab = .details

        // Decrypt fields for the selected record
        await decryptRecordFields(record)

        // Preload timeline
        await loadInteractions(for: record.id)
    }

    /// Select the active hub's case `id`, for a link to one case (#4301). Answers it with
    /// its entity type; nil when there is none to show. A failed load throws.
    func openRecord(id: String) async throws -> (SharedRecordListResponseRecord, EntityType)? {
        await loadInitial()
        if case .failed(let message) = loadState { throw LinkedItemLoadFailure(errorDescription: message) }
        guard loadState == .ready else { return nil }
        let record: SharedRecordListResponseRecord
        do {
            record = try await apiService.request(
                method: "GET", path: apiService.activeHubPath("/api/records/\(id)")
            )
        } catch APIError.requestFailed(statusCode: 404, body: _) {
            return nil
        }
        await decryptRecordSummaries([record])
        await selectRecord(record)
        return selectedEntityType.map { (record, $0) }
    }

    /// Refresh all data. A screen that never became ready retries its readiness load
    /// rather than fetching records it has no entity types to show.
    func refresh() async {
        guard loadState == .ready else {
            await loadInitial()
            return
        }
        await loadRecords()
        if let selected = selectedRecord {
            await selectRecord(selected)
        }
    }

    // MARK: - Summary Decryption

    /// Decrypt the encrypted summary of each record to extract title/description.
    /// This runs on the list view to show titles in case cards.
    private func decryptRecordSummaries(_ records: [SharedRecordListResponseRecord]) async {
        guard cryptoService.isUnlocked, let ourPubkey = cryptoService.pubkey else { return }

        for record in records {
            // Skip if already decrypted
            if decryptedSummaries[record.id] != nil { continue }

            let encryptedSummary = record.encryptedSummary
            let envelopes = record.summaryEnvelopes
            guard !envelopes.isEmpty else { continue }

            // Not addressed to this device: not a reader.
            guard envelopes.contains(where: { $0.pubkey == ourPubkey }) else { continue }

            do {
                let plaintext = try cryptoService.openCase(
                    purpose: .summary,
                    encryptedContent: encryptedSummary,
                    envelopes: envelopes.map { RecipientEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey) }
                )
                if let data = plaintext.data(using: .utf8),
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    let summary = DecryptedSummary(
                        title: json["title"] as? String,
                        description: json["description"] as? String,
                        status: json["status"] as? String,
                        severity: json["severity"] as? String,
                        plaintext: plaintext
                    )
                    decryptedSummaries[record.id] = summary
                }
            } catch {
                // Decryption failed — skip this record
            }
        }
    }

    // MARK: - Field Decryption

    /// Decrypt encrypted fields for the selected record to display in the detail view.
    private func decryptRecordFields(_ record: SharedRecordListResponseRecord) async {
        isDecryptingFields = true
        defer { isDecryptingFields = false }
        decryptedFieldValues = [:]

        guard cryptoService.isUnlocked, let ourPubkey = cryptoService.pubkey else { return }

        guard let encryptedFields = record.encryptedFields,
              let envelopes = record.fieldEnvelopes,
              !envelopes.isEmpty else { return }

        guard envelopes.contains(where: { $0.pubkey == ourPubkey }) else { return }

        do {
            let plaintext = try cryptoService.openCase(
                purpose: .fields,
                encryptedContent: encryptedFields,
                envelopes: envelopes.map { RecipientEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey) }
            )
            if let data = plaintext.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                var values: [String: String] = [:]
                for (key, value) in json {
                    if let str = value as? String {
                        values[key] = str
                    } else if let num = value as? NSNumber {
                        values[key] = num.stringValue
                    } else if let bool = value as? Bool {
                        values[key] = bool ? "Yes" : "No"
                    } else if let arr = value as? [String] {
                        values[key] = arr.joined(separator: ", ")
                    } else {
                        values[key] = String(describing: value)
                    }
                }
                decryptedFieldValues = values
            }
        } catch {
            // Field decryption failed — fields will show as encrypted
        }
    }

    // MARK: - Detail Tab Data

    /// Load interactions (timeline) for a record.
    func loadInteractions(for recordId: String) async {
        isLoadingInteractions = true
        defer { isLoadingInteractions = false }

        do {
            let response: InteractionListResponse = try await apiService.request(
                method: "GET", path: try apiService.activeHubPath("/api/records/\(recordId)/interactions") + "?limit=100"
            )
            interactions = response.interactions
        } catch {
            interactions = []
        }
    }

    /// Load contacts linked to a record.
    func loadContacts(for recordId: String) async {
        isLoadingContacts = true
        defer { isLoadingContacts = false }

        do {
            let response: RecordContactsResponse = try await apiService.request(
                method: "GET", path: try apiService.activeHubPath("/api/records/\(recordId)/contacts")
            )
            contacts = response.contacts
        } catch {
            contacts = []
        }
    }

    /// Load evidence for a record.
    func loadEvidence(for recordId: String) async {
        isLoadingEvidence = true
        defer { isLoadingEvidence = false }

        do {
            let response: EvidenceListResponse = try await apiService.request(
                method: "GET", path: try apiService.activeHubPath("/api/records/\(recordId)/evidence") + "?limit=100"
            )
            evidence = response.evidence
        } catch {
            evidence = []
        }
    }

    // MARK: - Actions

    /// Change a record's status: re-seal its summary with the new status VALUE and file the
    /// transition as a sealed status-change entry. Nothing about the status travels in the
    /// clear (#2779).
    ///
    /// A status change REPLACES the summary, so the title, description and severity it carries
    /// come from the current ciphertext. A summary this device cannot open is refused, never
    /// overwritten with a blank one.
    func updateStatus(recordId: String, newStatus: String) async {
        isActionInProgress = true
        defer { isActionInProgress = false }
        errorMessage = nil

        do {
            guard let current = decryptedSummaries[recordId],
                  let encryptionPubkey = cryptoService.encryptionPubkeyHex else {
                errorMessage = NSLocalizedString("cases_error_no_key", comment: "Encryption key not available")
                UINotificationFeedbackGenerator().notificationOccurred(.error)
                return
            }

            let apiService = self.apiService
            let readers = try await RecordReaderSet.existingRecordReaders(
                author: encryptionPubkey,
                adminReaders: { try await HubAdminReaders.resolve(apiService: apiService) }
            ) {
                try await RecordReaderSet.lookupRecordTiers(apiService: apiService, recordId: recordId)
            }

            var summary = current.json
            summary["status"] = newStatus
            let summaryJSON = String(decoding: try JSONSerialization.data(withJSONObject: summary), as: UTF8.self)
            let sealedSummary = try cryptoService.sealCase(
                purpose: .summary,
                plaintext: summaryJSON,
                readerPubkeys: readers.summary
            )
            let sealedChange = try cryptoService.sealCase(
                purpose: .comment,
                plaintext: try CaseTriage.statusChangePlaintext(previous: current.status, next: newStatus),
                readerPubkeys: readers.summary
            )
            func wire(_ envelopes: [RecipientEnvelope]) -> [SharedAdminEnvelope] {
                envelopes.map { SharedAdminEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey) }
            }

            let _: SharedRecordListResponseRecord = try await apiService.request(
                method: "PATCH", path: try apiService.activeHubPath("/api/records/\(recordId)"),
                wireBody: UpdateRecordRequest(
                    encryptedSummary: sealedSummary.encryptedContent,
                    summaryEnvelopes: wire(sealedSummary.envelopes),
                    statusChangeTypeHash: CaseTriage.statusChangeType,
                    statusChangeContent: sealedChange.encryptedContent,
                    statusChangeEnvelopes: wire(sealedChange.envelopes)
                )
            )
            // The cached summary is the old ciphertext's; reading it again is the point.
            decryptedSummaries[recordId] = nil
            await loadRecords()
            if selectedRecord?.id == recordId {
                // Refresh selected record
                do {
                    let fresh: SharedRecordListResponseRecord = try await apiService.request(
                        method: "GET", path: try apiService.activeHubPath("/api/records/\(recordId)")
                    )
                    selectedRecord = fresh
                    // Reload timeline to reflect status change interaction
                    await loadInteractions(for: recordId)
                } catch { /* keep stale */ }
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            errorMessage = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    /// Add a comment interaction to a record.
    ///
    /// - Parameters:
    ///   - recordId: The record the comment belongs to.
    ///   - text: Comment plaintext. Never leaves the device unencrypted.
    ///   - adminPubkeys: X25519 admin decryption pubkeys that must also be able
    ///     to read the comment. The server stores `contentEnvelopes` verbatim
    ///     (`CasesService.createInteraction`) and never adds readers of its own,
    ///     so every reader has to be wrapped for here or admin accountability
    ///     access is lost — see `docs/security/CRYPTO_ARCHITECTURE.md`.
    ///
    /// Returns whether the comment was saved. On failure `errorMessage` says why and
    /// the caller must keep the text and show it: a comment that silently vanished is
    /// one the volunteer believes is on the record (#2478).
    @discardableResult
    func addComment(recordId: String, text: String, adminPubkeys: [String]) async -> Bool {
        isActionInProgress = true
        defer { isActionInProgress = false }
        errorMessage = nil

        do {
            // Sealed as a case comment for this device and every admin reader;
            // the crate supplies the label and AAD (#2499). It used to be sealed
            // as a conversation message (LABEL_MESSAGE, no AAD).
            let encrypted = try cryptoService.sealCase(
                purpose: .comment,
                plaintext: text,
                readerPubkeys: adminPubkeys
            )

            let envelopes = encrypted.envelopes.map { env in
                SharedAdminEnvelope(
                    ct: env.ct,
                    enc: env.enc,
                    pubkey: env.pubkey
                )
            }

            let body = CreateInteractionBody(
                contentEnvelopes: envelopes,
                encryptedContent: encrypted.encryptedContent,
                interactionType: .comment,
                interactionTypeHash: "comment_hash",
                sourceID: nil
            )

            // `wireBody:` and not `body:` — `createInteractionBodySchema` requires
            // camelCase `interactionType`/`interactionTypeHash`, and the default
            // encoder's `.convertToSnakeCase` would rewrite them (and
            // `contentEnvelopes`) into keys the route validator rejects.
            let _: CaseInteraction = try await apiService.request(
                method: "POST", path: try apiService.activeHubPath("/api/records/\(recordId)/interactions"),
                wireBody: body
            )

            // Reload timeline
            await loadInteractions(for: recordId)
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            return true
        } catch {
            errorMessage = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            return false
        }
    }

    /// Assign the current user to a record.
    func assignToMe(recordId: String) async {
        guard let pubkey = cryptoService.accountPubkey else { return }
        isActionInProgress = true
        defer { isActionInProgress = false }

        do {
            try await apiService.request(
                method: "POST", path: try apiService.activeHubPath("/api/records/\(recordId)/assign"),
                body: AssignRecordRequest(pubkeys: [pubkey])
            )
            await loadRecords()
            // Refresh selected record if it's the one we assigned
            if selectedRecord?.id == recordId {
                do {
                    let fresh: SharedRecordListResponseRecord = try await apiService.request(
                        method: "GET", path: try apiService.activeHubPath("/api/records/\(recordId)")
                    )
                    selectedRecord = fresh
                } catch { /* keep stale */ }
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Unassign the current user from a record.
    func unassignFromMe(recordId: String) async {
        guard let pubkey = cryptoService.accountPubkey else { return }
        isActionInProgress = true
        defer { isActionInProgress = false }

        do {
            try await apiService.request(
                method: "POST", path: try apiService.activeHubPath("/api/records/\(recordId)/unassign"),
                body: UnassignRecordRequest(pubkey: pubkey)
            )
            await loadRecords()
            // Refresh selected record
            if selectedRecord?.id == recordId {
                do {
                    let fresh: SharedRecordListResponseRecord = try await apiService.request(
                        method: "GET", path: try apiService.activeHubPath("/api/records/\(recordId)")
                    )
                    selectedRecord = fresh
                } catch { /* keep stale */ }
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Toggle timeline sort order.
    func toggleTimelineSort() {
        timelineSortNewestFirst.toggle()
    }

    // MARK: - Pagination

    func nextPage() async {
        guard hasMorePages else { return }
        currentPage += 1
        await loadRecords()
    }

    func previousPage() async {
        guard currentPage > 1 else { return }
        currentPage -= 1
        await loadRecords()
    }

    func setEntityTypeFilter(_ id: String?) async {
        entityTypeFilter = id
        currentPage = 1
        await loadRecords()
    }

    func setStatusFilter(_ hash: String?) async {
        statusFilter = hash
        currentPage = 1
        await loadRecords()
    }
}

// MARK: - CaseListLoadState

/// What the Cases screen has established about the active hub. Each case renders a
/// distinct, identifiable view in `CaseListView`, so a user — and a UI test — can tell a
/// screen that is still loading from one whose load failed and one where case
/// management is simply off.
enum CaseListLoadState: Equatable, Sendable {
    /// The case-management status or entity types have not answered yet.
    case loading
    /// The hub answered that case management is off.
    case disabled
    /// Case management is on and the hub's entity types are loaded.
    case ready
    /// A required request failed; carries the error to show.
    case failed(String)
}

// MARK: - CaseListScreen

/// The one thing the Cases tab shows, as a function of the view model's state. See
/// `CaseManagementViewModel.screen`.
enum CaseListScreen: Equatable, Sendable {
    /// Still establishing what can be shown, or fetching the first records.
    case loading
    /// The hub answered that case management is off.
    case disabled
    /// A required request failed; carries the error to show.
    case failed(String)
    /// Case management is on and there is nothing to list. `canCreate` is whether the
    /// hub has an entity type to create a case from — without one the empty state asks
    /// for a template instead of offering New Case.
    case empty(canCreate: Bool)
    /// There are records (or a filter that may be hiding them).
    case list
}

// MARK: - CaseDisplayType

enum CaseDisplayType: String, CaseIterable, Sendable {
    case table = "table"
    case calendar = "calendar"
    case timeline = "timeline"
}

// MARK: - DetailTab

enum DetailTab: String, CaseIterable, Sendable {
    case details = "Details"
    case timeline = "Timeline"
    case contacts = "Contacts"
    case evidence = "Evidence"
}

// MARK: - DecryptedSummary

/// Decrypted case record summary containing title and description.
struct DecryptedSummary {
    let title: String?
    let description: String?
    /// The status VALUE (the entity type's `statuses[].value`), sealed with the summary.
    let status: String?
    /// The severity VALUE (the entity type's `severities[].value`), sealed with the summary.
    let severity: String?
    /// The summary exactly as opened. A status change re-seals the WHOLE summary, so keys this
    /// client does not read must survive it.
    let plaintext: String

    /// The summary's JSON object; empty when the plaintext is not one.
    var json: [String: Any] {
        guard let data = plaintext.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return object
    }
}

// MARK: - Request Bodies

struct UnassignRecordRequest: Codable, Sendable {
    let pubkey: AccountPubkey
}
