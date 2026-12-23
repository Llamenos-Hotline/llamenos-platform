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
