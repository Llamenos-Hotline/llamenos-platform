import Foundation
import XCTest
@testable import Llamenos

/// #3468 item 2 — does a phone find an envelope the desktop addressed by the author's
/// account (Ed25519 signing) key while sealing it to the device's X25519 key?
///
/// The desktop's `encryptMessage` (`src/client/lib/platform.ts`) writes exactly that for
/// the author's own copy: the `message-key` content layer, the key wrapped to the X25519
/// key `resolveEncryptionPubkey` maps the account key to, and the envelope's `pubkey` left
/// as the account key. A phone can only ever open it when it holds the same device secrets
/// (a restored or linked identity); the question is whether it then finds it.
///
/// It does: the crate's stored-record reader accepts either of the device's two keys as the
/// address. Case records (which events are) never carry that address at all — the crate
/// seals them to X25519 keys only (`case_record::seal_as_device`).
final class DesktopAddressedEnvelopeTests: XCTestCase {

    override func setUp() {
        super.setUp()
        CryptoService().lock()
    }

    override func tearDown() {
        CryptoService().lock()
        super.tearDown()
    }

    func testAnEnvelopeAddressedByTheAccountKeyOpensOnThePhone() throws {
        let phone = CryptoService()
        _ = try phone.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        let encryptionPubkey = try XCTUnwrap(phone.encryptionPubkeyHex)
        let accountPubkey = try XCTUnwrap(phone.signingPubkeyHex)
        XCTAssertNotEqual(encryptionPubkey, accountPubkey)

        let plaintext = "written on the desktop"
        let plaintextHex = plaintext.utf8.map { String(format: "%02x", $0) }.joined()
        let sealed = try mobileContentSeal(shape: .messageKey, plaintextHex: plaintextHex)
        let wrap = try mobileShapeSeal(
            shape: .messageKey,
            recipientPubkeyHex: encryptionPubkey,
            aadFields: [],
            plaintextHex: sealed[1]
        )

        let opened = try phone.decryptMessage(
            encryptedContent: sealed[0],
            readerEnvelopes: [RecipientEnvelope(ct: wrap.ct, enc: wrap.enc, pubkey: accountPubkey)]
        )

        XCTAssertEqual(opened, plaintext)
    }
}
