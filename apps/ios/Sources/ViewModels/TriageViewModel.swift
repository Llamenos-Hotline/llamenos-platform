import Foundation

// MARK: - TriageStatus

/// Conversion status for triage reports.
enum TriageStatusFilter: String, CaseIterable, Sendable {
    case all
    case pending
    case reviewing
    case converted
    case dismissed
    case inProgress = "in_progress"
    case completed

    var displayName: String {
        switch self {
        case .all: return NSLocalizedString("triage_filter_all", comment: "All")
        case .pending: return NSLocalizedString("triage_status_pending", comment: "Pending")
        case .reviewing: return NSLocalizedString("triage_status_reviewing", comment: "Reviewing")
        case .converted: return NSLocalizedString("triage_status_converted", comment: "Converted")
        case .dismissed: return NSLocalizedString("triage_status_dismissed", comment: "Dismissed")
        case .inProgress: return NSLocalizedString("triage_filter_in_progress", comment: "In Progress")
        case .completed: return NSLocalizedString("triage_filter_completed", comment: "Completed")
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
    var errorMessage: String?

    /// The hub the rows were read from: another hub's are never shown under this one (#4309).
    private var loadedHubId: String?

    /// There was no hub to ask, so an empty `reports` is not an empty queue (#4183).
    var noActiveHub = false

    /// Current conversion status filter.
    var selectedFilter: TriageStatusFilter = .pending

    /// Filtered reports based on selected conversion status.
    var filteredReports: [ReportConversation] {
        guard selectedFilter != .all else { return reports }
        // The conversionStatus filter is applied server-side, but for client-side
        // filtering of already-loaded data:
        return reports
    }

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
        do {
            var path = "/api/reports?conversionEnabled=true&limit=50"
            if selectedFilter != .all {
                path += "&conversionStatus=\(selectedFilter.rawValue)"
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
        selectedFilter = status
        reports = []
        total = 0
        await fetchReports()
    }

    // MARK: - Refresh

    func refresh() async {
        isLoading = false
        await loadReports()
    }

    // MARK: - Convert to Case

    /// Convert a triage report to a case record.
    ///
    /// Convert a triage report to a full entity record using the atomic conversion endpoint.
    ///
    /// - Parameters:
    ///   - report: The report to convert.
    ///   - entityTypeId: The target entity type ID selected by the user.
    /// - Returns: `true` if conversion succeeded.
    @discardableResult
    func convertToEntity(report: ReportConversation, entityTypeId: String) async -> Bool {
        isActionInProgress = true
        errorMessage = nil

        do {
            let body = ConvertFromReportBody(
                additionalFields: [:],
                entityTypeID: entityTypeId,
                reportID: report.id
            )
            let _: ConvertFromReportResponse = try await apiService.request(
                method: "POST",
                path: try apiService.activeHubPath("/api/records/convert-from-report"),
                body: body
            )
            await refresh()
            isActionInProgress = false
            return true
        } catch {
            errorMessage = error.localizedDescription
            isActionInProgress = false
            return false
        }
    }

    // MARK: - Helpers

    func reportTypeLabel(for typeId: String?) -> String? {
        guard let typeId else { return nil }
        return reportTypes.first { $0.id == typeId }?.label
    }
}

// MARK: - Request/Response Types
// Convert-from-report uses the generated `ConvertFromReportBody` /
// `ConvertFromReportResponse` (packages/protocol/schemas/records.ts).
