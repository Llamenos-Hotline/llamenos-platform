import Foundation
import XCTest
@testable import Llamenos

/// #1683 — a user id on the wire is the Ed25519 signing key, never the X25519 device key.
///
/// `AccountPubkey` is the only type the assign, unassign and create-record bodies accept, and
/// `CryptoService.accountPubkey` is the only thing that builds one from this device.
final class AccountPubkeyTests: XCTestCase {

    private let valid = String(repeating: "ab", count: 32)

    override func setUp() {
        super.setUp()
        CryptoService().lock()
    }

    func testAcceptsSixtyFourHexDigitsAndLowercasesThem() {
        XCTAssertEqual(AccountPubkey(hex: valid)?.hex, valid)
        XCTAssertEqual(AccountPubkey(hex: valid.uppercased())?.hex, valid)
    }

    func testRejectsAnythingElse() {
        XCTAssertNil(AccountPubkey(hex: ""))
        XCTAssertNil(AccountPubkey(hex: String(valid.dropLast())))
        XCTAssertNil(AccountPubkey(hex: valid + "ab"))
        XCTAssertNil(AccountPubkey(hex: String(repeating: "zz", count: 32)))
    }

    func testEncodesAsABareStringAndDecodesBackThroughTheSameValidation() throws {
        let key = try XCTUnwrap(AccountPubkey(hex: valid))
        let body = try JSONEncoder().encode(AssignRecordRequest(pubkeys: [key]))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: [String]])
        XCTAssertEqual(json["pubkeys"], [valid], "the wire carries the bare hex string the route compares to users.pubkey")

        let bad = Data(#"{"pubkeys":["not-a-key"]}"#.utf8)
        XCTAssertThrowsError(try JSONDecoder().decode(AssignRecordRequest.self, from: bad))
    }

    func testALockedServiceHasNoAccountPubkey() {
        XCTAssertNil(CryptoService().accountPubkey)
    }
}
