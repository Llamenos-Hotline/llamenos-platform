import SwiftUI

/// Shown when the server no longer accepts this device (#3945): it was revoked, or its
/// account deactivated or removed. It covers the app because nothing behind it can
/// reach the server any more.
///
/// Reconnect re-checks with the server, in case the refusal was not what it seemed.
/// Log out is the way back to sign-in. It removes this device's keys, so it asks first,
/// with the same confirmation Settings uses.
struct DeviceAccessEndedView: View {
    @Environment(AppState.self) private var appState
    @State private var showLogoutConfirmation = false
    @State private var isChecking = false

    var body: some View {
        VStack(spacing: 24) {
            Spacer()

            Image(systemName: "lock.fill")
                .font(.system(size: 64))
                .foregroundStyle(Color.brandDestructive)

            Text(NSLocalizedString("session_expired", comment: "Session Expired"))
                .font(.brand(.title))
                .multilineTextAlignment(.center)

            Text(NSLocalizedString(
                "session_expired_description",
                comment: "Your session has expired. You can reconnect or log in again."
            ))
            .font(.brand(.body))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 32)

            VStack(spacing: 12) {
                Button {
                    showLogoutConfirmation = true
                } label: {
                    Text(NSLocalizedString("common_logout", comment: "Log Out"))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("device-access-ended-logout")

                Button {
                    isChecking = true
                    Task {
                        await appState.retryDeviceAccess()
                        isChecking = false
                    }
                } label: {
                    Text(NSLocalizedString("session_reconnect", comment: "Reconnect"))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(isChecking)
                .accessibilityIdentifier("device-access-ended-reconnect")
            }
            .padding(.horizontal, 32)

            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.brandBackground)
        .accessibilityIdentifier("device-access-ended")
        .confirmationDialog(
            NSLocalizedString("logout_confirm_title", comment: "Logout"),
            isPresented: $showLogoutConfirmation
        ) {
            Button(NSLocalizedString("cancel", comment: "Cancel"), role: .cancel) {}
            Button(NSLocalizedString("logout_confirm_action", comment: "Logout"), role: .destructive) {
                Task { await appState.logOut() }
            }
        } message: {
            Text(NSLocalizedString(
                "logout_confirm_message",
                comment: "Are you sure you want to log out? Your encrypted keys will be removed from this device."
            ))
        }
    }
}
