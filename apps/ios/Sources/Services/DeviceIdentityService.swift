import Foundation
import os

// MARK: - DeviceIdentityService

/// Brings this device's identity in the user's sigchain up to date (#2496; spec
/// 2026-11-25-v2-device-linking-and-recovery §5 as revised 2026-11-26).
///
/// On every unlock and after enrolment: the user's genesis, first PUK and
/// `puk_epoch` until the chain holds a `puk_epoch` (PROTOCOL.md §2.11), resuming
/// one an earlier attempt left part-way — the genesis, built in Rust, naming this device's X-Wing
/// key with its possession signature — then verification that the chain
/// authorises this device under the X-Wing key it holds. The key is fixed for the
/// device's life: a chain naming another key for it is reported, never re-keyed
/// (re-keying is remove-and-relink, L6). A failure is logged loudly and retried
/// on the next unlock, never skipped.
///
/// The head this device last verified is kept in the Keychain. A chain the server
/// later serves that does not extend it (empty, shorter, or forked) is refused:
/// re-initialising it would sign a second genesis.
///
/// Multi-hub axiom: the user sigchain is per user, not per hub; nothing here reads
/// the active hub.
@MainActor
@Observable
final class DeviceIdentityService {
    private let apiService: APIService
    private let cryptoService: CryptoService
    private let keychainService: KeychainService
    private let logger = Logger(subsystem: "org.llamenos.hotline", category: "DeviceIdentity")

    /// The X-Wing key the verified chain was last seen to name for this device, this process.
    @ObservationIgnored private var verifiedKemKey: String?
    @ObservationIgnored private var inFlight: Task<Void, Error>?

    /// Where this device's identity setup stands after the last attempt (#4083).
    enum SetupState: Equatable {
        /// The user's chain holds a `puk_epoch`.
        case complete
        /// The chain holds none, and the last attempt to finish it failed: it is retried,
        /// and `IdentitySetupBanner` offers the user a retry.
        case unfinished
    }

    /// Nil until an attempt has read the chain and either finished or failed to finish it.
    /// A failure verifying a finished chain is not a setup state: it is logged where found.
    private(set) var setupState: SetupState?

    /// Attempts `ensureIdentityInBackground` makes while setup stays unfinished.
    private static let backgroundAttempts = 5

    init(apiService: APIService, cryptoService: CryptoService, keychainService: KeychainService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
        self.keychainService = keychainService
    }

    enum IdentityError: Error, LocalizedError {
        case locked
        case notAuthorised
        case kemMismatch
        case chainRolledBack
        case unreadableHead
        case noHeldHead
        case pukEnvelopeMismatch
        case claimNotServed

        var errorDescription: String? {
            switch self {
            case .locked: return "Device keys are locked or have no X-Wing key"
            case .notAuthorised: return "Verified sigchain does not authorise this device"
            case .kemMismatch: return "The verified sigchain names a different X-Wing key for this device than the one it holds"
            case .chainRolledBack: return "The server's sigchain does not extend the head this device verified"
            case .unreadableHead: return "The sigchain head this device recorded cannot be read"
            case .noHeldHead: return "No verified sigchain head is held for this user: a PUK operation needs one"
            case .pukEnvelopeMismatch: return "The PUK envelope the server serves this device does not open to the keys the chain claims"
            case .claimNotServed: return "The server's sigchain does not hold the puk_epoch this device appended"
            }
        }
    }

    /// Fire-and-forget form for the unlock and enrolment paths. A setup that does not
    /// finish (the network dropped under one of its requests) is tried again a few times,
    /// each after a longer pause, resuming from the server's head; after that the banner's
    /// retry and the next unlock are left (#4083).
    func ensureIdentityInBackground() {
        Task {
            for attempt in 1...Self.backgroundAttempts {
                do {
                    try await ensureIdentity()
                    return
                } catch {
                    logger.error("Device identity verification failed: \(error.localizedDescription, privacy: .public)")
                    guard setupState == .unfinished, attempt < Self.backgroundAttempts else { return }
                    try? await Task.sleep(for: .seconds(Double(attempt) * 2))
                }
            }
        }
    }

    /// Bring this device's sigchain identity up to date. Idempotent.
    func ensureIdentity() async throws {
        if let inFlight { return try await inFlight.value }
        let task = Task { try await self.run() }
        inFlight = task
        defer { if inFlight == task { inFlight = nil } }
        try await task.value
    }

    /// Stop the work in flight and forget what was verified, when the identity is removed:
    /// a chain read that lands afterwards must not record the removed identity's head again.
    func reset() {
        inFlight?.cancel()
        inFlight = nil
        verifiedKemKey = nil
        setupState = nil
    }

    private func run() async throws {
        guard let user = cryptoService.signingPubkeyHex, let kem = cryptoService.kemPubkeyHex else {
            throw IdentityError.locked
        }
        if verifiedKemKey == kem { return }

        var links = try await sigchain(of: user)
        // A server restored from a backup — its chain a strict prefix of the one this
        // device verified — is behind, not rolled back: it gets the lost links back,
        // exactly as this device verified them, before anything is judged (#3729).
        let own = OwnUserChain(keychainService: keychainService, apiService: apiService, cryptoService: cryptoService)
        if try await own.resubmitLost(user: user, served: try rawLinks(links)) {
            links = try await sigchain(of: user)
        }
        // Never take a server's word that the chain shrank: a chain that does not
        // extend the head this device verified is a rollback or a fork.
        try assertExtendsVerifiedHead(user: user, links)
        // Initialised means a puk_epoch: an empty chain, or a genesis-only one an
        // earlier attempt left when the envelope POST or the epoch append failed,
        // is finished here rather than verified as if it were done.
        if !holdsPukEpoch(links) {
            do {
                links = try await initialiseIdentity(user: user, kem: kem, from: links)
            } catch {
                if !Task.isCancelled { setupState = .unfinished }
                throw error
            }
        }
        let verified = try verifyAuthorises(user: user, links)
        try recordHead(user: user, verified, links: links)
        if verified.headSeq == links.count { try own.store(user: user, links: try rawLinks(links)) }
        try assertNamesHeldKemKey(verified, user: user, kem: kem)
        // Rust reads the claim from the signed payloads and owes nothing before one, so the
        // check runs on every verification, holding nothing between runs (#4086).
        try await checkServedPukEnvelope(user: user, links: links)
        try Task.checkCancellation()
        verifiedKemKey = kem
        if holdsPukEpoch(links) { setupState = .complete }
    }

    /// `links` verified in Rust as `user`'s chain, with this device among its active devices.
    private func verifyAuthorises(user: String, _ links: [SigchainResponseLink]) throws -> SigchainVerifiedState {
        let verified = try cryptoService.verifySigchain(linksJson: try cryptoLinksJson(links))
        guard verified.userPubkey == user, verified.activeDevicePubkeys.contains(user) else {
            throw IdentityError.notAuthorised
        }
        return verified
    }

    private func assertNamesHeldKemKey(_ verified: SigchainVerifiedState, user: String, kem: String) throws {
        guard verified.activeDeviceKeys.contains(where: { $0.devicePubkey == user && $0.encryptionPubkey == kem }) else {
            throw IdentityError.kemMismatch
        }
    }

    // MARK: - Genesis + PUK (PROTOCOL.md §2.11)

    /// Genesis + PUK generation 1 + `puk_epoch`, resumed from `links`: genesis only
    /// when the chain is empty. The PUK is claimed by a link signed over the served
    /// head, so that prefix is verified first — it must be this device's own
    /// genesis, authorising it under the X-Wing key it holds — or nothing is
    /// created and nothing signed.
    ///
    /// The genesis is this device's by its KEYS (`verifyAuthorises`: the user's key
    /// is this device's signing key), never by its local device id: a device
    /// restored from a backup holds the same keys under a new local id (#4036).
    /// The envelope is sealed and addressed to the id the chain names for those
    /// keys, which Rust reads from the verified chain.
    private func initialiseIdentity(
        user: String, kem: String, from links: [SigchainResponseLink]
    ) async throws -> [SigchainResponseLink] {
        var chain = links
        if chain.isEmpty {
            // Built in Rust: the device's keys, its X-Wing key and the pop over it.
            let genesis = try cryptoService.userInitPayload()
            try await appendSigned(user: user, type: .genesis, payloadJson: genesis, head: nil)
            chain = try await sigchain(of: user)
        }
        let verified = try verifyAuthorises(user: user, chain)
        try assertNamesHeldKemKey(verified, user: user, kem: kem)
        // The PUK is bound to the head this device holds (#4042): the chain just
        // verified is recorded first — only if it extends any head held, which
        // recordHead checks again, since `chain` may be a re-fetch — and Rust
        // refuses to create over a served chain that does not extend it.
        try recordHead(user: user, verified, links: chain)
        if verified.headSeq == chain.count {
            try OwnUserChain(keychainService: keychainService, apiService: apiService, cryptoService: cryptoService)
                .store(user: user, links: try rawLinks(chain))
        }

        // The envelope is stored BEFORE the chain claims the PUK, so a chain never
        // names a PUK whose seed was lost. The seed stays in Rust (#4041).
        struct PukCreated: Decodable {
            struct State: Decodable { let generation: Int; let signPubkeyHex: String; let dhPubkeyHex: String }
            let pukState: State
            let envelope: HpkeEnvelope
            /// The address the chain names for this device: where the envelope is stored.
            let deviceId: String
        }
        let puk = try JSONDecoder().decode(
            PukCreated.self, from: Data(try cryptoService.createInitialPuk(chainJson: try pukChainRequestJson(user: user, links: chain)).utf8)
        )
        let body = DistributePukEnvelopesBody(envelopes: [
            // It names the seed it seals by the key the claim below names (#4083): the server
            // supersedes an abandoned attempt's envelope with it, and refuses the claim while a
            // stray one is stored.
            DistributePukEnvelopesBodyEnvelope(
                deviceID: puk.deviceId,
                dhPubkey: puk.pukState.dhPubkeyHex,
                envelope: SharedAuthorEnvelope(ct: puk.envelope.ct, enc: puk.envelope.enc),
                generation: puk.pukState.generation
            ),
        ])
        let _: DistributePukEnvelopesResponse = try await apiService.request(
            method: "POST", path: "/api/puk/envelopes", wireBody: body
        )
        let epoch = try json([
            "type": "puk_epoch",
            "generation": puk.pukState.generation,
            "signPubkey": puk.pukState.signPubkeyHex,
            "dhPubkey": puk.pukState.dhPubkeyHex,
        ])
        try await appendSigned(user: user, type: .pukEpoch, payloadJson: epoch, head: chain.last)
        // The claim this device just appended must be in the chain the server serves back:
        // one served without it is never verified as if nothing were owed.
        let claimed = try await sigchain(of: user)
        try assertExtendsVerifiedHead(user: user, claimed)
        guard holdsPukEpoch(claimed) else { throw IdentityError.claimNotServed }
        return claimed
    }

    /// Initialised means a `puk_epoch`, read from the signed payload's type, never the
    /// record's unsigned `linkType`.
    private func holdsPukEpoch(_ links: [SigchainResponseLink]) -> Bool {
        links.contains { ($0.payload.value as? [String: Any])?["type"] as? String == "puk_epoch" }
    }

    /// This device's own check of the PUK envelope it is served, against `links` (its user's
    /// chain, just verified and recorded as the held head): Rust says which envelope the
    /// chain's current claim owes this device and checks that the one served opens, with the
    /// device key, to the claimed keys (#4086). It holds nothing between runs, so a restart
    /// between the claim and the check, or a device restored from a backup, runs it as the
    /// device that sealed the envelope does. The seed stays in Rust (#4041).
    private func checkServedPukEnvelope(user: String, links: [SigchainResponseLink]) async throws {
        let chain = try pukChainRequestJson(user: user, links: links)
        guard let owed = try cryptoService.owedPukEnvelope(chainJson: chain) else { return }
        let path = "/api/puk/envelopes/\(owed.deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? owed.deviceId)"
        let served: PukEnvelopeResponse?
        do {
            let response: PukEnvelopeResponse = try await apiService.request(method: "GET", path: path)
            served = response
        } catch APIError.requestFailed(let statusCode, _) where statusCode == 404 {
            served = nil
        }
        do {
            _ = try cryptoService.checkPukEnvelope(served: served, chainJson: chain)
        } catch CryptoError.SigchainRejected(let message) where message.contains("puk_envelope_mismatch") {
            logger.error("The PUK envelope served for \(owed.deviceId, privacy: .public) does not open to the claimed keys: \(message, privacy: .public)")
            throw IdentityError.pukEnvelopeMismatch
        }
    }

    // MARK: - Links

    private func sigchain(of user: String) async throws -> [SigchainResponseLink] {
        let response: SigchainResponse = try await apiService.request(method: "GET", path: "/api/users/\(user)/sigchain")
        return response.links
    }

    /// Sign `payloadJson` in Rust as the link after `head` and append it.
    private func appendSigned(
        user: String,
        type: SigchainLinkType,
        payloadJson: String,
        head: SigchainResponseLink?
    ) async throws {
        let seq = (head?.seqNo ?? 0) + 1
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let link = try cryptoService.createSigchainLink(
            id: UUID().uuidString.lowercased(),
            seq: UInt64(seq),
            prevHash: head?.hash,
            timestamp: timestamp,
            payloadJson: payloadJson
        )
        let body = AppendSigchainLinkBody(
            hash: link.entryHash,
            linkType: type,
            payload: try JSONDecoder().decode([String: JSONAny].self, from: Data(payloadJson.utf8)),
            prevHash: head?.hash,
            replay: nil,
            seqNo: seq,
            signature: link.signature,
            signerDeviceID: link.signerDeviceId,
            signerPubkey: link.signerPubkey,
            timestamp: timestamp
        )
        // A genesis encodes no `prevHash` key (synthesised Codable omits a nil optional);
        // the route reads an absent key as null (PROTOCOL.md §4.37).
        let _: SigchainLinkRecord = try await apiService.request(
            method: "POST", path: "/api/users/\(user)/sigchain", wireBody: body
        )
    }

    /// The server's links as JSON for the crate, which reads the server's record
    /// shape itself — no signed field is renamed or re-encoded here (#3133).
    private func cryptoLinksJson(_ links: [SigchainResponseLink]) throws -> String {
        String(decoding: try JSONEncoder().encode(links), as: UTF8.self)
    }

    /// The crate's PUK chain request for `links`, `user`'s chain as the server serves
    /// it: `{links, heldHead}`, where `heldHead` is the head this device recorded for
    /// `user` (`KeychainKey.sigchainHead`). Every PUK operation (create, unwrap,
    /// rotate, `pukAddresses`) takes it, and Rust refuses a served chain that is not
    /// that head or a strict extension of it (`puk_head_not_extended`, #4042), so a
    /// chain cut short before a `device_remove` never re-admits the removed device.
    /// With no head held for `user` there is nothing to bind to: it throws
    /// `IdentityError.noHeldHead`.
    func pukChainRequestJson(user: String, links: [SigchainResponseLink]) throws -> String {
        guard let held = try verifiedHead(of: user) else { throw IdentityError.noHeldHead }
        let head = try json(["userPubkey": user, "seq": held.seq, "hash": held.hash])
        return "{\"links\":\(try cryptoLinksJson(links)),\"heldHead\":\(head)}"
    }

    /// The server's links as the JSON objects it served — the shape `OwnUserChain` holds
    /// and re-submits, with no signed field renamed or re-encoded.
    private func rawLinks(_ links: [SigchainResponseLink]) throws -> [Any] {
        try JSONSerialization.jsonObject(with: try JSONEncoder().encode(links)) as? [Any] ?? []
    }

    private func json(_ object: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), as: UTF8.self)
    }

    // MARK: - Verified head

    /// The head this device last verified for `user`, or nil only when none was
    /// ever recorded. Fails closed: a Keychain read error, a malformed value or
    /// another user's head is an error, never "no head" — "no head" is what lets
    /// a shrunken chain be initialised again. Storing another identity's keys
    /// clears it (`AuthService.storeDeviceKeys`, the one write a new or restored
    /// identity goes through).
    private func verifiedHead(of user: String) throws -> (seq: Int, hash: String)? {
        guard let stored = try keychainService.retrieveString(key: KeychainKey.sigchainHead) else { return nil }
        let parts = stored.split(separator: ":").map(String.init)
        guard parts.count == 3, parts[0] == user, let seq = Int(parts[1]) else { throw IdentityError.unreadableHead }
        return (seq, parts[2])
    }

    /// The identity key of the user sigchain this device last verified as authorising it
    /// (#3971): the key an admin's grants seal under, so the key whose fingerprint the
    /// member reads out. Read from the head this device recorded after its own
    /// verification, never from the server. Today it equals this device's signing key;
    /// once a linked device (K-E) holds a key of its own, it is still the user's identity
    /// key. Nil before any verification, and for an unreadable record.
    func verifiedUserPubkey() -> String? {
        guard let stored = try? keychainService.retrieveString(key: KeychainKey.sigchainHead) else { return nil }
        let parts = stored.split(separator: ":").map(String.init)
        guard parts.count == 3, Int(parts[1]) != nil else { return nil }
        return parts[0]
    }

    /// Refuse `links` unless they carry the head this device verified for `user` at
    /// its seq — the held head itself or a strict extension of it (#2496, #3729).
    /// With no head held there is nothing to extend. An unreadable or another
    /// user's head throws (`verifiedHead(of:)`).
    private func assertExtendsVerifiedHead(user: String, _ links: [SigchainResponseLink]) throws {
        guard let known = try verifiedHead(of: user) else { return }
        guard known.seq >= 1, known.seq <= links.count,
              links[known.seq - 1].seqNo == known.seq, links[known.seq - 1].hash == known.hash
        else {
            throw IdentityError.chainRolledBack
        }
    }

    /// Record `verified`, the state of `links` just verified in Rust, as the head
    /// this device holds for `user`. Monotonic (#4047): `links` must extend the head
    /// already held (`assertExtendsVerifiedHead`), or nothing is recorded and it
    /// throws — every chain recorded here, including one re-fetched after this
    /// device's own append, is checked, so a server cannot move the held head to a
    /// fork or back below it between two fetches.
    private func recordHead(user: String, _ verified: SigchainVerifiedState, links: [SigchainResponseLink]) throws {
        try Task.checkCancellation()
        try assertExtendsVerifiedHead(user: user, links)
        try keychainService.storeString("\(user):\(verified.headSeq):\(verified.headHash)", key: KeychainKey.sigchainHead)
    }
}
