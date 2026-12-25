import SwiftUI

/// Says so when this device's identity setup has not finished (#4083): the user's chain
/// holds a genesis but no PUK, and finishing it failed. Setup is retried on its own
/// (`DeviceIdentityService.ensureIdentityInBackground`); this offers a retry now. It never
/// shows for a finished chain, and the retry only runs `ensureIdentity`, which resumes from
/// the server's head.
struct IdentitySetupBanner: View {
    let deviceIdentityService: DeviceIdentityService

    @State private var retrying = false

    var body: some View {
        if deviceIdentityService.setupState == .unfinished {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "exclamationmark.shield").foregroundStyle(.orange).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(NSLocalizedString("identity_setup_unfinished_title", comment: "Account setup is not finished"))
                        .font(.subheadline.weight(.semibold))
                    Text(NSLocalizedString(
                        "identity_setup_unfinished_body",
                        comment: "This device could not finish setting up your account's encryption keys"
                    ))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    Button(NSLocalizedString("common_retry", comment: "Retry")) {
                        retrying = true
                        Task {
                            try? await deviceIdentityService.ensureIdentity()
                            retrying = false
                        }
                    }
                    .disabled(retrying)
                    .accessibilityIdentifier("identity-setup-retry")
                }
                Spacer()
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .background(Color.orange.opacity(0.12))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("identity-setup-alert")
        }
    }
}
