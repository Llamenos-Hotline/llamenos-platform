import XCTest
@testable import Llamenos

/// A role change signs a grant for the member's key, so the admin confirms it with that
/// key's fingerprint on screen (#3971). The fingerprint lives in the confirmation, not in
/// every row of the volunteers list, where it and its hint tripled each row's height.
final class RoleChangeConfirmationTests: XCTestCase {

    private let fingerprint = "12345 67890 13579 24680 11223 34455"

    func testAChangeToAnotherRoleCarriesTheFingerprintToCompare() throws {
        let change = try XCTUnwrap(
            RoleChangeConfirmation(current: .volunteer, requested: .admin, fingerprint: fingerprint)
        )
        XCTAssertEqual(change.requested, .admin)
        XCTAssertEqual(change.fingerprint, fingerprint)
        let lines = change.message.components(separatedBy: "\n")
        XCTAssertTrue(lines.contains(fingerprint), "The fingerprint is a line of its own, every digit shown")
        XCTAssertTrue(
            lines.contains(NSLocalizedString("hub_chain_fingerprint_compare", comment: "")),
            "The message says to compare it before changing the role"
        )
    }

    func testTheRoleTheMemberHoldsNeedsNoConfirmation() {
        XCTAssertNil(RoleChangeConfirmation(current: .admin, requested: .admin, fingerprint: fingerprint))
    }

    func testAKeyTheCrateRefusesIsNeverConfirmedForAGrant() {
        XCTAssertNil(RoleChangeConfirmation(current: .volunteer, requested: .admin, fingerprint: nil))
    }
}
