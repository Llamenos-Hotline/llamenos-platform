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
 *   server. A chain that does not contain it is a fork.
 * - **Alerts:** a fork, an unauthorised (or otherwise invalid) link, and the
 *   advisory stale-signer finding (D13). **On a fork, or any invalid chain,
 *   this device stops sealing in that hub** ({@link assertHubSealable}).
 * - **Roles:** {@link chainPermissionsFor} is what the chain itself grants a
 *   user; the server's `hub_roles` is a cache that is never trusted here.
 *
 * Nothing here canonicalises, hashes or checks a link: every such step is the
 * crate's. This module only fetches, calls the crate and remembers verdicts.
 */
import type {
  ChainHead,
  CrateSigchainLink,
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
import { appendHubChainLink, createHub, createInvite, getActiveHub, getHubBundles, getHubChainPage, getHubFounding, getInviteDefaultRoles, getPendingHubChainPage, getSigchain } from './api'
import { getDevicePubkeys, getHubChainAnchor, hubChainCall, hubChainSign, hubInviteSign, setHubChainAnchor } from './platform'
import { ApiError, getApiErrorCode } from './api/client'
import { assertExtendsVerifiedHead, initializeUserIdentity, recordVerifiedHead, toCryptoSigchainLink } from './user-identity'
import type { Hub } from '@shared/types'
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
  if (known && head.seq < known.seq) {
    throw new HubAnchorForkError(`the verified head seq ${head.seq} is below the anchor this device holds at seq ${known.seq}`)
  }
  if (known && head.seq === known.seq) {
    if (head.hash !== known.hash) throw new HubAnchorForkError(`a different link at the anchored seq ${known.seq}`)
    return
  }
  await setHubChainAnchor(hubId, head)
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
  try {
    const verified = await hubChainCall('verify', { links, userChains, ...(anchor ? { anchor } : {}) })
    // The crate verified A chain; it must be THIS hub's, or a server could
    // answer one hub's request with another hub's valid chain.
    if (verified.hub !== hubId) {
      return refused(hubId, 'chain_hub_mismatch', `the served chain is hub ${verified.hub}'s, not ${hubId}'s`)
    }
    await advanceHubAnchor(hubId, verified.head)
    return record(hubId, { kind: 'verified', verified, alerts: verified.alerts, at: Date.now() })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    if (err instanceof HubAnchorForkError) return record(hubId, { kind: 'fork', detail })
    const code = rejectionCode(err)
    // No closed code: an IPC failure, or the anchor store — not the crate's
    // verdict on the chain. It propagates as "could not check".
    if (code === undefined) throw err
    if (code === 'chain_fork') return record(hubId, { kind: 'fork', detail })
    return refused(hubId, code, detail)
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
    const why = status.kind === 'fork' ? 'is forked' : status.kind === 'refused' ? 'was refused' : 'is missing'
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
  if (!status || status.kind === 'none' || (status.kind === 'verified' && Date.now() - status.at >= VERIFIED_TTL_MS)) {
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

/**
 * Commit the founding bundle policies after the hub exists, and take this
 * device's own genesis as the hub's first trusted anchor.
 */
export function completeFounding(hubId: string, genesis: HubChainLink, policies: (prev: ChainHead) => Promise<SignedIntent[]>): Promise<void> {
  return serialisedForHub(hubId, async () => {
    const genesisHead = { seq: genesis.seq, hash: genesis.entryHash }
    await advanceHubAnchor(hubId, genesisHead)
    for (const { link, head } of await policies(genesisHead)) {
      await appendHubChainLink(hubId, link)
      // The anchor is this device's own signed link, never the server's echo.
      await advanceHubAnchor(hubId, head)
    }
  })
}

/**
 * How many times appendIntents writes before it gives up on converging: a
 * write that lost the head race (§5.1), or one that landed but left the
 * decide callback still wanting links, is rebuilt from a fresh verification.
 */
const APPEND_ATTEMPTS = 3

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
 * Thrown when appendIntents ran out of attempts while the verified chain still
 * did not hold what the write was for: the head kept moving under it, or what
 * it wrote did not satisfy its own decide callback. The write did NOT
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
  return serialisedForHub(hubId, async () => {
    let lastRace: unknown
    for (let writes = 0; ; writes++) {
      const status = await loadHubChainNow(hubId)
      if (status.kind !== 'verified') throw new HubChainWriteRefusedError(hubId, status)
      const wanted = await intents(status.verified)
      if (wanted.length === 0) return status.verified
      if (writes === APPEND_ATTEMPTS) throw new HubChainWriteIncompleteError(hubId, wanted, { cause: lastRace })
      const head = await ownHead(signer)
      let prev = status.verified.head
      try {
        for (const intent of wanted) {
          const signed = await hubChainSign({ hub: hubId, prev, signerUser: signer, signerUserHead: head, intent })
          await appendHubChainLink(hubId, signed.link)
          await advanceHubAnchor(hubId, signed.head)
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
  })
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
 * run that stops in between leaves the hub in bootstrap with those bundles
 * undefined. The first bundle policy of ANY bundle ends bootstrap, and after
 * that the founder holds only what their defined bundles grant — so these must
 * be defined before, or with, anything else.
 */
export function unfinishedFoundingBundles(state: HubChainState): string[] {
  if (state.bootstrap !== 1) return []
  const defined = new Set(state.bundles.map(b => b.bundle))
  const founder = state.members.find(m => m.user === state.founder)
  return (founder?.bundles ?? []).filter(b => !defined.has(b))
}

/**
 * The `policy {kind: bundle}` intents that define whichever of `bundleIds` the
 * chain has not defined yet. The server names a bundle's permission set, but
 * this device signs it, so it is checked here first: a default role's set is
 * computed from the definition this client ships (the server's must match it),
 * and no bundle may declare a permission the signer does not hold in the
 * verified chain — a server cannot borrow an admin's signature to escalate.
 *
 * In a hub whose founding was interrupted ({@link unfinishedFoundingBundles}),
 * the founder's own bundles are defined FIRST, so the policy that ends
 * bootstrap never strips the founder of the authority it was founded with.
 */
async function missingBundlePolicies(hubId: string, signer: string, state: HubChainState, bundleIds: readonly string[]): Promise<LinkIntent[]> {
  const defined = new Set(state.bundles.map(b => b.bundle))
  const missing = [...new Set([...unfinishedFoundingBundles(state), ...bundleIds])].filter(b => !defined.has(b))
  if (missing.length === 0) return []
  const { bundles, catalogVersion } = await getHubBundles(hubId)
  // A bundle is signed under the catalogue version this device VERIFIED the
  // chain at, never the version the server says it is at (#3648).
  if (catalogVersion !== catalogVersionOf(state)) {
    throw new Error(`The server expanded this hub's bundles at catalogue ${catalogVersion}; its verified chain is at ${catalogVersionOf(state)}`)
  }
  const own = chainPermissionsFor(state, signer)
  return missing.map(bundle => {
    const def = bundles.find(b => b.bundle === bundle)
    if (!def) throw new Error(`Bundle ${bundle} cannot be granted in this hub`)
    assertShippedBundle(bundle, def.permissions, catalogVersion)
    const beyond = own === undefined ? def.permissions : own.all ? [] : def.permissions.filter(p => !own.permissions.includes(p))
    if (beyond.length > 0) throw new Error(`Bundle ${bundle} would grant permissions this device does not hold: ${beyond.join(', ')}`)
    return { type: 'bundlePolicy', bundle, permissions: def.permissions } satisfies LinkIntent
  })
}

/** Finish an interrupted founding: define the founder's genesis bundles ({@link unfinishedFoundingBundles}). */
export function completeUnfinishedFounding(hubId: string, signer: string): Promise<HubChainVerified> {
  return appendIntents(hubId, signer, v => missingBundlePolicies(hubId, signer, v.state, []))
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

/**
 * What adopting the newest catalogue in a hub still needs (#3648), decided
 * from the verified chain alone, so that it is the same answer whether the
 * upgrade has not started, stopped half-way, or lost a head race:
 *
 *  - the `policy {kind: catalog}` link, if the chain is at an older version;
 *  - then a re-signed `policy {kind: bundle}` for each defined bundle still
 *    signed under an older version than {@link CATALOG_VERSION} whose set at
 *    that version only adds to it. Re-signing one that gained nothing records
 *    it as signed under the new version, so a finished upgrade is visible in
 *    the chain itself: no bundle left behind.
 *
 * Until a bundle is re-signed, the server keeps resolving its role bounded to
 * the version it was signed under, so nothing is lost meanwhile and nothing is
 * gained without this signature.
 *
 * What this device will sign is checked here, against its verified chain:
 *  - a default role's new set must be exactly the one this client ships for
 *    it at the new version;
 *  - a re-signed bundle may only GAIN permissions, and only ids introduced
 *    after the version THAT BUNDLE was signed under — anything else is a role
 *    edit, not catalogue growth, and that bundle is left as it is, still
 *    bounded to its own version;
 *  - and, as for any bundle this device signs, nothing the signer will not
 *    itself hold once its own bundles are re-signed.
 *
 * Work left that this signer may not sign (it lost role management mid-way)
 * is {@link HubCatalogUpgradeBlockedError}, never an empty answer: an empty
 * answer is how appendIntents learns the upgrade is complete.
 */
export async function catalogUpgradeIntents(hubId: string, signer: string, state: HubChainState): Promise<LinkIntent[]> {
  if (!catalogUpgradePending(state)) return []
  if (!managesRoles(state, signer)) throw new HubCatalogUpgradeBlockedError(hubId)
  const { bundles, catalogVersion } = await getHubBundles(hubId, CATALOG_VERSION)
  if (catalogVersion !== CATALOG_VERSION) {
    throw new Error(`The server expanded this hub's bundles at catalogue ${catalogVersion}, not the ${CATALOG_VERSION} being adopted`)
  }
  const behind = new Map<string, { permissions: string[]; added: string[] }>()
  for (const defined of state.bundles) {
    const from = catalogVersionOf(defined)
    if (from >= CATALOG_VERSION) continue
    const def = bundles.find(b => b.bundle === defined.bundle)
    if (!def) continue
    assertShippedBundle(def.bundle, def.permissions, CATALOG_VERSION)
    const before = new Set(defined.permissions)
    const added = def.permissions.filter(p => !before.has(p))
    const kept = defined.permissions.every(p => def.permissions.includes(p))
    const growthOnly = added.every(p => permissionIntroducedIn(p) > from)
    if (kept && growthOnly) behind.set(def.bundle, { permissions: [...def.permissions].sort(), added })
  }
  const own = chainPermissionsFor(state, signer)
  if (own === undefined) throw new HubCatalogUpgradeBlockedError(hubId)
  const ownBundles = state.members.find(m => m.user === signer)?.bundles ?? []
  const ownAfter = new Set(own.all ? [] : own.permissions)
  for (const b of ownBundles) for (const p of behind.get(b)?.added ?? []) ownAfter.add(p)
  const resigned: LinkIntent[] = []
  for (const [bundle, { permissions, added }] of behind) {
    // What re-signing grants is what it adds; the rest was signed already.
    const beyond = own.all ? [] : added.filter(p => !ownAfter.has(p))
    if (beyond.length > 0) throw new Error(`Re-signing bundle ${bundle} would grant permissions this device will not hold: ${beyond.join(', ')}`)
    resigned.push({ type: 'bundlePolicy', bundle, permissions })
  }
  const upgrade: LinkIntent[] = catalogVersionOf(state) < CATALOG_VERSION ? [{ type: 'catalogUpgrade', version: CATALOG_VERSION }] : []
  return [...upgrade, ...resigned]
}

/**
 * Adopt the newest catalogue in `hubId` by signed links
 * ({@link catalogUpgradeIntents}), or finish an adoption an earlier run left
 * half-done. Resolves only once the verified chain has nothing left to sign;
 * otherwise rejects (appendIntents' {@link HubChainWriteIncompleteError}, or
 * the refusal that stopped it).
 */
export function upgradeHubCatalog(hubId: string, signer: string): Promise<HubChainVerified> {
  return appendIntents(hubId, signer, v => catalogUpgradeIntents(hubId, signer, v.state))
}

/** Define, by signed bundle policies, every one of `bundleIds` the hub's chain does not define yet. */
export function ensureBundlesDefined(hubId: string, signer: string, bundleIds: readonly string[]): Promise<HubChainVerified> {
  return appendIntents(hubId, signer, v => missingBundlePolicies(hubId, signer, v.state, bundleIds))
}

/**
 * Make `user` hold exactly `bundleIds` in `hubId`: define any bundle the chain
 * lacks, grant what they lack, revoke what they hold beyond it — each a link
 * this device signs. An empty `bundleIds` removes them from the hub.
 */
export function setMemberBundles(hubId: string, signer: string, user: string, bundleIds: readonly string[]): Promise<HubChainVerified> {
  return appendIntents(hubId, signer, async v => {
    const held = new Set(v.state.members.find(m => m.user === user)?.bundles ?? [])
    const wanted = new Set(bundleIds)
    return [
      ...(await missingBundlePolicies(hubId, signer, v.state, bundleIds)),
      ...[...wanted].filter(b => !held.has(b)).sort().map(bundle => ({ type: 'roleGrant', user, bundle }) satisfies LinkIntent),
      ...[...held].filter(b => !wanted.has(b)).sort().map(bundle => ({ type: 'roleRevoke', user, bundle }) satisfies LinkIntent),
    ]
  })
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
