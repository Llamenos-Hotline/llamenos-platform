/**
 * The admin-client job runner (#3133; #2961 decision 3 as amended).
 *
 * Some writes no server may make and no member can make for themselves: they
 * need an admin's device, signing on its own authority. Each such write is a
 * job here. The runner verifies each hub's chain this device belongs to,
 * offers it to every job that applies to this device in that hub, and runs
 * them — on every member hub, not only the one being browsed (multi-hub
 * axiom). Stage 2 adds pending epoch grants, rotation and re-wrap to `ADMIN_JOBS`;
 * there is no second runner.
 *
 * A job decides from the VERIFIED chain state and writes only through
 * `appendIntents` (crate-signed links, compare-and-set on the verified head).
 */
import type { HubChainState } from '@protocol/schemas/hub-chain'
import { getPendingMembers } from './api'
import { appendIntents, loadHubChain, managesRoles } from './hub-chain'

export interface AdminJob {
  readonly id: string
  /** Whether this device's user should run the job in a hub, from its verified state. */
  applies(state: HubChainState, signer: string): boolean
  run(hubId: string, signer: string): Promise<void>
}

/**
 * Sign pending members in: for each member who redeemed an invite into the
 * hub, a `role_grant` per invited bundle the chain still defines, signed by
 * this device on its own authority. A bundle the chain no longer defines is
 * not granted — the member stays pending, for an admin to decide.
 */
export const signPendingMembers: AdminJob = {
  id: 'sign-pending-members',
  applies: (state, signer) => managesRoles(state, signer),
  async run(hubId, signer) {
    const { members } = await getPendingMembers(hubId)
    for (const pending of members) {
      await appendIntents(hubId, signer, ({ state }) => {
        if (!managesRoles(state, signer)) return []
        const defined = new Set(state.bundles.map(b => b.bundle))
        if (pending.bundles.length === 0 || !pending.bundles.every(b => defined.has(b))) return []
        const held = new Set(state.members.find(m => m.user === pending.pubkey)?.bundles ?? [])
        return pending.bundles
          .filter(b => !held.has(b))
          .sort()
          .map(bundle => ({ type: 'roleGrant' as const, user: pending.pubkey, bundle }))
      })
    }
  },
}

export const ADMIN_JOBS: readonly AdminJob[] = [signPendingMembers]

/**
 * Run every applicable job in every hub of `hubIds`. One hub's or one job's
 * failure never stops the others; it is logged and retried on the next run.
 */
export async function runAdminJobs(hubIds: readonly string[], signer: string, jobs: readonly AdminJob[] = ADMIN_JOBS): Promise<void> {
  for (const hubId of hubIds) {
    const status = await loadHubChain(hubId).catch(() => null)
    if (status?.kind !== 'verified') continue
    for (const job of jobs) {
      if (!job.applies(status.verified.state, signer)) continue
      await job.run(hubId, signer).catch((err: unknown) => {
        console.error(`[admin-jobs] ${job.id} in hub ${hubId} failed`, err)
      })
    }
  }
}
