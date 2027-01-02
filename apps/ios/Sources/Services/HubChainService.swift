import Foundation

/// The hub authority chain on iOS (#2963; wire spec §5, #2974 items 3–5).
///
/// - **Load:** fetch the hub's chain and verify it in Rust (`hub_chain::call`
///   `verify`, through ``CryptoService/hubChainCall(requestJson:)``), with the
///   user chains of its signers, against the trusted anchor this device holds for
///   the hub. Links travel as the server's raw JSON straight into the crate — no
///   Swift type decodes them, so no signed field can be dropped or re-encoded.
/// - **Anchor:** `{hub, seq, hash}` comes from this device only (its own genesis,
///   its own previous verification) — never from the server. A chain that does
///   not contain it is a fork — unless it is a strict prefix of the chain this
///   device verified (the *held* chain, kept beside the anchor): a server
///   restored from a backup is BEHIND, not forked (#3717). The crate decides
///   which (`verifyBehind`); a behind hub offers to re-submit the links the
///   server lost (``resubmitHeldLinks(hubId:)``).
/// - **Alerts:** fork, refused (an unauthorised or otherwise invalid link) and the
///   advisory stale-signer finding (D13). **Only a verified chain seals**
///   (``assertSealable(hubId:)``): a fork, a refused chain, a missing chain or a
///   failed fetch all stop sealing in that hub.
///
/// Nothing here canonicalises, hashes or checks a link — every such step is the
/// crate's. This only fetches, calls the crate and remembers verdicts.
final class HubChainService: @unchecked Sendable {

    enum Status: Equatable {
        case verified(head: Head, staleSigners: Int, at: Date = Date())
        /// The server serves no chain for the hub.
        case none
        case fork(String)
        case refused(code: String, detail: String)
        /// The served chain is a strict prefix of the chain this device verified:
        /// the server was restored from a backup and lost `missing` links (wire
        /// spec §5.7 "Server behind", #3717). Not a fork, and not verified:
        /// sealing waits until the server holds them again —
        /// ``resubmitHeldLinks(hubId:)``, here or on another member's device.
        case behind(servedSeq: Int, missing: Int)
    }

    struct Head: Codable, Equatable { let seq: Int; let hash: String }

    enum ChainError: LocalizedError, Equatable {
        case sealingStopped(hubId: String)
        /// Sealing waits because the hub's server is BEHIND this device — restored from a
        /// backup, missing links this device verified (#3729). A reply a carrier transmits
        /// falls back to the server's seal then (`ThreadKeysService.serverSeals`).
        case serverBehind(hubId: String)
        var errorDescription: String? {
            switch self {
            case .sealingStopped, .serverBehind:
                return NSLocalizedString("hub_chain_alert_sealing_stopped", comment: "Sealing stopped in a hub whose chain is not verified")
            }
        }
    }

    /// The server accepted this device's re-submitted links ``appendAttempts`` times and
    /// still serves a chain behind it: it is not keeping the links it accepts. The
    /// message is the desktop's (`HubChainResubmitStalledError`) and names who can act.
    struct ResubmitStalled: Error, Equatable, CustomStringConvertible {
        let hubId: String
        let servedSeq: Int
        let heldSeq: Int
        var description: String {
            "The server for hub \(hubId) accepted this device's re-submitted authority-chain links \(HubChainService.appendAttempts) times "
                + "but still serves a chain ending at seq \(servedSeq), behind this device's seq \(heldSeq). "
                + "It is not keeping the links it accepts: ask the server operator to check the server and its database."
        }
    }

    static let statusDidChange = Notification.Name("HubChainService.statusDidChange")
    static let verifiedLifetime: TimeInterval = 5 * 60

    private let apiService: APIService
    private let cryptoService: CryptoService
    private let keychainService: KeychainService
    /// The format-2 keyring, which follows every verification of every member hub (#2961).
    let groupKeys: GroupKeysService
    private let lock = NSLock()
    private var statuses: [String: Status] = [:]
    /// The member hubs whose last chain read reported a restore hold (#3729 rule 7). While a
    /// hub is held the server takes its links only as replays, so this device signs no job in
    /// it (``restoreHeld(hubId:)``, ``AdminJobRunner``). The server leaves the field out once
    /// the hold is lifted or lapses, so its presence is the verdict: no device clock decides it.
    private var restoreHolds: Set<String> = []

    init(apiService: APIService, cryptoService: CryptoService, keychainService: KeychainService) {
        self.apiService = apiService
        self.cryptoService = cryptoService
        self.keychainService = keychainService
        self.groupKeys = GroupKeysService(apiService: apiService, cryptoService: cryptoService, keychainService: keychainService)
    }

    func status(hubId: String) -> Status? {
        lock.lock(); defer { lock.unlock() }
        return statuses[hubId]
    }

    /// Whether `hubId`'s last chain read reported a restore hold (#3729 rule 7).
    func restoreHeld(hubId: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return restoreHolds.contains(hubId)
    }

    private func recordRestoreHold(_ hubId: String, page: [String: Any]) {
        let held = page["restoreHoldUntil"].map { !($0 is NSNull) } ?? false
        lock.lock(); defer { lock.unlock() }
        guard !Task.isCancelled else { return }
        if held { restoreHolds.insert(hubId) } else { restoreHolds.remove(hubId) }
    }

    private func record(_ hubId: String, _ status: Status) -> Status {
        // Work `reset()` cancelled answers its caller and leaves nothing behind.
        lock.withLock { if !Task.isCancelled { statuses[hubId] = status } }
        NotificationCenter.default.post(name: Self.statusDidChange, object: hubId)
        return status
    }

    /// The crate's closed rejection code of an error (`chain_fork`, …).
    static func rejectionCode(_ error: Error) -> String {
        let message = String(describing: error)
        for marker in ["hub chain rejected (", "sigchain rejected ("] {
            if let open = message.range(of: marker),
               let close = message[open.upperBound...].firstIndex(of: ")") {
                return String(message[open.upperBound..<close])
            }
        }
        return "invalid_input"
    }

    // MARK: - Anchors (Keychain)

    /// Every anchor this device holds. Fails closed: a Keychain read error or an
    /// unreadable value throws — it is never "no anchors", which would let a
    /// server's empty or substituted chain be taken on first use again.
    private func anchors() throws -> [String: Head] {
        guard let data = try keychainService.retrieve(key: KeychainKey.hubChainAnchors) else { return [:] }
        return try JSONDecoder().decode([String: Head].self, from: data)
    }

    func anchor(hubId: String) throws -> Head? {
        lock.lock(); defer { lock.unlock() }
        return try anchors()[hubId]
    }

    /// A head that would move the anchor backwards or sideways (wire spec §5.7).
    struct AnchorFork: Error, CustomStringConvertible {
        let description: String
    }

    /// Advance the anchor for `hubId` under the wire spec §5.7 rule: strictly
    /// forward. A lower seq is refused, and an equal seq with a different hash is
    /// a fork — both throw ``AnchorFork``. The caller holds the hub's queue, so
    /// the read-verify-write it belongs to never interleaves with another.
    func advanceAnchor(hubId: String, head: Head) throws {
        lock.lock(); defer { lock.unlock() }
        try Task.checkCancellation()
        var all = try anchors()
        guard try Self.advances(all[hubId], to: head) else { return }
        all[hubId] = head
        try keychainService.store(key: KeychainKey.hubChainAnchors, data: try JSONEncoder().encode(all))
    }

    /// Throws ``AnchorFork`` for a head below `known` or beside it; whether `head` moves the anchor forward.
    private static func advances(_ known: Head?, to head: Head) throws -> Bool {
        guard let known else { return true }
        if head.seq < known.seq {
            throw AnchorFork(description: "the verified head seq \(head.seq) is below the anchor at seq \(known.seq)")
        }
        if head.seq == known.seq {
            if head.hash != known.hash { throw AnchorFork(description: "a different link at the anchored seq \(known.seq)") }
            return false
        }
        return true
    }

    // MARK: - The held chain (wire spec §5.7 "Server behind", #3717)

    /// The links of a hub's chain as this device last verified them, from
    /// genesis, and the head they end at — as the crate named it (a
    /// verification's head, or the head of a link this device signed), so
    /// whether a link extends them is decided without reading a link field.
    struct HeldChain {
        let head: Head
        let links: [Any]
        /// The user chains `links` were verified with, each only as far as it was
        /// verified (#3729): a `behind` verdict is proved from these, never from a fresh
        /// fetch — a restored server serves only the users its own shorter chain names.
        let userChains: [Any]
    }

    /// `hubId`'s held chain — this device's own record, kept beside the anchor,
    /// so a server restored from a backup can be proved merely behind. Fails
    /// closed like the anchors: an unreadable value throws.
    func held(hubId: String) throws -> HeldChain? {
        guard let data = try keychainService.retrieve(key: KeychainKey.hubChainHeldPrefix + hubId) else { return nil }
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let head = object["head"] as? [String: Any], let seq = head["seq"] as? Int, let hash = head["hash"] as? String,
              let links = object["links"] as? [Any] else {
            throw HeldChainUnreadable()
        }
        // A record written before user chains were held has none, and proves no restore
        // with them; one that is present but unreadable is unreadable.
        let userChains: [Any]
        if let present = object["userChains"] {
            guard let chains = present as? [Any] else { throw HeldChainUnreadable() }
            userChains = chains
        } else {
            userChains = []
        }
        return HeldChain(head: Head(seq: seq, hash: hash), links: links, userChains: userChains)
    }

    /// The held chain this device stored cannot be read: "could not check", never "no links".
    struct HeldChainUnreadable: Error {}

    private func storeHeld(hubId: String, head: Head, links: [Any], userChains: [Any]) throws {
        let object: [String: Any] = ["head": ["seq": head.seq, "hash": head.hash], "links": links, "userChains": userChains]
        try keychainService.store(key: KeychainKey.hubChainHeldPrefix + hubId, data: try JSONSerialization.data(withJSONObject: object))
    }

    /// Remember `links`, just verified against the anchor, as the chain this
    /// device holds, and advance the anchor to `head`. The anchor rule is
    /// checked BEFORE the links are written (a refused head never replaces
    /// them), and they are written before the anchor, so the held chain always
    /// reaches it.
    private func rememberVerified(hubId: String, links: [Any], head: Head, userChains: [Any]) throws {
        let verified = verifiedPrefixes(links: links, userChains: userChains)
        let own = try heldOwnUserChain()
        lock.lock(); defer { lock.unlock() }
        try Task.checkCancellation()
        var all = try anchors()
        let forward = try Self.advances(all[hubId], to: head)
        // Each user chain is kept as far as it was verified; where a served one diverges
        // from a held one the HELD one is kept, and this device's own chain over both.
        let before = try held(hubId: hubId)?.userChains ?? []
        let merged = Self.mergeUserChains(held: Self.mergeUserChains(held: verified, served: before).chains, served: own).chains
        try storeHeld(hubId: hubId, head: head, links: links, userChains: merged)
        guard forward else { return }
        all[hubId] = head
        try keychainService.store(key: KeychainKey.hubChainAnchors, data: try JSONEncoder().encode(all))
    }

    /// Extend the held chain by `link` — this device's own, signed by the crate
    /// on `prev` and just accepted by the server — and advance the anchor to
    /// `head`. The link extends the held chain when `prev` is the held head;
    /// both heads are the crate's, so no link field is read. Otherwise it is
    /// not added, and the next verification re-records the chain.
    private func rememberAppended(hubId: String, link: Any, prev: Head, head: Head) throws {
        if let current = try self.held(hubId: hubId), current.head == prev {
            // This device signed `link` on its own user chain's verified head: that chain
            // is held with it, so a restore that loses both is proved behind (#3729).
            let userChains = Self.mergeUserChains(held: current.userChains, served: try heldOwnUserChain()).chains
            try lock.withLock {
                try Task.checkCancellation()
                try storeHeld(hubId: hubId, head: head, links: current.links + [link], userChains: userChains)
            }
        }
        try advanceAnchor(hubId: hubId, head: head)
    }

    // MARK: - One entry point per hub (wire spec §5.7)

    private var queues: [String: Task<Void, Never>] = [:]
    private var inFlight: [String: Task<Status, Error>] = [:]
    /// How to cancel each piece of chain work still queued or running.
    private var running: [UUID: @Sendable () -> Void] = [:]
    /// Counts removed identities, under `lock`. Work that starts outside a hub's queue (an
    /// invite, a founding) is not in `running`: it keeps the value it began with instead.
    private var identitySession = 0

    /// Stop all chain work and forget every hub, when the identity is removed (#4295). The
    /// chains name every member of each hub: work that lands after this must not store one
    /// again. Every store checks for cancellation, or the session, under `lock`, so once this
    /// returns none can.
    func reset() {
        lock.withLock {
            identitySession += 1
            running.values.forEach { $0() }
            running = [:]
            queues = [:]
            inFlight = [:]
            statuses = [:]
            restoreHolds = []
            verifiedStates = [:]
            resubmits = [:]
        }
        groupKeys.forgetIdentity()
    }

    /// Run `step` after everything already queued for `hubId`: a verification
    /// and every append that moves the anchor are one critical section per hub. Work that began
    /// before it reached the queue passes its `session`, and is refused once that identity is gone.
    private func serialised<T: Sendable>(
        _ hubId: String, session: Int? = nil, _ step: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        let id = UUID()
        let task: Task<T, Error> = try lock.withLock {
            if let session, session != identitySession { throw CancellationError() }
            let prior = queues[hubId]
            let task = Task<T, Error> {
                await prior?.value
                try Task.checkCancellation()
                return try await step()
            }
            running[id] = { task.cancel() }
            queues[hubId] = Task { _ = try? await task.value }
            return task
        }
        defer { lock.withLock { running[id] = nil } }
        return try await task.value
    }

    // MARK: - Load

    /// Every link of the hub's chain, as the server's raw JSON objects. Pages
    /// are contiguous from seq 1, so the next page starts after the count so far.
    private func fetchLinks(hubId: String) async throws -> [Any] {
        var links: [Any] = []
        while true {
            let (status, body) = try await apiService.rawRequest(
                method: "GET", path: APIService.hubPath(hubId, "/api/chain?from=\(links.count + 1)"), body: nil
            )
            guard status == 200,
                  let page = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
                  let pageLinks = page["links"] as? [Any] else {
                throw APIError.requestFailed(statusCode: status, body: body)
            }
            recordRestoreHold(hubId, page: page)
            links.append(contentsOf: pageLinks)
            guard page["hasMore"] as? Bool == true, !pageLinks.isEmpty else { return links }
        }
    }

    /// One crate call, JSON in and JSON out.
    private func crate(_ request: [String: Any]) throws -> Data {
        let json = String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
        return Data(try cryptoService.hubChainCall(requestJson: json).utf8)
    }

    private struct UsersNamed: Decodable { let users: [String] }

    /// The user chain of every user the crate says a verifier of `links` needs,
    /// as the server serves them — the crate reads that shape itself.
    private func userChains(for links: [Any]) async throws -> [Any] {
        let named = try JSONDecoder().decode(UsersNamed.self, from: try crate(["op": "usersNamed", "links": links]))
        var chains: [Any] = []
        for user in named.users {
            let served = try await userChain(of: user)
            if !served.isEmpty { chains.append(served) }
        }
        return chains
    }

    /// One user's chain, as the server serves it.
    private func userChain(of user: String) async throws -> [Any] {
        let (status, body) = try await apiService.rawRequest(method: "GET", path: "/api/users/\(user)/sigchain", body: nil)
        guard status == 200,
              let response = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              let served = response["links"] as? [Any] else {
            throw APIError.requestFailed(statusCode: status, body: body)
        }
        return served
    }

    // MARK: - Held user chains (#3729)

    /// The user a user chain belongs to — its genesis signer, as the crate keys it.
    private static func chainUser(_ chain: [Any]) -> String? {
        ((chain.first as? [String: Any])?["signerPubkey"] as? String)?.lowercased()
    }

    private static func linkHash(_ link: Any) -> String? { OwnUserChain.linkHash(link) }

    /// One user chain per user from `held` and `served`. Where one is a prefix of the
    /// other the longer is kept: a restored server serves a prefix of a chain this device
    /// verified, a user who linked a device since serves a longer one. Where they DIFFER
    /// the served one is kept and the user is named in `diverged` — a rewritten user
    /// chain, never a restore.
    static func mergeUserChains(held: [Any], served: [Any]) -> (chains: [Any], diverged: [String]) {
        var order: [String] = []
        var byUser: [String: [Any]] = [:]
        var diverged: [String] = []
        for case let chain as [Any] in held {
            guard let user = chainUser(chain) else { continue }
            if byUser[user] == nil { order.append(user) }
            byUser[user] = chain
        }
        for case let chain as [Any] in served {
            guard let user = chainUser(chain) else { continue }
            guard let kept = byUser[user] else { order.append(user); byUser[user] = chain; continue }
            let (short, long) = kept.count <= chain.count ? (kept, chain) : (chain, kept)
            if !OwnUserChain.isPrefix(short, of: long) {
                diverged.append(user)
                byUser[user] = chain
            } else if chain.count > kept.count {
                // The held links for the overlap, and only the served links past them.
                byUser[user] = kept + Array(chain[kept.count...])
            } else {
                byUser[user] = kept
            }
        }
        return (order.compactMap { byUser[$0] }, diverged)
    }

    private struct ChainState: Decodable { let userPubkey: String; let headSeq: Int; let headHash: String }

    /// Each of `userChains` cut to the part that is verified: the whole chain when the
    /// crate verifies it alone (`verifySigchain`), so a device removal past every pinned
    /// head is kept as evidence; otherwise up to the highest head any of `links` pins for
    /// that user, which the verification of `links` matched by hash. A tail neither check
    /// covers is never held — a server can append anything there.
    private func verifiedPrefixes(links: [Any], userChains: [Any]) -> [Any] {
        var pinned: [String: Int] = [:]
        for case let link as [String: Any] in links {
            guard let user = (link["signerUser"] as? String)?.lowercased(),
                  let seq = (link["signerUserHead"] as? [String: Any])?["seq"] as? Int else { continue }
            pinned[user] = max(pinned[user] ?? 0, seq)
        }
        var out: [Any] = []
        for case let chain as [Any] in userChains {
            guard let user = Self.chainUser(chain) else { continue }
            if let data = try? crate(["op": "verifySigchain", "links": chain]),
               let state = try? JSONDecoder().decode(ChainState.self, from: data),
               state.userPubkey.lowercased() == user, state.headSeq == chain.count,
               state.headHash == Self.linkHash(chain[chain.count - 1]) {
                out.append(chain)
            } else if let upTo = pinned[user], upTo > 0, chain.count >= upTo {
                out.append(Array(chain.prefix(upTo)))
            }
        }
        return out
    }

    /// The user chains to verify `hubId`'s served chain with: the served ones, each
    /// extended by the one this device holds for that user (beside the held chain, or its
    /// own) where the served one is a prefix of it. A truncated user chain — one that
    /// leaves out a device removal this device has seen, or that a restore lost — is not
    /// believed over what this device verified. `diverged` names each user whose served
    /// chain rewrites a held one: user chains are append-only, so the hub is refused.
    private func knownUserChains(hubId: String, served: [Any]) throws -> (chains: [Any], diverged: [String]) {
        let held = Self.mergeUserChains(held: try self.held(hubId: hubId)?.userChains ?? [], served: try heldOwnUserChain())
        let merged = Self.mergeUserChains(held: held.chains, served: served)
        return (merged.chains, Array(Set(held.diverged + merged.diverged)).sorted())
    }

    private static func divergedDetail(_ users: [String]) -> String {
        "the server's user chain for \(users.joined(separator: ", ")) differs from the one this device verified"
    }

    // MARK: - This device's own user chain (#3729)

    private var ownChain: OwnUserChain { OwnUserChain(keychainService: keychainService, apiService: apiService, cryptoService: cryptoService) }

    /// This device's own user chain as it last verified it — only while it is this identity's.
    private func heldOwnUserChain() throws -> [Any] {
        guard let own = try ownChain.held(), !own.links.isEmpty,
              own.user.lowercased() == cryptoService.signingPubkeyHex?.lowercased() else { return [] }
        return [own.links]
    }

    /// Re-submit this device's own lost user-chain links, if the server is behind on them.
    private func resubmitLostOwnLinks() async throws {
        guard let own = try ownChain.held(), own.user.lowercased() == cryptoService.signingPubkeyHex?.lowercased() else { return }
        try await ownChain.resubmitLost(user: own.user, served: try await userChain(of: own.user))
    }

    private var verifiedStates: [String: HubChainVerified] = [:]

    /// The crate's verified answer for `hubId`'s chain, from this device's last
    /// successful verification — `nil` when the hub has none.
    func verified(hubId: String) -> HubChainVerified? {
        lock.lock(); defer { lock.unlock() }
        return verifiedStates[hubId]
    }

    /// Fetch and verify `hubId`'s chain against this device's anchor; advance the
    /// anchor. The one entry point (wire spec §5.7): every caller — the banner,
    /// the sealing gate, a hub switch — shares a verification already in flight
    /// for the hub. A refused chain is an answer, recorded so sealing stops.
    @discardableResult
    func load(hubId: String) async throws -> Status {
        let task: Task<Status, Error> = lock.withLock {
            if let pending = inFlight[hubId] { return pending }
            let task = Task<Status, Error> {
                defer { self.lock.withLock { self.inFlight[hubId] = nil } }
                return try await self.serialised(hubId) { try await self.loadNow(hubId: hubId) }
            }
            inFlight[hubId] = task
            return task
        }
        return try await task.value
    }

    /// Verify `hubId`'s chain afresh after something changed it (the hub-keys doorbell).
    /// Unlike `load`, never answers with a verification already in flight: that one may
    /// have read the chain before the change, and its grants before they were stored.
    /// "Could not check" is not a verdict — it is logged, and the next ring or the
    /// sealing gate verifies again.
    func reload(hubId: String) async {
        let running = lock.withLock { inFlight[hubId] }
        _ = try? await running?.value
        do {
            try await load(hubId: hubId)
        } catch {
            // DEBUG only, like every other log line here: `error` is a transport or crate
            // error (a status and a server body, or a refusal code), never a key, a seed
            // or a member list, but a release build logs nothing about a hub's chain.
            #if DEBUG
            print("[hub-keys] hub \(hubId): could not re-verify after a key change: \(error)")
            #endif
        }
    }

    /// `load`, inside the hub's queue. `served`: grants read before this chain read, to
    /// judge against it (`GroupKeysService.sync`).
    private func loadNow(hubId: String, served: GroupKeysService.ServedGrants? = nil) async throws -> Status {
        let links = try await fetchLinks(hubId: hubId)
        let anchor = try anchor(hubId: hubId)
        if links.isEmpty {
            return record(hubId, anchor.map { .fork("the server serves no chain, but this device verified seq \($0.seq)") } ?? .none)
        }
        let servedUserChains = try await userChains(for: links)
        let known = try knownUserChains(hubId: hubId, served: servedUserChains)
        var chain: [String: Any] = ["links": links, "userChains": known.chains]
        if let anchor { chain["anchor"] = ["seq": anchor.seq, "hash": anchor.hash] }
        var request = chain
        request["op"] = "verify"
        var unjudged: GroupKeysService.ServedGrants?
        do {
            let verified = try JSONDecoder().decode(HubChainVerified.self, from: try crate(request))
            // A valid chain of ANOTHER hub, served for this one, is refused.
            guard verified.hub == hubId else {
                return record(hubId, .refused(code: "chain_hub_mismatch", detail: "the served chain is hub \(verified.hub)'s"))
            }
            // A valid chain served with a user chain that rewrites one this device verified
            // is refused: nothing is stored, the anchor does not move (#3729).
            guard known.diverged.isEmpty else {
                return record(hubId, .refused(code: "chain_user_diverged", detail: Self.divergedDetail(known.diverged)))
            }
            let head = Head(seq: verified.head.seq, hash: verified.head.hash)
            try rememberVerified(hubId: hubId, links: links, head: head, userChains: known.chains)
            try lock.withLock {
                try Task.checkCancellation()
                verifiedStates[hubId] = verified
            }
            // The keyring follows every verification: a new epoch is adopted on the
            // chain event, not at the next unlock (#2831). A key failure is logged and
            // retried on the next verification; it never turns a verified chain into a
            // refused one.
            do { unjudged = try await groupKeys.sync(hubId: hubId, chain: chain, state: verified.state, served: served) } catch {
                #if DEBUG
                print("[group-keys] hub \(hubId): the keyring did not load this verification: \(error)")
                #endif
            }
            if unjudged == nil {
                await replayTruncatedUserChains(hubId: hubId, served: servedUserChains, known: known.chains)
                return record(hubId, .verified(head: head, staleSigners: verified.alerts.count))
            }
        } catch let fork as AnchorFork {
            return record(hubId, .fork(fork.description))
        } catch is DecodingError {
            return record(hubId, .refused(code: "invalid_input", detail: "unreadable crate answer"))
        } catch {
            let code = Self.rejectionCode(error)
            let detail = String(describing: error)
            if code == "chain_fork" {
                return try await forkOrBehind(hubId: hubId, links: links, anchor: anchor, forkDetail: detail, userChains: known.chains, diverged: known.diverged)
            }
            if !known.diverged.isEmpty {
                return record(hubId, .refused(code: "chain_user_diverged", detail: "\(detail) (\(Self.divergedDetail(known.diverged)))"))
            }
            // A signer's user chain neither the server nor this device holds far enough
            // (`chain_user_head`, `chain_user_unknown`) is refused, never a fork (#3729).
            return record(hubId, .refused(code: code, detail: detail))
        }
        // A grant this chain does not vouch for may be ahead of it: a rotation can commit
        // between the two reads. The chain is read and verified once more, now after the
        // grants, and the refusal — if it stands — is that chain's.
        return try await loadNow(hubId: hubId, served: unjudged)
    }

    private struct BehindAnswer: Decodable { let servedHead: Head; let verified: HubChainVerified }

    /// The links the server lost, per behind hub: the crate's `resubmit`, from
    /// the verification that found the hub behind.
    private var resubmits: [String: [Any]] = [:]

    /// The codes for a signer's user chain the verifier was not given far enough (#3729).
    private static let userChainCodes: Set<String> = ["chain_user_head", "chain_user_unknown"]

    /// A served chain without this device's anchor: a fork, unless the crate finds it a
    /// strict prefix of the held chain — a server restored from a backup (wire spec §5.7
    /// "Server behind", #3717). The crate decides (`verifyBehind`) and verifies the held
    /// chain from genesis while it does; a different link at any seq, a held chain that
    /// does not reach the anchor or verify, or a served user chain that rewrites a held
    /// one (`diverged`), stays a fork. `userChains` are the held ones extended by the
    /// served ones (`knownUserChains`) — never a fresh fetch of the held links' signers,
    /// which a restored server refuses for a signer its shorter chain does not name
    /// (#3729). A held link whose signer's user chain is still not far enough is refused,
    /// never a fork: no link is in dispute.
    private func forkOrBehind(hubId: String, links: [Any], anchor: Head?, forkDetail: String, userChains: [Any], diverged: [String]) async throws -> Status {
        guard let anchor, let heldLinks = try self.held(hubId: hubId)?.links, !heldLinks.isEmpty else {
            return record(hubId, .fork(forkDetail))
        }
        guard diverged.isEmpty else {
            return record(hubId, .fork("\(forkDetail) (not a restore: \(Self.divergedDetail(diverged)))"))
        }
        let request: [String: Any] = [
            "op": "verifyBehind",
            "links": links,
            "held": heldLinks,
            "userChains": userChains,
            "anchor": ["seq": anchor.seq, "hash": anchor.hash],
        ]
        do {
            let data = try crate(request)
            let behind = try JSONDecoder().decode(BehindAnswer.self, from: data)
            guard behind.verified.hub == hubId,
                  let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let resubmit = object["resubmit"] as? [Any] else {
                return record(hubId, .refused(code: "chain_hub_mismatch", detail: "the held chain is hub \(behind.verified.hub)'s"))
            }
            lock.withLock { if !Task.isCancelled { resubmits[hubId] = resubmit } }
            return record(hubId, .behind(servedSeq: behind.servedHead.seq, missing: resubmit.count))
        } catch is DecodingError {
            return record(hubId, .refused(code: "invalid_input", detail: "unreadable crate answer"))
        } catch {
            let code = Self.rejectionCode(error)
            if Self.userChainCodes.contains(code) {
                return record(hubId, .refused(code: code, detail: "\(forkDetail) (a restore could not be proved: \(String(describing: error)))"))
            }
            // Not a strict prefix of a chain this device verified: the fork stands.
            return record(hubId, .fork("\(forkDetail) (not a restore: \(String(describing: error)))"))
        }
    }

    /// Re-submit the links a server restored from a backup lost (wire spec §5.7
    /// "Server behind", #3717): the crate's `resubmit`, in order, each through
    /// the ordinary append. The server stores one only if it extends its head
    /// and verifies, so nothing here can replace a link it holds. Another device
    /// landing them first moves the head — progress, so the chain is re-read.
    /// Returns the verdict after: `.verified` once the server holds this
    /// device's chain again, `.fork` if it took a different link meanwhile.
    /// Throws ``ResubmitStalled`` when the server is still behind after
    /// ``appendAttempts`` rounds: it answers the appends without keeping them.
    @discardableResult
    func resubmitHeldLinks(hubId: String) async throws -> Status {
        try await serialised(hubId) {
            for attempt in 1...Self.appendAttempts {
                let status = try await self.loadNow(hubId: hubId)
                guard case .behind(let servedSeq, let missing) = status else { return status }
                // Every replay names the head this device holds (the held chain past the
                // served head), so a restore hold neither lapses nor lifts until the
                // server has all of it (#3729 rule 7).
                let heldSeq = servedSeq + missing
                // This user's own lost user-chain links go in first: the hub links
                // re-submitted next may pin them (#3729).
                try await self.resubmitLostOwnLinks()
                let lost = self.lock.withLock { self.resubmits[hubId] ?? [] }
                let heldUsers = try self.held(hubId: hubId)?.userChains ?? []
                do {
                    for link in lost {
                        // Then, link by link, the signer's lost user-chain links up to the
                        // head this link pins — another member's too, whose own device may
                        // be gone (#3729) — so no hub link waits on a user chain for good.
                        // Every hub link goes up as a replay: the server accepts one from
                        // any member.
                        try await self.replayPinnedUserLinks(link, heldUsers: heldUsers)
                        let (code, body) = try await self.apiService.rawRequest(
                            method: "POST", path: APIService.hubPath(hubId, "/api/chain"),
                            body: String(decoding: try JSONSerialization.data(withJSONObject: ["link": link, "replay": true, "heldSeq": heldSeq]), as: UTF8.self)
                        )
                        guard code == 201 else { throw APIError.requestFailed(statusCode: code, body: body) }
                    }
                } catch APIError.requestFailed(let code, let body) where APIError.isChainHeadMoved(status: code, body: body) && attempt < Self.appendAttempts {
                    continue
                }
            }
            let after = try await self.loadNow(hubId: hubId)
            guard case .behind(let servedSeq, let missing) = after else { return after }
            // The crate's `resubmit` is the held chain past the served head.
            let stalled = ResubmitStalled(hubId: hubId, servedSeq: servedSeq, heldSeq: servedSeq + missing)
            #if DEBUG
            print("[hub-chain] \(stalled)")
            #endif
            throw stalled
        }
    }

    /// The lost links of `link`'s signer's user chain, up to the head it pins, replayed
    /// from `heldUsers`.
    private func replayPinnedUserLinks(_ link: Any, heldUsers: [Any]) async throws {
        guard let obj = link as? [String: Any],
              let signer = (obj["signerUser"] as? String)?.lowercased(),
              let upTo = (obj["signerUserHead"] as? [String: Any])?["seq"] as? Int,
              let held = heldUsers.lazy.compactMap({ $0 as? [Any] }).first(where: { Self.chainUser($0) == signer }) else { return }
        let served: [Any]
        do {
            served = try await userChain(of: signer)
        } catch APIError.requestFailed(let status, _) where status == 403 {
            // A server that will not show this user's chain to this member: nothing to replay from here.
            return
        }
        try await ownChain.replayLost(user: signer, held: held, upTo: upTo, served: served)
    }

    /// Every user chain this device verified `hubId` with that the server serves a strict
    /// prefix of, replayed in full (#3729): a lost link past every pinned head — a device
    /// removal above all — goes back too, or the server and every device that never held
    /// it would treat a removed device as active again. Run on every verification, so it
    /// never waits on the banner's re-submit, which is gone once the hub links are back.
    /// A refused or failed replay is logged and tried again on the next verification; it
    /// never turns a verified chain — which this device checked against the held user
    /// chain — into a refused one. Desktop's `replayTruncatedUserChains`.
    private func replayTruncatedUserChains(hubId: String, served: [Any], known: [Any]) async {
        var servedByUser: [String: [Any]] = [:]
        for case let chain as [Any] in served { if let user = Self.chainUser(chain) { servedByUser[user] = chain } }
        for case let chain as [Any] in known {
            guard let user = Self.chainUser(chain), let have = servedByUser[user], have.count < chain.count else { continue }
            do {
                try await ownChain.replayLost(user: user, held: chain, upTo: chain.count, served: have)
            } catch {
                #if DEBUG
                print("[hub-chain] hub \(hubId): the lost links of user \(user)'s chain could not be put back: \(error)")
                #endif
            }
        }
    }

    /// Re-verify `hubId`'s chain now, which adopts every grant made to this device since
    /// (``GroupKeysService/sync(hubId:chain:)`` runs inside each verification), so a seal
    /// goes to each group's epoch as the chain names it now and an open sees what was
    /// granted. A grant is not announced to a device whose relay socket missed the
    /// doorbell; reading at the point of use is what makes it count. Throws unless the
    /// chain verifies: nothing is sealed to a hub that did not.
    func refreshKeyring(hubId: String) async throws {
        guard case .verified = try await load(hubId: hubId) else { throw ChainError.sealingStopped(hubId: hubId) }
    }

    /// Refuse to seal in a hub unless this device has VERIFIED its chain. With no
    /// verdict yet (or only "no chain", which a server could claim for any hub) the
    /// chain is loaded first; a fetch failure throws, because "could not check" is
    /// not "checked".
    func assertSealable(hubId: String) async throws {
        var status = self.status(hubId: hubId)
        // A verification is good for `verifiedLifetime`: after that, sealing
        // re-checks the chain (a fork served since is caught), and a failed
        // re-check refuses.
        // A hub that was behind is re-checked too (`default`): another member's
        // device may have re-submitted the lost links since.
        switch status {
        case .fork?, .refused?:
            break
        case .verified(_, _, let at)? where Date().timeIntervalSince(at) < Self.verifiedLifetime:
            break
        default:
            status = try await load(hubId: hubId)
        }
        if case .behind = status { throw ChainError.serverBehind(hubId: hubId) }
        guard case .verified = status else { throw ChainError.sealingStopped(hubId: hubId) }
    }

    // MARK: - Writing (every link is built from intent in the crate, #3133)

    private struct VerifiedHead: Decodable { let activeDevicePubkeys: [String]; let headSeq: Int; let headHash: String }

    /// This device's user-chain head, verified in Rust, with this device active in it.
    /// A server restored from a backup — its copy of this user's chain a strict prefix of
    /// the one this device verified — is given the lost links back first (#3729), so this
    /// device signs on its real head; the verified chain is then held for the next restore.
    private func ownHead(user: String, session: Int) async throws -> Head {
        var served = try await userChain(of: user)
        if try await ownChain.resubmitLost(user: user, served: served) { served = try await userChain(of: user) }
        // Never sign on a chain that does not extend the one this device verified.
        try ownChain.assertExtends(user: user, served: served)
        let state = try JSONDecoder().decode(VerifiedHead.self, from: try crate(["op": "verifySigchain", "links": served]))
        guard let device = cryptoService.signingPubkeyHex, state.activeDevicePubkeys.contains(device) else {
            throw CryptoServiceError.noKeyLoaded
        }
        if state.headSeq == served.count, state.headHash == Self.linkHash(served[served.count - 1]) {
            try lock.withLock {
                try Task.checkCancellation()
                guard session == identitySession else { throw CancellationError() }
                try ownChain.store(user: user, links: served)
            }
        }
        return Head(seq: state.headSeq, hash: state.headHash)
    }

    /// A link the crate signed and the head it makes. `link` is the crate's JSON
    /// object, passed on to the server as is — never read here.
    private struct Signed { let link: Any; let head: Head }

    private struct SignedHead: Decodable { let head: Head }

    private func sign(hubId: String, prev: Head?, signer: String, signerHead: Head, intent: [String: Any]) throws -> Signed {
        let request: [String: Any] = [
            "hub": hubId,
            "prev": prev.map { ["seq": $0.seq, "hash": $0.hash] as [String: Any] } ?? NSNull(),
            "signerUser": signer,
            "signerUserHead": ["seq": signerHead.seq, "hash": signerHead.hash],
            "intent": intent,
        ]
        let answer = try cryptoService.signHubIntent(
            requestJson: String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
        )
        let data = Data(answer.utf8)
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any], let link = object["link"] else {
            throw CryptoServiceError.noKeyLoaded
        }
        return Signed(link: link, head: try JSONDecoder().decode(SignedHead.self, from: data).head)
    }

    /// Append a link the crate signed. A lost head race is ``APIError/requestFailed(statusCode:body:)`` with 409
    /// and the code `chain_head_moved` (``APIError/isChainHeadMoved(status:body:)``).
    private func append(hubId: String, _ signed: Signed) async throws {
        let (status, body) = try await apiService.rawRequest(
            method: "POST", path: APIService.hubPath(hubId, "/api/chain"),
            body: String(decoding: try JSONSerialization.data(withJSONObject: ["link": signed.link]), as: UTF8.self)
        )
        guard status == 201 else { throw APIError.requestFailed(statusCode: status, body: body) }
    }

    /// The chain write was refused before signing: this device has not verified the hub's chain.
    struct WriteRefused: Error { let hubId: String; let status: Status }

    /// Sign and append the links `intents` names, as this user, on the head this
    /// device has just verified (§5.1): verify, let the caller decide against
    /// the verified state, sign each through the crate, append. A lost race
    /// (`chain_head_moved`) re-reads, re-verifies, re-decides and re-signs; every other
    /// refusal, the other 409s included (`chain_last_admin`), is thrown to the caller at once
    /// (#3661). Every role write takes this path; the server has no unsigned role write (#3133).
    @discardableResult
    func appendIntents(
        hubId: String,
        intents: @escaping @Sendable (HubChainVerified) async throws -> [[String: Any]]
    ) async throws -> HubChainVerified {
        guard let signer = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        return try await serialised(hubId) { try await self.appendIntentsNow(hubId: hubId, signer: signer, intents: intents) }
    }

    /// ``appendIntents(hubId:intents:)``, for a caller already holding the hub's queue.
    private func appendIntentsNow(
        hubId: String,
        signer: String,
        intents: @Sendable (HubChainVerified) async throws -> [[String: Any]]
    ) async throws -> HubChainVerified {
        let session = lock.withLock { identitySession }
        for attempt in 1...Self.appendAttempts {
            let status = try await loadNow(hubId: hubId)
            guard case .verified = status, let verified = self.verified(hubId: hubId) else {
                throw WriteRefused(hubId: hubId, status: status)
            }
            let wanted = try await intents(verified)
            if wanted.isEmpty { return verified }
            let signerHead = try await ownHead(user: signer, session: session)
            var prev = Head(seq: verified.head.seq, hash: verified.head.hash)
            do {
                for intent in wanted {
                    let signed = try sign(hubId: hubId, prev: prev, signer: signer, signerHead: signerHead, intent: intent)
                    try await append(hubId: hubId, signed)
                    try rememberAppended(hubId: hubId, link: signed.link, prev: prev, head: signed.head)
                    prev = signed.head
                }
            } catch APIError.requestFailed(let code, let body) where APIError.isChainHeadMoved(status: code, body: body) && attempt < Self.appendAttempts {
                // Only a lost head race is re-decided. Any other refusal (`chain_last_admin`, a
                // shredded hub) is the server declining the write on its merits and propagates
                // as the ``APIError`` that names it (#3727, #3661).
                continue
            }
            let after = try await loadNow(hubId: hubId)
            guard case .verified = after, let state = self.verified(hubId: hubId) else {
                throw WriteRefused(hubId: hubId, status: after)
            }
            return state
        }
        throw WriteRefused(hubId: hubId, status: .none)
    }

    static let appendAttempts = 3

    /// The most links one ``appendKeyringLinks(hubId:next:)`` run may append.
    static let keyringLinksPerRun = 32

    /// A keyring decision that kept asking for links: it never converged.
    struct KeyringLinksUnbounded: Error { let hubId: String }

    /// `rotateGroup` answered something other than `{link, grants, unreachable}`.
    struct KeyringRotationMalformed: Error { let hubId: String }

    /// The most grants one append may carry (the server's `appendHubChainLinkBodySchema`).
    static let appendGrantsMax = 500

    /// Append the rotations `next` returns, one at a time, until it returns nil
    /// (#2961). The crate's keyring builds and signs each `group_epoch` link
    /// (`rotateGroup`) and keeps the fresh secret, so no host assembles a signed field.
    /// Each decision is made on the head this device has just verified. Each link is
    /// POSTed WITH its epoch's grants, which the server stores in the same transaction
    /// (#3247): from the 201 on — or a lost 201 — the epoch is not this process's to
    /// lose, so a lock or a kill right after the append is recovered by the next
    /// verification's adoption. A lost head race (`chain_head_moved`) re-verifies and
    /// re-decides, as ``appendIntents(hubId:intents:)`` does.
    @discardableResult
    func appendKeyringLinks(
        hubId: String,
        next: @escaping @Sendable (HubChainVerified, Head) async throws -> Any?
    ) async throws -> HubChainVerified {
        guard let signer = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        return try await serialised(hubId) { try await self.appendKeyringLinksNow(hubId: hubId, signer: signer, next: next) }
    }

    /// ``appendKeyringLinks(hubId:next:)``, for a caller already holding the hub's queue.
    private func appendKeyringLinksNow(
        hubId: String,
        signer: String,
        next: @Sendable (HubChainVerified, Head) async throws -> Any?
    ) async throws -> HubChainVerified {
        let session = lock.withLock { identitySession }
        var lost = 0
        var appended = 0
        while true {
            let status = try await loadNow(hubId: hubId)
            guard case .verified = status, let verified = self.verified(hubId: hubId) else {
                throw WriteRefused(hubId: hubId, status: status)
            }
            guard let rotation = try await next(verified, try await ownHead(user: signer, session: session)) else { return verified }
            guard let answer = rotation as? [String: Any], let link = answer["link"] else {
                throw KeyringRotationMalformed(hubId: hubId)
            }
            // The crate orders this user's own grants and the escrow's first: a rotation
            // larger than one request keeps those with its link, and the pending-grant job
            // uploads the rest from the secret this device holds.
            let grants = Array((answer["grants"] as? [Any] ?? []).prefix(Self.appendGrantsMax))
            // A decision that never converges must not grow the chain without bound.
            guard appended < Self.keyringLinksPerRun else { throw KeyringLinksUnbounded(hubId: hubId) }
            var request: [String: Any] = ["link": link]
            if !grants.isEmpty { request["grants"] = grants }
            let (code, body) = try await apiService.rawRequest(
                method: "POST", path: APIService.hubPath(hubId, "/api/chain"),
                body: String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
            )
            if code == 201 {
                appended += 1
                // Who the landed epoch could not be granted to, and why, for the admin view:
                // stated, never dropped (invariant 4).
                groupKeys.noteUnreachable(hubId: hubId, try GroupKeysService.unreachable(of: answer))
                continue
            }
            // Only a lost head race is re-decided. Any other refusal (`chain_last_admin`, a
            // shredded hub, a refused grant) would be refused again, and each pass would have
            // the crate mint a fresh epoch secret for a link that cannot land.
            lost += 1
            if APIError.isChainHeadMoved(status: code, body: body) && lost < Self.appendAttempts { continue }
            // The keyring holds the secret of the link that never landed until it next
            // loads the chain, and refuses to grant while it does: load it now.
            do { _ = try await loadNow(hubId: hubId) } catch {
                #if DEBUG
                print("[hub-chain] hub \(hubId): could not re-verify after a refused append: \(error)")
                #endif
            }
            throw APIError.requestFailed(statusCode: code, body: body)
        }
    }

    // MARK: - Role writes (#3133): every one a signed link, built in the crate

    /// The permission ids the chain evaluates, from the crate — never restated here.
    struct Vocabulary: Decodable {
        let roleManagement: String
        let readerPurposes: [String: [String]]
        /// The newest catalogue version the crate knows: the one a genesis it builds pins.
        let catalogVersion: Int
    }

    /// The newest vocabulary, or — given a chain's `catalogVersion` — the one that chain has
    /// adopted: only its reader purposes may have a group in the hub (#3949).
    func vocabulary(catalogVersion: Int? = nil) throws -> Vocabulary {
        var request: [String: Any] = ["op": "vocabulary"]
        if let catalogVersion { request["catalogVersion"] = catalogVersion }
        return try JSONDecoder().decode(Vocabulary.self, from: try crate(request))
    }

    /// What the verified `state` grants `user`: `["*"]` for the founder during the
    /// bootstrap, their bundles' permissions, or `nil` when the chain does not list them.
    static func permissions(of user: String, in state: HubChainState) -> [String]? {
        if state.bootstrap == 1 && state.founder == user { return ["*"] }
        return state.members.first { $0.user == user }?.permissions
    }

    func managesRoles(_ state: HubChainState, user: String) throws -> Bool {
        guard let held = Self.permissions(of: user, in: state) else { return false }
        let roleManagement = try vocabulary().roleManagement
        return held.contains("*") || held.contains(roleManagement)
    }

    enum RoleWriteError: LocalizedError {
        case bundleNotGrantable(String)
        case beyondSigner(bundle: String, permissions: [String])
        case catalogMismatch(served: Int, expected: Int)
        case notTheRolesOwn(String)
        var errorDescription: String? {
            switch self {
            case .bundleNotGrantable(let b): return "Bundle \(b) cannot be granted in this hub"
            case .beyondSigner(let b, let p): return "Bundle \(b) would grant permissions this device does not hold: \(p.joined(separator: ", "))"
            case .catalogMismatch(let served, let expected):
                return "The server expanded these bundles at catalogue \(served); this device signs them at catalogue \(expected)"
            case .notTheRolesOwn(let b): return "The server's permissions for \(b) are not the role's own"
            }
        }
    }

    /// Refuse to sign bundle sets the server named unless they were expanded at
    /// `catalogVersion` — the version the crate pins in a genesis, or the one this
    /// device VERIFIED the chain at, never the one the server says (#3648, #3949) —
    /// and a shipped default role's set is exactly the one this client ships for it
    /// at that version (``ShippedRoles``). Desktop's `assertShippedBundle` is the same.
    static func assertSignable(_ bundles: [HubFoundingBundle], servedAt served: Int, catalogVersion: Int) throws {
        guard served == catalogVersion else { throw RoleWriteError.catalogMismatch(served: served, expected: catalogVersion) }
        for b in bundles where ShippedRoles.isShipped(b.bundle) {
            guard ShippedRoles.permissions(of: b.bundle, at: catalogVersion) == b.permissions.sorted() else {
                throw RoleWriteError.notTheRolesOwn(b.bundle)
            }
        }
    }

    /// Policy intents defining whichever of `bundleIds` the chain lacks. The
    /// server names each set, but this device signs it, so no bundle may declare
    /// a permission the signer does not hold — a server cannot borrow an admin's
    /// signature to escalate — and each set must pass ``assertSignable(_:servedAt:catalogVersion:)``
    /// at the verified chain's catalogue version.
    private func missingBundlePolicies(hubId: String, signer: String, state: HubChainState, bundleIds: [String]) async throws -> [[String: Any]] {
        let defined = Set(state.bundles.map(\.bundle))
        let missing = Array(Set(bundleIds).subtracting(defined)).sorted()
        if missing.isEmpty { return [] }
        let catalog: HubFoundingResponse = try await apiService.request(method: "GET", path: APIService.hubPath(hubId, "/api/bundles"))
        let own = Self.permissions(of: signer, in: state)
        return try missing.map { bundle in
            guard let def = catalog.bundles.first(where: { $0.bundle == bundle }) else { throw RoleWriteError.bundleNotGrantable(bundle) }
            try Self.assertSignable([def], servedAt: catalog.catalogVersion, catalogVersion: state.catalogVersion ?? 1)
            let beyond = own == nil ? def.permissions : own!.contains("*") ? [] : def.permissions.filter { !own!.contains($0) }
            if !beyond.isEmpty { throw RoleWriteError.beyondSigner(bundle: bundle, permissions: beyond) }
            return ["type": "bundlePolicy", "bundle": bundle, "permissions": def.permissions]
        }
    }

    /// Change the bundles `user` holds in `hubId`: `change` is given what the chain says
    /// they hold NOW (on every head it is decided on) and answers what they should hold.
    /// Define what the chain lacks, grant what they lack, revoke what they hold beyond it.
    /// A screen's own copy of the held roles is never signed, so a role another admin
    /// gave meanwhile survives. Answering `[]` removes them from the hub.
    ///
    /// A revoke re-keys in the same action (``rotateAfterRemovalNow(hubId:signer:removed:)``):
    /// removing someone IS the authorisation to rotate what they could hold. A grant
    /// rotates nothing — a new member is granted the existing epochs, history included
    /// (#2961 Model 5) — except a group whose current epoch is memberless: the grant that
    /// gives it its first member makes it rotation pending, and this device, which signed
    /// that grant and so is online now, rotates it in the same hold
    /// (``rotateForFirstMemberNow(hubId:signer:member:)``). Returns how many groups the
    /// re-key did not finish: still rotation
    /// pending, or rotated with the new epoch's grants not yet stored. Android's
    /// `HubChainService.setMemberBundles` and desktop's `changeMemberBundles` do the same.
    ///
    /// A change that would leave them with no role signs nothing and throws
    /// ``LastRoleError``, unless the caller says it is a `removal` the admin confirmed.
    @discardableResult
    func changeMemberBundles(
        hubId: String, user: String, removal: Bool = false, change: @escaping @Sendable (Set<String>) -> Set<String>
    ) async throws -> Int {
        guard let signer = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        return try await serialised(hubId) {
            let revoked = DecisionFlag()
            let granted = DecisionFlag()
            _ = try await self.appendIntentsNow(hubId: hubId, signer: signer) { verified in
                let held = Set(verified.state.members.first { $0.user == user }?.bundles ?? [])
                let wanted = change(held)
                if wanted.isEmpty && !held.isEmpty && !removal { throw LastRoleError() }
                let added = wanted.subtracting(held).sorted()
                let policies = try await self.missingBundlePolicies(hubId: hubId, signer: signer, state: verified.state, bundleIds: added)
                let grants: [[String: Any]] = added.map { ["type": "roleGrant", "user": user, "bundle": $0] }
                let revokes: [[String: Any]] = held.subtracting(wanted).sorted().map { ["type": "roleRevoke", "user": user, "bundle": $0] }
                revoked.set(!revokes.isEmpty)
                granted.set(!grants.isEmpty)
                return policies + grants + revokes
            }
            if granted.value && !revoked.value {
                return try await self.rotateForFirstMemberNow(hubId: hubId, signer: signer, member: user)
            }
            // Asked even when there was nothing to revoke: the rotation an earlier
            // revoke made due may still be waiting.
            return try await self.rotateAfterRemovalNow(hubId: hubId, signer: signer, removed: user)
        }
    }

    /// Taking this role away would remove the member from the hub, which nobody confirmed.
    struct LastRoleError: Error {}

    /// Sign `member` into the hub: append the `role_grant`s `intents` decides
    /// (``appendIntents(hubId:intents:)``), then, in the same hold of the hub's queue,
    /// rotate every group those grants gave its first member
    /// (``rotateForFirstMemberNow(hubId:signer:member:)``). An admin's approval of a
    /// pending member (``AdminJobRunner``'s `approve`) signs through here, as ``changeMemberBundles(hubId:user:change:)`` does for a role change.
    /// Throws only if the grants do not land; the rotation stays pending for
    /// `maintain-groups` if it cannot.
    @discardableResult
    func signMemberIn(
        hubId: String,
        member: String,
        intents: @escaping @Sendable (HubChainVerified) async throws -> [[String: Any]]
    ) async throws -> HubChainVerified {
        guard let signer = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        return try await serialised(hubId) {
            let granted = DecisionFlag()
            let signedIn = try await self.appendIntentsNow(hubId: hubId, signer: signer) { current in
                let wanted = try await intents(current)
                granted.set(wanted.contains { ($0["type"] as? String) == "roleGrant" && ($0["user"] as? String) == member })
                return wanted
            }
            guard granted.value else { return signedIn }
            do {
                _ = try await self.rotateForFirstMemberNow(hubId: hubId, signer: signer, member: member)
            } catch let cancelled as CancellationError {
                throw cancelled
            } catch {
                // The grant stands; the group stays rotation pending for `maintain-groups`.
                #if DEBUG
                print("[hub-chain] hub \(hubId): the grant stands; its first-member rotation stopped: \(error)")
                #endif
            }
            return self.verified(hubId: hubId) ?? signedIn
        }
    }

    /// Whether the last decision of a write revoked (or granted) anything (a decision may
    /// run more than once: a lost head race re-decides on the new head).
    final class DecisionFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var flag = false
        func set(_ value: Bool) { lock.withLock { flag = flag || value } }
        var value: Bool { lock.withLock { flag } }
    }

    /// The second half of a removal, inside the same hold of the hub's queue: a `removal`
    /// epoch for every group `removed` could still hold, and for every memberless group a
    /// grant in the same change made them the first member of
    /// (``rotatePendingNow(hubId:signer:cause:due:)``).
    private func rotateAfterRemovalNow(hubId: String, signer: String, removed: String) async throws -> Int {
        try await rotatePendingNow(hubId: hubId, signer: signer, cause: "removal") {
            $0.awaitsAdminAfterRemoval(of: removed) || $0.awaitsAdminForFirstMember(removed)
        }
    }

    /// The second half of a grant, inside the same hold of the hub's queue: rotate every
    /// group whose memberless epoch the grant gave `member` as its first member (#2961
    /// ruling on empty groups). The rotation is what grants them: nothing was sealed to
    /// the memberless epoch. The device that signed the grant is online at that moment,
    /// so it runs the rotation now; `maintain-groups` is the backstop if it cannot.
    private func rotateForFirstMemberNow(hubId: String, signer: String, member: String) async throws -> Int {
        // `cause` names the log line; the link signs the reason the crate derived
        // (`first_member` here, unless the group is also due for a departure).
        try await rotatePendingNow(hubId: hubId, signer: signer, cause: "grant") { $0.awaitsAdminForFirstMember(member) }
    }

    /// Inside the same hold of the hub's queue, an epoch for every rotation-pending group
    /// `due` accepts, each appended with its grants (#3247), then whatever grants of them
    /// one append could not carry.
    ///
    /// A refused rotation or grant upload does not undo the role change (`cause`). The
    /// result counts every group whose re-key did not finish: still rotation pending, or
    /// with grants awaiting upload (kept in ``GroupKeysService``'s durable outbox). Every
    /// admin device's `maintain-groups` job and every member device's
    /// `grant-pending-epochs` job (``AdminJobRunner``) finish them.
    private func rotatePendingNow(
        hubId: String,
        signer: String,
        cause: String,
        due: @escaping @Sendable (GroupKeysService.RotationPending) -> Bool
    ) async throws -> Int {
        let keys = groupKeys
        do {
            _ = try await appendKeyringLinksNow(hubId: hubId, signer: signer) { verified, head in
                guard try self.managesRoles(verified.state, user: signer) else { return nil }
                return try await keys.nextRemovalEpochLink(hubId: hubId, signerUserHead: head, due: due)
            }
        } catch {
            #if DEBUG
            print("[hub-chain] hub \(hubId): the \(cause) stands; a key rotation is pending: \(error)")
            #endif
        }
        do {
            try await keys.grantPendingEpochs(hubId: hubId)
        } catch {
            // Not forgotten: the outbox keeps this user's own, the result below counts
            // their groups, and the grant-pending-epochs job retries them.
            #if DEBUG
            print("[hub-chain] hub \(hubId): some grants of the new epochs are not yet stored: \(error)")
            #endif
        }
        let rotations = try await keys.refreshRotationPending(hubId: hubId).filter(due).map(\.group)
        return Set(rotations).union(keys.awaitingGrants(hubId: hubId)).count
    }

    /// The anchor an invite into `hubId` carries (§5.7): this device's verified
    /// head after defining the bundles the invite chooses.
    func inviteAnchor(hubId: String, bundleIds: [String]) async throws -> InviteAnchor {
        guard let signer = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        let verified = try await appendIntents(hubId: hubId) { verified in
            try await self.missingBundlePolicies(hubId: hubId, signer: signer, state: verified.state, bundleIds: bundleIds)
        }
        return InviteAnchor(hash: verified.head.hash, hub: hubId, seq: verified.head.seq)
    }

    // MARK: - Invite records (#3142, wire spec §5.7)

    /// What creating an invite takes beyond its name, phone and roles: the anchor,
    /// the code this device chose (its hash is what is signed) and the signature.
    struct SignedInviteFields: Sendable {
        let anchor: InviteAnchor
        let code: String
        let signature: InviterSignature
    }

    /// Define `bundleIds` in the chain, take this device's verified head as the
    /// invite's anchor, and sign the invite record with this device. The crate
    /// builds the record from the intent and hashes the code; nothing is assembled here.
    func signInvite(hubId: String, bundleIds: [String]) async throws -> SignedInviteFields {
        guard let signer = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        let session = lock.withLock { identitySession }
        let anchor = try await inviteAnchor(hubId: hubId, bundleIds: bundleIds)
        let code = UUID().uuidString.lowercased()
        let head = try await ownHead(user: signer, session: session)
        let intent: [String: Any] = [
            "hub": hubId,
            "code": code,
            "bundles": bundleIds,
            "anchor": ["seq": anchor.seq, "hash": anchor.hash],
            "inviter": signer,
            "inviterUserHead": ["seq": head.seq, "hash": head.hash],
        ]
        let answer = try cryptoService.signHubInvite(
            intentJson: String(decoding: try JSONSerialization.data(withJSONObject: intent), as: UTF8.self)
        )
        let signed = try JSONDecoder().decode(SignedHubInvite.self, from: Data(answer.utf8))
        return SignedInviteFields(
            anchor: anchor,
            code: code,
            signature: InviterSignature(inviterDevice: signed.inviterDevice, inviterUserHead: signed.inviterUserHead, sig: signed.sig)
        )
    }

    /// A verified invite record (`hub_chain::HubInviteVerified`): what the crate says it holds.
    struct InviteVerified: Decodable, Equatable, Sendable {
        let hub: String
        let inviter: String
        let inviteCodeHash: String
        let bundles: [String]
    }

    /// Verify inviter-signed invite records against `hubId`'s chain in the crate:
    /// each record's signature, the inviter's authority at its anchor and now,
    /// and this device's own trusted anchor. A record the crate refused is `nil`
    /// at its position. THROWS when the chain or a user chain could not be
    /// fetched: that is "could not check", never a verdict on the record.
    func verifyInviteRecords(hubId: String, invites: [SignedHubInvite]) async throws -> [InviteVerified?] {
        if invites.isEmpty { return [] }
        let links = try await fetchLinks(hubId: hubId)
        let anchor = try anchor(hubId: hubId)
        var chains = try await userChains(for: links)
        // An inviter need not have signed any hub link, so the chain's own signers
        // do not cover them: fetch each remaining inviter's user chain.
        let have = Set(chains.compactMap { ($0 as? [[String: Any]])?.first?["signerPubkey"] as? String })
        for inviter in Set(invites.map(\.inviter)).subtracting(have).sorted() {
            let served = try await userChain(of: inviter)
            if !served.isEmpty { chains.append(served) }
        }
        return try invites.map { invite in
            let record = try JSONSerialization.jsonObject(with: JSONEncoder().encode(invite))
            var request: [String: Any] = ["op": "verifyInvite", "invite": record, "links": links, "userChains": chains]
            if let anchor { request["anchor"] = ["seq": anchor.seq, "hash": anchor.hash] }
            // The crate's only failure here is its verdict on the record.
            return try? JSONDecoder().decode(InviteVerified.self, from: try crate(request))
        }
    }

    /// Take an invite link's anchor as this device's trusted anchor for its hub
    /// (§5.7) — only for a hub this device holds no anchor for. It seeds trust;
    /// it never moves an anchor this device already verified.
    func trustInviteAnchor(_ anchor: InviteAnchor) async throws {
        try await serialised(anchor.hub) {
            let known = try self.anchor(hubId: anchor.hub)
            guard known == nil else { return }
            try self.advanceAnchor(hubId: anchor.hub, head: Head(seq: anchor.seq, hash: anchor.hash))
        }
    }

    // MARK: - Founding (new-hub genesis, §5.6)

    /// Found a hub: this device signs its genesis (the founder alone, holding the
    /// founder bundles the server's catalog names), the server stores it as the
    /// chain's first link, then each bundle's permissions are committed in a
    /// `policy {kind: bundle}` link — every link built in the crate from its
    /// intent. Returns the hub's id and the created hub's response body.
    ///
    /// Answers once those are committed: the hub exists. Its reader groups, a dozen
    /// keyring links, are the caller's next step (``createFoundingGroups(hubId:)``), so
    /// the create sheet does not wait on them (#4000).
    func foundHub(fields: [String: Any]) async throws -> (hubId: String, created: String) {
        guard let founder = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        let session = lock.withLock { identitySession }
        let founding: HubFoundingResponse = try await apiService.request(method: "GET", path: "/api/hubs/founding")
        // The crate pins the newest catalogue it knows in the genesis it builds; the
        // founder bundles must be expanded at that same version (#3648, #3949).
        try Self.assertSignable(founding.bundles, servedAt: founding.catalogVersion, catalogVersion: try vocabulary().catalogVersion)
        let head = try await ownHead(user: founder, session: session)
        let hubId = UUID().uuidString.lowercased()
        let genesis = try sign(
            hubId: hubId, prev: nil, signer: founder, signerHead: head,
            intent: ["type": "genesis", "bundles": founding.bundles.map(\.bundle)]
        )
        var body = fields
        body["id"] = hubId
        body["genesis"] = genesis.link
        let (status, created) = try await apiService.rawRequest(
            method: "POST", path: "/api/hubs",
            body: String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
        )
        guard status == 201 || status == 200 else { throw APIError.requestFailed(statusCode: status, body: created) }
        let bundles = founding.bundles
        let genesisHead = genesis.head
        let genesisLink = genesis.link
        try await serialised(hubId, session: session) {
            // This device's own genesis is the first link it holds.
            try self.rememberVerified(hubId: hubId, links: [genesisLink], head: genesisHead, userChains: [])
            var prev = genesisHead
            for bundle in bundles {
                let signed = try self.sign(
                    hubId: hubId, prev: prev, signer: founder, signerHead: head,
                    intent: ["type": "bundlePolicy", "bundle": bundle.bundle, "permissions": bundle.permissions]
                )
                try await self.append(hubId: hubId, signed)
                try self.rememberAppended(hubId: hubId, link: signed.link, prev: prev, head: signed.head)
                prev = signed.head
            }
        }
        return (hubId, created)
    }

    /// The last step of founding: the founder's device creates each purpose group
    /// (#2961), so it holds every group's first epoch as soon as the hub exists. Before
    /// this the founder's own banner said "waiting for an admin to finish setup" about the
    /// hub they had just created, and the server refused every inbound message to it,
    /// until a later job run made the groups. Takes the hub's serialised section, after
    /// ``foundHub(fields:)``'s.
    ///
    /// The hub exists by now, so a failure here does not fail the founding: the
    /// founder's ``AdminJobRunner/maintainGroups`` creates what is still missing on its next
    /// run, and until then the banner says the setup is unfinished, which is true. While
    /// it runs, how far it has got is in ``GroupKeysService/pendingWork(hubId:)``
    /// (`foundingGroups`), cleared when it ends. Never throws: it runs after the hub exists.
    func createFoundingGroups(hubId: String) async {
        guard let founder = cryptoService.signingPubkeyHex else { return }
        let keys = groupKeys
        do {
            try await serialised(hubId) {
                defer { keys.noteFoundingGroups(hubId: hubId, state: nil) }
                _ = try await self.appendKeyringLinksNow(hubId: hubId, signer: founder) { verified, head in
                    guard try self.managesRoles(verified.state, user: founder) else { return nil }
                    // Only the purposes this chain has adopted (absent: version 1, #3949).
                    let readerPurposes = Array(try self.vocabulary(catalogVersion: verified.state.catalogVersion ?? 1).readerPurposes.keys)
                    keys.noteFoundingGroups(hubId: hubId, state: verified.state, readerPurposes: readerPurposes)
                    return try keys.nextPurposeGroupLink(
                        hubId: hubId, state: verified.state, signerUserHead: head, readerPurposes: readerPurposes
                    )
                }
            }
        } catch {
            #if DEBUG
            print("[hub-chain] hub \(hubId): founding could not create the reader groups; the admin jobs will retry: \(error)")
            #endif
        }
    }
}
