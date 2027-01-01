import Foundation

enum DateFormatting {
    private static let isoFull: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoBasic: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parseISO(_ string: String) -> Date? {
        isoFull.date(from: string) ?? isoBasic.date(from: string)
    }

    private static let wireDate: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    /// YYYY-MM-DD for shift override/availability date fields. The server
    /// compares these strings lexicographically, and desktop derives them from
    /// `toISOString()` (UTC) — so the UTC calendar day is used regardless of
    /// the device's time zone.
    static func wireDateString(from date: Date) -> String {
        wireDate.string(from: date)
    }

    private static let wireTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "HH:mm"
        return f
    }()

    /// A shift's `HH:mm` wall-clock time as a `Date` for a time picker, and back. Both are read
    /// in UTC, which has no clock changes, so every time of day round-trips exactly. The picker
    /// must be given the same zone: the string is the hub's wall clock, never converted.
    static func wireTime(from string: String) -> Date? {
        wireTimeFormatter.date(from: string)
    }

    static func wireTimeString(from date: Date) -> String {
        wireTimeFormatter.string(from: date)
    }
}
