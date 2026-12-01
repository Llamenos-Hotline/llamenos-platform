package org.llamenos.hotline.hub

import android.util.Log
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.llamenos.hotline.api.ApiService
import org.llamenos.protocol.HubChainState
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
        val run: suspend (HubChainService, ApiService, String, String) -> Unit,
    )

    /**
     * In order: members first (a member must exist before a grant can reach it), then
     * this member's own user group (an epoch must exist before it is granted), then
     * grants.
     */
    private val jobs: List<Job> = listOf(SIGN_PENDING_MEMBERS, CREATE_OWN_USER_GROUP, GRANT_PENDING_EPOCHS)
    private val running = Mutex()

    /** Run every applicable job in every hub of [hubIds]; one failure never stops the others. */
    suspend fun run(hubIds: List<String>, signer: String) {
        if (!running.tryLock()) return
        try {
            for (hubId in hubIds) {
                val status = runCatching { hubChain.load(hubId) }.getOrNull()
                val verified = hubChain.verified.value[hubId]
                if (status !is HubChainService.Status.Verified || verified == null) continue
                for (job in jobs) {
                    if (!runCatching { job.applies(hubChain, verified.state, signer) }.getOrDefault(false)) continue
                    runCatching { job.run(hubChain, apiService, hubId, signer) }
                        .onFailure { Log.w(TAG, "${job.id} in hub $hubId failed", it) }
                }
            }
        } finally {
            running.unlock()
        }
    }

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

        /** Whether [signer] holds a role grant in the verified [state]: a member of the hub. */
        fun isMember(state: HubChainState, signer: String): Boolean =
            state.members.any { it.user == signer && it.bundles.isNotEmpty() }

        /**
         * Create this member's own user group (§5.6: only its subject's device signs
         * its epochs). Every member runs it. It is the one job that needs no role.
         */
        val CREATE_OWN_USER_GROUP = Job(
            id = "create-own-user-group",
            applies = { _, state, signer -> isMember(state, signer) },
            run = { hubChain, _, hubId, _ ->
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
            run = { hubChain, _, hubId, _ -> hubChain.groupKeys.grantPendingEpochs(hubId) },
        )

        /** The first job: sign pending members in, a `role_grant` per invited bundle, only when each is [autoGrantable]. */
        val SIGN_PENDING_MEMBERS = Job(
            id = "sign-pending-members",
            applies = { hubChain, state, signer -> hubChain.managesRoles(state, signer) },
            run = { hubChain, apiService, hubId, signer ->
                val response = apiService.request<HubPendingMembersResponse>("GET", apiService.hubPath(hubId, "/api/pending-members"))
                val vocabulary = hubChain.vocabulary()
                for (pending in response.members) {
                    hubChain.appendIntents(hubId) { verified ->
                        val state = verified.state
                        if (!hubChain.managesRoles(state, signer) || pending.bundles.isEmpty() ||
                            !pending.bundles.all { autoGrantable(state, signer, it, vocabulary) }
                        ) {
                            emptyList()
                        } else {
                            val held = state.members.firstOrNull { it.user == pending.pubkey }?.bundles?.toSet() ?: emptySet()
                            pending.bundles.filter { it !in held }.sorted().map { bundle ->
                                buildJsonObject { put("type", "roleGrant"); put("user", pending.pubkey); put("bundle", bundle) }
                            }
                        }
                    }
                }
            },
        )
    }
}
