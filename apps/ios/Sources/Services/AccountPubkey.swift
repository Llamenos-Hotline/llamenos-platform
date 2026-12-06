import Foundation

/// A user's account id: the Ed25519 **signing** pubkey that names them to the server.
///
/// Two 32-byte hex strings identify a person on this protocol and they look identical:
///
/// - the Ed25519 signing key, which is `users.pubkey` and the id every access check and
///   `records.assigned_to` compares against; and
/// - the X25519 device encryption key, which an envelope is sealed TO and which belongs to
///   a single device, never to a user.
///
/// Sending the second where the first belongs does not fail. `POST /api/records` stored the
/// device key as the record's assignee, which names a user that does not exist: the
/// assignment granted nothing and no ownership check ever matched it (#1683). This type is
/// the only way to put a user id on the wire, and `CryptoService.accountPubkey` is the only
/// place that makes one from this device, so the encryption key cannot be passed by mistake.
/// The worker's equivalent is `Ed25519AuthPubkey` in `apps/worker/lib/hpke-recipient.ts`.
struct AccountPubkey: Hashable, Sendable, Codable {
    let hex: String

    /// Nil unless `hex` is 64 hex digits; the value is lowercased, as the server stores it.
    init?(hex: String) {
        let lowered = hex.lowercased()
        guard lowered.utf8.count == 64,
              lowered.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) })
        else { return nil }
        self.hex = lowered
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        guard let key = AccountPubkey(hex: raw) else {
            throw DecodingError.dataCorruptedError(
                in: container, debugDescription: "an account pubkey is 64 hex digits"
            )
        }
        self = key
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(hex)
    }
}
