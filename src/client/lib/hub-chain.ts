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
 *   The crate decides which (`verifyBehind`); a behind hub offers to
 *   re-submit the links the server lost ({@link resubmitHeldLinks}).
 * - **Alerts:** a fork, an unauthorised (or otherwise invalid) link, and the
 *   advisory stale-signer finding (D13). **On a fork, or any invalid chain,
 *   this device stops sealing in that hub** ({@link assertHubSealable}).
 * - **Roles:** {@link chainPermissionsFor} is what the chain itself grants a
 *   user; the server's `hub_roles` is a cache that is never trusted here.
 *
 * Nothing here canonicalises, hashes or checks a link: every such step is the
 * crate's. This module only fetches, calls the crate and remembers verdicts.
 */
import { grantPendingEpochs, nextRemovalEpochLink, noteRekey, refreshRotationPending, syncKeyring } from './group-keys'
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
import { appendHubChainLink, createHub, createInvite, getActiveHub, getHubBundles, getHubChainPage, getHubFounding, getInviteDefaultRoles, getPendingHubChainPage, getSigchain } from './api'
import { getDevicePubkeys, getHubChainAnchor, getHubChainHeld, hubChainCall, hubChainSign, hubInviteSign, setHubChainAnchor, setHubChainHeld } from './platform'
import { ApiError, getApiErrorCode } from './api/client'
import { assertExtendsVerifiedHead, initializeUserIdentity, recordVerifiedHead, toCryptoSigchainLink } from './user-identity'
import type { Hub } from '@shared/types'
import type { InviteAnchor, InviteCode } from '@protocol/schemas/invites'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'
import { DEFAULT_ROLES, expandPermissions } from '@shared/permissions'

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
  /** The crate refused the chain — an unauthorised or otherwise invalid link. Sealing stops. */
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

type PageFetcher = (hubId: string, from: number) => Promise<{ links: HubChainLink[]; hasMore: boolean }>

async function fetchChain(hubId: string, fetchPage: PageFetcher = getHubChainPage): Promise<HubChainLink[]> {
  const links: HubChainLink[] = []
  for (let from = 1; ;) {
    const page = await fetchPage(hubId, from)
    links.push(...page.links)
    if (!page.hasMore || page.links.length === 0) return links
    from = page.links[page.links.length - 1].seq + 1
  }
}

/** The user chain of every user the crate says a verifier of `links` needs (each signer, each recovery holder). */
async function userChainsFor(links: HubChainLink[]): Promise<CrateSigchainLink[][]> {
  const { users } = await hubChainCall('usersNamed', { links })
  const chains = await Promise.all(users.map(async u => (await getSigchain(u)).links.map(toCryptoSigchainLink)))
  return chains.filter(c => c.length > 0)
}

/**
 * One verification or append at a time per hub. The anchor is a
 * read-modify-write — read it, verify against it, advance it — and two of them
 * interleaving let a server time a SHORTER chain to finish last and roll the
 * anchor back, so a fork above the regressed anchor would pass (#3133 review).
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
async function rememberVerified(hubId: string, links: HubChainLink[], head: ChainHead): Promise<void> {
  const known = await getHubChainAnchor(hubId)
  const advances = assertAnchorAdvance(known, head)
  await setHubChainHeld(hubId, { head, links })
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
    await setHubChainHeld(hubId, { head, links: [...held.links, link] })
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
  while (inFlight.size > 0 || hubQueues.size > 0) await Promise.allSettled([...inFlight.values(), ...hubQueues.values()])
}

async function loadHubChainNow(hubId: string, fetchPage?: PageFetcher): Promise<HubChainStatus> {
  const links = await fetchChain(hubId, fetchPage)
  const anchor = await getHubChainAnchor(hubId)
  if (links.length === 0) {
    return record(hubId, anchor
      ? { kind: 'fork', detail: `the server serves no chain, but this device verified seq ${anchor.seq}` }
      : { kind: 'none' })
  }
  // Gathered BEFORE the crate is asked, outside the verdict below (as iOS
  // HubChainService and Android HubChainService do): a timed-out, 5xx or 429
  // sigchain request is "could not check", and must reject — never be
  // reported as a change nobody authorised.
  const userChains = await userChainsFor(links)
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
    if (code === 'chain_fork') return forkOrBehind(hubId, links, anchor, detail)
    return refused(hubId, code, detail)
  }
  // The crate verified A chain; it must be THIS hub's, or a server could
  // answer one hub's request with another hub's valid chain.
  if (verified.hub !== hubId) {
    return refused(hubId, 'chain_hub_mismatch', `the served chain is hub ${verified.hub}'s, not ${hubId}'s`)
  }
  try {
    await rememberVerified(hubId, links, verified.head)
  } catch (err) {
    if (err instanceof HubAnchorForkError) return record(hubId, { kind: 'fork', detail: err.message })
    // The verdict could not be stored: nothing is recorded, and the load
    // rejects as "could not check" — sealing waits for a load that stores it.
    throw err
  }
  // The keyring follows every verification: a new epoch is adopted on the
  // chain event, not at the next unlock (#2831). A key failure is logged and
  // retried on the next verification; it never turns a verified chain into
  // a refused one.
  await syncKeyring(hubId, { links, userChains, ...(anchor ? { anchor } : {}) }).catch((err: unknown) => {
    console.error(`[group-keys] hub ${hubId}: the keyring did not load this verification`, err)
  })
  return record(hubId, { kind: 'verified', verified, alerts: verified.alerts, at: Date.now() })
}

/**
 * A served chain that does not contain this device's anchor: a fork, unless
 * the crate finds it a strict prefix of the chain this device holds — a
 * server restored from a backup (§5.7 "Server behind", #3717). The crate
 * decides (`verifyBehind`), and verifies the held chain from genesis while
 * it does; a different link at any seq, a held chain that does not reach the
 * anchor or does not verify, all stay a fork. REJECTS, like the verification
 * it follows, when a signer's user chain could not be fetched.
 */
async function forkOrBehind(hubId: string, links: HubChainLink[], anchor: ChainHead | null, forkDetail: string): Promise<HubChainStatus> {
  const held = anchor ? (await getHubChainHeld(hubId))?.links : undefined
  if (!anchor || !held || held.length === 0) return record(hubId, { kind: 'fork', detail: forkDetail })
  const userChains = await userChainsFor(held)
  try {
    const behind = await hubChainCall('verifyBehind', { links, held, userChains, anchor })
    if (behind.verified.hub !== hubId) {
      return refused(hubId, 'chain_hub_mismatch', `the held chain is hub ${behind.verified.hub}'s, not ${hubId}'s`)
    }
    return record(hubId, { kind: 'behind', behind })
  } catch (err) {
    // No closed code: not the crate's verdict, so "could not check".
    if (rejectionCode(err) === undefined) throw err
    // The served chain is not a prefix of a chain this device verified: the fork stands.
    const why = err instanceof Error ? err.message : String(err)
    return record(hubId, { kind: 'fork', detail: `${forkDetail} (not a restore: ${why})` })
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
      if (status.kind !== 'behind') return status
      try {
        for (const link of status.behind.resubmit) await appendHubChainLink(hubId, link)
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
  const { links } = await getSigchain(userPubkey)
  if (links.length === 0) {
    const created = await initializeUserIdentity(userPubkey)
    return { seq: created.headSeq, hash: created.headHash }
  }
  // The served chain must extend the head this device last verified (no
  // rollback to a head where a since-removed device was still active).
  await assertExtendsVerifiedHead(userPubkey, links)
  const verified = await hubChainCall('verifySigchain', { links: links.map(toCryptoSigchainLink) })
  if (verified.userPubkey !== userPubkey || !verified.activeDevicePubkeys.includes(device.signingPubkeyHex)) {
    throw new Error('This device is not active in its user chain, so it cannot sign for this user in a hub')
  }
  await recordVerifiedHead(verified)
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
  const { bundles } = await getHubFounding()
  if (bundles.length === 0) throw new Error('The server names no founder role for a new hub')
  // This device signs these permission sets: a default role's must be its own.
  for (const b of bundles) assertShippedBundle(b.bundle, b.permissions)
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

/**
 * Commit the founding bundle policies after the hub exists, and take this
 * device's own genesis as the hub's first trusted anchor.
 */
export function completeFounding(hubId: string, genesis: HubChainLink, policies: (prev: ChainHead) => Promise<SignedIntent[]>): Promise<void> {
  return serialisedForHub(hubId, async () => {
    const genesisHead = { seq: genesis.seq, hash: genesis.entryHash }
    // This device's own genesis is the first link it holds.
    await rememberVerified(hubId, [genesis], genesisHead)
    let prev = genesisHead
    for (const { link, head } of await policies(genesisHead)) {
      await appendHubChainLink(hubId, link)
      // The anchor is this device's own signed link, never the server's echo.
      await rememberAppended(hubId, link, prev, head)
      prev = head
    }
  })
}

/** How many times an append that lost the head race is rebuilt (§5.1). */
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
 * Sign and append the links `intents(state)` names, as this user, on the head
 * this device has just verified (§5.1): verify, let the caller decide against
 * the verified state, sign each through the crate, append. A lost race (409)
 * re-reads, re-verifies, re-decides and re-signs. Every role write — adding a
 * member, changing or revoking a role, signing a pending member — goes
 * through here; the server has no unsigned role write (#3133).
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
  for (let attempt = 1; ; attempt++) {
    const status = await loadHubChainNow(hubId)
    if (status.kind !== 'verified') throw new HubChainWriteRefusedError(hubId, status)
    const wanted = await intents(status.verified)
    if (wanted.length === 0) return status.verified
    const head = await ownHead(signer)
    let prev = status.verified.head
    try {
      for (const intent of wanted) {
        const signed = await hubChainSign({ hub: hubId, prev, signerUser: signer, signerUserHead: head, intent })
        await appendHubChainLink(hubId, signed.link)
        await rememberAppended(hubId, signed.link, prev, signed.head)
        prev = signed.head
      }
    } catch (err) {
      // Only a lost head race is worth rebuilding. Every other 409 — the
      // server's `chain_last_admin` refusal (hubChainConflictResponseSchema)
      // — answers the intent itself, so re-signing it cannot succeed.
      if (isHeadMoved(err) && attempt < APPEND_ATTEMPTS) continue
      throw err
    }
    const after = await loadHubChainNow(hubId)
    if (after.kind !== 'verified') throw new HubChainWriteRefusedError(hubId, after)
    return after.verified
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
 */
export function appendKeyringLinks(
  hubId: string,
  signer: string,
  next: (verified: HubChainVerified, signerUserHead: ChainHead) => Promise<V2Rotation | null>,
): Promise<HubChainVerified> {
  return serialisedForHub(hubId, () => appendKeyringLinksNow(hubId, signer, next))
}

/** {@link appendKeyringLinks}, for a caller already holding the hub's queue. */
async function appendKeyringLinksNow(
  hubId: string,
  signer: string,
  next: (verified: HubChainVerified, signerUserHead: ChainHead) => Promise<V2Rotation | null>,
): Promise<HubChainVerified> {
  // Two budgets per link, both reset when one lands. A race lost to another
  // device's link — the refusal names a head past the one this device
  // verified — is that device's progress, and the next round builds on it:
  // another admin client creating the same groups, the members creating
  // their own. A race lost with no such link — this device built on a head
  // the chain had already passed — is a fault here, and gets three tries.
  let lost = 0
  let raced = 0
  for (let appended = 0; ; ) {
    const status = await loadHubChainNow(hubId)
    if (status.kind !== 'verified') throw new HubChainWriteRefusedError(hubId, status)
    const builtOn = status.verified.head
    const rotation = await next(status.verified, await ownHead(signer))
    if (!rotation) return status.verified
    // A decision that never converges must not grow the chain without bound.
    if (appended >= KEYRING_LINKS_PER_RUN) throw new Error(`hub ${hubId}: more than ${KEYRING_LINKS_PER_RUN} keyring links in one run`)
    try {
      // The crate orders this user's own grants and the escrow's first: a
      // rotation larger than one request keeps those with its link, and the
      // pending-grant job uploads the rest from the secret this device holds.
      await appendHubChainLink(hubId, rotation.link, rotation.grants.slice(0, APPEND_GRANTS_MAX))
      appended++
      lost = 0
      raced = 0
    } catch (err) {
      if (isHeadMoved(err)) {
        const head = movedTo(err)
        const overtaken = head !== null && head.seq > builtOn.seq
        if (overtaken ? ++raced < KEYRING_RACES_PER_LINK : ++lost < APPEND_ATTEMPTS) continue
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
  }
}

/** Found a hub: this device signs its genesis; then its bundle policies (§5.6). */
export async function foundHub(
  founder: string,
  data: { name: string; slug?: string; description?: string; phoneNumber?: string; timezone?: string },
): Promise<{ hub: Hub }> {
  const id = crypto.randomUUID()
  const { genesis, policies } = await signGenesis(id, founder)
  const created = await createHub({ ...data, id, genesis })
  await completeFounding(id, genesis, policies)
  return created
}

// --- Role writes (#3133): every one is a signed link, built in the crate ---

/** The permission that authorises role links (packages/protocol/hub-chain-permissions.json). */
export const ROLE_MANAGEMENT_PERMISSION = vocabulary.roleManagement

/** Whether `user` may sign role links in the verified `state`. */
export function managesRoles(state: HubChainState, user: string): boolean {
  const p = chainPermissionsFor(state, user)
  return p !== undefined && (p.all || p.permissions.includes(ROLE_MANAGEMENT_PERMISSION))
}

/** A default role's bundle must declare exactly the permissions this client ships for it. */
function assertShippedBundle(bundle: string, permissions: readonly string[]): void {
  const shipped = DEFAULT_ROLES.find(r => r.id === bundle)
  if (!shipped) return
  const expected = expandPermissions(shipped.permissions)
  const declared = [...permissions].sort()
  if (declared.length !== expected.length || declared.some((p, i) => p !== expected[i])) {
    throw new Error(`The server's permissions for ${bundle} are not the role's own`)
  }
}

/**
 * The `policy {kind: bundle}` intents that define whichever of `bundleIds` the
 * chain has not defined yet. The server names a bundle's permission set, but
 * this device signs it, so it is checked here first: a default role's set is
 * computed from the definition this client ships (the server's must match it),
 * and no bundle may declare a permission the signer does not hold in the
 * verified chain — a server cannot borrow an admin's signature to escalate.
 */
async function missingBundlePolicies(hubId: string, signer: string, state: HubChainState, bundleIds: readonly string[]): Promise<LinkIntent[]> {
  const defined = new Set(state.bundles.map(b => b.bundle))
  const missing = [...new Set(bundleIds)].filter(b => !defined.has(b))
  if (missing.length === 0) return []
  const { bundles } = await getHubBundles(hubId)
  const own = chainPermissionsFor(state, signer)
  return missing.map(bundle => {
    const def = bundles.find(b => b.bundle === bundle)
    if (!def) throw new Error(`Bundle ${bundle} cannot be granted in this hub`)
    assertShippedBundle(bundle, def.permissions)
    const beyond = own === undefined ? def.permissions : own.all ? [] : def.permissions.filter(p => !own.permissions.includes(p))
    if (beyond.length > 0) throw new Error(`Bundle ${bundle} would grant permissions this device does not hold: ${beyond.join(', ')}`)
    return { type: 'bundlePolicy', bundle, permissions: def.permissions } satisfies LinkIntent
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
          const wanted = new Set(bundleIds)
          const grants = [...wanted].filter(b => !held.has(b)).sort().map(bundle => ({ type: 'roleGrant', user, bundle }) satisfies LinkIntent)
          const revokes = [...held].filter(b => !wanted.has(b)).sort().map(bundle => ({ type: 'roleRevoke', user, bundle }) satisfies LinkIntent)
          revoked = revokes.length > 0
          granted = grants.length > 0
          return [
            ...(await missingBundlePolicies(hubId, signer, v.state, bundleIds)),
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
 * The pending-member paths (the admin job `sign-pending-members` and an
 * admin's explicit approval) sign through here, as `setMemberBundles` does for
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
      granted = wanted.some(i => i.type === 'roleGrant' && i.user === member)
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
    // TODO(#3725): `cause` only names the log line; the link is signed `removal` (see
    // `nextRemovalEpochLink`) although this rotation follows a grant.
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
  return invite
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
