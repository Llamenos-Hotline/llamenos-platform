import Foundation
import XCTest
@testable import Llamenos

/// ``DeviceWipeVerifier`` decides whether a relay frame may destroy this device's keys (#4294).
/// The cases are Android's `DeviceWipeVerifierTest`, one for one, so the two refuse the same
/// frames. Signatures are checked by the crate, as the app checks them.
final class DeviceWipeVerifierTests: XCTestCase {

    private let server = RemoteWipeSigner()
    private let me = String(repeating: "aa", count: 32)
    private let other = String(repeating: "bb", count: 32)
    private let now: Int64 = 1_800_000_000_000
    private let crypto = CryptoService()

    /// The server's key when a test does not say otherwise.
    private func verify(_ frame: String) throws -> DeviceWipeCommand? {
        try verify(frame, devicePubkey: me, serverPubkey: server.pubkeyHex)
    }

    private func verify(_ frame: String, devicePubkey: String?, serverPubkey: String?) throws -> DeviceWipeCommand? {
        DeviceWipeVerifier.verify(
            frame: try XCTUnwrap(JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any]),
            devicePubkey: devicePubkey,
            serverPubkey: serverPubkey,
            nowMs: now,
            verifySignature: { [crypto] message, signature, pubkey in
                (try? crypto.ed25519Verify(messageHex: message, signatureHex: signature, pubkeyHex: pubkey)) ?? false
            }
        )
    }

    func testAWipeSignedByTheServerForThisDeviceIsAccepted() throws {
        XCTAssertEqual(try verify(server.frame(target: me, ts: now)), DeviceWipeCommand(reason: "admin-erasure"))
    }

    func testADeviceRevocationWipeNamingThisDeviceIsAccepted() throws {
        let frame = try server.frame(
            target: me, ts: now, reason: "device-revocation", targetField: "targetDevicePubkey"
        )
        XCTAssertEqual(try verify(frame), DeviceWipeCommand(reason: "device-revocation"))
    }

    /// The frame names no target, so only the signature says whose wipe it is.
    func testAWipeSignedForAnotherDeviceIsRejected() throws {
        let sig = try server.sign(target: other, ts: now)
        XCTAssertNil(try verify(#"{"type":"device:wipe","reason":"x","sig":"\#(sig)","ts":\#(now)}"#))
    }

    func testAFrameNamingAnotherDeviceIsRejectedEvenWhenSignedForThisOne() throws {
        let sig = try server.sign(target: me, ts: now)
        for field in ["targetDevicePubkey", "targetUserId"] {
            XCTAssertNil(
                try verify(#"{"type":"device:wipe","\#(field)":"\#(other)","reason":"x","sig":"\#(sig)","ts":\#(now)}"#),
                field
            )
        }
    }

    /// A target that is there but is no key at all is not this device either.
    func testAFrameWhoseTargetIsNotAKeyIsRejected() throws {
        let sig = try server.sign(target: me, ts: now)
        XCTAssertNil(try verify(#"{"type":"device:wipe","targetUserId":null,"reason":"x","sig":"\#(sig)","ts":\#(now)}"#))
    }

    func testAWipeSignedByAnyKeyOtherThanTheServersIsRejected() throws {
        XCTAssertNil(try verify(RemoteWipeSigner().frame(target: me, ts: now)))
    }

    func testAWipeWhoseTimestampWasAlteredAfterSigningIsRejected() throws {
        let frame = try server.frame(target: me, ts: now - 1_000)
            .replacingOccurrences(of: #""ts":\#(now - 1_000)"#, with: #""ts":\#(now)"#)
        XCTAssertTrue(frame.contains(#""ts":\#(now)"#), "the frame must carry the altered timestamp")
        XCTAssertNil(try verify(frame))
    }

    func testAStaleWipeIsRejectedAndOneAtTheLimitIsNot() throws {
        XCTAssertNil(try verify(server.frame(target: me, ts: now - DeviceWipeVerifier.maxAgeMs - 1)))
        XCTAssertNotNil(try verify(server.frame(target: me, ts: now - DeviceWipeVerifier.maxAgeMs)))
    }

    func testAWipeFromTheFutureBeyondClockSkewIsRejectedAndOneWithinItIsNot() throws {
        XCTAssertNil(try verify(server.frame(target: me, ts: now + DeviceWipeVerifier.clockSkewMs + 1)))
        XCTAssertNotNil(try verify(server.frame(target: me, ts: now + DeviceWipeVerifier.clockSkewMs)))
    }

    func testWithoutTheServerKeyNoWipeIsAccepted() throws {
        let frame = try server.frame(target: me, ts: now)
        XCTAssertNil(try verify(frame, devicePubkey: me, serverPubkey: nil))
        XCTAssertNil(try verify(frame, devicePubkey: me, serverPubkey: ""))
    }

    func testWithoutAnAuthenticatedIdentityNoWipeIsAccepted() throws {
        let frame = try server.frame(target: me, ts: now)
        XCTAssertNil(try verify(frame, devicePubkey: nil, serverPubkey: server.pubkeyHex))
        XCTAssertNil(try verify(frame, devicePubkey: "", serverPubkey: server.pubkeyHex))
    }

    func testAFrameMissingItsSignatureOrTimestampIsRejected() throws {
        let sig = try server.sign(target: me, ts: now)
        XCTAssertNil(try verify(#"{"type":"device:wipe","targetUserId":"\#(me)","reason":"x","ts":\#(now)}"#))
        XCTAssertNil(try verify(#"{"type":"device:wipe","targetUserId":"\#(me)","reason":"x","sig":"\#(sig)"}"#))
    }
}
