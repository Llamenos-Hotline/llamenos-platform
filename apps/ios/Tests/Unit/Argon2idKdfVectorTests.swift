import XCTest
@testable import Llamenos

/// The crate's Argon2id known answers (`packages/crypto/tests/fixtures/argon2id-kdf-vectors.json`,
/// #3281, #4052) through the entry points this app really calls. Every blob in a vector is sealed
/// under the Argon2id key its parameter set derives.
///
/// The XCFramework is a production build (64 MiB, 3 passes, 4 lanes; its lanes run on the crate's
/// own thread pool).
/// - **Unlock** (`CryptoService.unlockWithPin`, i.e. `mobileUnlock` → `unlock_device_keys`) derives
///   at the BUILD's parameters. So every production `deviceKeys` blob opens, to the vector's device,
///   and the `test-kdf` one is refused as a wrong PIN.
/// - **Restore** (`CryptoService.restoreBackup`, i.e. `mobileRestoreBackupAndLoad` → `open_backup`)
///   derives at the parameters the backup file records. So every vector's backup restores: the
///   production, test-kdf, 8-lane and 3-lane sets.
/// - `decryptWithPin` is exported but no app unlocks with it. It follows the unlock rule.
///
/// A moved Argon2id output (a different implementation, or a thread count leaking into the result)
/// fails here before it locks a single stored key out.
final class Argon2idKdfVectorTests: XCTestCase {

    private struct Fixture: Decodable {
        struct Vector: Decodable {
            let paramSet: String
            let credential: String
            let mCostKib: UInt32
            let tCost: UInt32
            let pCost: UInt32
            let pinBlob: EncryptedKeyData?
            let keyMaterial: String?
            let deviceKeys: EncryptedDeviceKeys?
            let backupJson: String
            let deviceState: DeviceKeyState
        }
        let vectors: [Vector]
    }

    private func load() throws -> Fixture {
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir.deleteLastPathComponent() }   // Unit, Tests, ios, apps, <repo>
        let url = dir.appendingPathComponent("packages/crypto/tests/fixtures/argon2id-kdf-vectors.json")
        return try JSONDecoder().decode(Fixture.self, from: try Data(contentsOf: url))
    }

    private func pubkeys(_ state: DeviceKeyState) -> [String] {
        [state.signingPubkeyHex, state.encryptionPubkeyHex, state.kemPubkeyHex]
    }

    func testTheProductionUnlockOpensEveryProductionBlobAndRefusesTheTestKdfOne() throws {
        let f = try load()
        var opened = 0
        var refused = 0
        for v in f.vectors {
            guard let blob = v.deviceKeys else { continue }
            let service = CryptoService()
            defer { service.lock() }
            if v.paramSet == "production" {
                let state = try service.unlockWithPin(data: blob, pin: v.credential)
                XCTAssertEqual(pubkeys(state), pubkeys(v.deviceState), v.credential)
                opened += 1
            } else {
                XCTAssertThrowsError(try service.unlockWithPin(data: blob, pin: v.credential)) { error in
                    guard case .WrongPin = error as? CryptoError else {
                        return XCTFail("\(v.paramSet): expected WrongPin, got \(error)")
                    }
                }
                refused += 1
            }
        }
        XCTAssertGreaterThanOrEqual(opened, 1, "no production device-key blob")
        XCTAssertGreaterThanOrEqual(refused, 1, "no test-kdf device-key blob")
    }

    func testTheProductionRestoreRunsEveryParameterSetTheBackupRecords() throws {
        let f = try load()
        var restoredSets: [String] = []
        for v in f.vectors {
            let set = "\(v.paramSet) \(v.mCostKib)/\(v.tCost)/\(v.pCost)"
            let service = CryptoService()
            defer { service.lock() }
            let restored = try service.restoreBackup(
                backupJson: v.backupJson, credential: v.credential, isRecoveryKey: false,
                newPin: "13572468", deviceId: "argon2id-kat-restored"
            )
            XCTAssertEqual(pubkeys(restored.state), pubkeys(v.deviceState), set)
            restoredSets.append(set)
        }
        XCTAssertTrue(restoredSets.contains("production 65536/3/4"), "no production backup: \(restoredSets)")
        XCTAssertTrue(restoredSets.contains("test-kdf 1024/1/1"), "no test-kdf backup: \(restoredSets)")
    }

    func testDecryptWithPinOpensEveryProductionBlobAndRefusesTheTestKdfOne() throws {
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
