import Foundation
import UIKit

// MARK: - ReportsViewModel

/// View model for the Reports feature. Fetches reports from the API,
/// manages status filtering, and handles report creation with E2EE encryption.
/// Supports both free-text reports and template-driven typed reports.
///
/// `@MainActor` because this is `@Observable` state that SwiftUI reads on the main thread.
/// Unannotated, every `async` method ran on the global executor and wrote `isLoading`,
/// `reports`, `errorMessage`… from a GCD worker while `ReportsView.body` read them (Thread
/// Sanitizer reports `isLoading` at the `isLoading = false` in `loadReports()` against the
/// read in `body`), and an Observation write that lands while a body is being evaluated is
/// never delivered: with no hub the load fails instantly, so the flip back to `false` lands
/// right on top of the first render and Reports keeps its spinner forever. Network calls
/// still suspend off the main thread inside `APIService`; only the state changes are
/// pinned here. Same defect class as #1918 and #2049.
@MainActor
@Observable
final class ReportsViewModel {
    private let apiService: APIService
    private let cryptoService: CryptoService

    // MARK: - Public State

    /// Reports from the server.
    var reports: [ReportConversation] = []

    /// Available report categories from the server.
    var categories: [String] = []

    /// The active hub's report types (`GET /api/settings/cms/report-types`).
    var reportTypes: [CMSReportTypeListResponseReportType] = []

    /// Current status filter.
    var selectedFilter: ReportStatusFilter = .all

    /// Selected report type filter (nil = all types).
    var selectedTypeFilter: String?

    /// Whether the initial load is in progress.
    var isLoading: Bool = false

    /// Whether a report action (create, claim, close) is in progress.
    var isActionInProgress: Bool = false

    /// Why the list could not be loaded.
    var errorMessage: String?

    /// Why the report types or categories could not be loaded. Until they are, the create
    /// button cannot know which form this hub uses, so the screen says so.
    var formOptionsError: String?

    /// Whether the report creation sheet is shown.
    var showCreateSheet: Bool = false

    /// Whether the report type picker is shown.
    var showReportTypePicker: Bool = false

    /// Total report count from server.
    var totalCount: Int = 0

    /// Reports filtered by the selected status filter and optional type filter.
    var filteredReports: [ReportConversation] {
        var result = reports
        if selectedFilter != .all {
            result = result.filter { $0.status?.rawValue == selectedFilter.rawValue }
        }
        if let typeFilter = selectedTypeFilter {
            result = result.filter { $0.reportTypeId == typeFilter }
        }
        return result
    }

    /// Mobile-optimized, non-archived report types available for submission.
    var mobileReportTypes: [CMSReportTypeListResponseReportType] {
        reportTypes.filter { $0.mobileOptimized && !$0.isArchived }
    }

    /// Whether typed report creation is available (at least one mobile-optimized type exists).
    var hasTypedReports: Bool {
        !mobileReportTypes.isEmpty
    }

    /// Resolve a report type label from its ID.
    func reportTypeLabel(for typeId: String?) -> String? {
        guard let typeId else { return nil }
        return reportTypes.first { $0.id == typeId }?.label
    }

    // MARK: - Initialization

    init(apiService: APIService, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    // MARK: - Data Loading

    /// Load reports, categories, and report types from the API.
    func loadReports() async {
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil

        async let reportsResult: Void = fetchReports()
        async let optionsResult: Void = fetchFormOptions()
        await reportsResult
        await optionsResult

        isLoading = false
    }

    /// Refresh reports (pull-to-refresh).
    func refresh() async {
        isLoading = false
        await loadReports()
    }

    /// The active hub's report `id`, for a link to one report (#4301): from the list, else
    /// asked for by id. Nil when the server has no such report.
    func findReport(id: String) async throws -> ReportConversation? {
        await loadReports()
        if let report = reports.first(where: { $0.id == id }) { return report }
        do {
            return try await apiService.request(
                method: "GET", path: apiService.activeHubPath("/api/reports/\(id)")
            ) as ReportConversation
        } catch APIError.requestFailed(statusCode: 404, body: _) {
            return nil
        }
    }

    /// The hub's report types and free-text categories — what the create form is built from.
    /// A failure is reported, never read as "this hub has none".
    func fetchFormOptions() async {
        // With no hub there is nothing to ask for, and the list already says why.
        guard (try? apiService.activeHubIdOrThrow()) != nil else {
            reportTypes = []
            categories = []
            formOptionsError = nil
            return
        }

        async let types = apiService.fetchCmsReportTypes()
        async let categoryNames = fetchCategories()
        var failure: Error?
        do {
            reportTypes = try await types
        } catch {
            reportTypes = []
            failure = error
        }
        do {
            categories = try await categoryNames
        } catch {
            categories = []
            failure = error
        }
        formOptionsError = failure.map {
            L10n.format("report_types_load_failed", comment: "Report options could not be loaded: %@", $0.localizedDescription)
        }
    }

    // MARK: - Report Creation

    /// Submit a free-text report. Throws what stopped it, for the form to show.
    func createReport(title: String, category: String?, body: String) async throws {
        try await submit { adminReaders in
            try Self.makeReportBody(
                title: title,
                category: category,
                reportTypeId: nil,
                plaintext: body,
                adminReaders: adminReaders,
                cryptoService: cryptoService
            )
        }
    }

    /// Submit a template-driven report. Throws what stopped it, for the form to show.
    func createTypedReport(
        reportType: CMSReportTypeListResponseReportType,
        title: String,
        fieldValues: [String: AnyCodableValue]
    ) async throws {
        try await submit { adminReaders in
            try Self.makeTypedReportBody(
                reportType: reportType,
                title: title,
                fieldValues: fieldValues,
                adminReaders: adminReaders,
                cryptoService: cryptoService
            )
        }
    }

    /// A typed report's request. The answers go only into the sealed content: the title is
    /// what the reporter typed into the title field, or the report type and date.
    static func makeTypedReportBody(
        reportType: CMSReportTypeListResponseReportType,
        title: String,
        fieldValues: [String: AnyCodableValue],
        adminReaders: [String],
        cryptoService: CryptoService,
        date: Date = Date()
    ) throws -> CreateReportBody {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let answers = String(decoding: try encoder.encode(fieldValues), as: UTF8.self)

        var unsealedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if unsealedTitle.isEmpty {
            let formatter = DateFormatter()
            formatter.dateStyle = .short
            formatter.timeStyle = .short
            unsealedTitle = "\(reportType.label) - \(formatter.string(from: date))"
        }

        return try makeReportBody(
            title: unsealedTitle,
            category: nil,
            reportTypeId: reportType.id,
            plaintext: answers,
            adminReaders: adminReaders,
            cryptoService: cryptoService
        )
    }

    /// Seal `plaintext` as a message (`LABEL_MESSAGE`) for this device and the hub's admins,
    /// which is what the server, desktop and Android open a report's content with.
    static func makeReportBody(
        title: String,
        category: String?,
        reportTypeId: String?,
        plaintext: String,
        adminReaders: [String],
        cryptoService: CryptoService
    ) throws -> CreateReportBody {
        let sealed = try cryptoService.encryptMessage(plaintext: plaintext, readerPubkeys: adminReaders)
        return CreateReportBody(
            category: category,
            encryptedContent: sealed.encryptedContent,
            readerEnvelopes: sealed.envelopes.map {
                SharedAdminEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey)
            },
            reportTypeID: reportTypeId,
            title: title
        )
    }

    private func submit(_ makeBody: ([String]) throws -> CreateReportBody) async throws {
        isActionInProgress = true
        defer { isActionInProgress = false }

        // Read once: the readers asked for and the hub written to must be the same one.
        let hubId = try apiService.activeHubIdOrThrow()
        let adminReaders = try await HubAdminReaders.resolve(apiService: apiService, hubId: hubId)
        try await apiService.request(
            method: "POST",
            path: APIService.hubPath(hubId, "/api/reports"),
            body: try makeBody(adminReaders)
        )

        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        await refresh()
    }

    // MARK: - Report Actions

    /// Claim a waiting report by assigning it to the current user.
    func claimReport(id: String) async throws {
        guard let signingPubkey = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        isActionInProgress = true
        defer { isActionInProgress = false }

        try await apiService.request(
            method: "POST",
            path: apiService.activeHubPath("/api/reports/\(id)/assign"),
            body: AssignReportBody(assignedTo: signingPubkey)
        )

        UINotificationFeedbackGenerator().notificationOccurred(.success)
        await refresh()
    }

    /// Close an active report.
    func closeReport(id: String) async throws {
        isActionInProgress = true
        defer { isActionInProgress = false }

        try await apiService.request(
            method: "PATCH",
            path: apiService.activeHubPath("/api/reports/\(id)"),
            body: UpdateReportBody(conversionStatus: nil, status: .closed)
        )

        UINotificationFeedbackGenerator().notificationOccurred(.success)
        await refresh()
    }

    // MARK: - Private Helpers

    private func fetchReports() async {
        do {
            // No hub is no reports — never the last hub's (#2461, #2478).
            let read = try await apiService.getHubOwned("/api/reports?limit=50", as: ReportListResponse.self)
            reports = read.rows(\.conversations)
            totalCount = read.response.map { Int($0.total) } ?? 0
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// The free-text form's categories. Someone who may not create reports has none.
    private func fetchCategories() async throws -> [String] {
        do {
            let response: ReportCategoriesResponse = try await apiService.request(
                method: "GET",
                path: apiService.activeHubPath("/api/reports/categories")
            )
            return response.categories
        } catch APIError.requestFailed(statusCode: 403, body: _) {
            return []
        }
    }
}
