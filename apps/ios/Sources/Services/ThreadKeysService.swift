import Foundation

/// Conversation thread keys on iOS (#2961; wire spec §2.7) — the same model as
/// desktop's `src/client/lib/thread-keys.ts`.
///
/// Every message of a conversation is the `message` tier of its own document,
/// sealed to the thread's current key generation (or, while that generation is
/// stale, straight to the thread's reader groups — the server does this for
/// what it writes). Generation secrets live in the Rust keyring with the epoch
/// secrets; Swift sees public records and plaintext only.
///
/// The thread's readers are a rule, never a list this client picks
/// (`threadReaders`): the channel's responders and `admins` while the
/// conversation waits, the assignee's own user group and `admins` once it is
/// claimed or transferred. Whichever client next touches a thread whose current
/// generation no longer matches that rule — generation 1 (server-minted, which
/// no client seals to), a claim, a transfer, a rotation of a reader group —
/// mints the next generation. The server refuses any other reader set; a lost
/// race (409) re-reads and adopts the winner's generation.
///
/// A generation's signature covers its record and its reader set (`readers`, #4035),
/// not its headers: the crate refuses, on adoption, a header to a group outside the
/// signed set, but which epochs the headers name is metadata the server serves. So a
/// reply is SEALED only to a fresh
/// generation this device minted itself this session — the one reader set it chose —
/// and otherwise this device mints its own. Judging by served headers alone would let a
/// server present an old generation, whose secret a removed member still holds, as
/// sealed to today's epochs.
@MainActor
protocol ConversationThreadKeys: AnyObject {
    /// Bring the thread's key generation current, minting the next one if it is stale.
    func bringCurrent(hubId: String, conversation: AppConversation) async throws
    /// Open each message with this device's generation or epoch secrets.
    func open(hubId: String, conversationId: String, messages: [ConversationMessage]) async -> [String: ThreadOpenOutcome]
    /// Seal a reply as the `message` tier of a fresh message id, to the thread's fresh
    /// generation — or leave it to the server to seal (`sealed` nil) when
    /// `ThreadKeysService.serverSeals` says so (#3247).
    func seal(hubId: String, conversation: AppConversation, text: String) async throws -> (id: String, sealed: SealedTier?)
}

/// What opening one message came to.
enum ThreadOpenOutcome: Sendable, Equatable {
    case opened(String)
    /// This device holds no secret for any of the message's readers: it was
    /// sealed before this device was granted, or to a generation of readers it
    /// is not among (the responders' generation, for a later assignee's device).
    case noKeyForThisDevice
    /// A secret this device holds did not open it.
    case failed(code: String)
}

@MainActor
final class ThreadKeysService: ConversationThreadKeys {
    private let apiService: APIService
    private let cryptoService: CryptoService
    private let hubChain: HubChainService

    /// Per `hub:thread`, the last generation this device minted and the server stored,
    /// this session: the record AND the headers this device produced, so its readers are
    /// known without trusting anything served.
    private var mintedHere: [String: ThreadGeneration] = [:]

    /// Forget what this device minted: on lock, wipe and logout (`AppState`).
    func reset() { mintedHere.removeAll() }

    init(apiService: APIService, cryptoService: CryptoService, hubChain: HubChainService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
        self.hubChain = hubChain
    }

    /// The thread is bound in the content AAD: a message opens under its own conversation
    /// only. The type and definition version are the generated `SealedConstants`.
    static func messageDoc(hubId: String, conversationId: String, messageId: String) -> [String: Any] {
        [
            "hub": hubId, "typeRef": SealedConstants.messageDocType, "doc": messageId,
            "schemaVersion": SealedConstants.messageSchemaVersion, "thread": conversationId,
        ]
    }

    /// Who a conversation's thread key is sealed to: the generated
    /// `SealedConstants.threadReaders`, which codegen proves is `threadReadersFor`
    /// (packages/protocol/schemas/sealed.ts) for every channel. No host restates the rule.
    static func threadReaders(channelType: String, assignedTo: String?) -> [(kind: String, subject: String)] {
        SealedConstants.threadReaders(channelType, assignedTo: assignedTo)
    }

    /// Whether `generation` serves the thread's readers now: signed (generation 1 is
    /// the server's, and clients seal nothing to it), its SIGNED reader set
    /// (`record.readers`, #4035) exactly the rule's groups, and sealed to each of them
    /// at its current epoch per this device's verified chain.
    static func isFresh(_ generation: ThreadGeneration, readers: [(kind: String, subject: String)], groups: [HubChainGroup]) -> Bool {
        guard generation.record.signer != nil else { return false }
        let wanted = readers.map { reader in groups.first { $0.kind.rawValue == reader.kind && $0.subject == reader.subject } }
        guard wanted.allSatisfy({ $0 != nil }) else { return false }
        let wantedIds = Array(Set(wanted.compactMap { $0?.group })).sorted()
        guard (generation.record.readers ?? []) == wantedIds else { return false }
        let headers = generation.sealed.headers
        return headers.count == wanted.count && wanted.allSatisfy { group in
            headers.contains { $0.hk == 1 && $0.rid == group!.group && $0.epoch == group!.epoch }
        }
    }

    /// Whether `generation` serves the thread's readers now: `isFresh`, and its
    /// signer may still have something new sealed to it (`signerCurrent`, asked
    /// only of a generation fresh by its headers). A generation whose signing
    /// device was removed, or whose signer's role was revoked, is stale, so this
    /// device mints the next (#3247).
    static func servesReaders(
        _ generation: ThreadGeneration,
        readers: [(kind: String, subject: String)],
        groups: [HubChainGroup],
        signerCurrent: (ThreadGenerationRecord) throws -> Bool
    ) rethrows -> Bool {
        guard isFresh(generation, readers: readers, groups: groups) else { return false }
        return try signerCurrent(generation.record)
    }

    /// Whether a reply the keyring refused is the server's to seal (#3247). The keyring
    /// refuses every mint and seal for a reader group awaiting a removal rotation
    /// (`rotation_pending`), but a reply on a channel a carrier transmits is read by that
    /// carrier in clear: refusing it would buy no confidentiality and cost the caller
    /// their reply. It goes out with only its plaintext, and the server seals it to the
    /// current epoch as it seals the caller's inbound message. The same holds while the
    /// hub's server is BEHIND this device after a restore from a backup and sealing waits
    /// for the lost links (`ChainError.serverBehind`, #3729). On a thread no carrier
    /// transmits, the refusal stands.
    static func serverSeals(channelType: String, refusal: Error) -> Bool {
        guard SealedConstants.carrierTransmits(channelType) else { return false }
        if case .serverBehind(_)? = refusal as? HubChainService.ChainError { return true }
        return rejectionCode(refusal) == "rotation_pending"
    }

    /// The crate's closed rejection code of a v2 error (`no_held_epoch`, …). A pure parse
    /// of the error's text that touches no actor state, so callers on any isolation
    /// (`GroupKeysService.isAdminMemberlessRefusal`) may use it.
    nonisolated static func rejectionCode(_ error: Error) -> String {
        let message = String(describing: error)
        if let open = message.range(of: "v2 rejected ("),
           let close = message[open.upperBound...].firstIndex(of: ")") {
            return String(message[open.upperBound..<close])
        }
        return HubChainService.rejectionCode(error)
    }

    private struct Generations: Decodable { let generations: [ThreadGeneration] }

    private func threadKeysPath(_ hubId: String, _ conversationId: String) -> String {
        APIService.hubPath(hubId, "/api/conversations/\(conversationId)/thread-keys")
    }

    /// The 409 code of a lost generation race (`GroupKeysService.putGeneration` on the server).
    static let generationConflict = "thread_generation_conflict"

    private static func jsonObject<T: Encodable>(_ value: T) throws -> Any {
        try JSONSerialization.jsonObject(with: try JSONEncoder().encode(value))
    }

    /// Adopt every generation of the thread this device's groups open. A
    /// generation sealed to groups this device is not in is `no_held_epoch` —
    /// "not yours", not a fault; any other refusal is logged by its code.
    @discardableResult
    func adopt(hubId: String, conversationId: String) async throws -> [ThreadGeneration] {
        let generations: Generations = try await apiService.request(method: "GET", path: threadKeysPath(hubId, conversationId))
        for generation in generations.generations {
            let doc: [String: Any] = ["doc": conversationId, "schemaVersion": generation.record.gen]
            do {
                _ = try cryptoService.v2Call(["op": "adoptThread", "hub": hubId, "generation": try Self.jsonObject(generation)])
                hubChain.groupKeys.noteHeaderKey(hubId: hubId, doc: doc, tier: SealedConstants.tierThreadKeyName, error: nil)
            } catch {
                hubChain.groupKeys.noteHeaderKey(hubId: hubId, doc: doc, tier: SealedConstants.tierThreadKeyName, error: error)
                let code = Self.rejectionCode(error)
                if code == "no_held_epoch" { continue }
                #if DEBUG
                print("[thread-keys] conversation \(conversationId): generation \(generation.record.gen) refused: \(code)")
                #endif
            }
        }
        return generations.generations
    }

    private struct PostGeneration: Encodable { let generation: ThreadGeneration }

    private struct SignerCurrent: Decodable { let current: Bool }

    /// The crate's `threadSignerCurrent`: whether a generation's signing device is
    /// still active and its signer still holds a hub permission. The same rule the
    /// server's freshness check reads, so the two never disagree about a generation.
    private func signerCurrent(hubId: String, record: ThreadGenerationRecord) throws -> Bool {
        try JSONDecoder().decode(SignerCurrent.self, from: try cryptoService.v2Call([
            "op": "threadSignerCurrent", "hub": hubId, "record": try Self.jsonObject(record),
        ])).current
    }

    /// The thread's fresh generation, minting the next one first when the current one is stale.
    private func freshGeneration(hubId: String, conversation: AppConversation, mine: Bool) async throws -> ThreadGenerationRecord {
        let readers = Self.threadReaders(channelType: conversation.channelType, assignedTo: conversation.assignedVolunteerPubkey)
        for _ in 1...3 {
            _ = try await hubChain.load(hubId: hubId)
            try await hubChain.assertSealable(hubId: hubId)
            guard let state = hubChain.verified(hubId: hubId)?.state else { throw HubChainService.ChainError.sealingStopped(hubId: hubId) }
            let generations = try await adopt(hubId: hubId, conversationId: conversation.id)
            let current = generations.last
            if mine {
                // Seal to the generation this device minted — its own record and headers —
                // while it is still the thread's latest (same generation, same key) and still
                // sealed to the rule's groups at their current epochs.
                if let own = mintedHere["\(hubId):\(conversation.id)"], let current,
                   own.record.gen == current.record.gen, own.record.pk == current.record.pk,
                   try Self.servesReaders(own, readers: readers, groups: state.groups, signerCurrent: { try signerCurrent(hubId: hubId, record: $0) }) {
                    return own.record
                }
            } else if let current, try Self.servesReaders(current, readers: readers, groups: state.groups, signerCurrent: { try signerCurrent(hubId: hubId, record: $0) }) {
                return current.record
            }
            let minted = try JSONDecoder().decode(ThreadGeneration.self, from: try cryptoService.v2Call([
                "op": "mintThread",
                "hub": hubId,
                "thread": conversation.id,
                "gen": (current?.record.gen ?? 0) + 1,
                "readers": readers.map { ["kind": $0.kind, "subject": $0.subject] },
            ]))
            let (status, body) = try await apiService.rawRequest(
                method: "POST",
                path: threadKeysPath(hubId, conversation.id),
                body: String(decoding: try JSONEncoder().encode(PostGeneration(generation: minted)), as: UTF8.self)
            )
            if status == 201 {
                mintedHere["\(hubId):\(conversation.id)"] = minted
                return minted.record
            }
            // Another client minted this generation first: re-read and adopt theirs. Any
            // other 409 (a shredded hub, no chain yet) is a refusal a re-mint cannot change.
            if status == 409 && APIError.errorCode(body: body) == Self.generationConflict { continue }
            throw APIError.requestFailed(statusCode: status, body: body)
        }
        throw APIError.requestFailed(statusCode: 409, body: "the thread's generation kept moving")
    }

    func bringCurrent(hubId: String, conversation: AppConversation) async throws {
        _ = try await freshGeneration(hubId: hubId, conversation: conversation, mine: false)
    }

    private func openWithVerifiedHead(hubId: String, request: [String: Any], requiredSeq: Int) async throws -> Data {
        do {
            return try cryptoService.v2OpenTier(request)
        } catch {
            guard Self.rejectionCode(error) == "head_ahead" else { throw error }
            _ = try await hubChain.load(hubId: hubId)
            guard let verified = hubChain.verified(hubId: hubId)?.state, verified.head.seq >= requiredSeq else { throw error }
            return try cryptoService.v2OpenTier(request)
        }
    }

    func open(hubId: String, conversationId: String, messages: [ConversationMessage]) async -> [String: ThreadOpenOutcome] {
        do {
            try await adopt(hubId: hubId, conversationId: conversationId)
        } catch {
            #if DEBUG
            print("[thread-keys] conversation \(conversationId): generations could not be loaded: \(error)")
            #endif
        }
        var outcomes: [String: ThreadOpenOutcome] = [:]
        for message in messages {
            let doc = Self.messageDoc(hubId: hubId, conversationId: conversationId, messageId: message.id)
            do {
                let bytes = try await openWithVerifiedHead(hubId: hubId, request: [
                    "format": message.cryptoFormat,
                    "doc": doc,
                    "tier": SealedConstants.tierMessageName,
                    "blob": message.encryptedContent,
                    "headers": try Self.jsonObject(message.headers),
                ], requiredSeq: message.headers.map(\.head.seq).max() ?? 0)
                hubChain.groupKeys.noteHeaderKey(hubId: hubId, doc: doc, tier: SealedConstants.tierMessageName, error: nil)
                guard let text = String(data: bytes, encoding: .utf8) else {
                    outcomes[message.id] = .failed(code: "invalid_utf8")
                    continue
                }
                outcomes[message.id] = .opened(text)
            } catch {
                hubChain.groupKeys.noteHeaderKey(hubId: hubId, doc: doc, tier: SealedConstants.tierMessageName, error: error)
                let code = Self.rejectionCode(error)
                outcomes[message.id] = code == "no_held_epoch" ? .noKeyForThisDevice : .failed(code: code)
            }
        }
        return outcomes
    }

    func seal(hubId: String, conversation: AppConversation, text: String) async throws -> (id: String, sealed: SealedTier?) {
        let id = UUID().uuidString.lowercased()
        do {
            let record = try await freshGeneration(hubId: hubId, conversation: conversation, mine: true)
            let sealed = try JSONDecoder().decode(SealedTier.self, from: try cryptoService.v2SealTier([
                "doc": Self.messageDoc(hubId: hubId, conversationId: conversation.id, messageId: id),
                "tier": SealedConstants.tierMessageName,
                "threads": [try Self.jsonObject(record)],
            ], plaintext: Data(text.utf8)))
            return (id, sealed)
        } catch {
            // A hub with no admin seals nothing (#3725): the banner says so, and the reply's
            // failure names it (`GroupKeysService.refusalMessage`).
            if GroupKeysService.isAdminMemberlessRefusal(error) { hubChain.groupKeys.noteAdminMemberless(hubId: hubId) }
            guard Self.serverSeals(channelType: conversation.channelType, refusal: error) else { throw error }
            return (id, nil)
        }
    }
}
