import Foundation

/// The admin-client job runner on iOS (#3133; #2961 decision 3 as amended) —
/// the same runner as desktop's `src/client/lib/admin-jobs.ts`. Some writes no
/// server may make and no member can make for themselves; an admin's device
/// makes them, on its own authority. For every hub this device's user belongs
/// to — not only the one being browsed (multi-hub axiom) — the runner verifies
/// the chain and runs each job that applies to this device there. Stage 2 adds
/// its jobs to `jobs`; there is no second runner.
final class AdminJobRunner: @unchecked Sendable {
    struct Job: Sendable {
        let id: String
        let applies: @Sendable (HubChainService, HubChainState, String) throws -> Bool
        let run: @Sendable (HubChainService, APIService, String, String, HubChainState) async throws -> Void
    }

    private let hubChain: HubChainService
    private let apiService: APIService
    private let jobs: [Job]
    private let lock = NSLock()
    private var running = false

    /// In order, as desktop's `ADMIN_JOBS` and Android's `DEFAULT_JOBS`, job for job:
    /// removals and members first (a group rotates only once its departed member is off
    /// the chain, and a member must exist before a grant can reach it), then groups and
    /// this member's own user group (an epoch must exist before it is granted), then
    /// grants, then the re-wrap (which needs the new epoch held).
    static let defaultJobs: [Job] = [
        revokeErasedMembers, signPendingMembers, maintainGroups, maintainOwnUserGroup, grantPendingEpochs, rewrapStaleHeaders,
    ]

    init(hubChain: HubChainService, apiService: APIService, jobs: [Job] = AdminJobRunner.defaultJobs) {
        self.hubChain = hubChain
        self.apiService = apiService
        self.jobs = jobs
    }

    /// Run every applicable job in every hub of `hubIds`. One hub's or one job's
    /// failure never stops the others; the next run retries it.
    func run(hubIds: [String], signer: String) async {
        let start: Bool = lock.withLock {
            if running { return false }
            running = true
            return true
        }
        guard start else { return }
        defer { lock.withLock { running = false } }
        for hubId in hubIds {
            guard case .verified? = try? await hubChain.load(hubId: hubId), let verified = hubChain.verified(hubId: hubId) else { continue }
            for job in jobs where (try? job.applies(hubChain, verified.state, signer)) == true {
                do { try await job.run(hubChain, apiService, hubId, signer, verified.state) } catch {
                    #if DEBUG
                    print("[admin-jobs] \(job.id) in hub \(hubId) failed: \(error)")
                    #endif
                }
            }
        }
    }

    /// Whether `bundle` may be granted without an admin looking at it: defined in
    /// the verified chain, granting nothing the signer lacks, and neither role
    /// management nor any reader-purpose permission. The pending list is the
    /// server's answer, so signing it blind must never make anyone an admin or a
    /// reader (#3142 binds it to an inviter-signed record).
    static func autoGrantable(_ state: HubChainState, signer: String, bundle: String, vocabulary: HubChainService.Vocabulary) -> Bool {
        guard let def = state.bundles.first(where: { $0.bundle == bundle }),
              let own = HubChainService.permissions(of: signer, in: state) else { return false }
        if !own.contains("*") && def.permissions.contains(where: { !own.contains($0) }) { return false }
        let readers = Set(vocabulary.readerPurposes.values.flatMap { $0 })
        return !def.permissions.contains { $0 == vocabulary.roleManagement || readers.contains($0) }
    }

    // MARK: - Pending members (#3142)

    /// What an admin device may do with one pending member, decided from inviter
    /// signatures it verified in the crate — never from the server's say-so.
    enum Decision: Equatable, Sendable {
        /// Every bundle a verified record names is ``autoGrantable(_:signer:bundle:vocabulary:)``.
        case unattended(bundles: [String])
        /// Verified, but a bundle is stronger (or undefined here, or beyond this
        /// device's own permissions): signed only on an explicit ``approve(hubChain:apiService:hubId:signer:pubkey:approved:)``.
        case approval(bundles: [String])
        /// No inviter signature, or one the crate refused: never signed in; the admin may reject.
        case unverified
    }

    struct Review: Sendable {
        let member: HubPendingMember
        let decision: Decision
        /// The users whose verified records back `decision` (empty when unverified).
        let inviters: [String]
    }

    /// The pure decision for one member: `verdicts` is the crate's answer for each
    /// of `member.invites`, in order (`nil` = refused); `holders` counts, across
    /// every pending member, how many list each invite code hash.
    static func decide(
        state: HubChainState, signer: String, vocabulary: HubChainService.Vocabulary,
        member: HubPendingMember, verdicts: [HubChainService.InviteVerified?], holders: [String: Int]
    ) -> Review {
        // A code has one redeemer: a record listed under two members is a server
        // replaying it, and neither is signed in.
        let ok = verdicts.compactMap { $0 }
        let replayed = ok.contains { (holders[$0.inviteCodeHash] ?? 0) > 1 }
        guard !verdicts.isEmpty, ok.count == verdicts.count, !replayed else {
            return Review(member: member, decision: .unverified, inviters: [])
        }
        let bundles = Array(Set(ok.flatMap(\.bundles))).sorted()
        let strong = bundles.contains { !autoGrantable(state, signer: signer, bundle: $0, vocabulary: vocabulary) }
        return Review(
            member: member,
            decision: strong ? .approval(bundles: bundles) : .unattended(bundles: bundles),
            inviters: Array(Set(ok.map(\.inviter))).sorted()
        )
    }

    /// Decide every pending member of `hubId` against the verified `state`.
    static func review(hubChain: HubChainService, apiService: APIService, hubId: String, signer: String, state: HubChainState) async throws -> [Review] {
        let response: HubPendingMembersResponse = try await apiService.request(
            method: "GET", path: APIService.hubPath(hubId, "/api/pending-members")
        )
        let vocabulary = try hubChain.vocabulary()
        let records = response.members.flatMap(\.invites)
        let verdicts = try await hubChain.verifyInviteRecords(hubId: hubId, invites: records)
        // Each member's verdicts are the slice of the flattened answer at their own
        // position — never matched by a field the server chose.
        var perMember: [[HubChainService.InviteVerified?]] = []
        var offset = 0
        for member in response.members {
            perMember.append(Array(verdicts[offset..<offset + member.invites.count]))
            offset += member.invites.count
        }
        // How many members list each code, by the hash the crate verified (a refused
        // record is counted by the hash the server sent: it makes its member unverified anyway).
        var holders: [String: Int] = [:]
        for (member, memberVerdicts) in zip(response.members, perMember) {
            let hashes = Set(zip(member.invites, memberVerdicts).map { $1?.inviteCodeHash ?? $0.inviteCodeHash })
            for hash in hashes { holders[hash, default: 0] += 1 }
        }
        return zip(response.members, perMember).map { member, memberVerdicts in
            decide(state: state, signer: signer, vocabulary: vocabulary, member: member, verdicts: memberVerdicts, holders: holders)
        }
    }

    /// The `role_grant`s that sign `pubkey` into `bundles`, from the verified `state`.
    private static func grants(hubChain: HubChainService, state: HubChainState, signer: String, pubkey: String, bundles: [String]) throws -> [[String: Any]] {
        guard try hubChain.managesRoles(state, user: signer) else { return [] }
        let held = Set(state.members.first { $0.user == pubkey }?.bundles ?? [])
        return bundles.filter { !held.contains($0) }.sorted().map { ["type": "roleGrant", "user": pubkey, "bundle": $0] }
    }

    struct ApprovalChanged: LocalizedError, Equatable {
        var errorDescription: String? { "The bundles this pending member would receive changed since you looked: review them again" }
    }

    struct ApprovalRefused: LocalizedError, Equatable {
        let reason: String
        var errorDescription: String? { reason }
    }

    /// An admin's explicit approval of a pending member the job will not sign
    /// unattended: sign the bundles their verified records name, stronger ones
    /// included — but exactly `approved`, the set the admin saw. Re-reviews first,
    /// so what is signed is what is verified NOW; a changed set is refused.
    static func approve(hubChain: HubChainService, apiService: APIService, hubId: String, signer: String, pubkey: String, approved: [String]) async throws {
        guard case .verified? = try? await hubChain.load(hubId: hubId), let verified = hubChain.verified(hubId: hubId) else {
            throw ApprovalRefused(reason: "Hub \(hubId)'s chain is not verified")
        }
        let reviews = try await review(hubChain: hubChain, apiService: apiService, hubId: hubId, signer: signer, state: verified.state)
        guard let found = reviews.first(where: { $0.member.pubkey == pubkey }) else { throw ApprovalRefused(reason: "Not a pending member of this hub") }
        let bundles: [String]
        switch found.decision {
        case .unverified: throw ApprovalRefused(reason: "This pending member has no valid inviter signature")
        case .unattended(let b), .approval(let b): bundles = b
        }
        guard bundles == Array(Set(approved)).sorted() else { throw ApprovalChanged() }
        // A group these grants give its first member rotates in the same hold.
        try await hubChain.signMemberIn(hubId: hubId, member: pubkey) { current in
            try grants(hubChain: hubChain, state: current.state, signer: signer, pubkey: pubkey, bundles: bundles)
        }
    }

    /// Whether `signer` holds a role grant in the verified `state`: a member of the hub.
    static func isMember(_ state: HubChainState, signer: String) -> Bool {
        state.members.contains { $0.user == signer && !$0.bundles.isEmpty }
    }

    /// Sign erased members out of the hub (#2961 Model 3), as desktop's
    /// `revoke-erased-members`. Erasure is the server's act and signs no link: until a
    /// `role_revoke` lands the chain lists the erased member, no group they read is
    /// rotation pending, and every epoch they hold stays current. This revokes every
    /// bundle the verified state shows them holding; ``maintainGroups``, which runs after
    /// it, then rotates.
    ///
    /// Who was erased is the server's word, the one thing here the chain cannot prove. A
    /// revoke only takes access away, and the crate and the server refuse one that would
    /// strand the hub. This device never signs out its own user.
    ///
    /// That trade rests on someone noticing a revoke the server talked this device into,
    /// so each one this device signs is shown to its admin
    /// (``GroupKeysService/noteErasureRevoked(hubId:user:)``): the server's audit entry
    /// marks it too, but a server lying about an erasure can leave that out, and it
    /// cannot reach this. Recorded whenever a decision signs a revoke for them — before
    /// the append, so neither a server's refusal nor its "the head moved" can hide that
    /// it named them erased.
    static let revokeErasedMembers = Job(
        id: "revoke-erased-members",
        applies: { hubChain, state, signer in try hubChain.managesRoles(state, user: signer) },
        run: { hubChain, apiService, hubId, signer, _ in
            let erased: HubErasedMembersResponse = try await apiService.request(
                method: "GET", path: APIService.hubPath(hubId, "/api/erased-members")
            )
            for user in erased.members where user != signer {
                do {
                    try await hubChain.appendIntents(hubId: hubId) { current in
                        let revokes = try AdminJobRunner.revocations(hubChain: hubChain, state: current.state, signer: signer, pubkey: user)
                        if !revokes.isEmpty { hubChain.groupKeys.noteErasureRevoked(hubId: hubId, user: user) }
                        return revokes
                    }
                } catch {
                    #if DEBUG
                    print("[admin-jobs] revoke-erased-members in hub \(hubId): an erased member stays on the chain: \(error)")
                    #endif
                }
            }
        }
    )

    /// The `role_revoke`s that take every bundle `pubkey` holds, from the verified `state`.
    private static func revocations(hubChain: HubChainService, state: HubChainState, signer: String, pubkey: String) throws -> [[String: Any]] {
        guard try hubChain.managesRoles(state, user: signer) else { return [] }
        let held = state.members.first { $0.user == pubkey }?.bundles ?? []
        return held.sorted().map { ["type": "roleRevoke", "user": pubkey, "bundle": $0] }
    }

    /// Keep a hub's purpose groups (#2961 Models 3, 5 and 7, A3, decision 4) — the same
    /// job as desktop's `maintain-groups` and Android's, so a hub whose admins use only
    /// mobile is fully maintained: create each missing reader-purpose and responders
    /// group, rotate every group a departed member, a replaced escrow key or a first
    /// member makes pending, rotate a group whose declared period has passed
    /// (``GroupKeysService/nextGroupEpochLink(hubId:state:signerUserHead:readerPurposes:now:)``),
    /// and declare the weekly rotation of `admin` and `members`
    /// (``GroupKeysService/missingRotationPolicies(_:)``). A removal or a first member's
    /// grant also rotates in the signing admin's own action
    /// (``HubChainService/setMemberBundles(hubId:user:bundleIds:)``,
    /// ``HubChainService/signMemberIn(hubId:member:intents:)``); this catches what that
    /// missed. ``grantPendingEpochs`` then hands out what is left.
    static let maintainGroups = Job(
        id: "maintain-groups",
        applies: { hubChain, state, signer in try hubChain.managesRoles(state, user: signer) },
        run: { hubChain, _, hubId, signer, _ in
            let keys = hubChain.groupKeys
            try await hubChain.appendKeyringLinks(hubId: hubId) { verified, head in
                guard try hubChain.managesRoles(verified.state, user: signer) else { return nil }
                // Only the purposes this chain has adopted (absent: version 1, #3949).
                let readerPurposes = Array(try hubChain.vocabulary(catalogVersion: verified.state.catalogVersion ?? 1).readerPurposes.keys)
                return try keys.nextGroupEpochLink(hubId: hubId, state: verified.state, signerUserHead: head, readerPurposes: readerPurposes)
            }
            try await hubChain.appendIntents(hubId: hubId) { verified in
                guard try hubChain.managesRoles(verified.state, user: signer) else { return [] }
                return GroupKeysService.missingRotationPolicies(verified.state)
            }
        }
    )

    /// Move headers below their group's current epoch up to it, keeping each DEK
    /// (#2961 A4) — desktop's `rewrap-stale-headers`. Runs after the grants, because a
    /// re-wrap needs the new epoch held.
    static let rewrapStaleHeaders = Job(
        id: "rewrap-stale-headers",
        applies: { hubChain, state, signer in try hubChain.managesRoles(state, user: signer) },
        run: { hubChain, _, hubId, _, _ in _ = try await hubChain.groupKeys.rewrapStaleHeaders(hubId: hubId) }
    )

    /// Create this member's own user group and rotate it when it is due (§5.6: only its
    /// subject's device signs its epochs). Every member runs it. It is the one job that
    /// needs no role.
    static let maintainOwnUserGroup = Job(
        id: "maintain-own-user-group",
        applies: { _, state, signer in isMember(state, signer: signer) },
        run: { hubChain, _, hubId, _, _ in
            let keys = hubChain.groupKeys
            try await hubChain.appendKeyringLinks(hubId: hubId) { verified, head in
                try keys.nextOwnUserGroupLink(hubId: hubId, state: verified.state, signerUserHead: head)
            }
        }
    )

    /// Grant every epoch this device holds and may grant to every member device that has
    /// none (#2961 Model 5). An admin grants the purpose groups, and every member its own
    /// user group, so a user's other devices read what is sealed to them.
    static let grantPendingEpochs = Job(
        id: "grant-pending-epochs",
        applies: { _, state, signer in isMember(state, signer: signer) },
        run: { hubChain, _, hubId, _, _ in try await hubChain.groupKeys.grantPendingEpochs(hubId: hubId) }
    )

    /// The first job: sign pending members in — a `role_grant` per bundle a
    /// verified inviter record names, only when every one is
    /// ``autoGrantable(_:signer:bundle:vocabulary:)``. Anything else stays
    /// pending for ``approve(hubChain:apiService:hubId:signer:pubkey:approved:)`` or a rejection.
    /// A group the grants give its first member is rotated in the same hold
    /// (``HubChainService/signMemberIn(hubId:member:intents:)``).
    static let signPendingMembers = Job(
        id: "sign-pending-members",
        applies: { hubChain, state, signer in try hubChain.managesRoles(state, user: signer) },
        run: { hubChain, apiService, hubId, signer, state in
            let pending = try await AdminJobRunner.review(hubChain: hubChain, apiService: apiService, hubId: hubId, signer: signer, state: state)
            for item in pending {
                guard case .unattended(let bundles) = item.decision else { continue }
                try await hubChain.signMemberIn(hubId: hubId, member: item.member.pubkey) { current in
                    try AdminJobRunner.grants(hubChain: hubChain, state: current.state, signer: signer, pubkey: item.member.pubkey, bundles: bundles)
                }
            }
        }
    )
}
