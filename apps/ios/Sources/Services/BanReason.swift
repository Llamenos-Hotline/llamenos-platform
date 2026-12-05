import Foundation

/// A hub ban's free-text reason (#2191): sealed on this device to the hub's admin
/// readers before it leaves the phone, opened on this device for display.
///
/// The server stores ciphertext only. A platform-wide ban has no reader set to seal
/// to, so it carries no reason at all and nothing here applies to it.
enum BanReason {

    /// Seal `text` for the hub's admins (plus this device, which Rust always adds).
    ///
    /// - Parameter hubId: The hub the ban lives in. `nil` is the hub being browsed,
    ///   for a ban that does not exist yet; a ban on a call uses the call's own hub.
    /// - Returns: `nil` for an empty reason — the ban simply carries none.
    /// - Throws: ``RecordReadersError/noAdminReader`` when no admin of the hub could
    ///   read it, or the hub-chain gate's refusal. The caller keeps the typed text on
    ///   screen and says why; it never seals to another key.
    static func seal(
        _ text: String,
        crypto: CryptoService,
        adminReaders: () async throws -> [String]
    ) async throws -> SealedShiftField? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return try crypto.sealBanReason(plaintext: trimmed, readerPubkeys: try await adminReaders())
    }

    /// How a sealed reason reads on this device; `nil` when the ban carries none.
    static func open(_ sealed: SealedShiftField?, with crypto: CryptoService) -> OpenedShiftField? {
        guard let sealed else { return nil }
        guard let text = try? crypto.openBanReason(sealed) else { return .unreadable }
        return text.isEmpty ? nil : .text(text)
    }
}
