import XCTest
@testable import Llamenos

/// A role change signs a grant for the member's key, so the admin confirms it with that
/// key's fingerprint on screen (#3971). The fingerprint lives in the confirmation, not in
/// every row of the volunteers list, where it and its hint tripled each row's height.
final class RoleChangeConfirmationTests: XCTestCase {

    private let pubkey = String(repeating: "ab", count: 32)
    private let fingerprint = "12345 67890 13579 24680 11223 34455"

    private func confirmation(
        _ roleId: String, held: Set<String>, fingerprintOf: ((String) -> String?)? = nil
    ) -> RoleChangeConfirmation? {
        RoleChangeConfirmation(
            pubkey: pubkey, roleId: roleId, roleName: roleId, held: held,
            fingerprintOf: fingerprintOf ?? { $0 == self.pubkey ? self.fingerprint : nil }
        )
    }

    func testAGrantCarriesTheFingerprintToCompare() throws {
        let change = try XCTUnwrap(confirmation("role-b", held: ["role-a"]))
        XCTAssertTrue(change.grants)
        XCTAssertFalse(change.removesFromHub)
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
        let change = try XCTUnwrap(confirmation("role-b", held: []) { asked.append($0); return self.fingerprint })
        XCTAssertEqual(asked, [pubkey], "The fingerprint shown is the one of the key being signed for")
        XCTAssertEqual(change.pubkey, pubkey)
    }

    func testAKeyTheCrateRefusesIsNeverConfirmedForAGrant() {
        XCTAssertNil(confirmation("role-a", held: [], fingerprintOf: { _ in nil }))
    }

    /// Taking a role away signs nothing for the key, so a refused key can still lose it.
    func testARoleCanBeTakenFromAKeyTheCrateRefuses() throws {
        let change = try XCTUnwrap(confirmation("role-a", held: ["role-a", "role-b"], fingerprintOf: { _ in nil }))
        XCTAssertFalse(change.grants)
        XCTAssertFalse(change.removesFromHub)
    }

    func testTakingTheOnlyRoleSaysItRemovesThemFromTheHub() throws {
        let change = try XCTUnwrap(confirmation("role-a", held: ["role-a"]))
        XCTAssertTrue(change.removesFromHub)
        XCTAssertEqual(change.message, NSLocalizedString("admin_member_remove_message", comment: ""))
    }
}
