/**
 * The hub authority chain on desktop (#2963; wire spec §5, #2974 items 3–5).
 *
 * - **Load:** fetch the hub's chain and verify it IN THE CRATE (`hubChainCall`
 *   → Rust `hub_chain::call`), with the user chains of its signers, against the
 *   trusted anchor this device holds for the hub. Verification replays from
 *   genesis: the chain-derived state is never persisted, so nothing this
 *   device stored can stand in for a verification it did not do.
 * - **Anchor:** `{hub, seq, hash}` comes from a trusted source only — this
 *   device's own genesis, or its own previous verification (provisioning and
 *   invite anchors, §5.7, belong to their own payload formats) — never from the
 *   server. A chain that does not contain it is a fork — unless it is a
 *   strict prefix of the chain this device verified (`held`, kept beside the
 *   anchor): a server restored from a backup is BEHIND, not forked (#3717).
 *   The crate decides which (`verifyBehind`), from the user chains this
 *   device verified the held links with (never a fresh fetch: the server
 *   serves only the users its own shorter chain names); a behind hub offers
 *   to re-submit the links the server lost ({@link resubmitHeldLinks}). A
 *   refusal for a missing or short user chain is never a fork (#3729).
 * - **Alerts:** a fork, an unauthorised (or otherwise invalid) link, and the
 *   advisory stale-signer finding (D13). **On a fork, or any invalid chain,
 *   this device stops sealing in that hub** ({@link assertHubSealable}).
 * - **Roles:** {@link chainPermissionsFor} is what the chain itself grants a
 *   user; the server's `hub_roles` is a cache that is never trusted here.
 *
 * Nothing here canonicalises, hashes or checks a link: every such step is the
 * crate's. This module only fetches, calls the crate and remembers verdicts.
 */
import { grantPendingEpochs, markKeyringForked, nextPurposeGroupLink, nextRemovalEpochLink, noteFoundingGroups, noteRekey, refreshRotationPending, syncKeyring, type ServedGrants } from './group-keys'
import type {
  ChainHead,
  CrateSigchainLink,
  HubChainBehind,
  HubChainAlert,
  HubChainConflictResponse,
  HubChainLink,
  HubChainState,
  HubChainVerified,
  HubInviteVerified,
  LinkIntent,
  SignedHubInvite,
  SignedIntent,
} from '@protocol/schemas/hub-chain'
import { hubChainHeadMovedResponseSchema } from '@protocol/schemas/hub-chain'
import type { V2Rotation, V2RotationPending } from '@protocol/schemas/sealed'
import { appendHubChainLink, createHub, createInvite, getActiveHub, getHubBundles, getHubChainPage, getHubFounding, getInviteDefaultRoles, getPendingHubChainPage, getSigchain, liftHubRestoreHold, redeemInvite } from './api'
import { getDevicePubkeys, getHubChainAnchor, getHubChainHeld, hubChainCall, hubChainSign, hubInviteSign, setHubChainAnchor, setHubChainHeld } from './platform'
import { ApiError, getApiErrorCode } from './api/client'
import { heldOwnUserChain, initializeUserIdentity, recordVerifiedHead, replayLostUserLinks, resubmitLostOwnLinks, servedOwnChain, toCryptoSigchainLink } from './user-identity'
import type { HubWriteResponse } from '@protocol/schemas/provider-setup'
import type { InviteAnchor, InviteCode } from '@protocol/schemas/invites'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'
import { CATALOG_VERSION, DEFAULT_ROLES, catalogVersionOf, expandPermissions, permissionIntroducedIn } from '@shared/permissions'

/** What loading a hub's chain concluded. */
export type HubChainStatus =
  | { kind: 'verified'; verified: HubChainVerified; alerts: HubChainAlert[]; at: number }
  /** The server serves no chain. Sealing is refused: every client-founded hub has a genesis. */
  | { kind: 'none' }
  /** The served chain does not contain this device's trusted anchor. Sealing stops. */
  | { kind: 'fork'; detail: string }
  /**
   * The served chain is a strict prefix of the chain this device verified: the
   * server was restored from a backup and lost `behind.resubmit` (§5.7 "Server
   * behind"). Not a fork, and not verified: sealing waits until the server
   * holds the links again — this device offers to re-submit them
   * ({@link resubmitHeldLinks}), or another member's device does.
   */
  | { kind: 'behind'; behind: HubChainBehind }
  /**
   * The crate refused the chain — an unauthorised or otherwise invalid link,
   * or a signer's user chain the server does not hold far enough and this
   * device does not either (`chain_user_head`, `chain_user_unknown`: never a
   * fork, #3729). Sealing stops.
   */
  | { kind: 'refused'; code: string; detail: string }

/**
 * The crate's closed rejection code: the first word of its error
 * (`chain_fork: …` — apps/desktop `crypto_err`), or `undefined` when the error
 * carries none. An error with no code did not come from the crate's verifier —
 * an IPC or transport failure — and says nothing about the chain.
 */
export function rejectionCode(err: unknown): string | undefined {
  const message = err instanceof Error ? err.message : String(err)
  return /^([a-z_]+):/.exec(message)?.[1]
}

/** The served chain does not extend the anchor this device holds (§5.7). */
class HubAnchorForkError extends Error {
  constructor(detail: string) {
    super(`chain_fork: ${detail}`)
    this.name = 'HubAnchorForkError'
  }
}

const statuses = new Map<string, HubChainStatus>()
const listeners = new Set<(hubId: string, status: HubChainStatus) => void>()

/** Subscribe to chain verdicts (the alert banner listens). Returns the unsubscribe. */
export function onHubChainStatus(listener: (hubId: string, status: HubChainStatus) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function hubChainStatus(hubId: string): HubChainStatus | undefined {
  return statuses.get(hubId)
}

function record(hubId: string, status: HubChainStatus): HubChainStatus {
  statuses.set(hubId, status)
  for (const l of listeners) l(hubId, status)
  return status
}

/**
 * Record a fork and stop the hub's keyring in the crate, so a seal is refused
 * there too, whichever caller asks. A `behind` chain never comes here: it is
 * not a fork. This status alone already refuses every seal
 * ({@link assertHubSealable}), so a crate that could not be told is logged.
 */
async function forked(hubId: string, detail: string): Promise<HubChainStatus> {
  const status = record(hubId, { kind: 'fork', detail })
  await markKeyringForked(hubId).catch((err: unknown) => {
    console.error(`[group-keys] hub ${hubId}: the keyring was not told of the fork`, err)
  })
  return status
}

type PageFetcher = (hubId: string, from: number) => Promise<{ links: HubChainLink[]; hasMore: boolean; restoreHoldUntil?: string }>

/**
 * The member hubs whose last chain read reported a restore hold (#3729 rule
 * 7). While a hub is held the server takes its links only as replays, so this
 * device signs no job in it ({@link hubRestoreHeld}); a role manager lifts it
 * ({@link liftRestoreHold}). The server leaves the field out once the hold is
 * lifted or lapses, so its presence is the verdict: no device clock decides it.
 */
const restoreHolds = new Set<string>()

/** Whether `hubId`'s last chain read reported a restore hold. */
export function hubRestoreHeld(hubId: string): boolean {
  return restoreHolds.has(hubId)
}

async function fetchChain(hubId: string, fetchPage: PageFetcher = getHubChainPage): Promise<HubChainLink[]> {
  const links: HubChainLink[] = []
  for (let from = 1; ;) {
    const page = await fetchPage(hubId, from)
    links.push(...page.links)
    // Only the member chain route says whether the hub is held; a pending
    // hub's read says nothing about it.
    if (fetchPage === getHubChainPage) {
      if (page.restoreHoldUntil === undefined) restoreHolds.delete(hubId)
      else restoreHolds.add(hubId)
    }
    if (!page.hasMore || page.links.length === 0) return links
    from = page.links[page.links.length - 1].seq + 1
  }
}

/** The device's chain is not verified current, or it holds no anchor, so it cannot vouch that the restore hold may be lifted. */
export class HubNotCurrentError extends Error {
  constructor(readonly hubId: string, readonly status: HubChainStatus['kind'] | 'unanchored') {
    super(`Hub ${hubId}'s chain is ${status}, not verified current on this device: the restore hold stays`)
    this.name = 'HubNotCurrentError'
  }
}

/**
 * Lift `hubId`'s restore hold (#3729 rule 7), as a role manager whose device
 * reports the hub current: its chain verifies here and the server holds the
 * very head it verified. With it goes the anchor this device held BEFORE this
 * read — its persisted verified head — and the server lifts only when that is
 * a link past the head the restore left the chain at, on the chain it holds.
 * That is why the anchor is read before the verification, which moves it.
 * It is a weak, honest-device check: every read moves the anchor to the
 * server's head, admin jobs read every member hub (held or not), so a device
 * offline since the backup passes it as soon as ANY device has replayed one
 * link past the restored head and this one has read it. The server's real
 * guard is `restore_behind_seq` (a replaying device's held head), which
 * covers only devices that have replayed — so lifting is an admin's
 * decision, made once their members' devices are back, never a job.
 */
export async function liftRestoreHold(hubId: string): Promise<void> {
  const anchor = await getHubChainAnchor(hubId)
  const status = await loadHubChain(hubId)
  if (status.kind !== 'verified') throw new HubNotCurrentError(hubId, status.kind)
  if (!anchor) throw new HubNotCurrentError(hubId, 'unanchored')
  await liftHubRestoreHold(hubId, status.verified.head, anchor)
  restoreHolds.delete(hubId)
  record(hubId, status)
}

/** The user chain of every user the crate says a verifier of `links` needs (each signer, each recovery holder). */
async function userChainsFor(links: HubChainLink[]): Promise<CrateSigchainLink[][]> {
  const { users } = await hubChainCall('usersNamed', { links })
  const chains = await Promise.all(users.map(async u => (await getSigchain(u)).links.map(toCryptoSigchainLink)))
  return chains.filter(c => c.length > 0)
}

/** The codes for a signer's user chain the verifier was not given far enough (#3729). */
const USER_CHAIN_CODES = new Set(['chain_user_head', 'chain_user_unknown'])

/**
 * One user chain per user from `held` and `served`, keyed by the genesis
 * signer as the crate keys them. Where one is a prefix of the other — the
 * same links by `entryHash`, as far as the shorter reaches — the longer one
 * is kept: a server restored from a backup serves a prefix of a chain this
 * device verified, and a user who linked a device since serves a longer one.
 * Where they DIFFER the served one is kept and the user is named in
 * `diverged`: that is a rewritten user chain, never a restore, and a caller
 * proving `behind` refuses it.
 */
export function mergeUserChains(held: CrateSigchainLink[][], served: CrateSigchainLink[][]): { chains: CrateSigchainLink[][]; diverged: string[] } {
  const byUser = new Map<string, CrateSigchainLink[]>()
  const diverged: string[] = []
  for (const chain of held) if (chain.length > 0) byUser.set(chain[0].signerPubkey.toLowerCase(), chain)
  for (const chain of served) {
    if (chain.length === 0) continue
    const user = chain[0].signerPubkey.toLowerCase()
    const kept = byUser.get(user)
    const held = kept ?? []
    const [short, long] = held.length <= chain.length ? [held, chain] : [chain, held]
    if (!short.every((l, i) => l.entryHash === long[i].entryHash)) {
      diverged.push(user)
      byUser.set(user, chain)
    } else {
      // The held links for the overlap, and only the served links past them.
      byUser.set(user, chain.length > held.length ? [...held, ...chain.slice(held.length)] : held)
    }
  }
  return { chains: [...byUser.values()], diverged }
}

/**
 * Each of `userChains` cut to the part that is verified (#3729): the whole
 * chain when the crate verifies it as one (`verifySigchain`), so a device
 * removal past every pinned head is kept as evidence; otherwise up to the
 * highest user-chain head any of `links` pins for that user, which the
 * verification of `links` matched by hash. A tail neither check covers — a
 * server can append anything there — is never held; a user no link pins and
 * whose chain does not verify alone is not held at all.
 */
async function verifiedPrefixes(links: HubChainLink[], userChains: CrateSigchainLink[][]): Promise<CrateSigchainLink[][]> {
  const pinned = new Map<string, number>()
  for (const l of links) {
    const user = l.signerUser.toLowerCase()
    pinned.set(user, Math.max(pinned.get(user) ?? 0, l.signerUserHead.seq))
  }
  const out: CrateSigchainLink[][] = []
  for (const chain of userChains) {
    if (chain.length === 0) continue
    const user = chain[0].signerPubkey.toLowerCase()
    const whole = await hubChainCall('verifySigchain', { links: chain }).catch((err: unknown) => {
      // A crate refusal (a bad tail, a recovery link that needs a hub to judge
      // it) falls back to the pinned prefix; anything else is "could not check".
      if (rejectionCode(err) === undefined) throw err
      return null
    })
    if (whole && whole.userPubkey.toLowerCase() === user && whole.headSeq === chain.length && whole.headHash === chain[chain.length - 1].entryHash) {
      out.push(chain)
      continue
    }
    const upTo = pinned.get(user)
    if (upTo && chain.length >= upTo) out.push(chain.slice(0, upTo))
  }
  return out
}

/**
 * The user chains to verify `hubId`'s served chain with (#3729): the served
 * ones, each extended by the one this device holds for that user — beside the
 * held hub chain, or its own — where the served one is a prefix of it. A
 * server serving a truncated user chain (one that leaves out a device removal
 * this device has seen, or that a restore lost) is not believed over what
 * this device verified. `diverged` names each user whose served chain is
 * neither a prefix nor an extension of the held one: user chains are
 * append-only, so that server is equivocating, and the hub is refused.
 */
async function knownUserChains(hubId: string, served: CrateSigchainLink[][]): Promise<{ chains: CrateSigchainLink[][]; diverged: string[] }> {
  const held = mergeUserChains((await getHubChainHeld(hubId))?.userChains ?? [], await heldOwnUserChain())
  const merged = mergeUserChains(held.chains, served)
  return { chains: merged.chains, diverged: [...new Set([...held.diverged, ...merged.diverged])] }
}

/**
 * One verification or append at a time per hub. The anchor is a
 * read-modify-write — read it, verify against it, advance it — and two of them
 * interleaving let a server time a SHORTER chain to finish last and roll the
 * anchor back, so a fork above the regressed anchor would pass (#3133 review).
 *
 * THE PER-HUB ORDERING INVARIANT (#4069): a hub's items run one at a time, in
 * the order they were queued — no item is reordered, dropped or run beside
 * another of the same hub, whoever queued it. Two appends to one hub never
 * interleave. User work goes first by not queueing background work early,
 * never by jumping a queue: the admin job runner queues a step only when it is
 * about to run it, after letting the chain work already queued run first — a
 * bounded wait, so background work is never starved (`userWorkFirst` in
 * admin-jobs.ts). So a user action in hub H waits at most for H's one
 * background item in flight, and a background step that runs after a user
 * append verifies again and decides on the head that append left.
 */
const hubQueues = new Map<string, Promise<unknown>>()
function serialisedForHub<T>(hubId: string, step: () => Promise<T>): Promise<T> {
  const run = (hubQueues.get(hubId) ?? Promise.resolve()).then(step, step)
  const tail = run.then(() => undefined, () => undefined)
  hubQueues.set(hubId, tail)
  void tail.then(() => { if (hubQueues.get(hubId) === tail) hubQueues.delete(hubId) })
  return run
}

/**
 * Advance `hubId`'s anchor to `head`, monotonically: a lower seq, or a
 * different hash at the same seq, is refused as a fork — the anchor is the
 * root fork detection stands on, so it never moves backwards or sideways.
 */
async function advanceHubAnchor(hubId: string, head: ChainHead): Promise<void> {
  const known = await getHubChainAnchor(hubId)
  if (assertAnchorAdvance(known, head)) await setHubChainAnchor(hubId, head)
}

/** Throws for a head below `known` or beside it; whether `head` moves the anchor forward. */
function assertAnchorAdvance(known: ChainHead | null, head: ChainHead): boolean {
  if (known && head.seq < known.seq) {
    throw new HubAnchorForkError(`the verified head seq ${head.seq} is below the anchor this device holds at seq ${known.seq}`)
  }
  if (known && head.seq === known.seq) {
    if (head.hash !== known.hash) throw new HubAnchorForkError(`a different link at the anchored seq ${known.seq}`)
    return false
  }
  return true
}

/**
 * Remember `links`, just verified in the crate against the anchor, as the
 * chain this device holds, and advance the anchor to `head`. The anchor rule
 * is checked BEFORE the held links are written, so a refused head never
 * replaces them.
 *
 * The held links are written BEFORE the anchor, so at every point the held
 * chain reaches the anchor — what proving a later restore takes (§5.7). The
 * other order would let a held-chain write that fails leave an anchor the held
 * chain does not reach, and every restore after it would read as a fork. In
 * this order a failed write leaves the anchor where it was (never lost, only
 * not advanced): the error propagates, the load records no verdict, and the
 * next load verifies against the old anchor and writes both again.
 */
async function rememberVerified(hubId: string, links: HubChainLink[], head: ChainHead, userChains: CrateSigchainLink[][]): Promise<void> {
  const known = await getHubChainAnchor(hubId)
  const advances = assertAnchorAdvance(known, head)
  const before = await getHubChainHeld(hubId)
  // The user chains are kept as far as this device has seen them: a later
  // verification against a server behind on one keeps the longer one.
  // Each user chain is kept as far as the crate verified it ({@link verifiedPrefixes}).
  // A diverging one never reaches here ({@link knownUserChains}); were one to,
  // the HELD one is kept, never replaced by what a server serves.
  const merged = mergeUserChains(await verifiedPrefixes(links, userChains), before?.userChains ?? [])
  await setHubChainHeld(hubId, { head, links, userChains: mergeUserChains(merged.chains, await heldOwnUserChain()).chains })
  if (advances) await setHubChainAnchor(hubId, head)
}

/**
 * Extend the held chain by `link` — this device's own, signed by the crate on
 * `prev` and just accepted by the server — and advance the anchor to `head`.
 * The link extends the held chain when `prev` is the held head; both heads
 * are the crate's, so no link field is read. Otherwise it is not added, and
 * the next verification re-records the chain.
 */
async function rememberAppended(hubId: string, link: HubChainLink, prev: ChainHead, head: ChainHead): Promise<void> {
  const held = await getHubChainHeld(hubId)
  if (held && held.head.seq === prev.seq && held.head.hash === prev.hash) {
    // This device signed `link` on its own user chain's verified head: that
    // chain is held with it, so a restore that loses both is proved behind.
    await setHubChainHeld(hubId, { head, links: [...held.links, link], userChains: mergeUserChains(held.userChains ?? [], await heldOwnUserChain()).chains })
  }
  await advanceHubAnchor(hubId, head)
}

/**
 * Fetch and verify `hubId`'s chain in the crate against this device's anchor,
 * and advance the anchor to the verified head. Never throws for a refused
 * chain: the refusal is the answer, and it is recorded so sealing stops.
 *
 * REJECTS when the chain could not be checked — a fetch, a signer's user
 * chain, or an IPC call failed. That is not a verdict: nothing is recorded,
 * and every caller must treat it as "not verified" (no sealing, no chain
 * permissions), never as a refusal and never as a pass.
 */
export function loadHubChain(hubId: string): Promise<HubChainStatus> {
  // The one entry point: every caller (the banner, the sealing gate, a hub
  // switch) shares a verification already in flight for the hub, and anything
  // else that moves the anchor (founding, an append) queues behind it.
  let pending = inFlight.get(hubId)
  if (!pending) {
    pending = serialisedForHub(hubId, () => loadHubChainNow(hubId)).finally(() => inFlight.delete(hubId))
    inFlight.set(hubId, pending)
  }
  return pending
}

const inFlight = new Map<string, Promise<HubChainStatus>>()

/**
 * Verify `hubId`'s chain afresh, after something changed it (the hub-keys
 * doorbell). Unlike {@link loadHubChain}, never answers with a verification
 * that was already in flight: that one may have read the chain before the
 * change, and its grants before they were stored. Doorbells that ring while
 * one waits share the single verification that starts after it.
 */
export async function reloadHubChain(hubId: string): Promise<HubChainStatus> {
  const running = inFlight.get(hubId)
  if (running) await running.catch(() => undefined)
  return loadHubChain(hubId)
}

/**
 * Resolves once no chain verification (and the keyring sync it runs) is in
 * flight, and no hub's queue holds work — a removal's re-key included, which
 * runs on after {@link setMemberBundles} has resolved.
 */
export async function hubChainsSettled(): Promise<void> {
  for (let queued = queuedHubChainWork(); queued.length > 0; queued = queuedHubChainWork()) await Promise.allSettled(queued)
}

/**
 * The chain work queued or in flight right now, in every hub: one round of
 * what {@link hubChainsSettled} waits for. Work queued after this call is not
 * in it. The admin job runner yields to it, a bounded number of rounds
 * (`userWorkFirst` in admin-jobs.ts).
 */
export function queuedHubChainWork(): Promise<unknown>[] {
  return [...inFlight.values(), ...hubQueues.values()]
}

/**
 * {@link loadHubChain}, for a caller already holding the hub's queue. `served`:
 * grants read before this chain read, to judge against it ({@link syncKeyring}).
 */
async function loadHubChainNow(hubId: string, fetchPage?: PageFetcher, served?: ServedGrants): Promise<HubChainStatus> {
  const links = await fetchChain(hubId, fetchPage)
  const anchor = await getHubChainAnchor(hubId)
  if (links.length === 0) {
    return anchor
      ? forked(hubId, `the server serves no chain, but this device verified seq ${anchor.seq}`)
      : record(hubId, { kind: 'none' })
  }
  // Gathered BEFORE the crate is asked, outside the verdict below (as iOS
  // HubChainService and Android HubChainService do): a timed-out, 5xx or 429
  // sigchain request is "could not check", and must reject — never be
  // reported as a change nobody authorised.
  const servedUserChains = await userChainsFor(links)
  const { chains: userChains, diverged } = await knownUserChains(hubId, servedUserChains)
  let verified: HubChainVerified
  // Only the crate's own answer is classified as a verdict. Storing what it
  // verified happens after, outside this classification: a vault error
  // (`vault: …`) has the shape of a crate code, and reading one as a refusal
  // would record a healthy chain as refused (#3721 review).
  try {
    verified = await hubChainCall('verify', { links, userChains, ...(anchor ? { anchor } : {}) })
  } catch (err) {
    const code = rejectionCode(err)
    // No closed code: an IPC failure — not the crate's verdict on the chain.
    // It propagates as "could not check".
    if (code === undefined) throw err
    const detail = err instanceof Error ? err.message : String(err)
    if (code === 'chain_fork') return forkOrBehind(hubId, links, anchor, detail, userChains, diverged)
    if (diverged.length > 0) return refused(hubId, 'chain_user_diverged', `${detail} (${divergedDetail(diverged)})`)
    // A signer's user chain neither the server nor this device holds far
    // enough (`chain_user_head`, `chain_user_unknown`): what a restore that
    // lost it looks like to a device that never saw it. Refused, never a fork.
    return refused(hubId, code, detail)
  }
  // The crate verified A chain; it must be THIS hub's, or a server could
  // answer one hub's request with another hub's valid chain.
  if (verified.hub !== hubId) {
    return refused(hubId, 'chain_hub_mismatch', `the served chain is hub ${verified.hub}'s, not ${hubId}'s`)
  }
  // A valid chain served with a user chain that rewrites one this device
  // verified is refused: nothing is stored, the anchor does not move.
  if (diverged.length > 0) return refused(hubId, 'chain_user_diverged', divergedDetail(diverged))
  try {
    await rememberVerified(hubId, links, verified.head, userChains)
  } catch (err) {
    if (err instanceof HubAnchorForkError) return forked(hubId, err.message)
    // The verdict could not be stored: nothing is recorded, and the load
    // rejects as "could not check" — sealing waits for a load that stores it.
    throw err
  }
  // The keyring follows every verification: a new epoch is adopted on the
  // chain event, not at the next unlock (#2831). A key failure is logged and
  // retried on the next verification; it never turns a verified chain into
  // a refused one.
  const unjudged = await syncKeyring(hubId, { links, userChains, ...(anchor ? { anchor } : {}) }, verified.state, served).catch((err: unknown) => {
    console.error(`[group-keys] hub ${hubId}: the keyring did not load this verification`, err)
    return null
  })
  // A grant this chain does not vouch for may be ahead of it: a rotation can
  // commit between the two reads. The chain is read and verified once more, now
  // after the grants, and the refusal — if it stands — is that chain's.
  if (unjudged) return loadHubChainNow(hubId, fetchPage, unjudged)
  await replayTruncatedUserChains(hubId, servedUserChains, userChains)
  return record(hubId, { kind: 'verified', verified, alerts: verified.alerts, at: Date.now() })
}

function divergedDetail(users: string[]): string {
  return `the server's user chain for ${users.join(', ')} differs from the one this device verified`
}

/**
 * A served chain that does not contain this device's anchor: a fork, unless
 * the crate finds it a strict prefix of the chain this device holds — a
 * server restored from a backup (§5.7 "Server behind", #3717). The crate
 * decides (`verifyBehind`), and verifies the held chain from genesis while
 * it does; a different link at any seq, a held chain that does not reach the
 * anchor or does not verify, all stay a fork — and so does a served user
 * chain that rewrites a held one (`diverged`).
 *
 * `userChains` are {@link knownUserChains}: the user chains this device holds
 * beside the held links, extended by the served ones — never a fresh fetch of
 * the held links' signers, which a restored server refuses for a signer its
 * shorter chain does not name (#3729). A held link whose signer's user chain
 * is still not far enough (`chain_user_head`, `chain_user_unknown`) is
 * refused, never a fork: no link is in dispute.
 */
async function forkOrBehind(hubId: string, links: HubChainLink[], anchor: ChainHead | null, forkDetail: string, userChains: CrateSigchainLink[][], diverged: string[]): Promise<HubChainStatus> {
  const held = anchor ? (await getHubChainHeld(hubId))?.links : undefined
  if (!anchor || !held || held.length === 0) return forked(hubId, forkDetail)
  if (diverged.length > 0) return forked(hubId, `${forkDetail} (not a restore: ${divergedDetail(diverged)})`)
  try {
    const behind = await hubChainCall('verifyBehind', { links, held, userChains, anchor })
    if (behind.verified.hub !== hubId) {
      return refused(hubId, 'chain_hub_mismatch', `the held chain is hub ${behind.verified.hub}'s, not ${hubId}'s`)
    }
    return record(hubId, { kind: 'behind', behind })
  } catch (err) {
    const code = rejectionCode(err)
    // No closed code: not the crate's verdict, so "could not check".
    if (code === undefined) throw err
    const why = err instanceof Error ? err.message : String(err)
    if (USER_CHAIN_CODES.has(code)) return refused(hubId, code, `${forkDetail} (a restore could not be proved: ${why})`)
    // The served chain is not a prefix of a chain this device verified: the fork stands.
    return forked(hubId, `${forkDetail} (not a restore: ${why})`)
  }
}

/** How many rounds of re-submitting the held links are made before giving up. */
const RESUBMIT_ATTEMPTS = 3

/**
 * Thrown when the server accepted the re-submitted links round after round but
 * still serves a chain that is behind: it is not keeping them. Nothing more is
 * posted; the server's operator has to look at it.
 */
export class HubChainResubmitStalledError extends Error {
  constructor(readonly hubId: string, readonly behind: HubChainBehind) {
    super(
      `The server for hub ${hubId} accepted this device's re-submitted authority-chain links ${RESUBMIT_ATTEMPTS} times `
      + `but still serves a chain ending at seq ${behind.servedHead.seq}, behind this device's seq ${behind.verified.head.seq}. `
      + 'It is not keeping the links it accepts: ask the server operator to check the server and its database.',
    )
    this.name = 'HubChainResubmitStalledError'
  }
}

/**
 * Re-submit the links a server restored from a backup lost (§5.7 "Server
 * behind", #3717): the crate's `behind.resubmit`, in order, each extending
 * the server's head. They are links this device verified — signed by whoever
 * signed them — and the server stores each only if it extends its head and
 * verifies (the same append every link takes), so nothing here can overwrite
 * a link the server holds. Another device re-submitting first moves the head:
 * that is progress, and the chain is re-read. Resolves with the verdict after:
 * `verified` once the server holds this device's chain again, or `fork` if the
 * server took a DIFFERENT link meanwhile. A hub that is not behind is
 * re-verified and left as it is.
 */
export function resubmitHeldLinks(hubId: string): Promise<HubChainStatus> {
  return serialisedForHub(hubId, async () => {
    // Bounded whether the appends fail or succeed: a server answering 201
    // without keeping the links must not hold this hub's queue in a loop.
    for (let attempt = 1; attempt <= RESUBMIT_ATTEMPTS; attempt++) {
      const status = await loadHubChainNow(hubId)
      if (status.kind !== 'behind') {
        return status
      }
      // This user's own lost user-chain links go in first: the hub links
      // re-submitted next may pin them (#3729).
      await resubmitLostOwnLinks()
      const heldUsers = (await getHubChainHeld(hubId))?.userChains ?? []
      // Every replay names the head this device holds, so a restore hold
      // neither lapses nor lifts until the server has all of it (#3729 rule 7).
      const heldSeq = status.behind.resubmit.at(-1)?.seq
      try {
        for (const link of status.behind.resubmit) {
          // Then, link by link, the signer's lost user-chain links up to the
          // head this link pins — another member's too, whose own device may
          // be gone (#3729) — so no hub link waits on a user chain for good.
          const signer = link.signerUser.toLowerCase()
          const held = heldUsers.find(c => c[0]?.signerPubkey.toLowerCase() === signer)
          if (held) await replayLostUserLinks(link.signerUser, held, link.signerUserHead.seq)
          await appendHubChainLink(hubId, link, undefined, { heldSeq: heldSeq ?? link.seq })
        }
      } catch (err) {
        if (isHeadMoved(err) && attempt < RESUBMIT_ATTEMPTS) continue
        throw err
      }
    }
    const after = await loadHubChainNow(hubId)
    if (after.kind !== 'behind') return after
    const stalled = new HubChainResubmitStalledError(hubId, after.behind)
    console.error(`[hub-chain] ${stalled.message}`)
    throw stalled
  })
}

/**
 * Every user chain this device verified `hubId` with that the server serves
 * a strict prefix of, replayed in full (#3729): a lost link past every pinned
 * head — a device removal above all — goes back too, or the server and every
 * device that never held it would treat a removed device as active again.
 * Run on every verification, so it never waits on the banner's re-submit,
 * which is gone once the hub links are back. A refused or failed replay is
 * logged and tried again on the next verification; it never turns a verified
 * chain — which this device checked against the held user chain — into a
 * refused one.
 */
async function replayTruncatedUserChains(hubId: string, served: CrateSigchainLink[][], known: CrateSigchainLink[][]): Promise<void> {
  const servedLength = new Map(served.filter(c => c.length > 0).map(c => [c[0].signerPubkey.toLowerCase(), c.length]))
  for (const chain of known) {
    if (chain.length === 0) continue
    const user = chain[0].signerPubkey.toLowerCase()
    const have = servedLength.get(user)
    if (have === undefined || have >= chain.length) continue
    await replayLostUserLinks(chain[0].signerPubkey, chain, chain.length).catch((err: unknown) => {
      console.error(`[hub-chain] hub ${hubId}: the lost links of user ${user}'s chain could not be put back`, err)
    })
  }
}

/**
 * Record a refused chain, and log the crate's code and detail so a refusal is
 * diagnosable from the log rather than guessed at. The detail is the crate's
 * rejection message — link positions, public keys and hashes, never a secret.
 */
function refused(hubId: string, code: string, detail: string): HubChainStatus {
  console.error(`[hub-chain] hub ${hubId}: the chain was refused (${code}): ${detail}`)
  return record(hubId, { kind: 'refused', code, detail })
}

/** Thrown when sealing in a hub whose chain is forked or refused. */
export class HubSealingStoppedError extends Error {
  constructor(readonly hubId: string, readonly status: HubChainStatus) {
    const why = status.kind === 'fork' ? 'is forked'
      : status.kind === 'refused' ? 'was refused'
      : status.kind === 'behind' ? 'is behind this device (the server lost links it holds)'
      : 'is missing'
    super(`Sealing is stopped in hub ${hubId}: its authority chain ${why}`)
    this.name = 'HubSealingStoppedError'
  }
}

/**
 * Whether `err` refused a seal because the hub's server is behind this device
 * — restored from a backup, missing links this device verified (#3729). A
 * reply a carrier transmits falls back to the server's seal then, as it does
 * for `rotation_pending` ({@link sealReply} in thread-keys).
 */
export function isServerBehindRefusal(err: unknown): boolean {
  return err instanceof HubSealingStoppedError && err.status.kind === 'behind'
}

/**
 * Thrown when sealing in a hub whose chain could not be CHECKED — a fetch or
 * an IPC call failed. Not a verdict on the chain, and not a pass: sealing
 * waits until a verification succeeds.
 */
export class HubChainUncheckedError extends Error {
  constructor(readonly hubId: string, readonly cause: unknown) {
    super(`Sealing is paused in hub ${hubId}: its authority chain could not be checked (${cause instanceof Error ? cause.message : String(cause)})`)
    this.name = 'HubChainUncheckedError'
  }
}

const VERIFIED_TTL_MS = 5 * 60 * 1000

/**
 * Refuse to seal in a hub unless this device has VERIFIED its chain (fail
 * closed). With no verdict yet — or only "no chain", which a server could
 * claim for any hub — the chain is loaded and verified first. A fork or a
 * refused chain throws {@link HubSealingStoppedError}; so does a hub with no
 * chain (every client-founded hub has a genesis). A chain that could not be
 * checked throws {@link HubChainUncheckedError}, because "could not check" is
 * not "checked".
 */
export async function assertHubSealable(hubId: string): Promise<void> {
  let status = statuses.get(hubId)
  // A verification is good for VERIFIED_TTL_MS: after that, sealing re-checks
  // the chain (a fork served since is caught), and a failed re-check refuses.
  // A hub that was behind is re-checked too: another member's device may
  // have re-submitted the lost links since, and then this one seals again.
  if (!status || status.kind === 'none' || status.kind === 'behind' || (status.kind === 'verified' && Date.now() - status.at >= VERIFIED_TTL_MS)) {
    try {
      status = await loadHubChain(hubId)
    } catch (err) {
      throw new HubChainUncheckedError(hubId, err)
    }
  }
  if (status.kind !== 'verified') throw new HubSealingStoppedError(hubId, status)
}

/**
 * What the chain itself grants `user` in a verified hub: their defined bundles'
 * permissions, or every permission for the founder during the bootstrap.
 * `undefined` when the hub has no verified chain or the chain does not list
 * the user — the caller must not substitute the server's answer as chain truth.
 */
export function chainPermissionsFor(state: HubChainState, user: string): { all: true } | { all: false; permissions: string[] } | undefined {
  if (state.bootstrap === 1 && state.founder === user) return { all: true }
  const member = state.members.find(m => m.user === user)
  return member ? { all: false, permissions: member.permissions } : undefined
}

// --- Founding a hub (new-hub genesis, §5.6) ---

/**
 * This device's own user-chain head, verified in the crate: the
 * `signerUserHead` its hub links reference. The hub verifier requires exactly
 * this — the signing device active in the user's chain at that head — so that
 * is what is checked here. A user with no chain yet initialises it first.
 */
async function ownHead(userPubkey: string): Promise<ChainHead> {
  const device = await getDevicePubkeys()
  if (!device) throw new Error('device key locked')
  // The served chain must extend the head this device last verified (no
  // rollback to a head where a since-removed device was still active). A
  // server restored from a backup — behind it, a strict prefix — is given
  // the lost links back first (#3729), so this device signs on its real head.
  const links = await servedOwnChain(userPubkey)
  if (links.length === 0) {
    const created = await initializeUserIdentity(userPubkey)
    return { seq: created.headSeq, hash: created.headHash }
  }
  const chain = links.map(toCryptoSigchainLink)
  const verified = await hubChainCall('verifySigchain', { links: chain })
  if (verified.userPubkey !== userPubkey || !verified.activeDevicePubkeys.includes(device.signingPubkeyHex)) {
    throw new Error('This device is not active in its user chain, so it cannot sign for this user in a hub')
  }
  await recordVerifiedHead(verified, chain)
  return { seq: verified.headSeq, hash: verified.headHash }
}

/**
 * The founding links of a new hub, signed by this device (#2963): the genesis
 * naming the founder alone with the founder bundles the server's catalog
 * designates, and — appended once the hub exists — one `policy {kind: bundle}`
 * per bundle committing its concrete permissions (D12, ids in clear). The
 * crate builds every link from its intent (#3133).
 */
export async function signGenesis(hubId: string, founder: string): Promise<{ genesis: HubChainLink; policies: (prev: ChainHead) => Promise<SignedIntent[]> }> {
  const { bundles, catalogVersion } = await getHubFounding()
  if (bundles.length === 0) throw new Error('The server names no founder role for a new hub')
  // The crate pins the newest catalogue it knows in the genesis it builds; the
  // bundles must be expanded at that same version (#3648).
  if (catalogVersion !== CATALOG_VERSION) {
    throw new Error(`The server founds hubs under catalogue ${catalogVersion}; this client ships catalogue ${CATALOG_VERSION}`)
  }
  // This device signs these permission sets: a default role's must be its own.
  for (const b of bundles) assertShippedBundle(b.bundle, b.permissions, catalogVersion)
  const head = await ownHead(founder)
  const { link: genesis } = await hubChainSign({
    hub: hubId,
    prev: null,
    signerUser: founder,
    signerUserHead: head,
    intent: { type: 'genesis', bundles: bundles.map(b => b.bundle) },
  })
  const policies = async (prev: ChainHead) => {
    const out: SignedIntent[] = []
    let last = prev
    for (const b of bundles) {
      const signed = await hubChainSign({
        hub: hubId,
        prev: last,
        signerUser: founder,
        signerUserHead: head,
        intent: { type: 'bundlePolicy', bundle: b.bundle, permissions: b.permissions },
      })
      out.push(signed)
      last = signed.head
    }
    return out
  }
  return { genesis, policies }
}

/** A committed founding: its reader groups are still being created, in {@link FoundingCommitted.groups}. */
export interface FoundingCommitted {
  /**
   * Settles when the founding's group step has ended — every purpose group
   * created, or the step stopped and left to `maintain-groups`. Never rejects:
   * the hub exists either way. Its progress is
   * `groupKeysPendingWork(hub).foundingGroups`.
   */
  groups: Promise<void>
}

/**
 * Commit the founding bundle policies after the hub exists and take this
 * device's own genesis as the hub's first trusted anchor; then START creating
 * the hub's purpose groups ({@link createFoundingGroups}) and answer without
 * waiting for them (#4000): they are a dozen keyring links, one round trip
 * each, and nothing about the hub existing depends on them. Both founding
 * paths end here: a hub created from the hubs page (`foundHub`) and the first
 * hub, founded by the setup wizard.
 */
export async function completeFounding(hubId: string, genesis: HubChainLink, policies: (prev: ChainHead) => Promise<SignedIntent[]>): Promise<FoundingCommitted> {
  await serialisedForHub(hubId, async () => {
    const genesisHead = { seq: genesis.seq, hash: genesis.entryHash }
    // This device's own genesis is the first link it holds.
    await rememberVerified(hubId, [genesis], genesisHead, [])
    let prev = genesisHead
    for (const { link, head } of await policies(genesisHead)) {
      await appendHubChainLink(hubId, link)
      // The anchor is this device's own signed link, never the server's echo.
      await rememberAppended(hubId, link, prev, head)
      prev = head
    }
  })
  return { groups: createFoundingGroups(hubId, genesis.signerUser) }
}

/**
 * The last step of founding: the founder's device creates each purpose group
 * (#2961), so it holds every group's first epoch moments after the hub exists.
 * Before this the founder's own banner said "waiting for an admin to finish
 * setup" about a hub they had just created, and the server refused every
 * inbound message to it, until a later job run made the groups. Takes the
 * hub's queue, after the founding's policies.
 *
 * The hub exists by now, so a failure here does not undo or fail the founding.
 * The founder's admin job runner (`maintain-groups`) creates what is still
 * missing on its next run. Until then the banner says the setup is unfinished,
 * which is true. While it runs, how far it has got is recorded for the hubs
 * page ({@link noteFoundingGroups}).
 */
function createFoundingGroups(hubId: string, founder: string): Promise<void> {
  return serialisedForHub(hubId, async () => {
    try {
      await appendKeyringLinksNow(hubId, founder, ({ state }, head) => {
        if (!managesRoles(state, founder)) return Promise.resolve(null)
        noteFoundingGroups(hubId, state)
        return nextPurposeGroupLink(hubId, state, head)
      })
    } catch (err) {
      console.error(`[hub-chain] hub ${hubId}: founding could not create the reader groups; the admin jobs will retry`, err)
    } finally {
      noteFoundingGroups(hubId, null)
    }
  })
}

/**
 * How many times appendIntents writes before it gives up on converging: a
 * write that lost the head race (§5.1), or one that landed but left the
 * decide callback still wanting links, is rebuilt from a fresh verification.
 */
const APPEND_ATTEMPTS = 3

/** The most grants one append may carry (`appendHubChainLinkBodySchema`). */
const APPEND_GRANTS_MAX = 500

/** The most links one {@link appendKeyringLinks} run may append. */
const KEYRING_LINKS_PER_RUN = 32

/**
 * The most races one keyring link may lose to OTHER devices' links before its
 * run gives up: as many links as a run may itself append. Each such race means
 * the chain grew past the head this device verified; a chain still growing by
 * that much around one waiting link is not converging.
 */
const KEYRING_RACES_PER_LINK = KEYRING_LINKS_PER_RUN

/** The head a `chain_head_moved` refusal names: the server's, when this append was made. */
function movedTo(err: unknown): ChainHead | null {
  if (!(err instanceof ApiError)) return null
  try {
    const parsed = hubChainHeadMovedResponseSchema.safeParse(JSON.parse(err.body))
    return parsed.success ? parsed.data.head : null
  } catch {
    return null
  }
}

/** Whether `err` is the append losing the compare-and-set (`chain_head_moved`, §5.1). */
function isHeadMoved(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && getApiErrorCode(err) === HEAD_MOVED_CODE
}

const HEAD_MOVED_CODE: HubChainConflictResponse['code'] = 'chain_head_moved'

/** Thrown when this device's verified chain does not let it sign the intended link. */
export class HubChainWriteRefusedError extends Error {
  constructor(readonly hubId: string, readonly status: HubChainStatus) {
    super(`This device cannot write to hub ${hubId}'s authority chain: it is not verified (${status.kind})`)
    this.name = 'HubChainWriteRefusedError'
  }
}

/**
 * Thrown when appendIntents stopped while the verified chain still did not hold
 * what the write was for: the head kept moving under it, or a link it landed
 * is wanted again (undone by another device since). The write did NOT
 * complete; whatever links did land are on the chain, and the next attempt
 * (a re-run of the same write, or the admin job that owns it) decides from
 * them and finishes.
 */
export class HubChainWriteIncompleteError extends Error {
  constructor(readonly hubId: string, readonly remaining: readonly LinkIntent[], options?: { cause?: unknown }) {
    super(`The write to hub ${hubId}'s authority chain did not complete: ${remaining.length} link(s) still to sign (${remaining.map(i => i.type).join(', ')})`, options)
    this.name = 'HubChainWriteIncompleteError'
  }
}

/**
 * Sign and append the links `intents(state)` names, as this user, on the head
 * this device has just verified (§5.1): verify, let the caller decide against
 * the verified state, sign each through the crate, append. Every role write —
 * adding a member, changing or revoking a role, signing a pending member,
 * adopting a catalogue — goes through here; the server has no unsigned role
 * write (#3133).
 *
 * A write of several links is not atomic: each link is its own append, and the
 * run can stop between two of them (a lost head race, a dropped connection, a
 * closed app). So success is never inferred from having written: after every
 * write the chain is verified again and `intents` asked again, and the write
 * has succeeded only when, against the verified head, there is nothing left to
 * sign. A lost race (409 `chain_head_moved`) is the same step — re-read,
 * re-verify, re-decide, re-sign. If it still wants links after
 * {@link APPEND_ATTEMPTS} writes it throws {@link HubChainWriteIncompleteError};
 * it never returns as though a half-written step were done (#3648).
 *
 * A link this run already landed is never signed again: wanted once more, it
 * was undone since — another admin revoked the grant this run just made — and
 * re-signing would silently overrule them. That conflict is the same
 * {@link HubChainWriteIncompleteError}, for a person to look at.
 *
 * `intents` must therefore decide from the verified STATE what is still
 * missing — never from what this run already wrote — so that a re-run after
 * an interruption, here or in a later session, picks up where the last one
 * stopped.
 */
export function appendIntents(
  hubId: string,
  signer: string,
  intents: (verified: HubChainVerified) => LinkIntent[] | Promise<LinkIntent[]>,
): Promise<HubChainVerified> {
  return serialisedForHub(hubId, () => appendIntentsNow(hubId, signer, intents))
}

/** {@link appendIntents}, for a caller already holding the hub's queue. */
async function appendIntentsNow(
  hubId: string,
  signer: string,
  intents: (verified: HubChainVerified) => LinkIntent[] | Promise<LinkIntent[]>,
): Promise<HubChainVerified> {
  {
    let lastRace: unknown
    const landed = new Set<string>()
    for (let writes = 0; ; writes++) {
      const status = await loadHubChainNow(hubId)
      if (status.kind !== 'verified') throw new HubChainWriteRefusedError(hubId, status)
      const wanted = await intents(status.verified)
      if (wanted.length === 0) return status.verified
      if (writes === APPEND_ATTEMPTS || wanted.some(i => landed.has(JSON.stringify(i)))) throw new HubChainWriteIncompleteError(hubId, wanted, { cause: lastRace })
      const head = await ownHead(signer)
      let prev = status.verified.head
      try {
        for (const intent of wanted) {
          const signed = await hubChainSign({ hub: hubId, prev, signerUser: signer, signerUserHead: head, intent })
          await appendHubChainLink(hubId, signed.link)
          landed.add(JSON.stringify(intent))
          await rememberAppended(hubId, signed.link, prev, signed.head)
          prev = signed.head
        }
      } catch (err) {
        // Only a lost head race is worth rebuilding. Every other 409 — the
        // server's `chain_last_admin` refusal (hubChainConflictResponseSchema)
        // — answers the intent itself, so re-signing it cannot succeed.
        if (!isHeadMoved(err)) throw err
        lastRace = err
      }
    }
  }
}

/**
 * Append rotations the KEYRING builds and signs, one at a time, on the head
 * this device has just verified. A `group_epoch` link carries a fresh public
 * key whose secret the crate keeps (`v2Call('rotateGroup')`), so it cannot be
 * a sign-intent: the crate's keyring builds the whole body itself, and no host
 * assembles a signed field. `next(verified, signerUserHead)` names the next
 * rotation against the state just verified — which the keyring loaded in the
 * same verification (`syncKeyring`), so it builds on that head — or `null`
 * when nothing is left to do. Each link is appended WITH its epoch's grants,
 * which the server stores in the same transaction (#3247): once the append
 * answers, or even if its answer is lost, the epoch is not this process's to
 * lose. A lost head race (409) re-verifies and re-decides, as
 * {@link appendIntents} does.
 *
 * The hub's queue is held for ONE link at a time — its verification, its
 * decision and its append — and taken again for the next. Every link is
 * decided on a fresh verification anyway, so nothing is gained by holding it
 * across links, and a run can be long: a dozen reader groups to create, each
 * possibly losing head races to other admin clients creating the same ones.
 * Held across the whole run, it left every action on the hub queued behind
 * it — an invite waited out a run's dozen groups and never reached the server
 * (#4010). Released per link, an action waits at most for the link in flight.
 * A caller that needs nothing else to append between its links holds the
 * queue itself and uses {@link appendKeyringLinksNow}: a removal's re-key, and
 * a new hub's founding groups ({@link createFoundingGroups}).
 */
export async function appendKeyringLinks(
  hubId: string,
  signer: string,
  next: (verified: HubChainVerified, signerUserHead: ChainHead) => Promise<V2Rotation | null>,
): Promise<HubChainVerified> {
  const run = newKeyringRun()
  for (;;) {
    const step = await serialisedForHub(hubId, () => appendKeyringLink(hubId, signer, next, run))
    if (step.done) return step.verified
  }
}

/** {@link appendKeyringLinks} in ONE hold of the hub's queue, for a caller already holding it. */
async function appendKeyringLinksNow(
  hubId: string,
  signer: string,
  next: (verified: HubChainVerified, signerUserHead: ChainHead) => Promise<V2Rotation | null>,
): Promise<HubChainVerified> {
  const run = newKeyringRun()
  for (;;) {
    const step = await appendKeyringLink(hubId, signer, next, run)
    if (step.done) return step.verified
  }
}

/**
 * What one keyring run has spent: the links it appended, and two budgets per
 * link, both reset when one lands. A race lost to another device's link — the
 * refusal names a head past the one this device verified — is that device's
 * progress, and the next round builds on it: another admin client creating the
 * same groups, the members creating their own. A race lost with no such link —
 * this device built on a head the chain had already passed — is a fault here,
 * and gets three tries.
 */
interface KeyringRun {
  appended: number
  lost: number
  raced: number
}

function newKeyringRun(): KeyringRun {
  return { appended: 0, lost: 0, raced: 0 }
}

/**
 * One round of a keyring run, inside one hold of the hub's queue: verify,
 * decide the next rotation, append it. `done` once nothing is left to do;
 * otherwise the caller runs the next round (after an append, or a race the
 * run's budgets still allow). Throws when the budgets are spent or the append
 * is refused.
 */
async function appendKeyringLink(
  hubId: string,
  signer: string,
  next: (verified: HubChainVerified, signerUserHead: ChainHead) => Promise<V2Rotation | null>,
  run: KeyringRun,
): Promise<{ done: true; verified: HubChainVerified } | { done: false }> {
  // The signer's own head is read BEFORE the hub chain is loaded: the keyring
  // checks the head a rotation names against the user chains that load hands
  // it, and a user chain only grows, so loading second always holds it. Read
  // second, a link this device's own chain gained in between — its identity
  // setup finishing in the background (#4083) — is named in the rotation but
  // missing from the keyring's copy (`chain_user_head`).
  const signerHead = await ownHead(signer)
  const status = await loadHubChainNow(hubId)
  if (status.kind !== 'verified') throw new HubChainWriteRefusedError(hubId, status)
  const builtOn = status.verified.head
  const rotation = await next(status.verified, signerHead)
  if (!rotation) return { done: true, verified: status.verified }
  // A decision that never converges must not grow the chain without bound.
  if (run.appended >= KEYRING_LINKS_PER_RUN) throw new Error(`hub ${hubId}: more than ${KEYRING_LINKS_PER_RUN} keyring links in one run`)
  try {
    // The crate orders this user's own grants and the escrow's first: a
    // rotation larger than one request keeps those with its link, and the
    // pending-grant job uploads the rest from the secret this device holds.
    await appendHubChainLink(hubId, rotation.link, rotation.grants.slice(0, APPEND_GRANTS_MAX))
    run.appended++
    run.lost = 0
    run.raced = 0
  } catch (err) {
    if (isHeadMoved(err)) {
      const head = movedTo(err)
      const overtaken = head !== null && head.seq > builtOn.seq
      if (overtaken ? ++run.raced < KEYRING_RACES_PER_LINK : ++run.lost < APPEND_ATTEMPTS) return { done: false }
    }
    // The keyring holds the secret of the link that never landed until it
    // next loads the chain, which drops every epoch the chain does not
    // sign. Load it now: left in, that secret is a group the chain does
    // not declare, and the grant job after this one is refused for it
    // (`unknown_group`) until a later verification.
    await loadHubChainNow(hubId).catch((reloadErr: unknown) => {
      console.warn(`[hub-chain] hub ${hubId}: could not re-verify after a refused append`, reloadErr)
    })
    throw err
  }
  // The next verification advances the anchor to this link and reloads
  // the keyring, which keeps the new epoch's secret now the chain signs it.
  return { done: false }
}

/**
 * Found a hub: this device signs its genesis, then its bundle policies (§5.6),
 * and answers once those are committed, with its purpose groups still being
 * created ({@link completeFounding}).
 */
export async function foundHub(
  founder: string,
  data: { name: string; slug?: string; description?: string; phoneNumber?: string; timezone?: string },
): Promise<HubWriteResponse & FoundingCommitted> {
  const id = crypto.randomUUID()
  const { genesis, policies } = await signGenesis(id, founder)
  const created = await createHub({ ...data, id, genesis })
  const { groups } = await completeFounding(id, genesis, policies)
  return { ...created, groups }
}

// --- Role writes (#3133): every one is a signed link, built in the crate ---

/** The permission that authorises role links (packages/protocol/hub-chain-permissions.json). */
export const ROLE_MANAGEMENT_PERMISSION = vocabulary.roleManagement

/** Whether `user` may sign role links in the verified `state`. */
export function managesRoles(state: HubChainState, user: string): boolean {
  const p = chainPermissionsFor(state, user)
  return p !== undefined && (p.all || p.permissions.includes(ROLE_MANAGEMENT_PERMISSION))
}

/**
 * A default role's bundle must declare exactly the permissions this client
 * ships for it, under the catalogue version the bundle is signed at (#3648).
 */
function assertShippedBundle(bundle: string, permissions: readonly string[], catalogVersion: number): void {
  const shipped = DEFAULT_ROLES.find(r => r.id === bundle)
  if (!shipped) return
  const expected = expandPermissions(shipped.permissions, catalogVersion)
  const declared = [...permissions].sort()
  if (declared.length !== expected.length || declared.some((p, i) => p !== expected[i])) {
    throw new Error(`The server's permissions for ${bundle} are not the role's own`)
  }
}

/**
 * The bundles the founder's genesis names that the chain has not defined yet:
 * non-empty only while founding is unfinished (§5.6). Founding writes the
 * genesis, then one bundle policy per founder bundle, as separate appends; a
 * run that stops in between leaves those bundles undefined. The first bundle
 * policy of ANY bundle ends bootstrap, and after that the founder holds only
 * what their defined bundles grant — so the work is tracked from the founder's
 * own bundles, NOT from bootstrap: a founding stopped after its first policy
 * is out of bootstrap and still unfinished.
 *
 * Read from the chain alone. A role link naming a bundle with no policy is
 * refused (`chain_unknown_bundle`), so a bundle the founder holds that has no
 * policy can only be one the genesis named.
 */
export function unfinishedFoundingBundles(state: HubChainState): string[] {
  const defined = new Set(state.bundles.map(b => b.bundle))
  const founder = state.members.find(m => m.user === state.founder)
  return (founder?.bundles ?? []).filter(b => !defined.has(b))
}

/** What `signer` owes the chain of its own founding: {@link unfinishedFoundingBundles} when they are the founder, else nothing. */
function foundingBundlesOwedBy(state: HubChainState, signer: string): string[] {
  return state.founder === signer ? unfinishedFoundingBundles(state) : []
}

/** Whether this client ships `bundle` as a default role, and so can compute its permission set itself. */
function isShippedRole(bundle: string): boolean {
  return DEFAULT_ROLES.some(r => r.id === bundle)
}

/**
 * Whether `state` is an unfinished founding this device may finish with nobody
 * looking: every bundle still to define is a shipped default role, whose set is
 * this client's own. A custom founder role's set is named by the server, and
 * the bootstrap founder holds everything, so nothing bounds it: it waits for
 * the founder to look ({@link reviewUnfinishedFounding}).
 */
export function foundingIsShippedWork(state: HubChainState): boolean {
  const unfinished = unfinishedFoundingBundles(state)
  return unfinished.length > 0 && unfinished.every(isShippedRole)
}

/** An interrupted founding names a custom founder role: the founder must review its permissions first. */
export class HubFoundingNeedsReviewError extends Error {
  constructor(readonly hubId: string) {
    super(`Hub ${hubId}'s founding is unfinished, and its founder role is a custom one: review its permissions first`)
    this.name = 'HubFoundingNeedsReviewError'
  }
}

/** The founder bundles still to define are no longer the ones the founder confirmed. */
export class HubFoundingChangedError extends Error {
  constructor(readonly hubId: string) {
    super(`Hub ${hubId}'s founder role changed since you looked: review it again`)
    this.name = 'HubFoundingChangedError'
  }
}

/** An unfinished founding this device's user cannot finish: they are not the founder, or no longer manage roles. */
export class HubFoundingBlockedError extends Error {
  constructor(readonly hubId: string) {
    super(`Hub ${hubId}'s founding is unfinished, and this device's user cannot finish it: only a founder who still manages roles can`)
    this.name = 'HubFoundingBlockedError'
  }
}

/**
 * Refuse, by name, to sign the founder's outstanding bundles as a user the
 * chain does not let sign them: the founder's own authority is whatever their
 * DEFINED bundles grant once bootstrap has ended.
 */
function assertMayFinishFounding(state: HubChainState, signer: string): void {
  if (foundingBundlesOwedBy(state, signer).length > 0 && !managesRoles(state, signer)) throw new HubFoundingBlockedError(state.hub)
}

/**
 * The `policy {kind: bundle}` intents that define whichever of `bundleIds` the
 * chain has not defined yet, as part of some other write.
 *
 * In a hub whose founding was interrupted ({@link unfinishedFoundingBundles}),
 * the founder's own bundles are defined FIRST, so the policy that ends
 * bootstrap never strips the founder of the authority it was founded with —
 * when they are shipped roles. A custom one is
 * {@link HubFoundingNeedsReviewError}: no other write defines it on the side.
 */
async function missingBundlePolicies(hubId: string, signer: string, state: HubChainState, bundleIds: readonly string[]): Promise<LinkIntent[]> {
  const owed = foundingBundlesOwedBy(state, signer)
  if (!owed.every(isShippedRole)) throw new HubFoundingNeedsReviewError(hubId)
  assertMayFinishFounding(state, signer)
  return bundlePoliciesFor(hubId, signer, state, [...owed, ...bundleIds])
}

/**
 * The bundle policies defining whichever of `bundleIds` is undefined, the
 * founder's own outstanding bundles first and — when one of them confers role
 * management — it first of those, because the first policy signed ends
 * bootstrap. The server names a bundle's permission set, but this device signs
 * it, so it is checked here first: a default role's set is computed from the
 * definition this client ships (the server's must match it), and no bundle may
 * declare a permission the signer does not hold in the verified chain — a
 * server cannot borrow an admin's signature to escalate.
 *
 * The founder's outstanding bundles are the exception to the last rule, and
 * only theirs: the genesis granted them to the founder, so defining them
 * escalates nothing, and out of bootstrap the founder's defined bundles may
 * cover none of their permissions (two roles with disjoint sets). What they
 * declare is bounded otherwise: a shipped role's set is this client's own, a
 * custom role's is the one the founder reviewed ({@link confirmFounding}).
 * Any other bundle in the same write is held to what the founder will hold
 * once those are defined.
 */
async function bundlePoliciesFor(hubId: string, signer: string, state: HubChainState, bundleIds: readonly string[]): Promise<BundlePolicyIntent[]> {
  const defined = new Set(state.bundles.map(b => b.bundle))
  const missing = [...new Set(bundleIds)].filter(b => !defined.has(b))
  if (missing.length === 0) return []
  const { bundles, catalogVersion } = await getHubBundles(hubId)
  // A bundle is signed under the catalogue version this device VERIFIED the
  // chain at, never the version the server says it is at (#3648).
  if (catalogVersion !== catalogVersionOf(state)) {
    throw new Error(`The server expanded this hub's bundles at catalogue ${catalogVersion}; its verified chain is at ${catalogVersionOf(state)}`)
  }
  const owed = new Set(foundingBundlesOwedBy(state, signer))
  const policies = missing.map((bundle): BundlePolicyIntent => {
    const def = bundles.find(b => b.bundle === bundle)
    if (!def) throw new Error(`Bundle ${bundle} cannot be granted in this hub`)
    assertShippedBundle(bundle, def.permissions, catalogVersion)
    return { type: 'bundlePolicy', bundle, permissions: def.permissions }
  })
  const own = chainPermissionsFor(state, signer)
  const holds = new Set([...(own && !own.all ? own.permissions : []), ...policies.filter(p => owed.has(p.bundle)).flatMap(p => p.permissions)])
  for (const p of policies) {
    if (owed.has(p.bundle)) continue
    const beyond = own === undefined ? p.permissions : own.all ? [] : p.permissions.filter(perm => !holds.has(perm))
    if (beyond.length > 0) throw new Error(`Bundle ${p.bundle} would grant permissions this device does not hold: ${beyond.join(', ')}`)
  }
  // While bootstrap lasts the founder holds everything, and the first policy
  // signed ends it: if the founder's bundles together confer no role
  // management, defining them would leave the hub with a founder who can no
  // longer manage it.
  if (state.bootstrap === 1 && owed.size > 0 && !policies.some(p => owed.has(p.bundle) && p.permissions.includes(ROLE_MANAGEMENT_PERMISSION))) {
    throw new Error(`The permissions for the founder role of hub ${state.hub} would leave its founder unable to manage it`)
  }
  // The founder's own first, and among them role management first.
  const rank = (p: BundlePolicyIntent) => (owed.has(p.bundle) ? (p.permissions.includes(ROLE_MANAGEMENT_PERMISSION) ? 0 : 1) : 2)
  return policies.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map(({ p }) => p)
}

type BundlePolicyIntent = Extract<LinkIntent, { type: 'bundlePolicy' }>

/** What finishing an interrupted founding signs, exactly as the founder is shown it. */
export interface FoundingPlan {
  hubId: string
  bundles: { bundle: string; permissions: string[] }[]
}

/**
 * The founder bundles an interrupted founding still has to define, with the
 * permissions each would declare, for the FOUNDER to look at; `null` when there
 * are none, or `signer` is not the founder. Signed only on their
 * {@link confirmFounding}. Founding is unfinished until every bundle the
 * genesis named is defined, in bootstrap or after the first policy ended it
 * ({@link unfinishedFoundingBundles}). While bootstrap lasts it is refused when
 * the sets together lack role management, since defining them would leave the
 * hub with a founder who can no longer manage it; for the same reason the
 * bundle conferring it comes first. Out of bootstrap it is refused to a founder
 * who no longer manages roles ({@link HubFoundingBlockedError}).
 */
export async function reviewUnfinishedFounding(state: HubChainState, signer: string): Promise<FoundingPlan | null> {
  const owed = foundingBundlesOwedBy(state, signer)
  if (owed.length === 0) return null
  assertMayFinishFounding(state, signer)
  const policies = await bundlePoliciesFor(state.hub, signer, state, owed)
  return { hubId: state.hub, bundles: policies.map(p => ({ bundle: p.bundle, permissions: [...p.permissions].sort() })) }
}

/**
 * The founder's deliberate completion of an interrupted founding: sign exactly
 * the bundles they were shown (`seen`). Every head the links are signed on is
 * re-reviewed from the chain — what is still undefined, re-fetched from the
 * server and exactly matched against what they saw; a set that differs is
 * {@link HubFoundingChangedError} — and requires the founder's CURRENT role
 * management, which after the first policy is whatever their defined bundles
 * grant (not the reviewed union: the later bundles may share none of it).
 *
 * Resolves only once no bundle the genesis named is left undefined: the first
 * policy ends bootstrap, so a chain out of bootstrap may still lack the others,
 * and a confirmation by someone who cannot sign them is
 * {@link HubFoundingBlockedError}, never success.
 */
export async function confirmFounding(hubId: string, signer: string, seen: FoundingPlan): Promise<HubChainVerified> {
  const verified = await appendIntents(hubId, signer, async v => {
    const now = (await reviewUnfinishedFounding(v.state, signer))?.bundles ?? []
    const shown = (b: FoundingPlan['bundles'][number]) => sameIds(seen.bundles.find(s => s.bundle === b.bundle)?.permissions, b.permissions)
    if (seen.hubId !== hubId || !now.every(shown)) throw new HubFoundingChangedError(hubId)
    return now.map(b => ({ type: 'bundlePolicy', ...b }) satisfies LinkIntent)
  })
  return assertFoundingFinished(verified)
}

/** `verified` itself, once no founder bundle is left undefined; otherwise {@link HubFoundingBlockedError}. */
function assertFoundingFinished(verified: HubChainVerified): HubChainVerified {
  if (unfinishedFoundingBundles(verified.state).length > 0) throw new HubFoundingBlockedError(verified.state.hub)
  return verified
}

/** Whether two sorted id lists are the same list. */
function sameIds(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((p, i) => p === b[i])
}

/**
 * Finish an interrupted founding unattended: define the founder's genesis
 * bundles ({@link unfinishedFoundingBundles}) when all are shipped roles; a
 * custom one is {@link HubFoundingNeedsReviewError}, with nothing signed.
 */
export async function completeUnfinishedFounding(hubId: string, signer: string): Promise<HubChainVerified> {
  return assertFoundingFinished(await appendIntents(hubId, signer, v => missingBundlePolicies(hubId, signer, v.state, [])))
}

/**
 * Whether `state` has catalogue work left for an admin device shipping
 * {@link CATALOG_VERSION} (#3648): the chain is at an older version, or a
 * bundle is still signed under a version older than the one this client would
 * bring the chain to. The second is how an upgrade interrupted after its
 * `catalog` link shows: the chain has adopted the version, its bundles have
 * not been re-signed under it. Read from the verified chain alone, so any
 * admin device — not only the one that started — finishes it.
 */
export function catalogUpgradePending(state: HubChainState): boolean {
  return catalogVersionOf(state) < CATALOG_VERSION || state.bundles.some(b => catalogVersionOf(b) < CATALOG_VERSION)
}

/** Thrown when a hub's catalogue upgrade has work left that this signer may not sign. */
export class HubCatalogUpgradeBlockedError extends Error {
  constructor(readonly hubId: string) {
    super(`Hub ${hubId}'s catalogue upgrade is unfinished, and this device's user no longer manages its roles`)
    this.name = 'HubCatalogUpgradeBlockedError'
  }
}

/** The catalogue upgrade still to sign is no longer the one the admin confirmed. */
export class HubCatalogUpgradeChangedError extends Error {
  constructor(readonly hubId: string) {
    super(`Hub ${hubId}'s catalogue upgrade changed since you looked: review it again`)
    this.name = 'HubCatalogUpgradeChangedError'
  }
}

/** One bundle a catalogue upgrade re-signs, exactly as an admin is shown it. */
export interface CatalogBundleStep {
  bundle: string
  /** The bundle's whole set under the version being adopted, sorted. */
  permissions: string[]
  /** What re-signing adds to the set already signed, sorted. */
  added: string[]
  /** What re-signing takes out of the set already signed, sorted. */
  removed: string[]
  /**
   * Whether the change is catalogue growth and nothing else: nothing removed,
   * and only ids introduced after the version the bundle was signed under
   * added. False for a shipped role whose definition itself changed since: an
   * admin decides that, never an unattended run.
   */
  growth: boolean
  /**
   * Whether this client ships the role and computed `permissions` itself from
   * its own definition. A custom bundle's set is the server's: only an admin
   * who was shown it may sign it.
   */
  shipped: boolean
}

/**
 * What adopting the newest catalogue in a hub still needs (#3648), decided
 * from the verified chain, so the answer is the same whether the upgrade has
 * not started, stopped half-way, or lost a head race.
 */
export interface CatalogUpgradePlan {
  hubId: string
  /** The version adopted: the newest THIS client ships, never one the server names. */
  version: number
  /** Whether the chain still needs its `policy {kind: catalog}` link. */
  adopt: boolean
  bundles: CatalogBundleStep[]
  /**
   * Custom bundles still behind whose new set this client cannot compute
   * itself, not yet resolved into `bundles`: only {@link reviewCatalogUpgrade}
   * asks the server for them, for an admin to look at.
   */
  custom: string[]
  /**
   * Custom bundles the upgrade does NOT re-sign, shown to the admin as such:
   * what the server names for them is a role edit rather than growth, or it no
   * longer offers the role. Each keeps the set and the version it was signed
   * under.
   */
  left: string[]
}

/** The re-sign of `defined` (signed under `from`) to `permissions`: exactly what it changes. */
function resignStep(defined: { bundle: string; permissions: readonly string[] }, from: number, permissions: readonly string[], shipped: boolean): CatalogBundleStep {
  const next = [...new Set(permissions)].sort()
  const added = next.filter(p => !defined.permissions.includes(p))
  const removed = defined.permissions.filter(p => !next.includes(p)).sort()
  const growth = removed.length === 0 && added.every(p => permissionIntroducedIn(p) > from)
  return { bundle: defined.bundle, permissions: next, added, removed, growth, shipped }
}

/** A plan with nothing left to sign is no plan. */
function nonEmpty(plan: CatalogUpgradePlan): CatalogUpgradePlan | null {
  return plan.adopt || plan.bundles.length > 0 || plan.custom.length > 0 ? plan : null
}

/**
 * The catalogue upgrade as this client computes it ALONE (#3648): no server
 * answer goes into it. The version is {@link CATALOG_VERSION}; each shipped
 * default bundle still behind is re-signed to the set this client's own role
 * definition has at that version; each custom bundle still behind is only
 * NAMED in `custom`, because its new set would have to come from the server.
 * EVERY bundle still behind is in one of the two: a shipped role whose
 * definition changed beyond growth is a step with `growth: false`, never
 * dropped, so the upgrade cannot look finished without it. `null` when nothing
 * is left to sign.
 *
 * This is what an unattended run may draw on, and all it may draw on: it never
 * signs content a server chose (`admin-jobs.ts`, `adoptCatalog`).
 *
 * Work left that this signer may not sign (it lost role management mid-way)
 * is {@link HubCatalogUpgradeBlockedError}, never `null`: an empty answer is
 * how appendIntents learns the upgrade is complete.
 */
export function shippedCatalogPlan(state: HubChainState, signer: string): CatalogUpgradePlan | null {
  if (!catalogUpgradePending(state)) return null
  if (!managesRoles(state, signer)) throw new HubCatalogUpgradeBlockedError(state.hub)
  const bundles: CatalogBundleStep[] = []
  const custom: string[] = []
  for (const defined of state.bundles) {
    const from = catalogVersionOf(defined)
    if (from >= CATALOG_VERSION) continue
    const shipped = DEFAULT_ROLES.find(r => r.id === defined.bundle)
    if (!shipped) {
      custom.push(defined.bundle)
      continue
    }
    bundles.push(resignStep(defined, from, expandPermissions(shipped.permissions, CATALOG_VERSION), true))
  }
  return nonEmpty({ hubId: state.hub, version: CATALOG_VERSION, adopt: catalogVersionOf(state) < CATALOG_VERSION, bundles, custom, left: [] })
}

/**
 * The catalogue upgrade an ADMIN reviews (#3648): {@link shippedCatalogPlan},
 * with each custom bundle resolved from the server's expansion of the role at
 * the version being adopted — shown to the admin, signed only on their
 * {@link confirmCatalogUpgrade}. A custom bundle whose set there is not growth
 * is left as it is, and named in `left`. `null` when nothing is left to sign.
 */
export async function reviewCatalogUpgrade(state: HubChainState, signer: string): Promise<CatalogUpgradePlan | null> {
  const plan = shippedCatalogPlan(state, signer)
  if (!plan || plan.custom.length === 0) return plan
  const { bundles: served, catalogVersion } = await getHubBundles(state.hub, CATALOG_VERSION)
  if (catalogVersion !== CATALOG_VERSION) {
    throw new Error(`The server expanded this hub's bundles at catalogue ${catalogVersion}, not the ${CATALOG_VERSION} being adopted`)
  }
  const bundles = [...plan.bundles]
  const left: string[] = []
  for (const defined of state.bundles.filter(b => plan.custom.includes(b.bundle))) {
    const def = served.find(b => b.bundle === defined.bundle)
    const step = def && resignStep(defined, catalogVersionOf(defined), def.permissions, false)
    if (step?.growth) bundles.push(step)
    else left.push(defined.bundle)
  }
  return nonEmpty({ ...plan, bundles, custom: [], left })
}

/**
 * The links that carry out `plan`: the `catalog` link if the chain still needs
 * it, then one re-signed `policy {kind: bundle}` per step. Refuses a step that
 * would grant a permission the signer will not itself hold once its own
 * bundles are re-signed — as for any bundle this device signs, a server cannot
 * borrow an admin's signature to escalate.
 */
export function catalogPlanIntents(state: HubChainState, signer: string, plan: CatalogUpgradePlan): LinkIntent[] {
  if (plan.custom.length > 0) throw new Error(`Custom bundles ${plan.custom.join(', ')} have not been reviewed`)
  const own = chainPermissionsFor(state, signer)
  if (own === undefined) throw new HubCatalogUpgradeBlockedError(plan.hubId)
  const ownBundles = new Set(state.members.find(m => m.user === signer)?.bundles ?? [])
  const ownAfter = new Set(state.bundles
    .filter(b => ownBundles.has(b.bundle))
    .flatMap(b => plan.bundles.find(step => step.bundle === b.bundle)?.permissions ?? b.permissions))
  const resigned = plan.bundles.map(step => {
    // What re-signing grants is what it adds; the rest was signed already.
    const beyond = own.all ? [] : step.added.filter(p => !ownAfter.has(p))
    if (beyond.length > 0) throw new Error(`Re-signing bundle ${step.bundle} would grant permissions this device will not hold: ${beyond.join(', ')}`)
    return { type: 'bundlePolicy', bundle: step.bundle, permissions: step.permissions } satisfies LinkIntent
  })
  const upgrade: LinkIntent[] = plan.adopt ? [{ type: 'catalogUpgrade', version: plan.version }] : []
  return [...upgrade, ...resigned]
}

/**
 * An admin's deliberate adoption of the newest catalogue (#3648): sign exactly
 * the upgrade they were shown (`seen`, from {@link reviewCatalogUpgrade}) —
 * custom bundles, and bundles conferring role management or a reader purpose,
 * included. Re-reviewed against each verified head the links are signed on
 * (every lost race re-reads), and anything still to sign that the admin did
 * not see — a bundle they were not shown, a different set — is
 * {@link HubCatalogUpgradeChangedError}, never signed unseen. Resolves only
 * once nothing is left to sign; an interrupted confirmation leaves the rest
 * on the chain for the next review.
 */
export function confirmCatalogUpgrade(hubId: string, signer: string, seen: CatalogUpgradePlan): Promise<HubChainVerified> {
  return appendIntents(hubId, signer, async v => {
    const now = await reviewCatalogUpgrade(v.state, signer)
    if (!now) return []
    const sawStep = (step: CatalogBundleStep) => {
      const shown = seen.bundles.find(b => b.bundle === step.bundle)
      return shown !== undefined && sameIds(shown.permissions, step.permissions) && sameIds(shown.added, step.added) && sameIds(shown.removed, step.removed)
    }
    const sawLeft = now.left.every(b => seen.left.includes(b))
    if (seen.hubId !== hubId || now.version !== seen.version || (now.adopt && !seen.adopt) || !now.bundles.every(sawStep) || !sawLeft) {
      throw new HubCatalogUpgradeChangedError(hubId)
    }
    return catalogPlanIntents(v.state, signer, now)
  })
}

/** Define, by signed bundle policies, every one of `bundleIds` the hub's chain does not define yet. */
export function ensureBundlesDefined(hubId: string, signer: string, bundleIds: readonly string[]): Promise<HubChainVerified> {
  return appendIntents(hubId, signer, v => missingBundlePolicies(hubId, signer, v.state, bundleIds))
}

/** A member change whose role links have landed, and the re-key that follows them. */
export interface MemberBundlesChange {
  /** The chain as verified once the grant, revoke and policy links landed. */
  verified: HubChainVerified
  /**
   * The re-key the change makes due ({@link rotateAfterRemovalNow}, or
   * {@link rotateForFirstMember} after a grant alone), still running in the
   * same hold of the hub's queue: nothing else appends to the hub before it
   * ends. Never rejects: what stopped it is logged and shown to the admin
   * (a removal's in `groupKeysPendingWork(hub).rekeyFailures`, a grant's as
   * rotation pending; the keyring banner), and the groups stay rotation pending
   * for the admin job runner. Resolves at once, with `verified`, when nothing
   * was revoked or granted.
   */
  rekeyed: Promise<HubChainVerified>
}

/**
 * Make `user` hold exactly `bundleIds` in `hubId`: define any bundle the chain
 * lacks, grant what they lack, revoke what they hold beyond it — each a link
 * this device signs. An empty `bundleIds` removes them from the hub.
 *
 * A revoke re-keys in the same action ({@link rotateAfterRemovalNow}): removing
 * someone IS the authorisation to rotate what they could hold. A grant rotates
 * nothing — a new member is granted the existing epochs, history included
 * (#2961 Model 5) — except a group whose current epoch is memberless: the
 * grant that gives it its first member makes it rotation pending, and this
 * device, which signed that grant and so is online now, rotates it in the same
 * hold ({@link rotateForFirstMember}). No admin is waited for.
 *
 * Resolves when the role change has landed, which is the change the caller
 * asked for. The re-key goes on inside the same hold of the hub's queue, as
 * `rekeyed`. It is one `removal` epoch per group the user could read, each
 * built on a fresh verification of the chain. Until it lands, the crate refuses
 * to seal to any of those groups (`rotation_pending`), so nothing that exists
 * only in the app reaches the removed user however long it takes, and the UI
 * says the hub is re-keying (`isRekeyingRefusal`, lib/rekeying.ts). A reply a
 * carrier transmits in clear is the exception: the server seals it (#3247,
 * `sealReply`). A caller that needs the new epochs, not just the
 * removal, awaits `rekeyed`.
 *
 * The re-key belongs to the hub, not to the caller: a caller that goes away
 * (a closed dialog, a page left) does not stop it, and nothing it does can
 * stop it part-way through the hold. If the app stops part-way (a crash, a
 * quit, a lock), the removal stands on the chain, the crate goes on calling
 * the groups rotation pending from that chain alone, and the admin job runner
 * rotates them on its next run — on every admin client, from the next unlock.
 */
export function setMemberBundles(hubId: string, signer: string, user: string, bundleIds: readonly string[]): Promise<MemberBundlesChange> {
  return writeMemberBundles(hubId, signer, user, () => bundleIds)
}

/**
 * {@link setMemberBundles}, with what `user` is to hold decided by `change` from
 * what the verified chain says they hold as it is signed: one role added or taken
 * away leaves the others alone, whatever a screen last read (#4311). A change that
 * would leave them with none signs nothing and rejects with {@link LastRoleError}:
 * removing them is `setMemberBundles` with no bundles, once the admin has confirmed
 * it. iOS's `changeMemberBundles` does the same.
 */
export function changeMemberBundles(
  hubId: string,
  signer: string,
  user: string,
  change: (held: ReadonlySet<string>) => Iterable<string>,
): Promise<MemberBundlesChange> {
  return writeMemberBundles(hubId, signer, user, held => {
    const wanted = new Set(change(held))
    if (held.size > 0 && wanted.size === 0) throw new LastRoleError([...held])
    return wanted
  })
}

/** Taking this role away would remove the member from the hub, which nobody confirmed. */
export class LastRoleError extends Error {
  /** @param held what the verified chain says they hold. */
  constructor(readonly held: readonly string[]) {
    super('This is the only role the member holds: taking it away removes them from the hub')
    this.name = 'LastRoleError'
  }
}

function writeMemberBundles(
  hubId: string,
  signer: string,
  user: string,
  change: (held: ReadonlySet<string>) => Iterable<string>,
): Promise<MemberBundlesChange> {
  return new Promise<MemberBundlesChange>((resolve, reject) => {
    // The step never rejects: the role change's failure goes to the caller,
    // and the re-key reports its own (rotateAfterRemoval), so nothing floats.
    void serialisedForHub(hubId, async () => {
      let revoked = false
      let granted = false
      let verified: HubChainVerified
      try {
        verified = await appendIntentsNow(hubId, signer, async v => {
          const held = new Set(v.state.members.find(m => m.user === user)?.bundles ?? [])
          const wanted = new Set(change(held))
          const added = [...wanted].filter(b => !held.has(b)).sort()
          const grants = added.map(bundle => ({ type: 'roleGrant', user, bundle }) satisfies LinkIntent)
          const revokes = [...held].filter(b => !wanted.has(b)).sort().map(bundle => ({ type: 'roleRevoke', user, bundle }) satisfies LinkIntent)
          revoked = revoked || revokes.length > 0
          granted = granted || grants.length > 0
          return [
            ...(await missingBundlePolicies(hubId, signer, v.state, added)),
            ...grants,
            ...revokes,
          ]
        })
      } catch (err) {
        reject(err)
        return
      }
      const rekeyed = revoked
        ? rotateAfterRemoval(hubId, signer, user, verified)
        : granted ? rotateForFirstMember(hubId, signer, user, verified) : Promise.resolve(verified)
      resolve({ verified, rekeyed })
      // Hold the hub's queue until the re-key ends.
      await rekeyed
    })
  })
}

/**
 * Sign `member` into the hub: append the `role_grant`s `intents` decides
 * ({@link appendIntents}), then, in the same hold of the hub's queue, rotate
 * every group those grants gave its first member ({@link rotateForFirstMember}).
 * An admin's approval of a pending member signs through here, as `setMemberBundles` does for
 * a role change. Rejects only if the grants do not land; the rotation reports
 * its own failure and stays pending for `maintain-groups`.
 */
export function signMemberIn(
  hubId: string,
  signer: string,
  member: string,
  intents: (verified: HubChainVerified) => LinkIntent[] | Promise<LinkIntent[]>,
): Promise<HubChainVerified> {
  return serialisedForHub(hubId, async () => {
    let granted = false
    const verified = await appendIntentsNow(hubId, signer, async v => {
      const wanted = await intents(v)
      granted = granted || wanted.some(i => i.type === 'roleGrant' && i.user === member)
      return wanted
    })
    return granted ? rotateForFirstMember(hubId, signer, member, verified) : verified
  })
}

/**
 * {@link rotateAfterRemovalNow}, reported: shown as running while it runs, and
 * whatever stops it — a refused append, or anything else that throws — is
 * logged and recorded for the admin view, never left to reject unobserved.
 */
async function rotateAfterRemoval(hubId: string, signer: string, removed: string, verified: HubChainVerified): Promise<HubChainVerified> {
  noteRekey(hubId, removed, 'running')
  try {
    const { after, failure } = await rotateAfterRemovalNow(hubId, signer, removed, verified)
    noteRekey(hubId, removed, failure === null ? 'landed' : { failed: failure })
    return after
  } catch (err) {
    console.error(`[hub-chain] hub ${hubId}: the removal stands; its re-key stopped`, err)
    noteRekey(hubId, removed, { failed: err })
    return verified
  }
}

/**
 * The second half of a removal, inside the same hold of the hub's queue: a
 * `removal` epoch for every group `removed` could still hold (the crate's
 * `rotationPending`), and for every memberless group a grant in the same
 * change made them the first member of; see {@link rotatePendingNow}.
 */
function rotateAfterRemovalNow(hubId: string, signer: string, removed: string, verified: HubChainVerified): Promise<{ after: HubChainVerified; failure: unknown }> {
  return rotatePendingNow(hubId, signer, verified, 'removal', p => p.departed.includes(removed) || p.firstMembers.includes(removed))
}

/**
 * The second half of a grant, inside the same hold of the hub's queue: rotate
 * every group whose memberless epoch the grant gave `member` as its first
 * member (the crate's `rotationPending` `firstMembers`, #2961 ruling on empty
 * groups). The rotation is what grants them: nothing was sealed to the
 * memberless epoch. The device that signed the grant is the one online at
 * that moment, so it runs the rotation now; the admin job `maintain-groups`
 * is the backstop if it cannot. Never rejects: what stopped it is logged, and
 * the group is shown as rotation pending until it lands.
 */
async function rotateForFirstMember(hubId: string, signer: string, member: string, verified: HubChainVerified): Promise<HubChainVerified> {
  try {
    // `cause` names the log line; the link signs the reason the crate derived
    // (`first_member` here, unless the group is also due for a departure).
    return (await rotatePendingNow(hubId, signer, verified, 'grant', p => p.firstMembers.includes(member))).after
  } catch (err) {
    console.error(`[hub-chain] hub ${hubId}: the grant stands; its first-member rotation stopped`, err)
    return verified
  }
}

/**
 * Inside the same hold of the hub's queue, an epoch for every rotation-pending
 * group `due` accepts, each appended with its grants (#3247), then whatever
 * grants of them one append could not carry.
 *
 * The role change (`cause`) has landed and stands, so a rotation that could
 * not be signed or appended is answered as `failure`, not thrown: the groups
 * stay "rotation pending" and the admin job `maintain-groups` is the backstop
 * (on every client). A later grant upload that failed is not forgotten: the
 * outbox keeps this user's own, the banner shows them as `grantsPending`, and
 * the pending-grant job retries until the server stores them.
 */
async function rotatePendingNow(
  hubId: string,
  signer: string,
  verified: HubChainVerified,
  cause: 'removal' | 'grant',
  due: (pending: V2RotationPending) => boolean,
): Promise<{ after: HubChainVerified; failure: unknown }> {
  let after = verified
  let failure: unknown = null
  try {
    after = await appendKeyringLinksNow(hubId, signer, ({ state }, head) =>
      managesRoles(state, signer) ? nextRemovalEpochLink(hubId, head, due) : Promise.resolve(null))
  } catch (err) {
    failure = err
    console.error(`[hub-chain] hub ${hubId}: the ${cause} stands; a key rotation is pending`, err)
    await refreshRotationPending(hubId).catch((pendingErr: unknown) => {
      console.error(`[hub-chain] hub ${hubId}: could not list the pending rotations`, pendingErr)
    })
  }
  await grantPendingEpochs(hubId).catch((err: unknown) => {
    console.error(`[hub-chain] hub ${hubId}: some grants of the new epochs are not yet stored; the next run retries them`, err)
  })
  return { after, failure }
}

/**
 * The anchor an invite into `hubId` carries (§5.7 "The invite anchor"): this
 * device's own verified head of the hub's chain, after defining the bundles
 * the invite chooses — so the admin device that signs the invitee in finds
 * them defined.
 */
export async function inviteAnchorFor(hubId: string, signer: string, bundleIds: readonly string[]): Promise<InviteAnchor> {
  const verified = await ensureBundlesDefined(hubId, signer, bundleIds)
  return { hub: hubId, seq: verified.head.seq, hash: verified.head.hash }
}

/**
 * Take the anchor an invite link carried as this device's trusted anchor for
 * its hub. The link came from the inviter out of band, not from the server, so
 * it is a trusted source (§5.7); it is refused if it would move an anchor this
 * device already holds backwards or sideways.
 */
export function trustInviteAnchor(anchor: InviteAnchor): Promise<void> {
  return serialisedForHub(anchor.hub, async () => {
    // It seeds trust for a hub this device has none for; it never moves an
    // anchor this device already verified.
    if (await getHubChainAnchor(anchor.hub)) return
    await advanceHubAnchor(anchor.hub, { seq: anchor.seq, hash: anchor.hash })
  })
}

/**
 * The invite link's anchor names another hub than the invite's: either the
 * server's validation named another hub (refused before anything is pinned),
 * or the server admitted this device to another hub than the link names.
 */
export class InviteHubMismatchError extends Error {
  constructor() {
    super('the invite link\'s anchor names another hub')
    this.name = 'InviteHubMismatchError'
  }
}

/**
 * Whether an invite link's `anchor` may be pinned for the invite the server
 * validated as admitting into `validatedHubId` (#3975, wire spec §5.7): only
 * when the anchor names that same hub. A link pairing a valid code with
 * another hub's anchor would otherwise pin a wrong anchor for that other hub
 * on a fresh device, which then sees that hub as forked until it is wiped. A
 * validation naming no hub (a hubless legacy invite, which redemption refuses)
 * cannot confirm the anchor either. A bare code has no anchor to check.
 */
export function inviteAnchorMatchesHub(anchor: InviteAnchor | null, validatedHubId: string | undefined): boolean {
  return anchor === null || anchor.hub === validatedHubId
}

/**
 * Redeem an invite, taking the link's `anchor` as this device's trusted anchor
 * BEFORE the redemption is sent. The device's key is already stored by now, so
 * a login can follow whatever the server answers, a refusal or nothing at all
 * included: its answer never decides whether the hub the link names is left to
 * first use. A bare code has no anchor and verifies on first use.
 *
 * The anchor is pinned only when it names the hub the server's validation of
 * the code named (`validatedHubId`); otherwise nothing is pinned and nothing
 * is sent (#3975). A server that then admits this device to another hub than
 * the link names is refused, and the anchor is pinned for that hub too: the
 * inviter vouched for one chain only, and the other hub's chain cannot contain
 * that link, so it stays a fork after the refusal is off the screen, never
 * taken on first use.
 */
export async function redeemAnchoredInvite(
  code: string,
  auth: { pubkey: string; timestamp: number; token: string },
  anchor: InviteAnchor | null,
  validatedHubId: string | undefined,
): Promise<void> {
  if (!inviteAnchorMatchesHub(anchor, validatedHubId)) throw new InviteHubMismatchError()
  if (anchor) await trustInviteAnchor(anchor)
  const { hubId } = await redeemInvite(code, auth.pubkey, auth.timestamp, auth.token)
  if (anchor && hubId !== anchor.hub) {
    await trustInviteAnchor({ ...anchor, hub: hubId })
    throw new InviteHubMismatchError()
  }
}

/**
 * Verify, as a PENDING member, `hubId`'s chain against the anchor this device
 * holds (the invite link's): the waiting view's check that the hub it is
 * waiting in is the one it was invited to.
 */
export function loadPendingHubChain(hubId: string): Promise<HubChainStatus> {
  return serialisedForHub(hubId, () => loadHubChainNow(hubId, getPendingHubChainPage))
}

/**
 * Create an invite into a hub (this device's active hub unless `hubId` names
 * one) carrying this device's verified anchor for it, after defining the
 * bundles it chooses (#3133), and signed by this device (#3142): the crate
 * signs `{hub, inviteCodeHash, bundles, anchor, inviter}`, which the server
 * stores and an admin device verifies before it signs the redeemer in. The
 * code is chosen here because its hash is what is signed; the anchor goes into
 * the invite link too. With no role chosen, the hub template's default is read
 * from the server and signed — the server never fills one in unsigned.
 */
export async function createAnchoredInvite(
  signer: string,
  data: { name: string; phone: string; roleIds?: string[]; hubId?: string },
): Promise<InviteCode> {
  const hubId = data.hubId ?? getActiveHub()
  if (!hubId) throw new Error('No hub to invite into')
  const chosen = data.roleIds ?? []
  const roleIds = chosen.length > 0 ? chosen : (await getInviteDefaultRoles(hubId)).roleIds
  if (roleIds.length === 0) throw new Error('Choose a role for this invite: the hub template names none')
  const anchor = await inviteAnchorFor(hubId, signer, roleIds)
  const code = crypto.randomUUID()
  const signed = await hubInviteSign({
    hub: hubId,
    code,
    bundles: roleIds,
    anchor: { seq: anchor.seq, hash: anchor.hash },
    inviter: signer,
    inviterUserHead: await ownHead(signer),
  })
  const { invite } = await createInvite({
    ...data,
    roleIds,
    hubId,
    anchor,
    code,
    inviterSignature: { inviterDevice: signed.inviterDevice, inviterUserHead: signed.inviterUserHead, sig: signed.sig },
  })
  // The link built from this tells the invitee which chain to trust: it carries
  // what this device signed, never the server's echo of it.
  return { ...invite, code, anchor }
}

/**
 * Verify inviter-signed invite records against `hubId`'s chain, in the crate
 * (#3142): each record's signature, the inviter's authority at its anchor and
 * now, and this device's own trusted anchor. A record the crate refuses is
 * `null` at its position — a pending member whose record fails is never signed
 * in. REJECTS when the chain or a user chain could not be fetched, or on an
 * IPC failure: that is "could not check", not a verdict on the record.
 */
export async function verifyInviteRecords(hubId: string, invites: readonly SignedHubInvite[]): Promise<(HubInviteVerified | null)[]> {
  if (invites.length === 0) return []
  const links = await fetchChain(hubId)
  const anchor = await getHubChainAnchor(hubId)
  const named = await userChainsFor(links)
  const have = new Set(named.map(c => c[0].signerPubkey.toLowerCase()))
  // An inviter need not have signed any hub link, so the chain's own signers
  // do not cover them: fetch each remaining inviter's user chain.
  const inviters = [...new Set(invites.map(i => i.inviter.toLowerCase()))].filter(u => !have.has(u))
  const extra = await Promise.all(inviters.map(async u => (await getSigchain(u)).links.map(toCryptoSigchainLink)))
  const userChains = [...named, ...extra.filter(c => c.length > 0)]
  return Promise.all(invites.map(async invite => {
    try {
      return await hubChainCall('verifyInvite', { invite, links, userChains, ...(anchor ? { anchor } : {}) })
    } catch (err) {
      // No closed code: an IPC failure, not the crate's verdict on the record.
      if (rejectionCode(err) === undefined) throw err
      return null
    }
  }))
}
