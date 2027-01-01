import Foundation
import UIKit

// MARK: - NotesViewModel

/// View model for the Notes tab. Fetches encrypted notes from the API, decrypts them
/// using CryptoService, and manages pagination and custom field definitions.
///
/// `@MainActor` (#1920 audit): SwiftUI reads this `@Observable` state on the main thread,
/// so every write has to land there too. Unisolated, each `async` method ran on the global
/// executor under Swift 5.9 and wrote state from a GCD worker mid-render — the data race
/// Thread Sanitizer reported in #1918, #2049 and #1811. Network calls still suspend off the
/// main thread inside the API layer; only the state changes are pinned here.
@MainActor
@Observable
final class NotesViewModel {
    private let apiService: HubAPIServiceProtocol
    private let cryptoService: CryptoService

    // MARK: - Public State

    /// Decrypted notes, sorted by creation date (newest first).
    var notes: [DecryptedNote] = []

    /// Custom field definitions fetched from the server.
    var customFields: [ProtocolCustomFieldDefinition] = []

    /// Whether the initial load is in progress.
    var isLoading: Bool = false

    /// Whether a page load is in progress (for pagination).
    var isLoadingMore: Bool = false

    /// Error message from the last failed operation.
    var errorMessage: String?

    /// Whether there are more notes to load.
    var hasMore: Bool = true

    /// Total number of notes on the server.
    var totalCount: Int = 0

    /// Whether the note creation sheet is shown.
    var showCreateSheet: Bool = false

    // MARK: - Private State

    private var currentPage: Int = 1
    private let pageSize: Int = 50
    private var encryptedNotes: [NoteResponse] = []

    // MARK: - Initialization

    init(apiService: HubAPIServiceProtocol, cryptoService: CryptoService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
    }

    // MARK: - Data Loading

    /// Load the first page of notes and custom field definitions.
    func loadNotes() async {
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil
        currentPage = 1

        async let notesResult: Void = fetchNotesPage(page: 1, replacing: true)
        async let fieldsResult: Void = fetchCustomFields()

        await notesResult
        await fieldsResult

        isLoading = false
    }

    /// Load the next page of notes (pagination).
    func loadMoreNotes() async {
        guard !isLoadingMore, hasMore else { return }
        isLoadingMore = true

        let nextPage = currentPage + 1
        await fetchNotesPage(page: nextPage, replacing: false)

        isLoadingMore = false
    }

    /// Refresh notes (pull-to-refresh).
    func refresh() async {
        isLoading = false
        await loadNotes()
    }

    /// The active hub's note `id`, for a link to one note (#4301): pages until it is found.
    /// The server has no route for a single note. Nil when no page holds one this device
    /// can read; `errorMessage` says when a page could not be loaded.
    func findNote(id: String) async -> DecryptedNote? {
        await loadNotes()
        while errorMessage == nil, hasMore, !notes.contains(where: { $0.id == id }) {
            let held = encryptedNotes.count
            await loadMoreNotes()
            guard encryptedNotes.count > held else { break }
        }
        return notes.first { $0.id == id }
    }

    // MARK: - Note Creation

    /// Encrypt and create a new note using HPKE envelope encryption.
    ///
    /// - Parameters:
    ///   - text: The note body text.
    ///   - fields: Custom field values keyed by field name.
    ///   - call: The call the note is about, posted to the hub the call belongs to — not
    ///     the active hub, which the server would refuse the call under (#2125). The server
    ///     requires a note to belong to a call or a conversation (`createNoteBodySchema`
    ///     refines on `callId || conversationId`); this sheet files notes against a call.
    ///   - transcript: Optional call transcript, appended to the note text. It must NOT
    ///     be sent as `conversationId` — that linked the note to a conversation whose
    ///     ID was the transcript text (#1293).
    ///   - adminPubkeys: Admin encryption public keys (X25519) for envelope encryption.
    func createNote(
        text: String,
        fields: [String: AnyCodableValue]?,
        call: CallReference,
        transcript: String?,
        adminPubkeys: [String]
    ) async throws {
        let noteText = transcript.map { "\(text)\n\n--- Transcript ---\n\($0)" } ?? text
        let payload = NotePayload(text: noteText, fields: fields)
        // #1633: no key conversion. This encoder used to set `.convertToSnakeCase`,
        // which was a no-op by luck rather than by design — `NotePayload`'s own keys
        // are `text` and `fields`, both single words, and a nested Dictionary's keys
        // (the custom field names in `fields`) are not reached by a key strategy, as
        // `APIServiceWireFormatTests.testWhichKeysAKeyStrategyActuallyReaches` pins.
        // Add one camelCase field to `NotePayload` and it would have started sealing a
        // key desktop and Android cannot find into the ciphertext, where no validator
        // and no test would see it. The encrypted payload is part of the
        // cross-platform contract: camelCase, with nothing in the way.
        let payloadJSON = String(data: try JSONEncoder().encode(payload), encoding: .utf8) ?? "{}"

        // Build full recipient list: our encryption key + admin encryption keys
        var recipientPubkeys: [String] = []
        if let ourPubkey = cryptoService.encryptionPubkeyHex {
            recipientPubkeys.append(ourPubkey)
        }
        for adminPubkey in adminPubkeys where !recipientPubkeys.contains(adminPubkey) {
            recipientPubkeys.append(adminPubkey)
        }

        let result = try cryptoService.encryptNote(payload: payloadJSON, recipientPubkeys: recipientPubkeys)

        // Map HPKE envelopes to the protocol wire format
        let authorEnvelope = cryptoService.encryptionPubkeyHex
            .flatMap { ourPubkey in result.envelopes.first(where: { $0.pubkey == ourPubkey }) }
            .map { SharedAuthorEnvelope(ct: $0.envelope.ct, enc: $0.envelope.enc) }

        let adminEnvelopes = result.envelopes
            .filter { $0.pubkey != cryptoService.encryptionPubkeyHex }
            .map { SharedAdminEnvelope(ct: $0.envelope.ct, enc: $0.envelope.enc, pubkey: $0.pubkey) }

        let body = CreateNoteBody(
            adminEnvelopes: adminEnvelopes,
            authorEnvelope: authorEnvelope,
            callID: call.id,
            caseID: nil,
            contactHash: nil,
            conversationID: nil,
            encryptedContent: result.ciphertextHex,
            interactionTypeHash: nil
        )

        // POST /api/notes answers 201 with `{ note }` (apps/worker/routes/notes.ts) —
        // decoding the bare NoteResponse here threw on every successful save and the
        // sheet reported an error for a note the server had stored.
        let _: NoteDetailResponse = try await apiService.request(
            method: "POST",
            path: APIService.hubPath(call.hubId, "/api/notes"),
            body: body
        )

        // Haptic feedback on success
        let generator = UIImpactFeedbackGenerator(style: .medium)
        generator.impactOccurred()
    }

    // MARK: - Note Decryption

    /// Find the matching envelope for our pubkey and decrypt the note using HPKE.
    func decryptNote(_ encrypted: NoteResponse) -> DecryptedNote? {
        guard let ourPubkey = cryptoService.encryptionPubkeyHex else { return nil }

        // Envelope selection is by trial, never by comparing `authorPubkey` — see
        // `NoteResponse.decryptionCandidates` (#1024).
        for envelope in encrypted.decryptionCandidates(encryptionPubkey: ourPubkey) {
            if let note = decryptNote(encrypted, envelope: envelope) { return note }
        }
        return nil
    }

    private func decryptNote(_ encrypted: NoteResponse, envelope: HpkeEnvelope) -> DecryptedNote? {
        do {
            let decryptedJSON = try cryptoService.decryptNote(
                ciphertextHex: encrypted.encryptedContent,
                envelope: envelope
            )

            // Plain decoder, matching the plain encoder above.
            let payload = try JSONDecoder().decode(NotePayload.self, from: Data(decryptedJSON.utf8))

            return DecryptedNote(
                id: encrypted.id,
                payload: payload,
                authorPubkey: encrypted.authorPubkey,
                callId: encrypted.callID,
                conversationId: encrypted.conversationID,
                createdAt: DateFormatting.parseISO(encrypted.createdAt) ?? Date(),
                updatedAt: DateFormatting.parseISO(encrypted.updatedAt)
            )
        } catch {
            return nil
        }
    }

    // MARK: - Private Helpers

    private func fetchNotesPage(page: Int, replacing: Bool) async {
        do {
            let read = try await apiService.getHubOwned(
                "/api/notes?page=\(page)&limit=\(pageSize)", as: NotesListResponse.self
            )
            // No hub is no notes — never the last hub's (#2461, #2478).
            guard let response = read.response else {
                encryptedNotes = []
                notes = []
                totalCount = 0
                currentPage = 1
                hasMore = false
                return
            }

            if replacing {
                encryptedNotes = response.notes
            } else {
                encryptedNotes.append(contentsOf: response.notes)
            }

            totalCount = response.total
            currentPage = page
            hasMore = encryptedNotes.count < response.total

            // Decrypt all notes
            notes = encryptedNotes.compactMap(decryptNote)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Load only the custom field definitions, for an editor opened away from the notes list.
    func loadCustomFields() async {
        await fetchCustomFields()
    }

    private func fetchCustomFields() async {
        do {
            let response: CustomFieldsListResponse = try await apiService.request(
                method: "GET",
                path: apiService.hp("/api/settings/custom-fields")
            )
            customFields = response.fields
                .filter { $0.visibleToUsers }
                .sorted { $0.order < $1.order }
        } catch {
            // Custom fields are optional — silently continue without them
            customFields = []
        }
    }

}
