import Foundation

/// A new case's summary, sealed for everyone who may read it. The one place iOS builds it,
/// for a case created by hand and for a case made from a report.
struct SealedCaseSummary: Sendable {
    let encryptedContent: String
    let envelopes: [RecipientEnvelope]

    /// Seal `title` and `description` to the `summary` tier the server names for this case
    /// type and `assignedTo`: every member who may see the case exists, plus this device and
    /// an admin. A failed lookup falls back to this device and the hub's admins, and a hub
    /// with no admin able to read refuses the write (RecordReaders.swift). `hubId` is the hub
    /// the case will be filed in: the caller reads it once and posts the case there.
    ///
    /// The status and severity are the entity type's VALUES and live only here: the server
    /// never receives them (#2779).
    @MainActor
    static func seal(
        title: String,
        description: String,
        entityType: EntityType,
        assignedTo: [AccountPubkey],
        hubId: String,
        apiService: APIService,
        cryptoService: CryptoService
    ) async throws -> SealedCaseSummary {
        guard cryptoService.isUnlocked, let author = cryptoService.encryptionPubkeyHex else {
            throw CryptoServiceError.noKeyLoaded
        }
        let readers = try await RecordReaderSet.creationReaders(
            author: author,
            adminReaders: { try await HubAdminReaders.resolve(apiService: apiService, hubId: hubId) }
        ) {
            try await RecordReaderSet.lookupCreationTiers(
                apiService: apiService,
                hubId: hubId,
                entityTypeId: entityType.id,
                assignedTo: assignedTo
            )
        }

        var summary = [
            "title": title,
            "description": description,
            "status": entityType.defaultStatus,
        ]
        if let severity = entityType.defaultSeverity { summary["severity"] = severity }
        let summaryJSON = String(decoding: try JSONEncoder().encode(summary), as: UTF8.self)

        let sealed = try cryptoService.sealCase(purpose: .summary, plaintext: summaryJSON, readerPubkeys: readers.summary)
        return SealedCaseSummary(encryptedContent: sealed.encryptedContent, envelopes: sealed.envelopes)
    }
}
