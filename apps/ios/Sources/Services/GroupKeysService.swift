import Foundation

/// Format-2 group keys on iOS (#2961; wire spec §2.7–§2.9) — the same model as
/// desktop's `src/client/lib/group-keys.ts`.
///
/// The keyring lives in Rust (`CryptoService.v2Call`): epoch and thread-key
/// secrets never enter Swift. This service keeps it in step with the hub chain:
///
/// - every verification of a hub's chain (`HubChainService.load`, the one entry
///   point) loads that chain into the keyring and adopts the grants addressed to
///   this device — in EVERY member hub, not only the one on screen (multi-hub
///   axiom); a new epoch is adopted on the chain event, never at the next unlock
///   (#2831);
/// - each grant passes all four checks in the crate; a refused one is a visible
///   alert, never a silent skip (#2961 A2);
/// - sealing goes to the declared groups' CURRENT epochs per the chain, and a
///   forked hub refuses (the crate's `chain_fork`);
/// - a fresh epoch is never held by the keyring (zeroized on lock) alone: the crate's
///   `rotateGroup` answers the signed link WITH the epoch's grants, signed against the
///   chain the link extends, and ``HubChainService/appendKeyringLinks(hubId:next:)``
///   appends both in one request that the server stores in one transaction (#3247). A
///   lock, a kill or a lost response after the append loses nothing: every holder
///   re-adopts the epoch from the server.
/// - grants the pending-grant job makes later (a member's new device) keep this user's
///   own in a durable outbox in the Keychain until the server's index lists them;
///   every verification re-adopts them and every run retries the upload
///   (``awaitingGrants(hubId:)``). Android's `GroupKeysService` and desktop's
///   `group-keys.ts` are the same model.
final class GroupKeysService: @unchecked Sendable {
    /// A grant the crate refused, by its closed code (#2961 A2).
    struct KeyAlert: Decodable, Sendable, Equatable {
        let hub: String
        let group: String
        let epoch: Int
        let code: String
        let detail: String
    }

    /// The document types of the hub vocabulary sealed to `members` (`HUB_VALUE_TYPE`).
    /// Each `typeRef` is the generated `SealedConstants` value, never a literal here.
    enum HubValueType: Sendable {
        case tag
        case team
        case role

        /// What the content AAD binds as the document's type.
        var typeRef: String {
            switch self {
            case .tag: SealedConstants.hubValueTypeTag
            case .team: SealedConstants.hubValueTypeTeam
            case .role: SealedConstants.hubValueTypeRole
            }
        }
    }

    /// The `members` group: every user holding a role grant in the hub (#2961 decision 1).
    static let members: [String: Any] = ["kind": SealedConstants.purposeKind, "subject": SealedConstants.membersSubject]

    private let apiService: APIService
    private let cryptoService: CryptoService
    private let keychainService: KeychainService
    private let lock = NSLock()
    private var alerts: [String: [KeyAlert]] = [:]
    /// The hubs whose chain the keyring has loaded this session.
    private var loaded: Set<String> = []
    private var required: [String: [HeldEpoch]] = [:]
    /// Per hub, the seq of the chain head the keyring last loaded.
    private var heads: [String: Int] = [:]
    /// Per hub, the chain head a write was refused at with `epoch_memberless`. The hub
    /// still has no admin only while the head is that one: a link (the `first_member`
    /// rotation) moves it, so this is never a flag that outlives the fault.
    private var memberlessAt: [String: Int] = [:]
    /// Serialises every read-modify-write of the outbox record.
    private let outboxLock = NSLock()
    /// Counts removed identities, under `outboxLock`: work that began for one never writes
    /// its grants back after the removal deleted the record (#4295).
    private var identitySession = 0
    /// Per hub, the groups whose grants sit in the outbox (shown by the banner).
    private var awaiting: [String: Set<String>] = [:]
    /// Per hub, the key work this device's jobs left unfinished (shown by the banner).
    private var work: [String: PendingWork] = [:]
    /// Serialises every read-modify-write of the stored erasure-revoke notices.
    private let erasureNoticeLock = NSLock()

    /// Where this device records when it first saw each group epoch: what a scheduled
    /// rotation's period is measured from. Not secret; never a time the server serves.
    private let epochClock: UserDefaults

    init(
        apiService: APIService,
        cryptoService: CryptoService,
        keychainService: KeychainService,
        epochClock: UserDefaults = .standard
    ) {
        self.apiService = apiService
        self.cryptoService = cryptoService
        self.keychainService = keychainService
        self.epochClock = epochClock
    }

    /// The grant alerts of the last adoption in `hubId`.
    func keyAlerts(hubId: String) -> [KeyAlert] {
        lock.withLock { alerts[hubId] ?? [] }
    }

    /// The closed code of a write refused while the hub's `admin` group has a memberless
    /// current epoch (wire spec §5.6, #3725).
    static let epochMemberless = "epoch_memberless"

    /// Whether `error` is a write refused with `epoch_memberless`: the crate's refusal on
    /// this device (`v2 rejected (epoch_memberless)`), or the server's answer (its `code`).
    /// Every tier names `admin`, so in a client's write the code means that group.
    static func isAdminMemberlessRefusal(_ error: Error) -> Bool {
        if ThreadKeysService.rejectionCode(error) == epochMemberless { return true }
        if case APIError.requestFailed(_, let body) = error { return APIError.errorCode(body: body) == epochMemberless }
        return false
    }

    /// What to tell the user about a write that failed: that the hub has no admin and who
    /// can fix it, for an ``isAdminMemberlessRefusal``, else nil (the caller's own message).
    /// Desktop's `writeFailureMessage`.
    static func refusalMessage(for error: Error) -> String? {
        isAdminMemberlessRefusal(error)
            ? NSLocalizedString("group_keys_admin_memberless_refusal", comment: "The hub has no admin; who can fix it")
            : nil
    }

    /// A write in `hubId` was refused with `epoch_memberless`: record it at the chain head
    /// the keyring holds, for the banner (``isAdminMemberless(hubId:)``).
    func noteAdminMemberless(hubId: String) {
        lock.withLock { memberlessAt[hubId] = heads[hubId] ?? -1 }
        // The banner refreshes on the chain's status notification: tell it the keyring moved.
        NotificationCenter.default.post(name: HubChainService.statusDidChange, object: hubId)
    }

    /// Whether the hub still has no admin as far as this device knows: a write was refused
    /// with `epoch_memberless` and the chain has not moved since.
    func isAdminMemberless(hubId: String) -> Bool {
        lock.withLock { memberlessAt[hubId].map { $0 == (heads[hubId] ?? -1) } ?? false }
    }

    /// Whether the keyring has loaded `hubId`'s chain this session. A hub it has not
    /// loaded yet is not a hub without keys.
    func isLoaded(hubId: String) -> Bool {
        lock.withLock { loaded.contains(hubId) }
    }

    /// Forget every hub's alerts and loaded state. Called on lock, wipe and logout
    /// (`AppState`): locking zeroizes the keyring in Rust, so what is kept here goes too.
    /// The erasure-revoke notices are not memory: they stay in the Keychain until an
    /// admin dismisses them.
    func reset() {
        lock.withLock {
            alerts.removeAll()
            loaded.removeAll()
            required.removeAll()
            heads.removeAll()
            memberlessAt.removeAll()
            work.removeAll()
        }
    }

    /// Forget everything ``reset()`` does, and the grants still to be stored: their record
    /// goes with the identity, where a lock keeps both. Once this returns, no work begun
    /// before it can store a grant or an erasure notice. `HubChainService.reset()` has already
    /// cancelled the chain work, which is the only work that records a notice.
    func forgetIdentity() {
        outboxLock.withLock { identitySession += 1 }
        erasureNoticeLock.withLock {}
        reset()
        lock.withLock { awaiting.removeAll() }
    }

    /// One recipient the crate could not grant an epoch to, and why (`unreachable` in the
    /// crate's `pendingGrants` and `rotateGroup` answers, #1105). `user` is empty for the
    /// escrow key. `no_device_key`: the member has no device that supports the current
    /// encryption; `escrow_rotated`: the epoch predates the current escrow key; any other
    /// reason is a closed refusal code.
    struct Unreachable: Decodable, Sendable, Equatable {
        let group: String
        let epoch: Int
        let user: String
        let reason: String

        init(group: String, epoch: Int, user: String, reason: String) {
            self.group = group
            self.epoch = epoch
            self.user = user
            self.reason = reason
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            group = try c.decode(String.self, forKey: .group)
            epoch = try c.decode(Int.self, forKey: .epoch)
            user = try c.decodeIfPresent(String.self, forKey: .user) ?? ""
            reason = try c.decode(String.self, forKey: .reason)
        }

        private enum CodingKeys: String, CodingKey { case group, epoch, user, reason }

        var key: String { "\(group):\(epoch):\(user)" }
    }

    /// What the key jobs on this device could not finish in a hub, as the last run left it
    /// (invariant 4: a stall is stated, never silent). Desktop's `GroupKeysPendingWork`.
    struct PendingWork: Sendable, Equatable {
        /// What the pending-grant job (or a rotation) could not grant, each with its reason.
        var unreachable: [Unreachable] = []
        /// Groups awaiting a rotation an admin signs, per the crate's `rotationPending`.
        var rotationPending: [RotationPending] = []
        /// Headers still below their group's current epoch after the last re-wrap run.
        var rewrapPending = 0
        /// While this device creates the reader groups of a hub it has just founded
        /// (#4000): how many of the purpose groups the founding creates the verified chain
        /// carries, of how many. Read from the chain before each group's link and cleared
        /// when the step ends — landed, or stopped and left to `maintain-groups` — so it
        /// is never a stale flag. Desktop's `foundingGroups`.
        var foundingGroups: FoundingGroupsProgress?
    }

    /// ``PendingWork/foundingGroups``: `created` of the `total` purpose groups a founding creates.
    struct FoundingGroupsProgress: Sendable, Equatable {
        let created: Int
        let total: Int
    }

    /// Record how far this device's founding of `hubId` has got with its reader groups, as
    /// the verified `state` shows it against the purpose groups of `readerPurposes`, or
    /// clear it (`state` nil) when the step has ended (#4000).
    func noteFoundingGroups(hubId: String, state: HubChainState?, readerPurposes: [String] = []) {
        guard let state else {
            guard pendingWork(hubId: hubId)?.foundingGroups != nil else { return }
            notePending(hubId: hubId) { $0.foundingGroups = nil }
            return
        }
        let wanted = Self.hubPurposeSubjects(readerPurposes: readerPurposes)
        let created = wanted.filter { subject in
            state.groups.contains { $0.kind.rawValue == SealedConstants.purposeKind && $0.subject == subject }
        }.count
        notePending(hubId: hubId) { $0.foundingGroups = FoundingGroupsProgress(created: created, total: wanted.count) }
    }

    /// The key work this device's jobs left unfinished in `hubId`, or nil when no job has
    /// run there on this device.
    func pendingWork(hubId: String) -> PendingWork? {
        lock.withLock { work[hubId] }
    }

    private func notePending(hubId: String, _ change: (inout PendingWork) -> Void) {
        lock.withLock {
            var next = work[hubId] ?? PendingWork()
            change(&next)
            work[hubId] = next
        }
        // The banner refreshes on the chain-status notification.
        NotificationCenter.default.post(name: HubChainService.statusDidChange, object: hubId)
    }

    /// Record what a rotation could not grant (``HubChainService/appendKeyringLinks(hubId:next:)``).
    /// Added to what is already known: the pending-grant job that follows every rotation
    /// replaces the list with the crate's whole answer.
    func noteUnreachable(hubId: String, _ unreachable: [Unreachable]) {
        guard !unreachable.isEmpty else { return }
        notePending(hubId: hubId) { work in
            let known = Set(work.unreachable.map(\.key))
            work.unreachable += unreachable.filter { !known.contains($0.key) }
        }
    }

    /// The `unreachable` list of a crate answer (`pendingGrants`, `rotateGroup`).
    static func unreachable(of answer: Any?) throws -> [Unreachable] {
        guard let list = (answer as? [String: Any])?["unreachable"] else { return [] }
        return try JSONDecoder().decode([Unreachable].self, from: try JSONSerialization.data(withJSONObject: list))
    }

    /// The members this device signed out of `hubId` because the server reported their
    /// account erased (``AdminJobRunner/revokeErasedMembers``, #2961 Model 3). Who is
    /// erased is the server's word: a lying one could have this device revoke a real
    /// member. The server's audit entry for the removal is the server's to write — or
    /// not — so the admin whose device signed it is told here, on the device. The job
    /// runs unattended, so the notice is kept in the Keychain — through a lock and a
    /// restart — until an admin dismisses it (``dismissErasureRevoked(hubId:)``, #3247).
    func erasureRevocations(hubId: String) -> [String] {
        erasureNoticeLock.withLock { storedErasureNotices()[hubId] ?? [] }
    }

    /// Record that this device signed `user` out of `hubId` on the server's report of
    /// their erasure.
    func noteErasureRevoked(hubId: String, user: String) {
        changeErasureNotices(hubId: hubId) { all in
            var members = all[hubId] ?? []
            guard !members.contains(user) else { return }
            members.append(user)
            all[hubId] = members
        }
    }

    /// The admin has read `hubId`'s erasure-revoke notice: forget it.
    func dismissErasureRevoked(hubId: String) {
        changeErasureNotices(hubId: hubId) { all in all[hubId] = nil }
    }

    private func changeErasureNotices(hubId: String, _ change: (inout [String: [String]]) -> Void) {
        let changed: Bool = erasureNoticeLock.withLock {
            guard !Task.isCancelled else { return false }
            let before = storedErasureNotices()
            var all = before
            change(&all)
            guard all != before else { return false }
            if all.isEmpty {
                keychainService.delete(key: KeychainKey.groupKeyErasureRevoked)
            } else {
                do {
                    try keychainService.storeJSON(all, key: KeychainKey.groupKeyErasureRevoked)
                } catch {
                    #if DEBUG
                    print("[group-keys] the erasure-revoke notices could not be stored: \(error)")
                    #endif
                }
            }
            return true
        }
        // The banner refreshes on the chain-status notification.
        if changed { NotificationCenter.default.post(name: HubChainService.statusDidChange, object: hubId) }
    }

    /// The notices no admin has dismissed yet. An unreadable stored value is reported and shows none.
    private func storedErasureNotices() -> [String: [String]] {
        do {
            return try keychainService.retrieveJSON([String: [String]].self, key: KeychainKey.groupKeyErasureRevoked) ?? [:]
        } catch {
            #if DEBUG
            print("[group-keys] the stored erasure-revoke notices are unreadable: \(error)")
            #endif
            return [:]
        }
    }

    /// One `(group, epoch)` this device holds.
    struct HeldEpoch: Decodable, Sendable, Equatable {
        let group: String
        let epoch: Int
    }

    private struct Held: Decodable { let held: [HeldEpoch] }

    /// The epochs this device holds in `hubId`. Empty = "waiting for an admin to
    /// finish setup" (#2961 Model 5, #1105).
    func heldEpochs(hubId: String) -> [HeldEpoch] {
        (try? held(hubId: hubId)) ?? []
    }

    /// The epochs this device holds in `hubId`, or a throw — never "none" for "could not ask".
    private func held(hubId: String) throws -> [HeldEpoch] {
        try JSONDecoder().decode(Held.self, from: try cryptoService.v2Call(["op": "heldEpochs", "hub": hubId])).held
    }

    func requiredEpochs(hubId: String) -> [HeldEpoch] {
        lock.withLock { required[hubId] ?? [] }
    }

    private struct Adopted: Decodable { let alerts: [KeyAlert] }

    /// The grants one request served, and the user it served them to.
    struct ServedGrants {
        let owner: String?
        let grants: [Any]
    }

    /// Load a just-verified chain into the keyring and adopt this device's grants.
    /// `chain` is exactly the input the crate verified (`links`, `userChains`,
    /// `anchor`). Called by `HubChainService` inside the hub's serialised section.
    ///
    /// The chain and the grants are two requests, and the server commits a rotation's
    /// link with its grants: one landing between the two serves a grant the chain just
    /// read cannot vouch for yet. So a refusal is no verdict until the chain has been read
    /// AFTER the grants were. Such a sync records nothing and answers the grants it was
    /// served; the caller verifies the chain again and passes them back as `served`. That
    /// chain holds the link of every grant the server had stored, so whatever the crate
    /// refuses then is refused: an alert. Answers `nil` when the sync is complete. The
    /// crate makes every decision: a grant is adopted only for an epoch on the chain it
    /// has verified.
    func sync(
        hubId: String, chain: [String: Any], state: HubChainState? = nil, served: ServedGrants? = nil
    ) async throws -> ServedGrants? {
        guard cryptoService.isUnlocked else { return nil }
        let session = outboxLock.withLock { identitySession }
        let me = cryptoService.signingPubkeyHex
        lock.withLock {
            if let head = state?.head.seq { heads[hubId] = head }
            required[hubId] = state?.groups.filter { group in me.map { group.members.contains($0) } ?? false }
                .map { HeldEpoch(group: $0.group, epoch: $0.epoch) } ?? []
        }
        _ = try cryptoService.v2Call(["op": "loadHub", "chain": chain])
        // Another user's list says nothing about this one's grants: theirs are read afresh.
        let readBeforeChain = served.flatMap { $0.owner == me ? $0.grants : nil }
        let grants: [Any]
        if let readBeforeChain { grants = readBeforeChain } else { grants = try await myGrants(hubId: hubId) }
        // The outbox first: an epoch this device made before a lock or a restart, whose
        // grants never reached the server, is held again from its own grant.
        let unstored = try outbox(hubId: hubId)
        let adopted = try JSONDecoder().decode(
            Adopted.self, from: try cryptoService.v2Call(["op": "adoptGrants", "hub": hubId, "grants": unstored + grants])
        )
        if !adopted.alerts.isEmpty, readBeforeChain == nil { return ServedGrants(owner: me, grants: grants) }
        #if DEBUG
        if !adopted.alerts.isEmpty {
            print("[group-keys] hub \(hubId): \(adopted.alerts.count) grant(s) refused: \(adopted.alerts.map(\.code))")
        }
        #endif
        lock.withLock {
            alerts[hubId] = adopted.alerts
            loaded.insert(hubId)
        }
        // An outbox grant of an epoch this device does not hold opens nothing here: the
        // chain never signed it, or it no longer verifies. Every other one stays until stored.
        let heldKeys = Set(try held(hubId: hubId).map { "\($0.group):\($0.epoch)" })
        try updateOutbox(hubId: hubId, session: session) { entries in entries.filter { heldKeys.contains(Self.groupEpoch($0)) } }
        return nil
    }

    /// The grants the server holds for this user's devices.
    private func myGrants(hubId: String) async throws -> [Any] {
        let (status, body) = try await apiService.rawRequest(
            method: "GET", path: APIService.hubPath(hubId, "/api/keys/grants"), body: nil
        )
        guard status == 200,
              let response = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              let grants = response["grants"] as? [Any] else {
            throw APIError.requestFailed(statusCode: status, body: body)
        }
        return grants
    }

    // MARK: - The grant outbox (#2961)

    /// The stored outbox record could not be read: never taken as "empty".
    struct OutboxUnreadable: Error {}

    private static func field(_ grant: Any, _ name: String) -> Any? { (grant as? [String: Any])?[name] }

    private static func groupEpoch(_ grant: Any) -> String {
        "\(field(grant, "group") as? String ?? ""):\((field(grant, "epoch") as? NSNumber)?.intValue ?? -1)"
    }

    /// A grant's identity: `(group, epoch, rkeyId)`, as the server's index lists it.
    private static func key(_ grant: Any) -> String {
        "\(groupEpoch(grant)):\(field(grant, "rkeyId") as? String ?? "")"
    }

    /// Every hub's outbox. Fails closed: an unreadable stored value throws.
    private func outboxes() throws -> [String: [Any]] {
        guard let data = try keychainService.retrieve(key: KeychainKey.groupKeyGrantOutbox) else { return [:] }
        guard let all = try JSONSerialization.jsonObject(with: data) as? [String: [Any]] else { throw OutboxUnreadable() }
        return all
    }

    /// This user's grants in `hubId` the server has not confirmed storing.
    func outbox(hubId: String) throws -> [Any] {
        try outboxLock.withLock { try outboxes()[hubId] ?? [] }
    }

    /// The groups an epoch of which this device made whose grants the server has not
    /// stored yet: the rotation is not finished. The pending-grant job retries them.
    func awaitingGrants(hubId: String) -> Set<String> {
        lock.withLock { awaiting[hubId] ?? [] }
    }

    /// Change `hubId`'s outbox, for work that began in `session`.
    private func updateOutbox(hubId: String, session: Int, _ change: ([Any]) -> [Any]) throws {
        let next: [Any] = try outboxLock.withLock {
            guard session == identitySession else { throw CancellationError() }
            var all = try outboxes()
            var seen = Set<String>()
            let kept = change(all[hubId] ?? []).filter { seen.insert(Self.key($0)).inserted }
            all[hubId] = kept.isEmpty ? nil : kept
            if all.isEmpty {
                keychainService.delete(key: KeychainKey.groupKeyGrantOutbox)
            } else {
                try keychainService.store(key: KeychainKey.groupKeyGrantOutbox, data: try JSONSerialization.data(withJSONObject: all))
            }
            return kept
        }
        let groups = Set(next.compactMap { Self.field($0, "group") as? String })
        lock.withLock { awaiting[hubId] = groups }
        // The banner refreshes on the chain-status notification: the keyring moved.
        NotificationCenter.default.post(name: HubChainService.statusDidChange, object: hubId)
    }

    /// A group whose current epoch someone who could hold it is no longer entitled to
    /// (the crate's `rotationPending`). `departed` names them by user key; `""` is an
    /// escrow key the hub has since replaced or removed. `firstMembers` names the
    /// members a memberless epoch has since been given: the rotation is what grants
    /// them (#2961 ruling on empty groups).
    struct RotationPending: Decodable, Sendable, Equatable {
        let group: String
        let kind: String
        let subject: String
        let departed: [String]
        let firstMembers: [String]
        let device: Bool?
        /// The reason its rotation signs: the cause the crate derived (`device`,
        /// `removal` or `first_member`, #3725), or `restore` for an epoch no current
        /// member's device holds and the chain derives no cause for (#3729). The
        /// verifier refuses any other, so this app never chooses one itself.
        let reason: String
        /// A purpose group due a `removal` rotation: the seq of the hub-chain link at which
        /// someone who could hold its epoch left it (#3609). The rotation a member signs
        /// cites it; the crate adds it, never this app.
        let trigger: Int?
        /// This rotation is the signed-in user's to sign as a MEMBER of the group (#3609): a
        /// removal no role manager's client rotated for. Set by the crate for the user it was
        /// asked about, never for a role manager.
        let memberSignable: Bool?

        /// An admin's to rotate: any group but a user group, which only its subject signs.
        var awaitsAdmin: Bool { kind != SealedConstants.userKind }

        /// An admin's to rotate because `user` was removed.
        func awaitsAdminAfterRemoval(of user: String) -> Bool { awaitsAdmin && departed.contains(user) }

        /// An admin's to rotate because a grant made `user` its first member.
        func awaitsAdminForFirstMember(_ user: String) -> Bool { awaitsAdmin && firstMembers.contains(user) }
    }

    private struct Pending: Decodable { let pending: [RotationPending] }

    /// The groups due a rotation in `hubId`: the reason the chain derives (#3725), or
    /// `restore` for a group none of whose current members' devices holds its current
    /// epoch any more — a restore from backup lost the grants (#3729). The crate judges
    /// that from the grant index, which only names what the server holds: a server
    /// hiding a grant can make a rotation due, never stop one.
    func rotationPending(hubId: String) async throws -> [RotationPending] {
        let existing = try await grantIndex(hubId: hubId)
        return try JSONDecoder().decode(
            Pending.self,
            from: try cryptoService.v2Call(["op": "rotationPending", "hub": hubId, "existing": existing])
        ).pending
    }

    /// The server's grant index for `hubId` (`GET /hubs/:hubId/keys/grants/index`).
    private func grantIndex(hubId: String) async throws -> [Any] {
        let (status, body) = try await apiService.rawRequest(
            method: "GET", path: APIService.hubPath(hubId, "/api/keys/grants/index"), body: nil
        )
        guard status == 200,
              let index = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any] else {
            throw APIError.requestFailed(statusCode: status, body: body)
        }
        return index["existing"] as? [Any] ?? []
    }

    /// The crate's keyring builds, signs and keeps the secret of a `group_epoch` for
    /// `target`. The answer is the rotation, `{link, grants, unreachable}`: the link to
    /// append WITH its grants (``HubChainService/appendKeyringLinks(hubId:next:)``).
    private func rotate(hubId: String, signerUserHead: HubChainService.Head, target: [String: Any], reason: String) throws -> Any {
        try JSONSerialization.jsonObject(with: try cryptoService.v2Call([
            "op": "rotateGroup",
            "hub": hubId,
            "signerUserHead": ["seq": signerUserHead.seq, "hash": signerUserHead.hash],
            "target": target,
            "reason": reason,
        ]))
    }

    /// The next `group_epoch` link of THIS user's own user group: its creation, or its
    /// rotation when the crate says it is due (an escrow key since replaced or removed,
    /// or this user having left the hub and come back), or nil. A user group's epochs are
    /// signed by its subject's own device (§5.6), so every member's client runs this, not
    /// an admin's. A claim or a transfer seals a thread to the assignee's user group;
    /// until it exists, the server refuses one to this user (`assignee_has_no_user_group`).
    /// Desktop's `nextOwnUserGroupLink` and Android's are the same rule.
    func nextOwnUserGroupLink(hubId: String, state: HubChainState, signerUserHead: HubChainService.Head) async throws -> Any? {
        guard let me = cryptoService.signingPubkeyHex else { return nil }
        if !state.groups.contains(where: { $0.kind.rawValue == SealedConstants.userKind && $0.subject == me }) {
            return try rotate(hubId: hubId, signerUserHead: signerUserHead, target: ["kind": SealedConstants.userKind, "subject": me], reason: "create")
        }
        guard let own = try await rotationPending(hubId: hubId).first(where: { $0.kind == SealedConstants.userKind && $0.subject == me }) else { return nil }
        return try rotate(hubId: hubId, signerUserHead: signerUserHead, target: ["group": own.group], reason: own.reason)
    }

    /// ``rotationPending(hubId:)``, kept for the admin view (``pendingWork(hubId:)``): run on
    /// the admin paths (the `maintain-groups` job and a removal's re-key), so a group
    /// awaiting an admin is shown to one. Desktop's `refreshRotationPending`.
    @discardableResult
    func refreshRotationPending(hubId: String) async throws -> [RotationPending] {
        let pending = try await rotationPending(hubId: hubId)
        notePending(hubId: hubId) { $0.rotationPending = pending }
        return pending
    }

    /// The next rotation this device signs among the pending groups `due` accepts, or nil
    /// once none is left (#2961). A user group is left to its subject. It signs the reason
    /// the crate derived (`RotationPending.reason`: `device`, `removal` or `first_member`,
    /// #3725, or `restore` for an epoch a restore left unheld, #3729), so a join is
    /// recorded as a join. Desktop's `nextRemovalEpochLink`.
    func nextRemovalEpochLink(
        hubId: String,
        signerUserHead: HubChainService.Head,
        due: (RotationPending) -> Bool = { _ in true }
    ) async throws -> Any? {
        guard let first = try await refreshRotationPending(hubId: hubId).first(where: { $0.awaitsAdmin && due($0) }) else { return nil }
        return try rotate(hubId: hubId, signerUserHead: signerUserHead, target: ["group": first.group], reason: first.reason)
    }

    /// The next removal rotation this device signs as a MEMBER of the group, or nil (#3609).
    /// After a removal any member of the group may sign the rotation when the removing
    /// admin's client did not: the crate lists the ones that are this user's to sign
    /// (`RotationPending.memberSignable`, never for a role manager, who signs them in
    /// ``nextRemovalEpochLink(hubId:signerUserHead:due:)``) and adds the trigger it cites.
    /// Desktop's `nextMemberRemovalEpochLink`.
    func nextMemberRemovalEpochLink(
        hubId: String,
        signerUserHead: HubChainService.Head
    ) async throws -> Any? {
        guard let first = try await refreshRotationPending(hubId: hubId).first(where: { $0.memberSignable == true }) else { return nil }
        return try rotate(hubId: hubId, signerUserHead: signerUserHead, target: ["group": first.group], reason: first.reason)
    }

    /// The next `grant_report` link this device appends, or nil (#3609 ruling). When this
    /// device's grant of a group's current epoch — an epoch a mere member of the group signed
    /// — does not open, the crate treats that epoch as unheld here and builds a report the
    /// chain verifies, so a role manager's device learns the epoch is unheld and rotates it,
    /// in the group or not. The crate decides when one is due; it carries no grants.
    /// Desktop's `nextGrantReportLink`.
    func nextGrantReportLink(
        hubId: String,
        signerUserHead: HubChainService.Head
    ) async throws -> Any? {
        let answer = try JSONSerialization.jsonObject(
            with: try cryptoService.v2Call([
                "op": "grantReport",
                "hub": hubId,
                "signerUserHead": ["seq": signerUserHead.seq, "hash": signerUserHead.hash],
            ]),
            options: .fragmentsAllowed
        )
        return answer is NSNull ? nil : answer
    }

    /// Every purpose group an admin's app keeps in a hub: each reader purpose the crate's
    /// vocabulary names for the hub chain's catalogue version (`readerPurposes`), sorted, then each channel's responders, which
    /// a waiting conversation's thread key is sealed to (#2961 decision 1, §2.7).
    /// Desktop's `hubPurposeGroups` is the same list; the channels and the responders
    /// subject come from the generated `SealedConstants`.
    static func hubPurposeSubjects(readerPurposes: some Collection<String>) -> [String] {
        readerPurposes.sorted() + SealedConstants.threadChannels.map(SealedConstants.respondersSubject)
    }

    /// The `create` epoch of the first purpose group the hub's chain lacks, or nil once
    /// every purpose group exists: the first step of
    /// ``nextGroupEpochLink(hubId:state:signerUserHead:readerPurposes:now:)``, and all that
    /// founding a hub signs after its bundle policies (``HubChainService/createFoundingGroups(hubId:)``),
    /// so a hub's founder holds every purpose group's first epoch from the moment the hub
    /// exists. Desktop's `nextPurposeGroupLink`.
    func nextPurposeGroupLink(
        hubId: String,
        state: HubChainState,
        signerUserHead: HubChainService.Head,
        readerPurposes: some Collection<String>
    ) throws -> Any? {
        let missing = Self.hubPurposeSubjects(readerPurposes: readerPurposes).first { subject in
            !state.groups.contains { $0.kind.rawValue == SealedConstants.purposeKind && $0.subject == subject }
        }
        guard let missing else { return nil }
        return try rotate(
            hubId: hubId, signerUserHead: signerUserHead,
            target: ["kind": SealedConstants.purposeKind, "subject": missing], reason: "create"
        )
    }

    /// The next `group_epoch` link this device should sign in a hub whose chain it has
    /// just verified, or nil — desktop's `nextGroupEpochLink`, in the same order: first a
    /// missing purpose group (reason `create`), then a group a departed member, a replaced
    /// escrow key or a first member makes pending (``nextRemovalEpochLink(hubId:signerUserHead:due:)``),
    /// then a group whose declared rotation period has passed (reason `schedule`, decision
    /// 4). A user group is left to its subject's device.
    ///
    /// Without the first step a hub whose admins use only mobile never gets its `admin`
    /// or responders groups, and the server refuses every inbound message to it.
    func nextGroupEpochLink(
        hubId: String,
        state: HubChainState,
        signerUserHead: HubChainService.Head,
        readerPurposes: some Collection<String>,
        now: Date = Date()
    ) async throws -> Any? {
        if let created = try nextPurposeGroupLink(
            hubId: hubId, state: state, signerUserHead: signerUserHead, readerPurposes: readerPurposes
        ) {
            return created
        }
        if let removal = try await nextRemovalEpochLink(hubId: hubId, signerUserHead: signerUserHead) { return removal }
        guard let scheduled = scheduledRotationDue(hubId: hubId, state: state, now: now) else { return nil }
        return try rotate(hubId: hubId, signerUserHead: signerUserHead, target: ["group": scheduled], reason: "schedule")
    }

    /// The first purpose group whose declared rotation period (a `policy {kind: rotation}`
    /// link, decision 4) has passed since THIS device first saw its current epoch, or nil.
    /// Chain links carry no signed time, so the period is measured on the device's own
    /// clock (`epochClock`), never on a time the server serves. Desktop's
    /// `scheduledRotationDue` is the same rule.
    func scheduledRotationDue(hubId: String, state: HubChainState, now: Date) -> String? {
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        for policy in state.rotations {
            guard policy.periodDays > 0,
                  let group = state.groups.first(where: { $0.group == policy.group && $0.kind.rawValue == SealedConstants.purposeKind })
            else { continue }
            let key = "\(Self.epochFirstSeenKey):\(hubId):\(group.group):\(group.epoch)"
            let seen = Int64(epochClock.string(forKey: key) ?? "") ?? 0
            if seen <= 0 {
                epochClock.set(String(nowMs), forKey: key)
                continue
            }
            if nowMs - seen >= Int64(policy.periodDays) * Self.dayMs { return group.group }
        }
        return nil
    }

    private static let dayMs: Int64 = 24 * 60 * 60 * 1000

    /// Prefix of the `epochClock` entry recording when this device first saw an epoch.
    /// A local storage key, not a crypto label, so it stays out of the `llamenos:` label
    /// namespace; Android's `KEY_EPOCH_FIRST_SEEN` and desktop's `EPOCH_FIRST_SEEN_KEY`
    /// use the same name.
    static let epochFirstSeenKey = "group-key-epoch-first-seen"

    /// The rotation policies decision 4 declares (`SealedConstants.scheduledRotationSubjects`,
    /// every `SealedConstants.scheduledRotationPeriodDays` days), as chain intents, for the
    /// scheduled groups that have none yet. Desktop's `missingRotationPolicies`.
    static func missingRotationPolicies(_ state: HubChainState) -> [[String: Any]] {
        state.groups
            .filter { $0.kind.rawValue == SealedConstants.purposeKind && SealedConstants.scheduledRotationSubjects.contains($0.subject) }
            .filter { group in !state.rotations.contains { $0.group == group.group } }
            .map { ["type": "rotationPolicy", "group": $0.group, "periodDays": SealedConstants.scheduledRotationPeriodDays] }
    }

    /// The A4 header re-wrap (#2961): move each header below its group's current epoch to
    /// that epoch, keeping the DEK and the blob. The crate builds each new header for the
    /// SAME group (`to = {group: header.rid}`), so no reader is ever added. Each
    /// replacement is a compare-and-set on the old epoch, so a lost race is skipped and
    /// the next run picks up what is still stale. A header this device holds no secret
    /// for stays pending for a device that does. Returns how many were replaced.
    /// Desktop's `rewrapStaleHeaders`.
    @discardableResult
    func rewrapStaleHeaders(hubId: String) async throws -> Int {
        let (status, body) = try await apiService.rawRequest(
            method: "GET", path: APIService.hubPath(hubId, "/api/keys/stale-headers"), body: nil
        )
        guard status == 200,
              let response = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any] else {
            throw APIError.requestFailed(statusCode: status, body: body)
        }
        let stale = response["stale"] as? [[String: Any]] ?? []
        var replaced = 0
        // What is still stale is stated (invariant 4), whatever stops this run.
        defer { notePending(hubId: hubId) { $0.rewrapPending = stale.count - replaced } }
        for entry in stale {
            guard let doc = entry["doc"] as? [String: Any],
                  let header = entry["header"] as? [String: Any],
                  let tierNumber = header["tier"] as? Int,
                  let tier = SealedConstants.tierNames[tierNumber],
                  header["hk"] as? Int == 1,
                  let rid = header["rid"] as? String
            else { continue }
            let to: Any
            do {
                to = try JSONSerialization.jsonObject(with: try cryptoService.v2Call([
                    "op": "rewrap", "format": SealedConstants.cryptoFormatV2, "doc": doc, "tier": tier,
                    "header": header, "to": ["group": rid],
                ]))
            } catch {
                // No secret for this header on this device, or the crate refused it: it
                // stays pending for a device that can, and the next run tries again.
                #if DEBUG
                print("[group-keys] hub \(hubId): a stale header was not re-wrapped: \(error)")
                #endif
                continue
            }
            var from: [String: Any] = ["tier": tierNumber, "hk": 1, "rid": rid]
            if let epoch = header["epoch"] { from["epoch"] = epoch }
            let (code, reply) = try await apiService.rawRequest(
                method: "POST", path: APIService.hubPath(hubId, "/api/keys/headers/rewrap"),
                body: String(decoding: try JSONSerialization.data(withJSONObject: ["doc": doc, "from": from, "to": to]), as: UTF8.self)
            )
            guard (200..<300).contains(code) else { throw APIError.requestFailed(statusCode: code, body: reply) }
            let answer = try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any]
            if answer?["replaced"] as? Bool == true { replaced += 1 }
        }
        return replaced
    }

    /// The route takes at most this many grants a request.
    private static let grantBatch = 500

    /// This hub's grants still to upload, with this user's own written to the outbox
    /// first. An outbox grant the server's index lists is stored, and leaves it.
    private func prepareGrants(hubId: String, session: Int) async throws -> [Any] {
        guard let me = cryptoService.signingPubkeyHex else { throw CryptoServiceError.noKeyLoaded }
        let existing = try await grantIndex(hubId: hubId)
        let answer = try JSONSerialization.jsonObject(with: try cryptoService.v2Call([
            "op": "pendingGrants", "hub": hubId, "existing": existing,
        ])) as? [String: Any]
        let grants = answer?["grants"] as? [Any] ?? []
        // Who this run cannot grant, and why: the whole answer, so a member reached since drops off.
        let unreachable = try Self.unreachable(of: answer)
        notePending(hubId: hubId) { $0.unreachable = unreachable }
        let stored = Set(existing.map(Self.key))
        let own = grants.filter { Self.field($0, "ownerUser") as? String == me }
        let ownKeys = Set(own.map(Self.key))
        try updateOutbox(hubId: hubId, session: session) { entries in
            entries.filter { !stored.contains(Self.key($0)) && !ownKeys.contains(Self.key($0)) } + own
        }
        return grants
    }

    /// The pending-grant job (#2961 Model 5): grant every epoch this device holds and
    /// may grant to every member device (and the escrow key) that has none. An admin
    /// grants the purpose groups, and every member grants its own user group. The crate
    /// decides which epochs this signer may grant. Returns how many the server stored.
    ///
    /// A failed upload THROWS and leaves the outbox as it is: the rotation stays
    /// ``awaitingGrants(hubId:)``, the outbox keeps its secret through a lock or a
    /// restart, and the next run retries. It is never logged and forgotten.
    @discardableResult
    func grantPendingEpochs(hubId: String) async throws -> Int {
        let session = outboxLock.withLock { identitySession }
        let grants = try await prepareGrants(hubId: hubId, session: session)
        var stored = 0
        var start = 0
        while start < grants.count {
            let batch = Array(grants[start..<min(start + Self.grantBatch, grants.count)])
            start += Self.grantBatch
            let (code, reply) = try await apiService.rawRequest(
                method: "POST", path: APIService.hubPath(hubId, "/api/keys/grants"),
                body: String(decoding: try JSONSerialization.data(withJSONObject: ["grants": batch]), as: UTF8.self)
            )
            guard (200..<300).contains(code) else { throw APIError.requestFailed(statusCode: code, body: reply) }
            let response = try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any]
            stored += response?["stored"] as? Int ?? 0
            let sent = Set(batch.map(Self.key))
            try updateOutbox(hubId: hubId, session: session) { entries in entries.filter { !sent.contains(Self.key($0)) } }
        }
        return stored
    }

    private static func doc(hubId: String, type: HubValueType, docId: String) -> [String: Any] {
        ["hub": hubId, "typeRef": type.typeRef, "doc": docId, "schemaVersion": SealedConstants.hubValueSchemaVersion]
    }

    private static func jsonObject<T: Encodable>(_ value: T) throws -> Any {
        try JSONSerialization.jsonObject(with: try JSONEncoder().encode(value))
    }

    /// Seal a hub-vocabulary value as the `hub` tier of `(hub, type, docId)` to the
    /// `members` group's current epoch: a fresh DEK every write (D5).
    func sealHubValue<T: Encodable>(hubId: String, type: HubValueType, docId: String, value: T) throws -> HubTier {
        let request: [String: Any] = [
            "doc": Self.doc(hubId: hubId, type: type, docId: docId),
            "tier": SealedConstants.tierHubName,
            "groups": [Self.members],
        ]
        return try JSONDecoder().decode(HubTier.self, from: try cryptoService.v2SealTier(request, plaintext: try JSONEncoder().encode(value)))
    }

    /// Open a hub-vocabulary value, or `nil` when this device holds no epoch that
    /// opens it yet ("waiting for an admin to finish setup").
    func openHubValue<T: Decodable>(_ type: T.Type, hubId: String, valueType: HubValueType, docId: String, sealed: StoredSealedTier) -> T? {
        do {
            let request: [String: Any] = [
                "format": sealed.format,
                "doc": Self.doc(hubId: hubId, type: valueType, docId: docId),
                "tier": SealedConstants.tierHubName,
                "blob": sealed.blob,
                "headers": try Self.jsonObject(sealed.headers),
            ]
            return try JSONDecoder().decode(T.self, from: try cryptoService.v2OpenTier(request))
        } catch {
            #if DEBUG
            print("[group-keys] hub \(hubId): \(valueType.typeRef) \(docId) is not readable on this device: \(error)")
            #endif
            return nil
        }
    }
}
