package org.llamenos.hotline.hub

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.logging.AppLog
import kotlinx.serialization.json.JsonObject
import org.llamenos.protocol.HubChainState
import org.llamenos.protocol.HubErasedMembersResponse
import org.llamenos.protocol.HubPendingMember
import org.llamenos.protocol.HubPendingMembersResponse
import javax.inject.Inject
import javax.inject.Singleton

/**
 * The admin-client job runner on Android (#3133; #2961 decision 3 as amended) —
 * the same runner as desktop's `src/client/lib/admin-jobs.ts` and iOS's
 * `AdminJobRunner`. Some writes no server may make and no member can make for
 * themselves; an admin's device makes them, on its own authority. For every hub
 * this device's user belongs to — not only the one being browsed (multi-hub
 * axiom) — it verifies the chain and runs each job that applies to this device
 * there. Stage 2 adds its jobs to [jobs]; there is no second runner.
 *
 * No job signs a pending member in. Every member of a hub reads the content sealed to
 * its `members` group, whatever their role, and who redeemed an invite is the server's
 * answer: an inviter's signature proves which roles an invite carries, not whose key
 * redeemed it. So an admin decides each one ([approve], #3247).
 */
@Singleton
class AdminJobRunner internal constructor(
    private val hubChain: HubChainService,
    private val apiService: ApiService,
    /**
     * In order, as desktop's `ADMIN_JOBS`: removals first (a group rotates only once its
     * departed member is off the chain), then groups and this member's own user group (an epoch must
     * exist before it is granted), then grants.
     */
    private val jobs: List<Job>,
) {
    @Inject constructor(hubChain: HubChainService, apiService: ApiService) : this(hubChain, apiService, DEFAULT_JOBS)

    class Job(
        val id: String,
        val applies: suspend (HubChainService, HubChainState, String) -> Boolean,
        val run: suspend (HubChainService, ApiService, String, String, HubChainState) -> Unit,
    )

    private val running = Mutex()

    /**
     * Run every applicable job in every hub of [hubIds]; one failure never stops the
     * others, and cancellation stops them all. Off the caller's dispatcher, so
     * [running] is released even if that dispatcher never runs again (#3653).
     *
     * A user's chain work goes first (#4074, desktop #4069): one hub and one step (a
     * chain check or a job) at a time, each entering its hub's queue only when it is
     * about to run, so the background holds at most one hub's queue, for one item. A
     * user write in another hub never waits for it, whatever the number of hubs; one in
     * that hub waits for the one item, and the hub's FIFO queue keeps every append in
     * order and lets the background through after it. Never queue the hubs' checks or
     * jobs ahead of time (`AdminJobRunnerUserWorkFirstTest`).
     */
    suspend fun run(hubIds: List<String>, signer: String): Unit = withContext(Dispatchers.Default) {
        if (!running.tryLock()) return@withContext
        try {
            for (hubId in hubIds) {
                val status = attempt { hubChain.load(hubId) }.getOrNull()
                val verified = hubChain.verified.value[hubId]
                if (status !is HubChainService.Status.Verified || verified == null) continue
                // A hub on a restore hold (#3729 rule 7) may hold a short chain this device takes
                // for current — one offline since the backup does — so no job signs anything in it
                // until a role manager lifts the hold.
                if (hubChain.restoreHeld(hubId)) continue
                for (job in jobs) {
                    if (!attempt { job.applies(hubChain, verified.state, signer) }.getOrDefault(false)) continue
                    attempt { job.run(hubChain, apiService, hubId, signer, verified.state) }
                        .onFailure { AppLog.w(TAG, "admin job failed", detail = "job=${job.id} hub=$hubId", cause = it) }
                }
            }
        } finally {
            running.unlock()
        }
    }

    /** [step]'s outcome — unless this run was cancelled, which `runCatching` alone would swallow. */
    private suspend fun <T> attempt(step: suspend () -> T): Result<T> =
        runCatching { step() }.also { currentCoroutineContext().ensureActive() }

    companion object {
        private const val TAG = "AdminJobRunner"

        /**
         * What an admin may do with one pending member, decided from inviter signatures
         * this device verified in the crate — never from the server's say-so.
         */
        sealed interface Decision {
            /** Every record verified: signed only on an explicit [approve], whatever the bundles grant. */
            data class Approval(val bundles: List<String>) : Decision

            /** No inviter signature, or one the crate refused: never signed in; the admin may reject. */
            data object Unverified : Decision
        }

        class Review(val member: HubPendingMember, val decision: Decision, val inviters: List<String>)

        /**
         * The pure decision for one member: [verdicts] is the crate's answer for each
         * of `member.invites`, in order (`null` = refused); [holders] counts, across
         * every pending member, how many list each invite code hash.
         */
        fun decide(
            member: HubPendingMember,
            verdicts: List<HubChainService.InviteVerified?>,
            holders: Map<String, Int>,
        ): Review {
            val ok = verdicts.filterNotNull()
            // A code has one redeemer: a record listed under two members is a server
            // replaying it, and neither is signed in.
            val replayed = ok.any { (holders[it.inviteCodeHash] ?: 0) > 1 }
            if (verdicts.isEmpty() || ok.size != verdicts.size || replayed) return Review(member, Decision.Unverified, emptyList())
            val bundles = ok.flatMap { it.bundles }.toSortedSet().toList()
            return Review(member, Decision.Approval(bundles), ok.map { it.inviter }.toSortedSet().toList())
        }

        /** Sort every pending member of [hubId] by what their verified invite records name. */
        suspend fun review(hubChain: HubChainService, apiService: ApiService, hubId: String): List<Review> {
            val response = apiService.request<HubPendingMembersResponse>("GET", apiService.hubPath(hubId, "/api/pending-members"))
            val verdicts = hubChain.verifyInviteRecords(hubId, response.members.flatMap { it.invites })
            // Each member's verdicts are the slice of the flattened answer at their own
            // position — never matched by a field the server chose.
            var offset = 0
            val perMember = response.members.map { m -> verdicts.subList(offset, offset + m.invites.size).also { offset += m.invites.size } }
            // How many members list each code, by the hash the crate verified (a refused
            // record is counted by the hash the server sent: it makes its member unverified anyway).
            val holders = mutableMapOf<String, Int>()
            response.members.forEachIndexed { i, m ->
                m.invites.mapIndexed { j, r -> perMember[i][j]?.inviteCodeHash ?: r.inviteCodeHash }.toSet()
                    .forEach { holders[it] = (holders[it] ?: 0) + 1 }
            }
            return response.members.mapIndexed { i, m -> decide(m, perMember[i], holders) }
        }

        /** The `role_grant`s that sign [pubkey] into [bundles], from the verified [state]. */
        private suspend fun grants(hubChain: HubChainService, state: HubChainState, signer: String, pubkey: String, bundles: List<String>): List<JsonObject> {
            if (!hubChain.managesRoles(state, signer)) return emptyList()
            val held = state.members.firstOrNull { it.user == pubkey }?.bundles?.toSet() ?: emptySet()
            return bundles.filter { it !in held }.sorted().map { bundle ->
                buildJsonObject { put("type", "roleGrant"); put("user", pubkey); put("bundle", bundle) }
            }
        }

        /** The verified bundles are no longer the ones the admin approved. */
        class ApprovalChangedException :
            IllegalStateException("The bundles this pending member would receive changed since you looked: review them again")

        /**
         * An admin's explicit approval of a pending member, the only way one is signed
         * in: sign the bundles their verified records name — but exactly [approved], the
         * set the admin saw. Re-reviews first, so what is signed is what is verified NOW;
         * a changed set is refused. Decided again on every head the grants are signed on:
         * this device must still manage roles, and a bundle a policy link redefined
         * meanwhile is refused too. A group the grants give its first member is rotated in
         * the same hold ([HubChainService.signMemberIn]).
         */
        suspend fun approve(hubChain: HubChainService, apiService: ApiService, hubId: String, signer: String, pubkey: String, approved: List<String>) {
            val status = hubChain.load(hubId)
            val verified = hubChain.verified.value[hubId]
            check(status is HubChainService.Status.Verified && verified != null) { "Hub $hubId's chain is not verified" }
            val found = review(hubChain, apiService, hubId).firstOrNull { it.member.pubkey == pubkey }
                ?: error("Not a pending member of this hub")
            val bundles = when (val d = found.decision) {
                is Decision.Unverified -> error("This pending member has no valid inviter signature")
                is Decision.Approval -> d.bundles
            }
            if (bundles != approved.toSortedSet().toList()) throw ApprovalChangedException()
            hubChain.signMemberIn(hubId, pubkey) { current ->
                if (bundles.any { definitionOf(current.state, it) != definitionOf(verified.state, it) }) throw ApprovalChangedException()
                grants(hubChain, current.state, signer, pubkey, bundles)
            }
        }

        /** What [bundle] grants in [state]; `null` when it is not defined. */
        private fun definitionOf(state: HubChainState, bundle: String): Set<String>? =
            state.bundles.firstOrNull { it.bundle == bundle }?.permissions?.toSet()

        /** Whether [signer] holds a role grant in the verified [state]: a member of the hub. */
        fun isMember(state: HubChainState, signer: String): Boolean =
            state.members.any { it.user == signer && it.bundles.isNotEmpty() }

        /**
         * Sign erased members out of the hub (#2961 Model 3), as desktop's
         * `revoke-erased-members`. Erasure is the server's act and signs no link: until a
         * `role_revoke` lands the chain lists the erased member, no group they read is
         * rotation pending, and every epoch they hold stays current. This revokes every
         * bundle the verified state shows them holding; [MAINTAIN_GROUPS], which runs
         * after it, then rotates.
         *
         * Who was erased is the server's word, the one thing here the chain cannot prove.
         * A revoke only takes access away, and the crate and the server refuse one that
         * would strand the hub. This device never signs out its own user.
         *
         * That trade rests on someone noticing a revoke the server talked this device
         * into, so each one this device signs is shown to its admin
         * ([GroupKeysService.noteErasureRevoked]): the server's audit entry marks it too,
         * but a server lying about an erasure can leave that out, and it cannot reach this.
         */
        val REVOKE_ERASED_MEMBERS = Job(
            id = "revoke-erased-members",
            applies = { hubChain, state, signer -> hubChain.managesRoles(state, signer) },
            run = { hubChain, apiService, hubId, signer, _ ->
                val erased = apiService.request<HubErasedMembersResponse>("GET", apiService.hubPath(hubId, "/api/erased-members"))
                for (user in erased.members.filter { it != signer }) {
                    // Shown whenever any decision signed a revoke for them — on a lost race a
                    // re-read then finds settled, and when an append failed: some revokes may
                    // have landed, and neither a server's refusal nor its "the head moved" may
                    // be what hides that it named them erased.
                    var signed = false
                    runCatching {
                        hubChain.appendIntents(hubId) { current ->
                            revocationsFor(hubChain, current.state, signer, user).also { if (it.isNotEmpty()) signed = true }
                        }
                    }.onFailure { AppLog.w(TAG, "an erased member stays on the chain", detail = "hub=$hubId", cause = it) }
                    if (signed) hubChain.groupKeys.noteErasureRevoked(hubId, user)
                    // A cancelled run signs nobody else out: `runCatching` caught its
                    // cancellation too. The notice above is shown first, whatever landed.
                    currentCoroutineContext().ensureActive()
                }
            },
        )

        /** The `role_revoke`s that take every bundle [pubkey] holds, from the verified [state]. */
        private suspend fun revocationsFor(hubChain: HubChainService, state: HubChainState, signer: String, pubkey: String): List<JsonObject> {
            if (!hubChain.managesRoles(state, signer)) return emptyList()
            val held = state.members.firstOrNull { it.user == pubkey }?.bundles.orEmpty()
            return held.sorted().map { bundle ->
                buildJsonObject { put("type", "roleRevoke"); put("user", pubkey); put("bundle", bundle) }
            }
        }

        /**
         * Keep a hub's purpose groups (#2961 Models 3, 5 and 7, A3, decision 4) — the same
         * job as desktop's `maintain-groups`, so a hub whose admins use only mobile is
         * fully maintained: create each missing reader-purpose and responders group, rotate
         * every group a departed member, a replaced escrow key or a first member makes
         * pending, rotate a group whose declared period has passed
         * ([GroupKeysService.nextGroupEpochLink]), and declare the weekly rotation of
         * `admin` and `members` ([GroupKeysService.missingRotationPolicies]). Each epoch is
         * built and signed by the crate's keyring and appended with its grants. A removal or
         * a first member's grant also rotates in the signing admin's own action
         * ([HubChainService.setMemberBundles], [HubChainService.signMemberIn]); this catches
         * what that missed. [GRANT_PENDING_EPOCHS] then hands out what is left.
         */
        val MAINTAIN_GROUPS = Job(
            id = "maintain-groups",
            applies = { hubChain, state, signer -> hubChain.managesRoles(state, signer) },
            run = { hubChain, _, hubId, signer, _ ->
                hubChain.appendKeyringLinks(hubId) { verified, head ->
                    if (hubChain.managesRoles(verified.state, signer)) {
                        // Only the purposes this chain has adopted (absent: version 1, #3949).
                        val readerPurposes = hubChain.vocabulary(verified.state.catalogVersion ?: 1).readerPurposes.keys
                        hubChain.groupKeys.nextGroupEpochLink(hubId, verified.state, head, readerPurposes)
                    } else {
                        null
                    }
                }
                hubChain.appendIntents(hubId) { verified ->
                    if (hubChain.managesRoles(verified.state, signer)) hubChain.groupKeys.missingRotationPolicies(verified.state) else emptyList()
                }
            },
        )

        /**
         * Sign the rotation a removal left pending, as a member of the group (#3609) — desktop's
         * `rotate-after-removal`. Normally the removing admin's own client rotates in the same
         * action; when it did not, any member of the affected group may sign the rotation, so
         * nothing waits for an admin device. The crate decides which pending rotations are this
         * member's to sign and adds the removal it cites; a role manager's are [MAINTAIN_GROUPS]'.
         */
        val ROTATE_AFTER_REMOVAL = Job(
            id = "rotate-after-removal",
            applies = { _, state, signer -> isMember(state, signer) },
            run = { hubChain, _, hubId, _, _ ->
                hubChain.appendKeyringLinks(hubId) { _, head ->
                    hubChain.groupKeys.nextMemberRemovalEpochLink(hubId, head)
                }
            },
        )

        /**
         * Report a grant that does not open (#3609 ruling) — desktop's `report-unopenable-grant`.
         * When this device's grant of a group's current epoch, signed by a mere member of the
         * group, does not open, the device treats the epoch as unheld (a role manager's device
         * then rotates it in [MAINTAIN_GROUPS]) and appends a `grant_report` link the chain
         * verifies, so role managers outside the group learn of it without waiting for a
         * schedule or another cause. The crate decides when one is due.
         */
        val REPORT_UNOPENABLE_GRANT = Job(
            id = "report-unopenable-grant",
            applies = { _, state, signer -> isMember(state, signer) },
            run = { hubChain, _, hubId, _, _ ->
                hubChain.appendKeyringLinks(hubId) { _, head ->
                    hubChain.groupKeys.nextGrantReportLink(hubId, head)
                }
            },
        )

        /**
         * Create this member's own user group and rotate it when it is due (§5.6: only
         * its subject's device signs its epochs). Every member runs it. It is the one
         * job that needs no role.
         */
        val MAINTAIN_OWN_USER_GROUP = Job(
            id = "maintain-own-user-group",
            applies = { _, state, signer -> isMember(state, signer) },
            run = { hubChain, _, hubId, _, _ ->
                hubChain.appendKeyringLinks(hubId) { verified, head ->
                    hubChain.groupKeys.nextOwnUserGroupLink(hubId, verified.state, head)
                }
            },
        )

        /**
         * Grant every epoch this device holds and may grant to every member device that
         * has none (#2961 Model 5). An admin grants the purpose groups, and every member
         * its own user group, so a user's other devices read what is sealed to them.
         */
        val GRANT_PENDING_EPOCHS = Job(
            id = "grant-pending-epochs",
            applies = { _, state, signer -> isMember(state, signer) },
            run = { hubChain, _, hubId, _, _ -> hubChain.groupKeys.grantPendingEpochs(hubId) },
        )

        /**
         * Move headers below their group's current epoch up to it, keeping each DEK
         * (#2961 A4) — desktop's `rewrap-stale-headers`. Runs after the grants, because a
         * re-wrap needs the new epoch held.
         */
        val REWRAP_STALE_HEADERS = Job(
            id = "rewrap-stale-headers",
            applies = { hubChain, state, signer -> hubChain.managesRoles(state, signer) },
            run = { hubChain, _, hubId, _, _ -> hubChain.groupKeys.rewrapStaleHeaders(hubId) },
        )

        /**
         * Every job, in the order [AdminJobRunner.run] offers them — desktop's `ADMIN_JOBS`,
         * job for job: removals first (a group rotates only once its departed member is off
         * the chain), then groups (an epoch must exist before it is granted),
         * then grants, then the re-wrap (which needs the new epoch held).
         */
        val DEFAULT_JOBS: List<Job> = listOf(
            REVOKE_ERASED_MEMBERS,
            MAINTAIN_GROUPS,
            ROTATE_AFTER_REMOVAL,
            REPORT_UNOPENABLE_GRANT,
            MAINTAIN_OWN_USER_GROUP,
            GRANT_PENDING_EPOCHS,
            REWRAP_STALE_HEADERS,
        )
    }
}
