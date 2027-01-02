import Foundation

// MARK: - TriageStatusFilter

/// The triage queue's filter: everything, or one of the protocol's conversion statuses
/// (`conversionStatusEnum`, packages/protocol/schemas/reports.ts — the generated
/// `SharedConversionStatus`). The server refuses any other value.
enum TriageStatusFilter: Hashable, Sendable, CaseIterable {
    case all
    case status(SharedConversionStatus)

    static let allCases: [TriageStatusFilter] = [
        .all, .status(.pending), .status(.inProgress), .status(.completed),
    ]

    /// The `conversionStatus` query value, or nil for no filter.
    var queryValue: String? {
        if case .status(let status) = self { return status.rawValue }
        return nil
    }

    // Exhaustive over the generated enum: a status added to the contract fails to compile
    // here until it has a name (and is added to `allCases`).
    var displayName: String {
        switch self {
        case .all: return NSLocalizedString("triage_filter_all", comment: "All")
        case .status(.pending): return NSLocalizedString("triage_status_pending", comment: "Pending")
        case .status(.inProgress): return NSLocalizedString("triage_filter_in_progress", comment: "In Progress")
        case .status(.completed): return NSLocalizedString("triage_filter_completed", comment: "Completed")
        }
    }
}

// MARK: - TriageViewModel

/// Manages the triage queue: reports with `allowCaseConversion: true` that can be
/// converted to case records. Fetches from `GET /api/reports?conversionEnabled=true`.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class TriageViewModel {
    private let apiService: APIService
    private let cryptoService: CryptoService

    var reports: [ReportConversation] = []
    var total: Int = 0
    var isLoading = false
    var isActionInProgress = false
    /// Why the queue could not be loaded.
    var errorMessage: String?

    /// The hub the rows were read from: another hub's are never shown under this one (#4309).
    private var loadedHubId: String?

    /// There was no hub to ask, so an empty `reports` is not an empty queue (#4183).
    var noActiveHub = false

    /// Current conversion status filter, applied by the server.
    var selectedFilter: TriageStatusFilter = .status(.pending)

    /// Report type definitions for resolving labels.
    var reportTypes: [CMSReportTypeListResponseReportType] = []

    init(apiService: APIService, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    // MARK: - Load Triage Reports

    func loadReports() async {
        let hubId = apiService.activeHubId
        if hubId != loadedHubId {
            loadedHubId = hubId
            reports = []
            reportTypes = []
            total = 0
        } else if isLoading {
            return
        }
        isLoading = true
        errorMessage = nil

        async let reportsResult: Void = fetchReports()
        async let typesResult: Void = fetchReportTypes()

        await reportsResult
        await typesResult

        // A read for a hub browsed since owns the spinner.
        guard hubId == loadedHubId else { return }
        isLoading = false
    }

    private func fetchReports() async {
        let hubId = apiService.activeHubId
        errorMessage = nil
        do {
            var path = "/api/reports?conversionEnabled=true&limit=50"
            if let status = selectedFilter.queryValue {
                path += "&conversionStatus=\(status)"
            }
            // No hub is an empty queue — never the last hub's (#2461, #2478).
            let read = try await apiService.getHubOwned(path, as: ReportListResponse.self)
            guard hubId == apiService.activeHubId else { return }
            noActiveHub = read.isNoHub
            reports = read.rows(\.conversations)
            total = read.response.map { Int($0.total) } ?? 0
        } catch {
            if hubId == apiService.activeHubId, reports.isEmpty {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func fetchReportTypes() async {
        let hubId = apiService.activeHubId
        do {
            let types = try await apiService.fetchCmsReportTypes()
            guard hubId == apiService.activeHubId else { return }
            reportTypes = types
        } catch {
            // Report types are optional
        }
    }

    // MARK: - Filter

    func filterByStatus(_ status: TriageStatusFilter) async {
        let hubBefore = loadedHubId
        selectedFilter = status
        reports = []
        total = 0
        isLoading = true
        await fetchReports()
        // A read for a hub browsed since owns the spinner.
        guard hubBefore == loadedHubId else { return }
        isLoading = false
    }

    // MARK: - Refresh

    func refresh() async {
        isLoading = false
        await loadReports()
    }

    // MARK: - Convert to Case

    /// The hub's case types a report can be converted into. Throws why they are not known.
    func fetchCaseTypes() async throws -> [EntityType] {
        try await apiService.fetchEntityTypes().entityTypes
            .filter { $0.category == .categoryCase && !$0.isArchived }
    }

    /// Convert a triage report to a case of `entityType`, atomically
    /// (`POST /api/records/convert-from-report`). The case's summary — the report's title —
    /// is sealed here: the server cannot make one, and a case without one cannot be opened.
    /// Throws why it was not converted.
    ///
    /// The queue is not reloaded here: the report leaves it, and the caller is still
    /// showing that report until it has closed its screen.
    func convertToCase(report: ReportConversation, entityType: EntityType) async throws {
        isActionInProgress = true
        defer { isActionInProgress = false }

        // Read once: the summary's readers and the case are the same hub's.
        let hubId = try apiService.activeHubIdOrThrow()
        let summary = try await SealedCaseSummary.seal(
            title: report.metadata.reportTitle ?? reportTypeLabel(for: report.metadata.reportTypeID) ?? entityType.label,
            description: "",
            entityType: entityType,
            assignedTo: [],
            hubId: hubId,
            apiService: apiService,
            cryptoService: cryptoService
        )
        try await apiService.request(
            method: "POST",
            path: APIService.hubPath(hubId, "/api/records/convert-from-report"),
            body: ConvertFromReportBody(
                additionalFields: [:],
                encryptedSummary: summary.encryptedContent,
                entityTypeID: entityType.id,
                reportID: report.id,
                summaryEnvelopes: summary.envelopes.map {
                    SharedAdminEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey)
                }
            )
        )
    }

    // MARK: - Helpers

    func reportTypeLabel(for typeId: String?) -> String? {
        guard let typeId else { return nil }
        return reportTypes.first { $0.id == typeId }?.label
    }
}
