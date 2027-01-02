import Foundation

/// A status change to a record — a case or an event. The status lives only in the sealed
/// summary, so changing it re-seals the WHOLE summary with the new status VALUE and files the
/// transition as a sealed status-change entry. Nothing about the status travels in the clear
/// (#2779).
enum RecordStatusChange {

    /// - Parameters:
    ///   - hubId: The hub the record belongs to.
    ///   - current: The record's summary as opened from its current ciphertext: a summary this
    ///     device cannot open must never be overwritten with a blank one, and keys this client
    ///     does not read are carried over.
    /// - Returns: The record as the server now holds it.
    @MainActor
    @discardableResult
    static func apply(
        newStatus: String,
        to recordId: String,
        inHub hubId: String,
        current: DecryptedSummary,
        apiService: APIService,
        cryptoService: CryptoService
    ) async throws -> SharedRecordListResponseRecord {
        guard cryptoService.isUnlocked, let author = cryptoService.encryptionPubkeyHex else {
            throw CryptoServiceError.noKeyLoaded
        }
        let readers = try await RecordReaderSet.existingRecordReaders(
            author: author,
            adminReaders: { try await HubAdminReaders.resolve(apiService: apiService, hubId: hubId) }
        ) {
            try await RecordReaderSet.lookupRecordTiers(apiService: apiService, hubId: hubId, recordId: recordId)
        }

        var summary = current.json
        summary["status"] = newStatus
        let summaryJSON = String(decoding: try JSONSerialization.data(withJSONObject: summary), as: UTF8.self)
        let sealedSummary = try cryptoService.sealCase(
            purpose: .summary,
            plaintext: summaryJSON,
            readerPubkeys: readers.summary
        )
        let sealedChange = try cryptoService.sealCase(
            purpose: .comment,
            plaintext: try CaseTriage.statusChangePlaintext(previous: current.status, next: newStatus),
            readerPubkeys: readers.summary
        )
        func wire(_ envelopes: [RecipientEnvelope]) -> [SharedAdminEnvelope] {
            envelopes.map { SharedAdminEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey) }
        }

        return try await apiService.request(
            method: "PATCH", path: APIService.hubPath(hubId, "/api/records/\(recordId)"),
            wireBody: UpdateRecordRequest(
                encryptedSummary: sealedSummary.encryptedContent,
                summaryEnvelopes: wire(sealedSummary.envelopes),
                statusChangeTypeHash: CaseTriage.statusChangeType,
                statusChangeContent: sealedChange.encryptedContent,
                statusChangeEnvelopes: wire(sealedChange.envelopes)
            )
        )
    }
}
