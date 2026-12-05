import Foundation
import Testing
@testable import Llamenos

/// A hub ban's free-text reason is sealed on the device to the hub's admins and opened on
/// the device (#2191). The crate does the cryptography; these pin what iOS does around it.
struct BanReasonTests {
    private let admin = String(repeating: "a1", count: 32)

    private var readers: [String] { [admin] }

    private func unlockedCrypto() throws -> CryptoService {
        let crypto = CryptoService()
        _ = try crypto.generateDeviceKeys(deviceId: UUID().uuidString, pin: "12345678")
        return crypto
    }

    @Test func aReasonSealedToTheHubAdminsOpensOnThisDevice() async throws {
        let crypto = try unlockedCrypto()
        let sealed = try #require(
            try await BanReason.seal("  Threatening language  ", crypto: crypto) { readers }
        )

        #expect(!sealed.encryptedContent.contains("Threatening"), "the ciphertext is not the text")
        #expect(sealed.envelopes.contains { $0.pubkey == admin }, "the hub admin is a reader")
        #expect(
            sealed.envelopes.contains { $0.pubkey == crypto.encryptionPubkeyHex },
            "the author's own device is a reader, added by the crate"
        )
        #expect(BanReason.open(sealed, with: crypto) == .text("Threatening language"))
    }

    @Test func noReasonIsNothingToSealAndAskedNoReaders() async throws {
        let crypto = try unlockedCrypto()
        let sealed = try await BanReason.seal("   ", crypto: crypto) {
            Issue.record("an empty reason must not resolve readers")
            return []
        }
        #expect(sealed == nil)
        #expect(BanReason.open(nil, with: crypto) == nil)
    }

    @Test func aHubWithNoAdminReaderRefusesTheReason() async throws {
        let crypto = try unlockedCrypto()
        await #expect(throws: RecordReadersError.noAdminReader) {
            _ = try await BanReason.seal("spam", crypto: crypto) { throw RecordReadersError.noAdminReader }
        }
    }

    @Test func aReasonWithNoEnvelopeForThisDeviceReadsAsEncrypted() async throws {
        let author = try unlockedCrypto()
        let sealed = try #require(try await BanReason.seal("spam", crypto: author) { readers })
        let someoneElse = try unlockedCrypto()

        #expect(BanReason.open(sealed, with: someoneElse) == .unreadable)
    }

    /// The label is part of what Rust authenticates: a ban reason is not a shift field,
    /// whatever envelope it travels in.
    @Test func aBanReasonDoesNotOpenAsAShiftField() async throws {
        let crypto = try unlockedCrypto()
        let sealed = try #require(try await BanReason.seal("spam", crypto: crypto) { readers })

        #expect(OpenedShiftField.open(sealed, as: .availabilityReason, with: crypto) == .unreadable)
        #expect(OpenedShiftField.open(sealed, as: .overrideNote, with: crypto) == .unreadable)
    }
}
