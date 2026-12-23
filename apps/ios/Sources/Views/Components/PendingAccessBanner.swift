import SwiftUI

/// The pending member's view (#3133): for each hub this user redeemed an invite
/// into and no admin device has signed them into yet, "waiting for an admin to
/// confirm your access" — the waiting state, not a stripped UI. It re-asks every
/// 30 seconds, so the notice goes once an admin's device signs them in.
struct PendingAccessBanner: View {
    let apiService: APIService
    /// This device's own key, for the fingerprint the member reads to the admin approving
    /// them (#3971) — the key the device holds, never the server's answer about who this is.
    let cryptoService: CryptoService

    @State private var pending: [PendingHub] = []

    var body: some View {
        VStack(spacing: 0) {
            ForEach(pending, id: \.hubID) { hub in
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: "hourglass").foregroundStyle(.secondary).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(NSLocalizedString("hub_chain_pending_title", comment: "Waiting for an admin to confirm your access"))
                            .font(.subheadline.weight(.semibold))
                        Text(L10n.format("hub_chain_pending_body", comment: "You joined a hub; an admin's device will confirm your access", hub.hubName))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        if let own = cryptoService.signingPubkeyHex {
                            MemberFingerprintView(
                                fingerprint: try? cryptoService.memberKeyFingerprint(signingPubkeyHex: own),
                                hint: NSLocalizedString("hub_chain_fingerprint_own", comment: "Read your fingerprint to the admin")
                            )
                        }
                    }
                    Spacer()
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
                .background(Color.secondary.opacity(0.08))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("pending-access-hub")
            }
        }
        .task {
            while !Task.isCancelled {
                if let response: MyPendingHubsResponse = try? await apiService.request(method: "GET", path: "/api/hubs/pending") {
                    pending = response.pending
                }
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }
}
