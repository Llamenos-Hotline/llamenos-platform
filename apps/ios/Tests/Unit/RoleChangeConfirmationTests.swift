import XCTest
@testable import Llamenos

/// A role change signs a grant for the member's key, so the admin confirms it with that
/// key's fingerprint on screen (#3971). The fingerprint lives in the confirmation, not in
/// every row of the volunteers list, where it and its hint tripled each row's height.
final class RoleChangeConfirmationTests: XCTestCase {

    private let pubkey = String(repeating: "ab", count: 32)
    private let fingerprint = "12345 67890 13579 24680 11223 34455"

    func testAChangeToAnotherRoleCarriesTheFingerprintToCompare() throws {
        let change = try XCTUnwrap(RoleChangeConfirmation(
            pubkey: pubkey, current: .volunteer, requested: .admin,
            fingerprintOf: { $0 == self.pubkey ? self.fingerprint : nil }
        ))
        XCTAssertEqual(change.requested, .admin)
        XCTAssertEqual(change.fingerprint, fingerprint)
        let lines = change.message.components(separatedBy: "\n")
        XCTAssertTrue(lines.contains(fingerprint), "The fingerprint is a line of its own, every digit shown")
        XCTAssertTrue(
            lines.contains(NSLocalizedString("hub_chain_fingerprint_compare", comment: "")),
            "The message says to compare it before changing the role"
        )
    }

    /// What is confirmed is signed: the change names the key whose fingerprint it shows.
    func testTheChangeIsBoundToTheKeyItFingerprinted() throws {
        var asked: [String] = []
        let change = try XCTUnwrap(RoleChangeConfirmation(
            pubkey: pubkey, current: .volunteer, requested: .admin,
            fingerprintOf: { asked.append($0); return self.fingerprint }
        ))
        XCTAssertEqual(asked, [pubkey], "The fingerprint shown is the one of the key being signed for")
        XCTAssertEqual(change.pubkey, pubkey)
    }

    func testTheRoleTheMemberHoldsNeedsNoConfirmation() {
        XCTAssertNil(RoleChangeConfirmation(
            pubkey: pubkey, current: .admin, requested: .admin, fingerprintOf: { _ in self.fingerprint }
        ))
    }

    func testAKeyTheCrateRefusesIsNeverConfirmedForAGrant() {
        XCTAssertNil(RoleChangeConfirmation(
            pubkey: pubkey, current: .volunteer, requested: .admin, fingerprintOf: { _ in nil }
        ))
    }
}
