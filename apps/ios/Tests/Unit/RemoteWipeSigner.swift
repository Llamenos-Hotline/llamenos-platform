import CryptoKit
import Foundation
@testable import Llamenos

/// A server that signs remote wipes: a real Ed25519 key, made for the test, over the server's
/// exact format (`sendSignedWipeToUser` in `apps/worker/lib/ws-manager.ts`).
struct RemoteWipeSigner {
    private let key = Curve25519.Signing.PrivateKey()

    var pubkeyHex: String { Self.hex(key.publicKey.rawRepresentation) }

    /// The signature over a wipe of `target` at `ts` (Unix milliseconds).
    func sign(target: String, ts: Int64) throws -> String {
        Self.hex(try key.signature(for: Data("1:device:wipe:\(target):\(ts)".utf8)))
    }

    /// The frame the server sends to wipe `target`.
    func frame(
        target: String, ts: Int64, reason: String = "admin-erasure", targetField: String = "targetUserId"
    ) throws -> String {
        let sig = try sign(target: target, ts: ts)
        return #"{"type":"device:wipe","\#(targetField)":"\#(target)","reason":"\#(reason)","# +
            #""timestamp":"2026-01-01T00:00:00.000Z","sig":"\#(sig)","ts":\#(ts)}"#
    }

    static func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    private static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
}
