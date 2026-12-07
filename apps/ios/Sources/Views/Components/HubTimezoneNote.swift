import SwiftUI

// MARK: - HubTimezoneNote

/// States which time zone a shift's wall-clock times are written in (#2625).
///
/// A shift's `startTime`, `endTime` and `days` are values in the *hub's* IANA zone — the
/// server evaluates every schedule against that zone's clock (#1054) — so "09:00" on this
/// screen means 09:00 where the hub is, whatever the device says. Times are shown exactly
/// as the server sent them and never converted; this note is what makes that honest.
///
/// The zone is passed in from the hub's own record (`HubMembershipService.activeHubTimezone`).
/// Nothing here reads `TimeZone.current`: that would show the device's zone, which is wrong
/// for a hub in another zone and is the exact bug this note exists to prevent. With no zone
/// (hub list not loaded yet, no active hub) the note is omitted rather than guessed.
struct HubTimezoneNote: View {
    let timezone: String?

    var body: some View {
        if let text = Self.text(timezone: timezone) {
            Text(text)
                .font(.brand(.caption))
                .foregroundStyle(Color.brandMutedForeground)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("shift-timezone-note")
        }
    }

    /// The localized note for `timezone`, or nil when the hub's zone is not known.
    static func text(timezone: String?) -> String? {
        guard let timezone, !timezone.isEmpty else { return nil }
        return L10n.format("shifts_timezone_note", comment: "Times are in the hub's time zone: %@", timezone)
    }
}
