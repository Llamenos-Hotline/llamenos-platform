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
 * Every check that gates a write is made INSIDE the decide callback, against
 * the state that callback is handed — the head the links are signed on, which
 * a lost head race re-reads — never only against the state the job started
 * from: a policy link landing in between can widen a bundle.
 *
 * No job signs a pending member in. Every member of a hub reads the content
 * sealed to its `members` group, whatever their role, and who redeemed an
 * invite is the server's answer: an inviter's signature proves which roles an
 * invite carries, not whose key redeemed it. So an admin decides each one
 * ({@link approvePendingMember}, #3247).
 */
import type { HubChainState, HubChainVerified, HubInviteVerified, LinkIntent } from '@protocol/schemas/hub-chain'
import type { HubPendingMember } from '@protocol/schemas/invites'
import { getErasedMembers, getPendingMembers } from './api'
import { isDeferredRequest } from './api/client'
import { appendIntents, appendKeyringLinks, catalogPlanIntents, catalogUpgradePending, chainPermissionsFor, completeUnfinishedFounding, foundingIsShippedWork, hubRestoreHeld, loadHubChain, managesRoles, queuedHubChainWork, ROLE_MANAGEMENT_PERMISSION, shippedCatalogPlan, signMemberIn, verifyInviteRecords, type CatalogBundleStep } from './hub-chain'
import { grantPendingEpochs, missingRotationPolicies, nextGrantReportLink, nextGroupEpochLink, nextMemberRemovalEpochLink, nextOwnUserGroupLink, noteErasureRevoked, rewrapStaleHeaders } from './group-keys'
import { ADMINS_GROUP, HEADER_WORK_PERMISSIONS } from '@protocol/schemas/sealed'
import { permissionGranted } from '@shared/permissions'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'

export interface AdminJob {
  readonly id: string
  /** Whether this device's user should run the job in a hub, from its verified state. */
  applies(state: HubChainState, signer: string): boolean
  run(hubId: string, signer: string, state: HubChainState): Promise<void>
}

/** Every permission that makes its holder a member of some reader purpose group. */
const READER_PURPOSE_PERMISSIONS = new Set<string>(Object.values(vocabulary.readerPurposes).flat())

/**
 * Whether a shipped bundle may be re-signed WITHOUT an admin looking at it
 * ({@link unattendedCatalogIntents}): it must be defined in the verified chain,
 * grant nothing this signer does not hold, and grant neither role management
 * nor any reader-purpose permission (admin, call history, shift overrides —
 * each makes its holder a reader of sealed content). It says nothing about
 * adding a member: that always takes an admin ({@link approvePendingMember}).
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
 * What an admin may do with one pending member, decided from inviter
 * signatures this device verified in the crate — never from the server's say-so:
 *
 *  - `approval`: every record verified. Signed only on an explicit
 *    {@link approvePendingMember}, whatever the bundles grant.
 *  - `unverified`: the member has no inviter signature, or one the crate
 *    refused (forged, widened, an inviter without `invites:create` or without
 *    the bundles' permissions, a removed device). Never signed in; the admin
 *    may reject them.
 */
export type PendingDecision =
  | { kind: 'approval'; bundles: string[] }
  | { kind: 'unverified' }

export interface PendingReview {
  member: HubPendingMember
  decision: PendingDecision
  /** The users whose verified invite records back `decision` (empty when unverified). */
  inviters: string[]
}

/** Sort every pending member of `hubId` by what their verified invite records name. */
export async function reviewPendingMembers(hubId: string): Promise<PendingReview[]> {
  const { members } = await getPendingMembers(hubId)
  const records = members.flatMap(m => m.invites)
  const verdicts = await verifyInviteRecords(hubId, records)
  const verdictOf = new Map(records.map((r, i) => [r, verdicts[i]]))
  // An invite code is single-use, so its record belongs to exactly one redeemer.
  // One record listed under two members is a server replaying it: neither is
  // signed in.
  const holders = new Map<string, number>()
  for (const m of members) for (const h of new Set(m.invites.map(r => r.inviteCodeHash))) holders.set(h, (holders.get(h) ?? 0) + 1)
  return members.map(member => {
    const verified = member.invites.map(r => verdictOf.get(r) ?? null)
    const replayed = member.invites.some(r => (holders.get(r.inviteCodeHash) ?? 0) > 1)
    // A member with no record, or any record the crate refused, is unverified:
    // the server cannot be trusted to have left the bad one out of what it lists.
    if (verified.length === 0 || verified.some(v => v === null) || replayed) return { member, decision: { kind: 'unverified' as const }, inviters: [] }
    const ok = verified.filter((v): v is HubInviteVerified => v !== null)
    const bundles = [...new Set(ok.flatMap(v => v.bundles))].sort()
    return { member, decision: { kind: 'approval' as const, bundles }, inviters: [...new Set(ok.map(v => v.inviter))].sort() }
  })
}

/** The `role_grant`s that sign `pubkey` into `bundles`, from the verified state. */
function grantsFor(state: HubChainState, signer: string, pubkey: string, bundles: readonly string[]): LinkIntent[] {
  if (!managesRoles(state, signer)) return []
  const held = new Set(state.members.find(m => m.user === pubkey)?.bundles ?? [])
  return bundles
    .filter(b => !held.has(b))
    .map(bundle => ({ type: 'roleGrant' as const, user: pubkey, bundle }))
}

/** The pending member's verified bundles are no longer the ones the admin approved. */
export class PendingApprovalChangedError extends Error {
  constructor() {
    super('The bundles this pending member would receive changed since you looked: review them again')
    this.name = 'PendingApprovalChangedError'
  }
}

/**
 * An admin's explicit approval of a pending member, the only way one is signed
 * in (#3142, #3247): sign the bundles their verified invite records name — but
 * only exactly `approved`, the set the admin saw. Re-reviews first, so what is
 * signed is what is verified NOW, and a record that changed between the
 * admin's look and their click (another invite redeemed, a different bundle) is
 * refused rather than signed unseen. Decided again on every head the grants
 * are signed on: this device must still manage roles, and a bundle a policy
 * link redefined meanwhile is refused too. A member with no valid inviter
 * signature is refused. A group the grants give its first member is rotated in
 * the same hold ({@link signMemberIn}).
 */
export async function approvePendingMember(hubId: string, signer: string, pubkey: string, approved: readonly string[]): Promise<void> {
  const status = await loadHubChain(hubId)
  if (status.kind !== 'verified') throw new Error(`Hub ${hubId}'s chain is not verified`)
  const reviewed = status.verified.state
  const review = (await reviewPendingMembers(hubId)).find(r => r.member.pubkey === pubkey)
  if (!review) throw new Error('Not a pending member of this hub')
  if (review.decision.kind === 'unverified') throw new Error('This pending member has no valid inviter signature')
  const { bundles } = review.decision
  const seen = [...new Set(approved)].sort()
  if (bundles.length !== seen.length || bundles.some((b, i) => b !== seen[i])) throw new PendingApprovalChangedError()
  await signMemberIn(hubId, signer, pubkey, ({ state }) => {
    if (bundles.some(b => definitionOf(state, b) !== definitionOf(reviewed, b))) throw new PendingApprovalChangedError()
    return grantsFor(state, signer, pubkey, bundles)
  })
}

/** What `bundle` grants in `state`, as the chain signs it; `undefined` when it is not defined. */
function definitionOf(state: HubChainState, bundle: string): string | undefined {
  return state.bundles.find(b => b.bundle === bundle)?.permsHash
}

/** Whether `signer` holds a role grant in the verified state: a member of the hub. */
function isMember(state: HubChainState, signer: string): boolean {
  return state.members.some(m => m.user === signer && m.bundles.length > 0)
}

/**
 * Sign erased and deactivated members out of the hub (#2961 Model 3). Erasure
 * and deactivation are the server's acts and sign no link: until a
 * `role_revoke` lands the chain lists the member, no group they read is
 * "rotation pending", and every epoch they hold stays current. This job
 * revokes every bundle the verified state shows them holding;
 * {@link maintainGroups}, which runs after it, then rotates.
 *
 * Who was erased or deactivated is the server's word, the one thing here the chain cannot
 * prove. A lying server could have this device sign a real member out. That
 * adds no reader and no authority — a revoke only takes access away — and the
 * member can be granted again; the crate and the server refuse a revoke that
 * would strand the hub. This device never signs out its own user.
 *
 * That trade rests on someone noticing a revoke the server talked this device
 * into, so each one this device signs is shown to its admin
 * ({@link noteErasureRevoked}): the server's audit entry marks it too, but a
 * server lying about an erasure can leave that out, and it cannot reach this.
 */
export const revokeErasedMembers: AdminJob = {
  id: 'revoke-erased-members',
  applies: (state, signer) => managesRoles(state, signer),
  async run(hubId, signer) {
    const { members } = await getErasedMembers(hubId)
    for (const user of members.filter(m => m !== signer)) {
      // Shown whenever any decision signed a revoke for them — on a lost race
      // that a re-read then finds settled, and when an append failed: some of
      // the revokes may have landed, and neither a server's refusal nor its
      // "the head moved" may be what hides that it named them erased. A member
      // this device signed nothing for (another device got there first, before
      // this one decided) is not shown.
      let signed = false
      await appendIntents(hubId, signer, ({ state }) => {
        const revokes = revocationsFor(state, signer, user)
        if (revokes.length > 0) signed = true
        return revokes
      }).catch((err: unknown) => report(`[admin-jobs] revoke-erased-members in hub ${hubId}: an erased member stays on the chain`, err))
      if (signed) {
        await noteErasureRevoked(hubId, user, signer)
          .catch((err: unknown) => report(`[admin-jobs] revoke-erased-members in hub ${hubId}: the notice of a revoke could not be stored`, err))
      }
    }
  },
}

/** The `role_revoke`s that take every bundle `pubkey` holds, from the verified state. */
function revocationsFor(state: HubChainState, signer: string, pubkey: string): LinkIntent[] {
  if (!managesRoles(state, signer)) return []
  const held = state.members.find(m => m.user === pubkey)?.bundles ?? []
  return [...held].sort().map(bundle => ({ type: 'roleRevoke' as const, user: pubkey, bundle }))
}

/**
 * Keep the hub's groups current (#2961 Model 3, A3): create every missing
 * reader-purpose group, rotate every group a departed member or escrow key can still read,
 * or a memberless group has since been given a first member (the backstop: a
 * removal or a first member's grant rotates in the signing admin's own action,
 * `setMemberBundles` / `signMemberIn`), and declare the weekly rotation of `admin` and `members` (decision 4). Each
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
 * Sign the rotation a removal left pending, as a member of the group (#3609).
 * Normally the removing admin's own client rotates in the same action. When
 * it did not (it crashed, went offline mid-action, or the removal came by
 * another path), any member of the affected group may sign the rotation, so
 * nothing waits for an admin device to come online. The crate decides which
 * pending rotations are this member's to sign and adds the removal it cites;
 * a role manager's are {@link maintainGroups}'.
 */
export const rotateAfterRemoval: AdminJob = {
  id: 'rotate-after-removal',
  applies: isMember,
  async run(hubId, signer) {
    await appendKeyringLinks(hubId, signer, (_, head) => nextMemberRemovalEpochLink(hubId, head))
  },
}

/**
 * Report a grant that does not open (#3609 ruling). When this device's grant
 * of a group's current epoch, signed by a mere member of the group, does not
 * open, the device treats the epoch as unheld (a role manager's device then
 * rotates it in {@link maintainGroups}) and appends a `grant_report` link the
 * chain verifies, so role managers outside the group learn of it without
 * waiting for a schedule or another cause. The crate decides when one is due.
 */
export const reportUnopenableGrant: AdminJob = {
  id: 'report-unopenable-grant',
  applies: isMember,
  async run(hubId, signer) {
    await appendKeyringLinks(hubId, signer, (_, head) => nextGrantReportLink(hubId, head))
  },
}

/**
 * Create this member's own user group and rotate it when it is due (§5.6: only
 * its subject's device signs its epochs). Every member runs it; it needs no
 * role.
 */
export const maintainOwnUserGroup: AdminJob = {
  id: 'maintain-own-user-group',
  applies: isMember,
  async run(hubId, signer) {
    await ensureOwnUserGroup(hubId, signer)
  },
}

/**
 * Resolves once `signer`'s own user group in `hubId` exists at an epoch that
 * is not rotation pending: created or rotated here if it is not. Each step
 * decides on a fresh verification in the hub's queue, so a creation this
 * device's job already has in flight lands first and is then found, never
 * made twice.
 *
 * Whatever is assigned to a user is sealed to their user group (a claimed
 * conversation, #3247), and the server refuses to assign to a member who has
 * none (`assignee_has_no_user_group`). The job makes it on unlock, but that
 * run is still in flight just after sign-in, and in a hub other admin clients
 * are appending to it can lose head races for seconds. So an action that
 * assigns to this device's own user awaits this first instead of racing it.
 */
export function ensureOwnUserGroup(hubId: string, signer: string): Promise<HubChainVerified> {
  return appendKeyringLinks(hubId, signer, ({ state }, head) => nextOwnUserGroupLink(hubId, state, head))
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

/**
 * The re-wrap pass (#2961 A4, #3716): a role manager's device does all of it;
 * any other reader of conversations — a responder, or an assignee who reads
 * their claimed threads through their own user group — does only the mirror of
 * ruling 4: adding the `admin` group's header to thread content sealed while
 * `admin` was memberless, which the server serves and accepts from it alone.
 * It runs for exactly the devices the route serves ({@link HEADER_WORK_PERMISSIONS},
 * #4034 review F4): an assignee who is no longer a responder still repairs
 * the threads they hold.
 */
export const rewrapStaleHeadersJob: AdminJob = {
  id: 'rewrap-stale-headers',
  applies: (state, signer) => mayWalkHeaderWork(state, signer),
  async run(hubId, signer, state) {
    if (managesRoles(state, signer)) {
      await rewrapStaleHeaders(hubId)
      return
    }
    const admin = state.groups.find(g => g.kind === ADMINS_GROUP.kind && g.subject === ADMINS_GROUP.subject)
    if (admin) await rewrapStaleHeaders(hubId, { adminOnly: admin.group })
  },
}

/** Whether `signer`'s chain permissions admit it to `/header-work`: the route's own rule. */
function mayWalkHeaderWork(state: HubChainState, signer: string): boolean {
  const p = chainPermissionsFor(state, signer)
  return p !== undefined && (p.all || HEADER_WORK_PERMISSIONS.some(perm => permissionGranted(p.permissions, perm)))
}

/**
 * In order: removals first (a group rotates only once its departed member is
 * off the chain), then groups (an epoch must exist before it is granted), then grants, then
 * the re-wrap (which needs the new epoch held).
 */
/**
 * Finish a founding that stopped after the genesis (§5.6): the founder's
 * device defines the bundles its genesis named. The first bundle policy ends
 * bootstrap, so a founding that stopped between two policies is out of
 * bootstrap and still unfinished: it applies until every bundle the genesis
 * named is defined. Decided from the verified chain
 * ({@link foundingIsShippedWork}), so it resumes on any run, on any of the
 * founder's devices.
 *
 * Only when every one of those bundles is a shipped default role, whose set is
 * this client's own. A custom founder role's set is the server's to name, and
 * during bootstrap nothing bounds it, so it waits for the founder to look
 * (`components/founding-review.tsx`). That is decided again on every head the
 * links are signed on (`completeUnfinishedFounding`).
 */
export const completeFounding: AdminJob = {
  id: 'complete-founding',
  applies: (state, signer) => state.founder === signer && foundingIsShippedWork(state),
  async run(hubId, signer) {
    await completeUnfinishedFounding(hubId, signer)
  },
}

/**
 * The links an UNATTENDED run may sign to adopt the catalogue this client
 * ships (#3648), or `null` when the upgrade needs an admin to look at it.
 *
 * Its content never comes from a server: it is {@link shippedCatalogPlan}, in
 * which every re-signed set is this client's own definition of a shipped
 * default role at the newest version this client ships. It signs only when the
 * WHOLE upgrade is that: a custom bundle still behind (whose new set only the
 * server can name), a shipped bundle whose re-sign is more than catalogue
 * growth (this client's definition of the role changed), or any bundle
 * {@link autoGrantable} refuses in the state it would leave — one conferring role management or a reader purpose, or
 * granting what this signer does not already hold — makes it `null`, and then
 * nothing is signed, the `catalog` link included: the chain does not move
 * ahead of bundles an admin has not re-signed. Such an upgrade waits for
 * {@link confirmCatalogUpgrade}, an admin acting on what they were shown
 * (`components/catalog-upgrade-review.tsx`).
 *
 * `[]` when nothing is left to sign.
 */
export function unattendedCatalogIntents(state: HubChainState, signer: string): LinkIntent[] | null {
  const plan = shippedCatalogPlan(state, signer)
  if (!plan) return []
  if (plan.custom.length > 0) return null
  // autoGrantable judges a bundle as the chain defines it, so it is asked
  // about the state each re-sign would leave: the bundle carrying its new set.
  // The signer's own holdings are read from `state` as it is — unattended, a
  // device grants only what it already holds.
  const resigned = (step: CatalogBundleStep): HubChainState => ({
    ...state,
    bundles: state.bundles.map(b => (b.bundle === step.bundle ? { ...b, permissions: step.permissions } : b)),
  })
  if (!plan.bundles.every(step => step.shipped && step.growth && autoGrantable(resigned(step), signer, step.bundle))) return null
  return catalogPlanIntents(state, signer, plan)
}

/**
 * Whether `hubId`'s catalogue upgrade waits for an admin: there is work left
 * this signer may sign, and the unattended run will not
 * ({@link unattendedCatalogIntents}). What the review card shows.
 */
export function catalogUpgradeAwaitsAdmin(state: HubChainState, signer: string): boolean {
  return managesRoles(state, signer) && catalogUpgradePending(state) && unattendedCatalogIntents(state, signer) === null
}

/** An unattended catalogue upgrade became one that needs an admin while it was being written. */
export class HubCatalogUpgradeNeedsAdminError extends Error {
  constructor(readonly hubId: string) {
    super(`Hub ${hubId}'s catalogue upgrade needs an admin to review it; nothing was signed unattended`)
    this.name = 'HubCatalogUpgradeNeedsAdminError'
  }
}

/**
 * Adopt the catalogue this client ships, or finish an adoption an earlier run
 * left half-done (#3648) — only as far as {@link unattendedCatalogIntents}
 * allows. Whether there is work is read from the verified chain, so an upgrade
 * interrupted after its `catalog` link is resumed by the next run on any admin
 * device, when what is left is unattended work. An upgrade that needs an admin
 * is not this job's: it does not apply, and the review card surfaces it. Each
 * head the links are signed on is decided again; one that turned into
 * attended work mid-write stops the job without signing it.
 * It runs before the jobs that grant, so they decide from bundles signed under it.
 */
export const adoptCatalog: AdminJob = {
  id: 'adopt-catalog',
  applies: (state, signer) => managesRoles(state, signer) && catalogUpgradePending(state) && (unattendedCatalogIntents(state, signer)?.length ?? 0) > 0,
  async run(hubId, signer) {
    await appendIntents(hubId, signer, ({ state }) => {
      const intents = unattendedCatalogIntents(state, signer)
      if (intents === null) throw new HubCatalogUpgradeNeedsAdminError(hubId)
      return intents
    })
  },
}

export const ADMIN_JOBS: readonly AdminJob[] = [completeFounding, adoptCatalog, revokeErasedMembers, maintainGroups, rotateAfterRemoval, reportUnopenableGrant, maintainOwnUserGroup, grantPendingEpochsJob, rewrapStaleHeadersJob]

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
 * Run every applicable job in every hub of `hubIds`, and resolve when that run
 * has ended. One hub's or one job's failure never stops the others; it is
 * logged and retried on the next run.
 *
 * Background work, and it yields to user work (#4069): see {@link runAdminJobsNow}.
 * One run at a time, process-wide ({@link exclusively}): it starts once the
 * run in flight, a scheduler's included, has ended. The app asks for runs
 * through the unlocked session's scheduler ({@link requestAdminJobs}); this is
 * the awaited form, for a caller that must know the run is over.
 */
export function runAdminJobs(hubIds: readonly string[], signer: string, jobs: readonly AdminJob[] = ADMIN_JOBS): Promise<void> {
  return exclusively(() => runAdminJobsNow(hubIds, signer, jobs, () => false))
}

/**
 * The end of the last admin-job run started, process-wide: the next run starts
 * only once it settles, so two runs — two sessions' schedulers across a lock
 * and unlock, or a scheduler and {@link runAdminJobs} — never run at once.
 */
let previousRun: Promise<void> = Promise.resolve()

function exclusively(run: () => Promise<void>): Promise<void> {
  const next = previousRun.then(run)
  previousRun = next.catch(() => undefined)
  return track(next)
}

/** The runs in flight: what {@link adminJobsSettled} waits on. */
const running = new Set<Promise<void>>()

function track(run: Promise<void>): Promise<void> {
  running.add(run)
  void run.finally(() => running.delete(run))
  return run
}

/** Resolves once no admin-job run is in flight (a run that starts meanwhile is waited on too). */
export async function adminJobsSettled(): Promise<void> {
  while (running.size > 0) await Promise.allSettled([...running])
}

/**
 * How long one background step yields to other chain work (#4069): at most
 * `rounds` rounds — each waits for the chain work queued, in any hub, when it
 * began ({@link queuedHubChainWork}) — and at most `ms` in all, whichever ends
 * first. Then the step queues in its hub whatever is still running.
 */
export const USER_WORK_YIELD = { rounds: 4, ms: 2_000 } as const

/**
 * Let the chain work already queued run before the next background step — the
 * user's work first (#4069). Called before each step, when this run holds
 * nothing: whatever is queued then is someone else's — an invite's append, a
 * page verifying the hub it shows, a call's hub being checked.
 *
 * BOUNDED ({@link USER_WORK_YIELD}), so background maintenance always
 * progresses: a user who never stops acting, or one hub with a long item (a
 * removal's re-key), delays each step by at most four rounds and two seconds,
 * never indefinitely. That bound matters: `maintain-groups` is the backstop
 * that rotates a group a departed member can still read. After the yield the
 * step enters its hub's queue behind whatever is still there, and work queued
 * after it runs after it: the per-hub order is the queue's, never changed.
 */
async function userWorkFirst(): Promise<void> {
  const deadline = Date.now() + USER_WORK_YIELD.ms
  for (let round = 0; round < USER_WORK_YIELD.rounds; round++) {
    const queued = queuedHubChainWork()
    const left = deadline - Date.now()
    if (queued.length === 0 || left <= 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const outOfTime = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), left) })
    const ended = await Promise.race([Promise.allSettled(queued), outOfTime])
    clearTimeout(timer)
    if (ended === 'timeout') return
  }
}

/**
 * The run itself. Background maintenance yields to user work (#4069):
 *
 *  - ONE hub at a time, one step at a time. A step is a chain check or one
 *    job; each enters the hub's queue only when it runs, never in advance, so
 *    the background holds at most one hub's queue, for one item. With every
 *    hub's check queued at once, an admin in 36 hubs had every queue held and
 *    the network saturated, and an invite's append waited ~27s behind it.
 *  - Before each step, {@link userWorkFirst}: a user action enqueued
 *    meanwhile — in any hub — starts before the next step does, unless the
 *    user keeps acting past the yield's bound ({@link USER_WORK_YIELD}), when
 *    the step queues behind what is already there. A user action in hub H
 *    waits at most for H's one in-flight background item; in any other hub,
 *    for nothing.
 *  - Per-hub order is the hub queue's ({@link serialisedForHub} in
 *    hub-chain.ts): never reordered, never dropped. A background step that
 *    runs after a user append re-verifies and decides again on the head that
 *    append left, as every append does (appendIntents, appendKeyringLinks).
 *
 * Every hub's chain is checked before any hub's jobs run (multi-hub axiom):
 * a hub this device founded has a dozen reader groups to create, each on a
 * fresh verification, and a hub's first check must not sit behind every
 * earlier hub's jobs (#3247). `stopped` ends the run at its next step: the
 * session it ran for ended.
 */
async function runAdminJobsNow(hubIds: readonly string[], signer: string, jobs: readonly AdminJob[], stopped: () => boolean): Promise<void> {
  const verified = new Map<string, HubChainState>()
  for (const hubId of hubIds) {
    await userWorkFirst()
    if (stopped()) return
    const status = await loadHubChain(hubId).catch((err: unknown) => {
      report(`[admin-jobs] hub ${hubId}: could not check its chain; its jobs wait for a verification`, err)
      return null
    })
    // A chain that could not be checked runs no job: nothing is decided on an
    // unverified state. Each job decides again from the head it signs on.
    if (status?.kind === 'verified') verified.set(hubId, status.verified.state)
  }
  for (const [hubId, state] of verified) {
    // A hub on a restore hold (#3729 rule 7) may hold a short chain this
    // device takes for current — one offline since the backup does — so no
    // job signs anything in it until a role manager lifts the hold.
    if (hubRestoreHeld(hubId)) continue
    for (const job of jobs) {
      if (!job.applies(state, signer)) continue
      await userWorkFirst()
      if (stopped()) return
      await job.run(hubId, signer, state).catch((err: unknown) => {
        report(`[admin-jobs] ${job.id} in hub ${hubId} failed`, err)
      })
    }
  }
}

/**
 * What a chain doorbell runs: the grants alone. A member who just signed in
 * creates their own user group — a chain link — and an online admin's device
 * grants them the epochs they lack on that ring, not a minute later. The jobs
 * that APPEND links stay on unlock and the timer: every admin client of the hub
 * hears the same ring, and all of them appending at once only loses head races.
 */
export const DOORBELL_JOBS: readonly AdminJob[] = [grantPendingEpochsJob]

/** Which jobs a request runs: `all` ({@link ADMIN_JOBS}), or `grants` ({@link DOORBELL_JOBS}). */
export type AdminJobRequest = 'all' | 'grants'

export interface AdminJobScheduler {
  /** Run `kind` in `hubIds`: now if nothing runs, else in the run after the current one. Never dropped. */
  request(hubIds: readonly string[], kind: AdminJobRequest): void
  /** The session ended: drop what is queued, and end the run in flight at its next step. */
  stop(): void
}

/** The unlocked session's scheduler, while one runs: where {@link requestAdminJobs} sends its requests. */
let activeScheduler: AdminJobScheduler | null = null

/**
 * Ask the unlocked session's scheduler to run `kind` in `hubIds` — after a
 * role change, a deactivation, a deletion or a founding, the jobs pick up
 * whatever the user's own action left. Joins the scheduler's queue like any
 * other request, so it never runs beside the background run. With no session
 * unlocked nothing is queued: the next unlock runs every member hub.
 */
export function requestAdminJobs(hubIds: readonly string[], kind: AdminJobRequest = 'all'): void {
  activeScheduler?.request(hubIds, kind)
}

/**
 * The background runner's queue for one unlocked session (`components/admin-job-runner.tsx`),
 * which {@link requestAdminJobs} reaches. One run at a time, process-wide
 * ({@link exclusively}): a request made while one is in flight joins the next
 * run, never a second run beside it, and the session's first run starts only
 * once the last session's run has ended. A hub queued for both a full run and
 * the grants runs once, in full. Each run is {@link runAdminJobsNow}: one hub,
 * one step at a time, user work first.
 */
export function startAdminJobScheduler(
  signer: string,
  jobsFor: Readonly<Record<AdminJobRequest, readonly AdminJob[]>> = { all: ADMIN_JOBS, grants: DOORBELL_JOBS },
): AdminJobScheduler {
  let stopped = false
  let draining = false
  const queued: Record<AdminJobRequest, Set<string>> = { all: new Set(), grants: new Set() }
  const take = (): { hubIds: string[]; jobs: readonly AdminJob[] } | null => {
    if (queued.all.size > 0) {
      const hubIds = [...queued.all]
      queued.all.clear()
      for (const h of hubIds) queued.grants.delete(h)
      return { hubIds, jobs: jobsFor.all }
    }
    if (queued.grants.size > 0) {
      const hubIds = [...queued.grants]
      queued.grants.clear()
      return { hubIds, jobs: jobsFor.grants }
    }
    return null
  }
  const drain = async () => {
    for (let next = take(); next && !stopped; next = take()) {
      await runAdminJobsNow(next.hubIds, signer, next.jobs, () => stopped)
    }
  }
  const kick = () => {
    if (draining || stopped) return
    draining = true
    void exclusively(drain)
      .catch((err: unknown) => report('[admin-jobs] a scheduled run failed', err))
      .finally(() => {
        draining = false
        // A request that landed after the last `take` and before this.
        if (queued.all.size > 0 || queued.grants.size > 0) kick()
      })
  }
  const scheduler: AdminJobScheduler = {
    request(hubIds, kind) {
      if (stopped) return
      for (const h of hubIds) queued[kind].add(h)
      kick()
    },
    stop() {
      stopped = true
      queued.all.clear()
      queued.grants.clear()
      if (activeScheduler === scheduler) activeScheduler = null
    },
  }
  activeScheduler = scheduler
  return scheduler
}
