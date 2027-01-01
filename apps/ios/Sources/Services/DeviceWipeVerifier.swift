import Foundation

/// A remote wipe command that has passed ``DeviceWipeVerifier``: the only shape in which a
/// wipe ever reaches the code that destroys this device's keys.
struct DeviceWipeCommand: Equatable, Sendable {
    /// The server's wipe reason (`user-erasure`, `device-revocation`, `admin-erasure`).
    /// Display only: the server's signature does not cover it.
    let reason: String
}

/// Decides whether a relay `device:wipe` frame is a genuine wipe aimed at this device (#4294).
/// The same checks as Android's `DeviceWipeVerifier` and desktop's.
///
/// The server sends the wipe as a top-level relay frame, not an encrypted hub event
/// (`apps/worker/lib/ws-manager.ts` `sendSignedWipeToUser`):
///
///   `{type:"device:wipe", targetUserId?, targetDevicePubkey?, reason, timestamp, sig, ts}`
///
/// where `sig` is the server's Ed25519 signature over the UTF-8 string
/// `"{WS_PROTOCOL_VERSION}:device:wipe:{target}:{ts}"` and `target` is the key the server
/// routed the frame by: the signing pubkey this device authenticated the relay socket with.
/// Verifying against OUR OWN authenticated pubkey binds the command to this device, so a wipe
/// signed for anyone else fails.
///
/// Every check fails closed. A command that cannot be verified (no advertised server key, no
/// authenticated identity, a bad or missing signature, a stale timestamp, a target that names
/// another device) is dropped.
///
/// Kept apart from the relay client and the wipe itself so the signed wipe statements of #3476
/// can replace it whole.
enum DeviceWipeVerifier {
    /// `WS_PROTOCOL_VERSION` in `packages/protocol/schemas/ws-messages.ts`.
    static let wsProtocolVersion = 1

    /// A wipe older than this is refused, bounding replay of a captured frame.
    static let maxAgeMs: Int64 = 5 * 60 * 1000

    /// Tolerated clock skew for a timestamp in the future (`packages/crypto/src/erasure.rs`).
    static let clockSkewMs: Int64 = 30_000

    /// - Parameters:
    ///   - frame: the parsed top-level relay frame (its `type` is `device:wipe`).
    ///   - devicePubkey: the signing pubkey this device authenticated the socket with.
    ///   - serverPubkey: the server's Ed25519 key, from `GET /api/config`.
    ///   - verifySignature: Ed25519 verify over (messageHex, signatureHex, pubkeyHex).
    /// - Returns: the verified command, or nil when any check fails.
    static func verify(
        frame: [String: Any],
        devicePubkey: String?,
        serverPubkey: String?,
        nowMs: Int64,
        verifySignature: (_ messageHex: String, _ signatureHex: String, _ pubkeyHex: String) -> Bool
    ) -> DeviceWipeCommand? {
        guard let devicePubkey, !devicePubkey.isEmpty,
              let serverPubkey, !serverPubkey.isEmpty,
              let sig = frame["sig"] as? String, !sig.isEmpty,
              let ts = frame["ts"] as? Int64, ts >= 0
        else { return nil }

        // A target the frame names must be this device. Neither field is covered by the
        // signature, but a mismatch means the command is not for us.
        for field in ["targetDevicePubkey", "targetUserId"] {
            if let named = frame[field], named as? String != devicePubkey { return nil }
        }

        guard ts <= nowMs + clockSkewMs, nowMs - ts <= maxAgeMs else { return nil }

        let message = "\(wsProtocolVersion):device:wipe:\(devicePubkey):\(ts)"
        let messageHex = message.utf8.map { String(format: "%02x", $0) }.joined()
        guard verifySignature(messageHex, sig, serverPubkey) else { return nil }

        return DeviceWipeCommand(reason: frame["reason"] as? String ?? "")
    }
}
