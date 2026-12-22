import Foundation
import Testing
@testable import Llamenos

/// Who a free-text shift field is sealed to (#2777, #2778).
struct ShiftFieldReadersTests {
    private let admin = String(repeating: "a1", count: 32)
    private let manager = String(repeating: "b2", count: 32)

    /// #2821: a reason is sealed to the availability readers and a note to the
    /// override readers — swapping them would hand each text to the wrong people.
    @Test func eachFieldIsSealedToTheSetThatListsIt() {
        #expect(ShiftFieldReaders.listers(of: .availabilityReason) == .shiftAvailability)
        #expect(ShiftFieldReaders.listers(of: .overrideNote) == .shiftOverrides)
    }

    @Test func noAdminReaderRefusesTheWrite() {
        #expect(throws: ShiftFieldReadersError.noAdminReader) {
            try ShiftFieldReaders.compose(admin: [], others: [manager])
        }
    }

    @Test func adminEntriesThatAreNotX25519KeysDoNotCountAsAnAdmin() {
        #expect(throws: ShiftFieldReadersError.noAdminReader) {
            try ShiftFieldReaders.compose(admin: ["not-a-key", String(repeating: "a", count: 63)], others: [])
        }
    }

    /// A hub whose chain has not adopted `shift-availability` serves an empty second set
    /// (#3949): the reason is sealed to the admins alone, never refused.
    @Test func anEmptySecondSetLeavesTheAdmins() throws {
        #expect(try ShiftFieldReaders.compose(admin: [admin], others: []) == [admin])
    }

    @Test func adminsComeFirstAndKeysAreDeduplicatedCaseInsensitively() throws {
        let readers = try ShiftFieldReaders.compose(admin: [admin.uppercased()], others: [manager, admin])
        #expect(readers == [admin, manager])
    }

    @Test func anUnreadableFieldSaysSoInsteadOfVanishing() {
        #expect(OpenedShiftField.unreadable.displayText.isEmpty == false)
        #expect(OpenedShiftField.text("childcare").displayText == "childcare")
    }

    @Test func noSealedFieldOpensAsNoField() {
        #expect(OpenedShiftField.open(nil, as: .availabilityReason, with: CryptoService()) == nil)
    }

    @Test func aFieldThisDeviceCannotOpenIsUnreadable() {
        let sealed = SealedShiftField(
            encryptedContent: String(repeating: "00", count: 40),
            envelopes: [SharedAdminEnvelope(ct: String(repeating: "11", count: 48), enc: String(repeating: "22", count: 32), pubkey: admin)]
        )
        #expect(OpenedShiftField.open(sealed, as: .overrideNote, with: CryptoService()) == .unreadable)
    }
}
