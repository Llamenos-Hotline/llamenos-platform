import Foundation
import XCTest
@testable import Llamenos

/// The case calendar files each case under the month it was created in (#4326). The server
/// writes timestamps with milliseconds, which the calendar could not read, so every case
/// landed under the current month.
final class CaseMonthTests: XCTestCase {

    private func calendar(_ identifier: Calendar.Identifier = .gregorian, timeZone: String = "UTC") throws -> Calendar {
        var calendar = Calendar(identifier: identifier)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: timeZone))
        return calendar
    }

    private func records(_ createdAt: [String]) throws -> [SharedRecordListResponseRecord] {
        try createdAt.enumerated().map { try CaseServer.record(id: "rec-\($0.offset)", createdAt: $0.element) }
    }

    /// The first instant of each group's month, and the ids filed under it.
    private func months(_ records: [SharedRecordListResponseRecord], _ calendar: Calendar) -> [(Date?, [String])] {
        CaseMonth.group(records, calendar: calendar).map { ($0.start, $0.records.map(\.id)) }
    }

    func testTimestampsWithAndWithoutMillisecondsAreFiledUnderTheirMonths() throws {
        let calendar = try calendar()
        let groups = months(
            try records(["2025-11-20T10:00:00.123Z", "2026-03-15T10:00:00.000Z", "2026-03-02T10:00:00Z"]),
            calendar
        )

        XCTAssertEqual(groups.map(\.0), [
            DateFormatting.parseISO("2026-03-01T00:00:00Z"),
            DateFormatting.parseISO("2025-11-01T00:00:00Z"),
        ])
        XCTAssertEqual(groups.map(\.1), [["rec-1", "rec-2"], ["rec-0"]])
    }

    /// The month is the viewer's: the last evening of March in UTC is April in Tokyo.
    func testTheMonthIsTheViewersOwn() throws {
        let groups = months(try records(["2026-03-31T23:30:00.000Z"]), try calendar(timeZone: "Asia/Tokyo"))

        XCTAssertEqual(groups.map(\.0), [DateFormatting.parseISO("2026-03-31T15:00:00Z")])
    }

    /// A device calendar other than the Gregorian one still gets real months.
    func testANonGregorianCalendarGroupsByItsOwnMonths() throws {
        let buddhist = try calendar(.buddhist)

        let groups = months(try records(["2026-03-15T10:00:00.000Z"]), buddhist)

        XCTAssertEqual(groups.map(\.0), [DateFormatting.parseISO("2026-03-01T00:00:00Z")])
    }

    /// A date that cannot be read is not filed under today.
    func testAnUnreadableDateIsFiledUnderNoMonth() throws {
        let groups = months(try records(["2026-03-15T10:00:00.000Z", "not a date"]), try calendar())

        XCTAssertEqual(groups.map(\.0), [DateFormatting.parseISO("2026-03-01T00:00:00Z"), nil])
        XCTAssertEqual(groups.map(\.1), [["rec-0"], ["rec-1"]])
    }
}
