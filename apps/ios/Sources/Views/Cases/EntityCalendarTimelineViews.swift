import SwiftUI

// MARK: - EntityCalendarView (iOS)

/// Groups entity records by month and displays them in a calendar-like list.
struct EntityCalendarView: View {
    let records: [SharedRecordListResponseRecord]
    /// Record id → status label, read from each sealed summary. The server holds no status.
    var statusByRecord: [String: String] = [:]
    let onSelectRecord: (SharedRecordListResponseRecord) -> Void

    var body: some View {
        List {
            ForEach(CaseMonth.group(records)) { month in
                Section(header: monthHeader(month.start)) {
                    ForEach(month.records) { record in
                        Button { onSelectRecord(record) } label: {
                            CalendarRecordRow(record: record, status: statusByRecord[record.id])
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("calendar-record-\(record.id)")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if records.isEmpty {
                ContentUnavailableView(
                    NSLocalizedString("cases_no_cases", comment: "No records"),
                    systemImage: "calendar"
                )
            }
        }
    }

    private func monthHeader(_ start: Date?) -> some View {
        Text(start?.formatted(.dateTime.month(.wide).year()) ?? "\u{2014}")
    }
}

private struct CalendarRecordRow: View {
    let record: SharedRecordListResponseRecord
    let status: String?
    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(DateFormatting.parseISO(record.createdAt)?.formatted(date: .abbreviated, time: .omitted) ?? record.createdAt)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(record.id.prefix(8) + "…")
                    .font(.subheadline)
                    .fontDesign(.monospaced)
            }
            Spacer()
            Text(status ?? "—")
                .font(.caption2)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(.secondary.opacity(0.15), in: Capsule())
        }
    }
}

// MARK: - EntityTimelineView (iOS)

/// Displays entity records in newest-first vertical timeline order.
struct EntityTimelineView: View {
    let records: [SharedRecordListResponseRecord]
    /// Record id → status label, read from each sealed summary. The server holds no status.
    var statusByRecord: [String: String] = [:]
    let onSelectRecord: (SharedRecordListResponseRecord) -> Void

    private var sorted: [SharedRecordListResponseRecord] {
        records.sorted { $0.createdAt > $1.createdAt }
    }

    var body: some View {
        ScrollView {
            if sorted.isEmpty {
                ContentUnavailableView(
                    NSLocalizedString("cases_no_cases", comment: "No records"),
                    systemImage: "clock"
                )
                .padding(.top, 60)
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(sorted) { record in
                        TimelineRecordRow(record: record, status: statusByRecord[record.id]) {
                            onSelectRecord(record)
                        }
                    }
                }
                .padding(.horizontal)
            }
        }
    }
}

private struct TimelineRecordRow: View {
    let record: SharedRecordListResponseRecord
    let status: String?
    let onTap: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 0) {
                Circle()
                    .fill(.primary.opacity(0.3))
                    .frame(width: 8, height: 8)
                    .padding(.top, 6)
                Rectangle()
                    .fill(.secondary.opacity(0.2))
                    .frame(width: 1)
                    .frame(maxHeight: .infinity)
            }

            Button(action: onTap) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(DateFormatting.parseISO(record.createdAt)?.formatted(.dateTime.month().day().hour().minute()) ?? record.createdAt)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        if let status {
                            Text(status)
                                .font(.caption2)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(.secondary.opacity(0.15), in: Capsule())
                        }
                    }
                    Text(record.id.prefix(16) + "…")
                        .font(.subheadline)
                        .fontDesign(.monospaced)
                }
                .padding(.vertical, 8)
                .padding(.horizontal, 12)
                .background(.secondary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("timeline-record-\(record.id)")
        }
        .padding(.vertical, 4)
    }
}
