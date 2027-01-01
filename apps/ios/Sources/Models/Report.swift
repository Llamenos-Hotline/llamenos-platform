import Foundation
import SwiftUI

// MARK: - ReportStatus
// Client-only: UI display properties (displayName, color, icon).
// Generated `SharedReportResponseStatus` has same cases (active/closed/waiting)
// but without UI properties.

/// Status of a report in its lifecycle.
enum ReportStatus: String, CaseIterable, Sendable {
    case waiting
    case active
    case closed

    var displayName: String {
        switch self {
        case .waiting: return NSLocalizedString("report_status_waiting", comment: "Waiting")
        case .active: return NSLocalizedString("report_status_active", comment: "Active")
        case .closed: return NSLocalizedString("report_status_closed", comment: "Closed")
        }
    }

    var color: Color {
        switch self {
        case .waiting: return .statusWarning
        case .active: return .statusActive
        case .closed: return .brandMutedForeground
        }
    }

    var icon: String {
        switch self {
        case .waiting: return "clock"
        case .active: return "person.fill"
        case .closed: return "checkmark.circle"
        }
    }
}

// MARK: - ReportStatusFilter
// Client-only: UI filter enum, not in protocol.

/// Filter options for the reports list.
enum ReportStatusFilter: String, CaseIterable, Sendable {
    case all
    case waiting
    case active
    case closed

    var displayName: String {
        switch self {
        case .all: return NSLocalizedString("report_filter_all", comment: "All")
        case .waiting: return NSLocalizedString("report_status_waiting", comment: "Waiting")
        case .active: return NSLocalizedString("report_status_active", comment: "Active")
        case .closed: return NSLocalizedString("report_status_closed", comment: "Closed")
        }
    }
}

// MARK: - Report conversation UI extensions
// Report lists decode to generated `ReportListResponse` whose elements are
// generated `ReportConversation` — a conversation whose metadata is stamped
// `type: 'report'` (`reportConversationSchema`, packages/protocol/schemas/reports.ts),
// so `metadata` is always present. Only the display helpers below are client-side.

extension ReportConversation: Identifiable {}

extension ReportConversation {
    var reportTitle: String {
        metadata.reportTitle ?? NSLocalizedString("report_untitled", comment: "Untitled Report")
    }

    var reportCategory: String? { metadata.reportCategory }

    var reportTypeId: String? { metadata.reportTypeID }

    var statusEnum: ReportStatus {
        status.flatMap { ReportStatus(rawValue: $0.rawValue) } ?? .waiting
    }
}

// MARK: - Requests and responses
// `CreateReportBody`, `AssignReportBody`, `UpdateReportBody` and
// `ReportCategoriesResponse` are generated from packages/protocol/schemas/reports.ts.
