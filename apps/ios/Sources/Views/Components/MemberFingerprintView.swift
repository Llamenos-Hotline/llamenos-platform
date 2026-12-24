import SwiftUI

/// A member's key fingerprint (#3971): six five-digit groups derived in the crate
/// (``CryptoService/memberKeyFingerprint(signingPubkeyHex:)``). The admin's screen shows it
/// for the key about to be signed for and the member's device for its own key, and the two
/// people compare. `nil` is a key the crate refused, said as such rather than left blank.
struct MemberFingerprintView: View {
    let fingerprint: String?
    var hint: String?

    var body: some View {
        if let fingerprint {
            VStack(alignment: .leading, spacing: 2) {
                Text(NSLocalizedString("hub_chain_fingerprint_label", comment: "Key fingerprint"))
                    .font(.caption).foregroundStyle(.secondary)
                Text(fingerprint).font(.system(.body, design: .monospaced))
                if let hint {
                    Text(hint).font(.footnote).foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("member-fingerprint")
        } else {
            Text(NSLocalizedString("hub_chain_fingerprint_invalid", comment: "Not a valid device key"))
                .font(.footnote).foregroundStyle(.red)
                .accessibilityIdentifier("member-fingerprint-invalid")
        }
    }
}

/// This user's own fingerprint, for the member to read to an admin who is approving them
/// or changing their roles (#3971). The key is the identity key of the user sigchain this
/// device verified (``DeviceIdentityService/verifiedUserPubkey()``) — the key an admin's
/// grants seal under — never the server's answer about who this user is: a server that
/// named another key would otherwise have the member read out the number of the key it
/// wants approved. Nothing is shown before this device has verified its user's chain.
struct OwnKeyFingerprintView: View {
    let cryptoService: CryptoService
    let deviceIdentityService: DeviceIdentityService

    var body: some View {
        if let own = deviceIdentityService.verifiedUserPubkey() {
            MemberFingerprintView(
                fingerprint: try? cryptoService.memberKeyFingerprint(signingPubkeyHex: own),
                hint: NSLocalizedString("hub_chain_fingerprint_own", comment: "Read your fingerprint to an admin")
            )
            .accessibilityIdentifier("own-key-fingerprint")
        }
    }
}
