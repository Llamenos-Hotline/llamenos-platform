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
        let run: @Sendable (HubChainService, APIService, String, String) async throws -> Void
    }

    private let hubChain: HubChainService
    private let apiService: APIService
    private let jobs: [Job]
    private let lock = NSLock()
    private var running = false

    /// In order: members first (a member must exist before a grant can reach it), then
    /// this member's own user group (an epoch must exist before it is granted), then grants.
    static let defaultJobs: [Job] = [signPendingMembers, createOwnUserGroup, grantPendingEpochs]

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
                do { try await job.run(hubChain, apiService, hubId, signer) } catch {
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

    /// Whether `signer` holds a role grant in the verified `state`: a member of the hub.
    static func isMember(_ state: HubChainState, signer: String) -> Bool {
        state.members.contains { $0.user == signer && !$0.bundles.isEmpty }
    }

    /// Create this member's own user group (§5.6: only its subject's device signs its
    /// epochs). Every member runs it. It is the one job that needs no role.
    static let createOwnUserGroup = Job(
        id: "create-own-user-group",
        applies: { _, state, signer in isMember(state, signer: signer) },
        run: { hubChain, _, hubId, _ in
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
        run: { hubChain, _, hubId, _ in try await hubChain.groupKeys.grantPendingEpochs(hubId: hubId) }
    )

    /// The first job: sign pending members in — a `role_grant` per invited bundle,
    /// only when every invited bundle is ``autoGrantable(_:signer:bundle:vocabulary:)``.
    static let signPendingMembers = Job(
        id: "sign-pending-members",
        applies: { hubChain, state, signer in try hubChain.managesRoles(state, user: signer) },
        run: { hubChain, apiService, hubId, signer in
            let response: HubPendingMembersResponse = try await apiService.request(
                method: "GET", path: APIService.hubPath(hubId, "/api/pending-members")
            )
            let vocabulary = try hubChain.vocabulary()
            for pending in response.members {
                try await hubChain.appendIntents(hubId: hubId) { verified in
                    let state = verified.state
                    guard try hubChain.managesRoles(state, user: signer), !pending.bundles.isEmpty,
                          pending.bundles.allSatisfy({ autoGrantable(state, signer: signer, bundle: $0, vocabulary: vocabulary) }) else { return [] }
                    let held = Set(state.members.first { $0.user == pending.pubkey }?.bundles ?? [])
                    return pending.bundles.filter { !held.contains($0) }.sorted().map { ["type": "roleGrant", "user": pending.pubkey, "bundle": $0] }
                }
            }
        }
    )
}
