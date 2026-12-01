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
import { isDeferredRequest } from './api/client'
import { appendIntents, appendKeyringLinks, chainPermissionsFor, loadHubChain, managesRoles, ROLE_MANAGEMENT_PERMISSION } from './hub-chain'
import { grantPendingEpochs, missingRotationPolicies, nextGroupEpochLink, nextOwnUserGroupLink, rewrapStaleHeaders } from './group-keys'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'

export interface AdminJob {
  readonly id: string
  /** Whether this device's user should run the job in a hub, from its verified state. */
  applies(state: HubChainState, signer: string): boolean
  run(hubId: string, signer: string): Promise<void>
}

/** Every permission that makes its holder a member of some reader purpose group. */
const READER_PURPOSE_PERMISSIONS = new Set<string>(Object.values(vocabulary.readerPurposes).flat())

/**
 * Whether a bundle may be granted WITHOUT an admin looking at it: it must be
 * defined in the verified chain, grant nothing this signer does not hold, and
 * grant neither role management nor any reader-purpose permission (admin,
 * call history, shift overrides — each makes its holder a reader of sealed
 * content). The pending
 * list is the server's answer, so a server could name anyone in it; signing
 * that blind must never be able to make someone an admin or a reader. Anything stronger waits for an explicit admin decision (#3142).
 */
function autoGrantable(state: HubChainState, signer: string, bundle: string): boolean {
  const def = state.bundles.find(b => b.bundle === bundle)
  if (!def) return false
  const own = chainPermissionsFor(state, signer)
  if (!own) return false
  if (!own.all && def.permissions.some(p => !own.permissions.includes(p))) return false
  return !def.permissions.some(p => p === ROLE_MANAGEMENT_PERMISSION || READER_PURPOSE_PERMISSIONS.has(p))
}

/**
 * Sign pending members in: for each member who redeemed an invite into the
 * hub, a `role_grant` per invited bundle, signed by this device on its own
 * authority — only when every invited bundle is one this device may grant
 * unattended ({@link autoGrantable}). Otherwise the member stays pending.
 */
export const signPendingMembers: AdminJob = {
  id: 'sign-pending-members',
  applies: (state, signer) => managesRoles(state, signer),
  async run(hubId, signer) {
    const { members } = await getPendingMembers(hubId)
    for (const pending of members) {
      await appendIntents(hubId, signer, ({ state }) => {
        if (!managesRoles(state, signer)) return []
        if (pending.bundles.length === 0 || !pending.bundles.every(b => autoGrantable(state, signer, b))) return []
        const held = new Set(state.members.find(m => m.user === pending.pubkey)?.bundles ?? [])
        return pending.bundles
          .filter(b => !held.has(b))
          .sort()
          .map(bundle => ({ type: 'roleGrant' as const, user: pending.pubkey, bundle }))
      })
    }
  },
}

/** Whether `signer` holds a role grant in the verified state: a member of the hub. */
function isMember(state: HubChainState, signer: string): boolean {
  return state.members.some(m => m.user === signer && m.bundles.length > 0)
}

/**
 * Keep the hub's groups current (#2961 Model 3, A3): create every missing
 * reader-purpose group, rotate every group a departed member can still read,
 * and declare the weekly rotation of `admin` and `members` (decision 4). Each
 * `group_epoch` is built and signed by the crate's keyring, which keeps the
 * fresh secret; the pending-grant job then hands it out.
 */
export const maintainGroups: AdminJob = {
  id: 'maintain-groups',
  applies: (state, signer) => managesRoles(state, signer),
  async run(hubId, signer) {
    await appendKeyringLinks(hubId, signer, ({ state }, head) => (managesRoles(state, signer) ? nextGroupEpochLink(hubId, state, head) : Promise.resolve(null)))
    await appendIntents(hubId, signer, ({ state }) => (managesRoles(state, signer) ? missingRotationPolicies(state) : []))
  },
}

/**
 * Create this member's own user group (§5.6: only its subject's device signs
 * its epochs). Every member runs it; it is the one job that needs no role.
 */
export const createOwnUserGroup: AdminJob = {
  id: 'create-own-user-group',
  applies: isMember,
  async run(hubId, signer) {
    await appendKeyringLinks(hubId, signer, ({ state }, head) => nextOwnUserGroupLink(hubId, state, head))
  },
}

/**
 * Grant every epoch this device holds and may grant to every member device
 * (and the escrow key) that has none (#2961 Model 5): an admin grants the
 * purpose groups, and every member its own user group — the crate decides
 * which epochs this signer may grant. Who it cannot reach is listed for the
 * admin: "waiting for an admin to finish setup" (#1105).
 */
export const grantPendingEpochsJob: AdminJob = {
  id: 'grant-pending-epochs',
  applies: isMember,
  async run(hubId) {
    await grantPendingEpochs(hubId)
  },
}

/** Move headers below their group's current epoch up to it, keeping each DEK (#2961 A4). */
export const rewrapStaleHeadersJob: AdminJob = {
  id: 'rewrap-stale-headers',
  applies: (state, signer) => managesRoles(state, signer),
  async run(hubId) {
    await rewrapStaleHeaders(hubId)
  },
}

/**
 * In order: members first (a member must exist before a grant can reach it),
 * then groups (an epoch must exist before it is granted), then grants, then
 * the re-wrap (which needs the new epoch held).
 */
export const ADMIN_JOBS: readonly AdminJob[] = [signPendingMembers, maintainGroups, createOwnUserGroup, grantPendingEpochsJob, rewrapStaleHeadersJob]

/**
 * Log a failure the next run retries. A request the server never answered
 * (offline, or the session ended — {@link isDeferredRequest}) is the deferral
 * working, not a failure, so it is logged at debug; anything else is an error.
 */
function report(message: string, err: unknown): void {
  if (isDeferredRequest(err)) console.debug(`${message}: the server was not reached`, err)
  else console.error(message, err)
}

/**
 * Run every applicable job in every hub of `hubIds`. One hub's or one job's
 * failure never stops the others; it is logged and retried on the next run.
 */
export function runAdminJobs(hubIds: readonly string[], signer: string, jobs: readonly AdminJob[] = ADMIN_JOBS): Promise<void> {
  const run = runAdminJobsNow(hubIds, signer, jobs)
  running.add(run)
  void run.finally(() => running.delete(run))
  return run
}

/** The runs in flight: what {@link adminJobsSettled} waits on. */
const running = new Set<Promise<void>>()

/** Resolves once no admin-job run is in flight (a run that starts meanwhile is waited on too). */
export async function adminJobsSettled(): Promise<void> {
  while (running.size > 0) await Promise.allSettled([...running])
}

async function runAdminJobsNow(hubIds: readonly string[], signer: string, jobs: readonly AdminJob[]): Promise<void> {
  for (const hubId of hubIds) {
    // A chain that could not be checked runs no job: nothing is decided on an
    // unverified state.
    const status = await loadHubChain(hubId).catch((err: unknown) => {
      report(`[admin-jobs] hub ${hubId}: could not check its chain; its jobs wait for a verification`, err)
      return null
    })
    if (status?.kind !== 'verified') continue
    for (const job of jobs) {
      if (!job.applies(status.verified.state, signer)) continue
      await job.run(hubId, signer).catch((err: unknown) => {
        report(`[admin-jobs] ${job.id} in hub ${hubId} failed`, err)
      })
    }
  }
}
