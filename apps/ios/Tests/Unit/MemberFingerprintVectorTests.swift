import XCTest
@testable import Llamenos

/// `packages/crypto/tests/fixtures/member-fingerprint.json` (#3971) through this app's
/// production path: ``CryptoService/memberKeyFingerprint(signingPubkeyHex:)`` over UniFFI.
/// Each positive yields the fingerprint the crate, desktop and Android assert for the same
/// key; each negative fails with its closed rejection code.
final class MemberFingerprintVectorTests: XCTestCase {

    private struct Fixture: Decodable {
        struct Positive: Decodable { let name: String; let signingPubkey: String; let fingerprint: String }
        struct Negative: Decodable { let name: String; let signingPubkey: String; let expect: String }
        let positives: [Positive]
        let negatives: [Negative]
    }

    private func load() throws -> Fixture {
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir.deleteLastPathComponent() }   // Unit, Tests, ios, apps, <repo>
        let url = dir.appendingPathComponent("packages/crypto/tests/fixtures/member-fingerprint.json")
        return try JSONDecoder().decode(Fixture.self, from: try Data(contentsOf: url))
    }

    func testPositivesYieldTheCratesFingerprint() throws {
        let f = try load()
        XCTAssertEqual(f.positives.count, 4)
        for p in f.positives {
            XCTAssertEqual(try CryptoService().memberKeyFingerprint(signingPubkeyHex: p.signingPubkey), p.fingerprint, p.name)
        }
    }

    func testNegativesFailWithTheirCode() throws {
        let f = try load()
        XCTAssertEqual(f.negatives.count, 7)
        for n in f.negatives {
            XCTAssertEqual(
                codeOfFailure { _ = try CryptoService().memberKeyFingerprint(signingPubkeyHex: n.signingPubkey) },
                n.expect,
                n.name
            )
        }
    }
}
