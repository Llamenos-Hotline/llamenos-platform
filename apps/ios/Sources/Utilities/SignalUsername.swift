import Foundation

/// A Signal username: a nickname of 3 to 32 letters, digits and underscores that does not start
/// with a digit, a dot, and at least two digits. We reach people on Signal by username only,
/// never by phone number (#4281). Same rule as `packages/protocol/schemas/signal-username.ts`.
enum SignalUsername {
    private static let pattern = #"^@?[A-Za-z_][A-Za-z0-9_]{2,31}\.(?:0[1-9]|[1-9][0-9]{1,9})$"#

    /// The one spelling a username is sent under, or nil when `raw` is not a username.
    static func normalize(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.range(of: pattern, options: .regularExpression) != nil else { return nil }
        return String(trimmed.drop(while: { $0 == "@" })).lowercased()
    }
}
