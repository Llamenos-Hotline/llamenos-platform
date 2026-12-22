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
 */
@Singleton
class AdminJobRunner @Inject constructor(
    private val hubChain: HubChainService,
    private val apiService: ApiService,
) {
    class Job(
        val id: String,
        val applies: suspend (HubChainService, HubChainState, String) -> Boolean,
        val run: suspend (HubChainService, ApiService, String, String, HubChainState) -> Unit,
    )

    /**
     * In order, as desktop's `ADMIN_JOBS`: removals and members first (a group rotates
     * only once its departed member is off the chain, and a member must exist before a
     * grant can reach it), then groups and this member's own user group (an epoch must
     * exist before it is granted), then grants.
     */
    private val jobs: List<Job> = DEFAULT_JOBS
    private val running = Mutex()

    /**
     * Run every applicable job in every hub of [hubIds]; one failure never stops the
     * others, and cancellation stops them all. Off the caller's dispatcher, so
     * [running] is released even if that dispatcher never runs again (#3653).
     */
    suspend fun run(hubIds: List<String>, signer: String): Unit = withContext(Dispatchers.Default) {
        if (!running.tryLock()) return@withContext
        try {
            for (hubId in hubIds) {
                val status = attempt { hubChain.load(hubId) }.getOrNull()
                val verified = hubChain.verified.value[hubId]
                if (status !is HubChainService.Status.Verified || verified == null) continue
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
         * Whether [bundle] may be granted without an admin looking at it: defined in
         * the verified chain, granting nothing the signer lacks, and neither role
         * management nor any reader-purpose permission. The pending list is the
         * server's answer, so signing it blind must never make anyone an admin or a
         * reader (#3142 binds it to an inviter-signed record).
         */
        fun autoGrantable(state: HubChainState, signer: String, bundle: String, vocabulary: HubChainService.Vocabulary): Boolean {
            val def = state.bundles.firstOrNull { it.bundle == bundle } ?: return false
            val own = HubChainService.permissionsOf(signer, state) ?: return false
            if ("*" !in own && def.permissions.any { it !in own }) return false
            val readers = vocabulary.readerPurposes.values.flatten().toSet()
            return def.permissions.none { it == vocabulary.roleManagement || it in readers }
        }

        /**
         * What an admin device may do with one pending member, decided from inviter
         * signatures it verified in the crate — never from the server's say-so.
         */
        sealed interface Decision {
            /** Every bundle a verified record names is [autoGrantable]. */
            data class Unattended(val bundles: List<String>) : Decision

            /**
             * Verified, but a bundle is stronger (or undefined here, or beyond this
             * device's own permissions): signed only on an explicit [approve].
             */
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
            state: HubChainState,
            signer: String,
            vocabulary: HubChainService.Vocabulary,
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
            val strong = bundles.any { !autoGrantable(state, signer, it, vocabulary) }
            return Review(member, if (strong) Decision.Approval(bundles) else Decision.Unattended(bundles), ok.map { it.inviter }.toSortedSet().toList())
        }

        /** Decide every pending member of [hubId] against the verified [state]. */
        suspend fun review(hubChain: HubChainService, apiService: ApiService, hubId: String, signer: String, state: HubChainState): List<Review> {
            val response = apiService.request<HubPendingMembersResponse>("GET", apiService.hubPath(hubId, "/api/pending-members"))
            val vocabulary = hubChain.vocabulary()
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
            return response.members.mapIndexed { i, m -> decide(state, signer, vocabulary, m, perMember[i], holders) }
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
         * An admin's explicit approval of a pending member the job will not sign
         * unattended: sign the bundles their verified records name, stronger ones
         * included — but exactly [approved], the set the admin saw. Re-reviews first,
         * so what is signed is what is verified NOW; a changed set is refused.
         */
        suspend fun approve(hubChain: HubChainService, apiService: ApiService, hubId: String, signer: String, pubkey: String, approved: List<String>) {
            val status = hubChain.load(hubId)
            val verified = hubChain.verified.value[hubId]
            check(status is HubChainService.Status.Verified && verified != null) { "Hub $hubId's chain is not verified" }
            val found = review(hubChain, apiService, hubId, signer, verified.state).firstOrNull { it.member.pubkey == pubkey }
                ?: error("Not a pending member of this hub")
            val bundles = when (val d = found.decision) {
                is Decision.Unverified -> error("This pending member has no valid inviter signature")
                is Decision.Unattended -> d.bundles
                is Decision.Approval -> d.bundles
            }
            if (bundles != approved.toSortedSet().toList()) throw ApprovalChangedException()
            hubChain.signMemberIn(hubId, pubkey) { current -> grants(hubChain, current.state, signer, pubkey, bundles) }
        }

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
         * The first job: sign pending members in — a `role_grant` per bundle a
         * verified inviter record names, only when every one is [autoGrantable].
         * Anything else stays pending for [approve] or a rejection. A group the grants
         * give its first member is rotated in the same hold ([HubChainService.signMemberIn]).
         */
        val SIGN_PENDING_MEMBERS = Job(
            id = "sign-pending-members",
            applies = { hubChain, state, signer -> hubChain.managesRoles(state, signer) },
            run = { hubChain, apiService, hubId, signer, state ->
                for (item in review(hubChain, apiService, hubId, signer, state)) {
                    val decision = item.decision as? Decision.Unattended ?: continue
                    hubChain.signMemberIn(hubId, item.member.pubkey) { current -> grants(hubChain, current.state, signer, item.member.pubkey, decision.bundles) }
                }
            },
        )

        /**
         * Every job, in the order [AdminJobRunner.run] offers them — desktop's `ADMIN_JOBS`,
         * job for job: removals and members first (a group rotates only once its departed
         * member is off the chain), then groups (an epoch must exist before it is granted),
         * then grants, then the re-wrap (which needs the new epoch held).
         */
        val DEFAULT_JOBS: List<Job> = listOf(
            REVOKE_ERASED_MEMBERS,
            SIGN_PENDING_MEMBERS,
            MAINTAIN_GROUPS,
            MAINTAIN_OWN_USER_GROUP,
            GRANT_PENDING_EPOCHS,
            REWRAP_STALE_HEADERS,
        )
    }
}
