import SwiftUI

// MARK: - EventDetailView

/// Detail view for a single event. Shows header info, status, date range, location,
/// description, sub-events, and linked cases and reports.
struct EventDetailView: View {
    /// The event as the list held it; `event` is the newest copy.
    let listedEvent: SharedRecordListResponseRecord
    let viewModel: EventsViewModel

    init(event: SharedRecordListResponseRecord, viewModel: EventsViewModel) {
        listedEvent = event
        self.viewModel = viewModel
    }

    private var event: SharedRecordListResponseRecord { viewModel.latest(listedEvent) }

    private var summary: DecryptedSummary? { viewModel.summaries[listedEvent.id] }

    private var canCreateSubEvent: Bool {
        appState.hasPermission("cases:create") && !viewModel.eventEntityTypes.isEmpty
    }

    /// The server's rule for `PATCH /api/records/:id`.
    private var canChangeStatus: Bool {
        if appState.hasPermission("cases:update") { return true }
        guard appState.hasPermission("cases:update-own"),
              let account = appState.cryptoService.accountPubkey?.hex else { return false }
        return event.createdBy == account || event.assignedTo.contains(account)
    }

    @Environment(AppState.self) private var appState
    @State private var activeTab: EventDetailTab = .details
    @State private var showCreateSubEvent: Bool = false
    @State private var showStatusSheet: Bool = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                // Header card
                headerSection

                // Tab bar
                tabBar

                // Tab content
                tabContent
            }
        }
        .navigationTitle(displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if canCreateSubEvent {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showCreateSubEvent = true
                    } label: {
                        Label(
                            NSLocalizedString("events_create_sub_event", comment: "Create Sub-Event"),
                            systemImage: "plus.square.on.square"
                        )
                    }
                    .accessibilityIdentifier("event-create-sub-event")
                }
            }
        }
        .task {
            await viewModel.selectEvent(listedEvent)
        }
        .sheet(isPresented: $showCreateSubEvent) {
            CreateEventView(viewModel: viewModel, parent: event) {
                showCreateSubEvent = false
            }
        }
    }

    // MARK: - Display Title

    private var displayTitle: String {
        viewModel.displayTitle(for: event)
    }

    // MARK: - Header Section

    private var headerSection: some View {
        BrandCard(padding: 16) {
            VStack(alignment: .leading, spacing: 12) {
                // Title row
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(displayTitle)
                            .font(.brand(.title3))
                            .fontWeight(.bold)
                            .foregroundStyle(Color.brandForeground)

                        if let caseNumber = event.caseNumber {
                            Text(caseNumber)
                                .font(.brandMono(.caption))
                                .foregroundStyle(Color.brandMutedForeground)
                        }
                    }

                    Spacer()

                    statusControl
                }

                if let errorMessage = viewModel.errorMessage {
                    Text(errorMessage)
                        .font(.brand(.footnote))
                        .foregroundStyle(Color.brandDestructive)
                        .accessibilityIdentifier("event-action-error")
                }

                Divider()

                // Date range
                if let startDate = summary?.startDate {
                    HStack(spacing: 16) {
                        dateRow(
                            label: NSLocalizedString("events_start_date", comment: "Start"),
                            date: startDate
                        )

                        if let endDate = summary?.endDate {
                            dateRow(
                                label: NSLocalizedString("events_end_date", comment: "End"),
                                date: endDate
                            )
                        }
                    }
                }

                // Location
                if let location = summary?.location, !location.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "mappin.and.ellipse")
                            .font(.system(size: 14))
                            .foregroundStyle(Color.brandPrimary)
                        Text(location)
                            .font(.brand(.subheadline))
                            .foregroundStyle(Color.brandForeground)
                    }
                }

                // Description
                if let description = summary?.description, !description.isEmpty {
                    Text(description)
                        .font(.brand(.subheadline))
                        .foregroundStyle(Color.brandMutedForeground)
                        .lineLimit(4)
                }

                // Stats row: only what has loaded, so a failed load never reads as zero.
                HStack(spacing: 16) {
                    if viewModel.childrenState == .loaded {
                        statBadge(
                            icon: "folder.fill",
                            count: viewModel.linkedCases.count,
                            label: NSLocalizedString("events_cases", comment: "Cases")
                        )
                        statBadge(
                            icon: "square.stack.fill",
                            count: viewModel.subEvents.count,
                            label: NSLocalizedString("events_sub_events", comment: "Sub-Events")
                        )
                    }
                    if viewModel.reportsState == .loaded {
                        statBadge(
                            icon: "doc.text.fill",
                            count: viewModel.linkedReports.count,
                            label: NSLocalizedString("events_reports", comment: "Reports")
                        )
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }

    // MARK: - Status

    /// The status from the sealed summary. A button for someone who may change it, as long
    /// as this device could open the summary it would replace.
    @ViewBuilder
    private var statusControl: some View {
        let statuses = viewModel.entityType(for: event.entityTypeID)?.statuses ?? []
        let current = viewModel.statusDef(for: event)

        if canChangeStatus, summary != nil, !statuses.isEmpty {
            Button {
                showStatusSheet = true
            } label: {
                statusBadge(current?.label ?? summary?.status ?? "—", color: current?.color, changeable: true)
            }
            .disabled(viewModel.isSaving)
            .accessibilityIdentifier("event-status-button")
            .sheet(isPresented: $showStatusSheet) {
                QuickStatusSheet(
                    currentStatus: summary?.status,
                    statuses: statuses,
                    onSelect: { newStatus in
                        showStatusSheet = false
                        guard newStatus != summary?.status else { return }
                        Task { await viewModel.updateStatus(of: event, to: newStatus) }
                    }
                )
                .presentationDetents([.medium])
            }
        } else if let current {
            statusBadge(current.label, color: current.color, changeable: false)
        }
    }

    private func statusBadge(_ label: String, color: String?, changeable: Bool) -> some View {
        BadgeView(
            text: label,
            icon: changeable ? "chevron.down" : nil,
            color: Color(hex: color ?? "#6b7280") ?? .gray,
            style: .subtle
        )
    }

    // MARK: - Date Row

    private func dateRow(label: String, date: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.brand(.caption2))
                .foregroundStyle(Color.brandMutedForeground)
                .textCase(.uppercase)
            HStack(spacing: 4) {
                Image(systemName: "calendar")
                    .font(.system(size: 12))
                    .foregroundStyle(Color.brandPrimary)
                Text(formattedDate(date))
                    .font(.brand(.subheadline))
                    .foregroundStyle(Color.brandForeground)
            }
        }
    }

    // MARK: - Stat Badge

    private func statBadge(icon: String, count: Int, label: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 11))
            Text("\(count)")
                .font(.brand(.caption))
                .fontWeight(.medium)
            Text(label)
                .font(.brand(.caption2))
        }
        .foregroundStyle(Color.brandMutedForeground)
    }

    // MARK: - Tab Bar

    private var tabBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(EventDetailTab.allCases, id: \.self) { tab in
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            activeTab = tab
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: tab.icon)
                                .font(.system(size: 12))
                            Text(tab.label)
                                .font(.brand(.caption))
                                .fontWeight(.medium)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            activeTab == tab
                                ? Color.brandPrimary.opacity(0.12)
                                : Color.clear
                        )
                        .foregroundStyle(
                            activeTab == tab
                                ? Color.brandPrimary
                                : Color.brandMutedForeground
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                    .accessibilityIdentifier("event-tab-\(tab.rawValue)")
                }
            }
            .padding(.horizontal, 16)
        }
        .padding(.vertical, 8)
    }

    // MARK: - Tab Content

    @ViewBuilder
    private var tabContent: some View {
        switch activeTab {
        case .details:
            detailsTab
        case .subEvents:
            subEventsTab
        case .linkedCases:
            linkedCasesTab
        case .linkedReports:
            linkedReportsTab
        }
    }

    // MARK: - Details Tab

    private var detailsTab: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let summary {
                if let description = summary.description, !description.isEmpty {
                    BrandCard(padding: 16) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(NSLocalizedString("events_description", comment: "Description"))
                                .font(.brand(.subheadline))
                                .fontWeight(.semibold)
                                .foregroundStyle(Color.brandForeground)
                            Text(description)
                                .font(.brand(.body))
                                .foregroundStyle(Color.brandForeground)
                        }
                    }
                }
            } else {
                BrandCard(padding: 16) {
                    HStack {
                        Image(systemName: "lock.fill")
                            .foregroundStyle(Color.brandMutedForeground)
                        Text(NSLocalizedString(
                            "events_encrypted_details",
                            comment: "Event details are encrypted"
                        ))
                        .font(.brand(.subheadline))
                        .foregroundStyle(Color.brandMutedForeground)
                    }
                }
            }

            // Metadata card
            BrandCard(padding: 16) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(NSLocalizedString("events_metadata", comment: "Metadata"))
                        .font(.brand(.subheadline))
                        .fontWeight(.semibold)
                        .foregroundStyle(Color.brandForeground)

                    metadataRow(
                        label: NSLocalizedString("events_event_id", comment: "Event ID"),
                        value: String(event.id.prefix(12)) + "..."
                    )
                    metadataRow(
                        label: NSLocalizedString("events_created", comment: "Created"),
                        value: formattedDate(event.createdAt)
                    )
                    metadataRow(
                        label: NSLocalizedString("events_updated", comment: "Updated"),
                        value: formattedDate(event.updatedAt)
                    )
                }
            }
        }
        .padding(.horizontal, 16)
        .accessibilityIdentifier("event-details-tab")
    }

    // MARK: - Sub-Events Tab

    private var subEventsTab: some View {
        linksTab(
            state: viewModel.childrenState,
            errorTitle: NSLocalizedString("events_load_error", comment: "Failed to load events"),
            identifier: "event-sub-events",
            retry: { await viewModel.loadChildren(of: event) }
        ) {
            if viewModel.subEvents.isEmpty {
                emptyTabState(
                    icon: "square.stack",
                    message: NSLocalizedString(
                        "events_no_sub_events",
                        comment: "No sub-events for this event."
                    )
                )
            } else {
                recordRows(viewModel.subEvents, icon: "calendar")
            }
        }
        .accessibilityIdentifier("event-sub-events-tab")
    }

    // MARK: - Linked Cases Tab

    private var linkedCasesTab: some View {
        linksTab(
            state: viewModel.childrenState,
            errorTitle: NSLocalizedString("cases_load_error", comment: "Failed to load cases"),
            identifier: "event-linked-cases",
            retry: { await viewModel.loadChildren(of: event) }
        ) {
            if viewModel.linkedCases.isEmpty {
                emptyTabState(
                    icon: "folder",
                    message: NSLocalizedString(
                        "events_no_linked_cases",
                        comment: "No cases linked to this event."
                    )
                )
            } else {
                recordRows(viewModel.linkedCases, icon: "folder.fill")
            }
        }
        .accessibilityIdentifier("event-linked-cases-tab")
    }

    // MARK: - Linked Reports Tab

    private var linkedReportsTab: some View {
        linksTab(
            state: viewModel.reportsState,
            errorTitle: NSLocalizedString("reports_load_error", comment: "Failed to load reports"),
            identifier: "event-linked-reports",
            retry: { await viewModel.loadReports(of: event) }
        ) {
            if viewModel.linkedReports.isEmpty {
                emptyTabState(
                    icon: "doc.text",
                    message: NSLocalizedString(
                        "events_no_linked_reports",
                        comment: "No reports linked to this event."
                    )
                )
            } else {
                VStack(spacing: 8) {
                    ForEach(viewModel.linkedReports, id: \.reportID) { link in
                        linkRow(
                            icon: "doc.text.fill",
                            title: String(link.reportID.prefix(12)) + "...",
                            date: link.linkedAt,
                            identifier: "event-report-row-\(link.reportID)"
                        )
                    }
                }
                .padding(.horizontal, 16)
            }
        }
        .accessibilityIdentifier("event-linked-reports-tab")
    }

    // MARK: - Link Tabs

    /// A linked-data tab: loading, failed with a retry, or its content — never the empty
    /// state for a request that did not answer.
    @ViewBuilder
    private func linksTab(
        state: EventLinksState,
        errorTitle: String,
        identifier: String,
        retry: @escaping () async -> Void,
        @ViewBuilder content: () -> some View
    ) -> some View {
        VStack(spacing: 0) {
            switch state {
            case .loading:
                VStack {
                    Spacer()
                    ProgressView()
                    Spacer()
                }
                .frame(maxWidth: .infinity, minHeight: 200)
            case .failed(let message):
                BrandEmptyState(
                    icon: "exclamationmark.triangle",
                    title: errorTitle,
                    message: message,
                    action: {
                        Task { await retry() }
                    },
                    actionLabel: NSLocalizedString("common_retry", comment: "Retry"),
                    actionAccessibilityID: "\(identifier)-retry",
                    accessibilityID: "\(identifier)-error"
                )
            case .loaded:
                content()
            }
        }
        .frame(maxWidth: .infinity)
        // A container of its own, so the tab's identifier does not replace its rows'.
        .accessibilityElement(children: .contain)
    }

    private func recordRows(_ records: [SharedRecordListResponseRecord], icon: String) -> some View {
        VStack(spacing: 8) {
            ForEach(records) { record in
                linkRow(
                    icon: icon,
                    title: viewModel.displayTitle(for: record),
                    date: viewModel.summaries[record.id]?.startDate ?? record.createdAt,
                    identifier: "event-child-row-\(record.id)"
                )
            }
        }
        .padding(.horizontal, 16)
    }

    private func linkRow(icon: String, title: String, date: String, identifier: String) -> some View {
        BrandCard(padding: 12) {
            HStack(spacing: 10) {
                Image(systemName: icon)
                    .font(.system(size: 14))
                    .foregroundStyle(Color.brandPrimary)

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.brand(.body))
                        .fontWeight(.medium)
                        .foregroundStyle(Color.brandForeground)
                    if !date.isEmpty {
                        Text(formattedDate(date))
                            .font(.brand(.caption))
                            .foregroundStyle(Color.brandMutedForeground)
                    }
                }
                Spacer()
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Empty Tab State

    private func emptyTabState(icon: String, message: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 32))
                .foregroundStyle(Color.brandMutedForeground.opacity(0.5))
            Text(message)
                .font(.brand(.subheadline))
                .foregroundStyle(Color.brandMutedForeground)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }

    // MARK: - Metadata Row

    private func metadataRow(label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.brand(.caption))
                .foregroundStyle(Color.brandMutedForeground)
            Spacer()
            Text(value)
                .font(.brand(.caption))
                .foregroundStyle(Color.brandForeground)
        }
    }

    // MARK: - Date Formatting

    private func formattedDate(_ isoString: String) -> String {
        EventDate.formatted(isoString, time: .short)
    }
}

// MARK: - EventDate

/// An event instant (ISO 8601, with or without fractional seconds) as the reader's locale
/// writes it; anything else is shown as it is.
enum EventDate {
    static func formatted(_ isoString: String, time: DateFormatter.Style) -> String {
        let formatter = ISO8601DateFormatter()
        for options: ISO8601DateFormatter.Options in [
            [.withInternetDateTime, .withFractionalSeconds],
            [.withInternetDateTime],
        ] {
            formatter.formatOptions = options
            if let date = formatter.date(from: isoString) {
                return DateFormatter.localizedString(from: date, dateStyle: .medium, timeStyle: time)
            }
        }
        return isoString
    }
}

// MARK: - EventDetailTab

enum EventDetailTab: String, CaseIterable, Sendable {
    case details
    case subEvents = "sub_events"
    case linkedCases = "linked_cases"
    case linkedReports = "linked_reports"

    var label: String {
        switch self {
        case .details:
            return NSLocalizedString("events_tab_details", comment: "Details")
        case .subEvents:
            return NSLocalizedString("events_tab_sub_events", comment: "Sub-Events")
        case .linkedCases:
            return NSLocalizedString("events_tab_cases", comment: "Cases")
        case .linkedReports:
            return NSLocalizedString("events_tab_reports", comment: "Reports")
        }
    }

    var icon: String {
        switch self {
        case .details: return "doc.text"
        case .subEvents: return "square.stack"
        case .linkedCases: return "folder"
        case .linkedReports: return "doc.text.fill"
        }
    }
}

// MARK: - Preview

#if DEBUG
#Preview("Event Detail") {
    NavigationStack {
        EventDetailView(
            event: SharedRecordListResponseRecord(
                assignedTo: [],
                blindIndexes: [:],
                caseNumber: "EVT-001",
                closedAt: nil,
                contactCount: 0,
                createdAt: "2026-03-15T08:00:00Z",
                createdBy: "pubkey123",
                encryptedFields: nil,
                encryptedPII: nil,
                encryptedSummary: "ciphertext",
                entityTypeID: "et-1",
                eventIDS: [],
                fieldEnvelopes: nil,
                fileCount: 0,
                hubID: "hub-1",
                id: "test-id",
                interactionCount: 0,
                parentRecordID: nil,
                piiEnvelopes: nil,
                reportCount: 5,
                reportIDS: [],
                summaryEnvelopes: [],
                updatedAt: "2026-03-15T12:00:00Z"
            ),
            viewModel: EventsViewModel(
                apiService: APIService(cryptoService: CryptoService(), hubContext: HubContext()),
                cryptoService: CryptoService()
            )
        )
        .environment(AppState(hubContext: HubContext()))
    }
}
#endif
