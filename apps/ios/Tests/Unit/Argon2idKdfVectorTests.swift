import XCTest
@testable import Llamenos

/// The crate's Argon2id known answers (`packages/crypto/tests/fixtures/argon2id-kdf-vectors.json`,
/// #3281) through this app's production PIN reader, `decryptWithPin` over UniFFI.
///
/// Each `pinBlob` is sealed under the Argon2id key its parameter set derives. The
/// XCFramework is a production build (64 MiB, 3 passes, 4 lanes — its lanes run on
/// the crate's own thread pool), so every production blob opens to its
/// `keyMaterial` and the `test-kdf` blob is refused as a wrong PIN. A moved
/// Argon2id output — a different implementation, or a thread count leaking into
/// the result — fails here before it locks a single stored key out.
final class Argon2idKdfVectorTests: XCTestCase {

    private struct Fixture: Decodable {
        struct Vector: Decodable {
            let paramSet: String
            let credential: String
            let pinBlob: EncryptedKeyData?
            let keyMaterial: String?
        }
        let vectors: [Vector]
    }

    private func load() throws -> Fixture {
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir.deleteLastPathComponent() }   // Unit, Tests, ios, apps, <repo>
        let url = dir.appendingPathComponent("packages/crypto/tests/fixtures/argon2id-kdf-vectors.json")
        return try JSONDecoder().decode(Fixture.self, from: try Data(contentsOf: url))
    }

    func testThePinReaderOpensEveryProductionBlobAndRefusesTheTestKdfOne() throws {
        let f = try load()
        var opened = 0
        var refused = 0
        for v in f.vectors {
            guard let blob = v.pinBlob else { continue }
            if v.paramSet == "production" {
                XCTAssertEqual(try decryptWithPin(data: blob, pin: v.credential), v.keyMaterial, v.credential)
                opened += 1
            } else {
                XCTAssertThrowsError(try decryptWithPin(data: blob, pin: v.credential)) { error in
                    guard case .WrongPin = error as? CryptoError else {
                        return XCTFail("\(v.paramSet): expected WrongPin, got \(error)")
                    }
                }
                refused += 1
            }
        }
        XCTAssertGreaterThanOrEqual(opened, 1, "no production blob")
        XCTAssertGreaterThanOrEqual(refused, 1, "no test-kdf blob")
    }
}
