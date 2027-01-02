import Foundation

/// A new record's summary, sealed for everyone who may read it. The one place iOS builds it:
/// for a case created by hand, a case made from a report, and an event.
struct SealedCaseSummary: Sendable {
    let encryptedContent: String
    let envelopes: [RecipientEnvelope]

    /// Seal `title` and `description` to the `summary` tier the server names for this entity
    /// type and `assignedTo`: every member who may see the record exists, plus this device and
    /// an admin. A failed lookup falls back to this device and the hub's admins, and a hub
    /// with no admin able to read refuses the write (RecordReaders.swift).
    ///
    /// The status and severity are the entity type's VALUES and live only here: the server
    /// never receives them (#2779). So do an event's dates and place.
    ///
    /// - Parameter hubId: The hub the record is written to; `nil` is the hub being browsed.
    @MainActor
    static func seal(
        title: String,
        description: String,
        entityType: EntityType,
        assignedTo: [AccountPubkey],
        startDate: String? = nil,
        endDate: String? = nil,
        location: String? = nil,
        hubId: String? = nil,
        apiService: APIService,
        cryptoService: CryptoService
    ) async throws -> SealedCaseSummary {
        guard cryptoService.isUnlocked, let author = cryptoService.encryptionPubkeyHex else {
            throw CryptoServiceError.noKeyLoaded
        }
        let hub = try hubId ?? apiService.activeHubIdOrThrow()
        let readers = try await RecordReaderSet.creationReaders(
            author: author,
            adminReaders: { try await HubAdminReaders.resolve(apiService: apiService, hubId: hub) }
        ) {
            try await RecordReaderSet.lookupCreationTiers(
                apiService: apiService,
                hubId: hub,
                entityTypeId: entityType.id,
                assignedTo: assignedTo
            )
        }

        let summary = RecordSummary(
            category: nil,
            description: description,
            endDate: endDate,
            location: location,
            severity: entityType.defaultSeverity,
            startDate: startDate,
            status: entityType.defaultStatus,
            title: title
        )
        let summaryJSON = String(decoding: try JSONEncoder().encode(summary), as: UTF8.self)

        let sealed = try cryptoService.sealCase(purpose: .summary, plaintext: summaryJSON, readerPubkeys: readers.summary)
        return SealedCaseSummary(encryptedContent: sealed.encryptedContent, envelopes: sealed.envelopes)
    }
}

// MARK: - DecryptedSummary

/// A record's opened summary.
struct DecryptedSummary {
    let title: String?
    let description: String?
    /// The status VALUE (the entity type's `statuses[].value`), sealed with the summary.
    let status: String?
    /// The severity VALUE (the entity type's `severities[].value`), sealed with the summary.
    let severity: String?
    /// An event's start and end (ISO 8601) and place; a case carries none.
    let startDate: String?
    let endDate: String?
    let location: String?
    /// The summary exactly as opened. A status change re-seals the WHOLE summary, so keys this
    /// client does not read must survive it.
    let plaintext: String

    /// Read leniently: a summary written by a client that omits a key still shows the rest.
    /// `nil` when the plaintext is not a JSON object.
    init?(plaintext: String) {
        guard let data = plaintext.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        title = json["title"] as? String
        description = json["description"] as? String
        status = json["status"] as? String
        severity = json["severity"] as? String
        startDate = json["startDate"] as? String
        endDate = json["endDate"] as? String
        location = json["location"] as? String
        self.plaintext = plaintext
    }

    /// Open `record`'s summary with this device's key. `nil` when the device is locked or is
    /// not one of its readers.
    static func open(
        _ record: SharedRecordListResponseRecord,
        cryptoService: CryptoService
    ) -> DecryptedSummary? {
        guard cryptoService.isUnlocked, let ourPubkey = cryptoService.pubkey,
              record.summaryEnvelopes.contains(where: { $0.pubkey == ourPubkey }),
              let plaintext = try? cryptoService.openCase(
                  purpose: .summary,
                  encryptedContent: record.encryptedSummary,
                  envelopes: record.summaryEnvelopes.map { RecipientEnvelope(ct: $0.ct, enc: $0.enc, pubkey: $0.pubkey) }
              )
        else { return nil }
        return DecryptedSummary(plaintext: plaintext)
    }

    /// The summary's JSON object.
    var json: [String: Any] {
        guard let data = plaintext.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return object
    }
}
