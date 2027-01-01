import SwiftUI

/// Tells a clocked-in volunteer that in-app calls cannot ring this device
/// (``ShiftClockService/unreachableHubIds``).
struct InAppCallsUnavailableNotice: View {
    var body: some View {
        Label(
            NSLocalizedString(
                "dashboard_error_in_app_calls_unavailable",
                comment: "Clocked in, but this device can't receive in-app calls"
            ),
            systemImage: "exclamationmark.triangle.fill"
        )
        .font(.brand(.footnote))
        .foregroundStyle(Color.statusWarning)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("in-app-calls-unavailable")
    }
}
