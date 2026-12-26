/**
 * Founding a hub over the API, as a client does (#2963): the founder's device
 * signs the new-hub genesis, the server stores it as the chain's first link
 * when it creates the hub, and the founder then commits each founder bundle's
 * permissions in a `policy {kind: bundle}` link.
 *
 * Links are signed by tests/mocks/hub-chain-mock.ts, pinned byte-for-byte to
 * the crate (apps/worker/__tests__/integration-bun/hub-chain-vectors.test.ts);
 * the server validates every one through the crate before storing it.
 *
 * Pure of Playwright fixtures: callers pass an APIRequestContext.
 */
import type { APIRequestContext } from '@playwright/test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import type { ChainHead, HubChainLink, HubFoundingResponse } from '@protocol/schemas/hub-chain'
import type { InviterSignature } from '@protocol/schemas/invites'
import { apiGet, apiPost } from './api-helpers'
import { ADMIN_SIGNING_SEED } from './crypto-helpers'
import { getSigchainViaApi, initializeIdentityViaApi, testDevice } from './identity-helpers'
import { bundlePermsHashMock, newHubGenesisMock, signHubInviteMock, signHubLinkMock } from './mocks/hub-chain-mock'

/**
 * The founder's user-chain head, initialising the founder's identity (genesis
 * + PUK, through the real API) if they have none — the hub verifier needs the
 * signing device active in the founder's chain at the head the genesis names.
 */
export async function founderHead(request: APIRequestContext, seedHex: string): Promise<ChainHead> {
  const pubkey = bytesToHex(ed25519.getPublicKey(hexToBytes(seedHex)))
  let links = await getSigchainViaApi(request, pubkey, seedHex)
  if (links.length === 0) links = (await initializeIdentityViaApi(request, pubkey, testDevice(seedHex))).links
  const last = links[links.length - 1]
  return { seq: last.seqNo, hash: last.hash }
}

export interface Founding {
  id: string
  genesis: HubChainLink
  bundles: HubFoundingResponse['bundles']
  head: ChainHead
  seedHex: string
}

/** A client-minted hub id and the founder's signed genesis for it (`POST /hubs` / `setup/complete` body fields). */
export async function signFounding(request: APIRequestContext, seedHex: string): Promise<Founding> {
  const founding = await apiGet<HubFoundingResponse>(request, '/hubs/founding', seedHex)
  if (founding.status !== 200) throw new Error(`GET /hubs/founding failed: ${founding.status}`)
  const head = await founderHead(request, seedHex)
  const id = crypto.randomUUID()
  const genesis = newHubGenesisMock(id, seedHex, head, founding.data.bundles.map(b => b.bundle))
  return { id, genesis, bundles: founding.data.bundles, head, seedHex }
}

/**
 * The founder's `policy {kind: bundle}` links, one per founder bundle, signed
 * in order on the genesis: what finishes a founding (§5.6). Pure — nothing is
 * sent — so a test can serve a hub whose founding is complete without a server.
 */
export function foundingPolicyLinks(f: Founding): HubChainLink[] {
  const founder = bytesToHex(ed25519.getPublicKey(hexToBytes(f.seedHex)))
  const out: HubChainLink[] = []
  let prev = f.genesis
  for (const b of f.bundles) {
    const link = signHubLinkMock({
      hub: f.id,
      seq: prev.seq + 1,
      prevHash: prev.entryHash,
      signerUser: founder,
      signerUserHead: f.head,
      body: { type: 'policy', kind: 'bundle', bundle: b.bundle, permissions: b.permissions, permsHash: bundlePermsHashMock(b.permissions) },
    }, f.seedHex)
    out.push(link)
    prev = link
  }
  return out
}

/** After the hub exists: commit each founder bundle's permissions, as the founder's client does. */
export async function commitFounding(request: APIRequestContext, f: Founding): Promise<HubChainLink[]> {
  const links = foundingPolicyLinks(f)
  for (const [i, link] of links.entries()) {
    const res = await apiPost(request, `/hubs/${f.id}/chain`, { link }, f.seedHex)
    if (res.status !== 201) throw new Error(`appending bundle policy ${f.bundles[i].bundle} failed: ${res.status} ${JSON.stringify(res.data)}`)
  }
  return links
}

// --- Role writes as an admin's device makes them (#3133) ---
//
// Membership is a signed role_grant / role_revoke on the hub chain; there is
// no unsigned member route. These helpers play the admin's device: they read
// the chain, decide what to sign, sign with tests/mocks/hub-chain-mock (pinned
// to the crate) and append — the server validates every link through the
// crate. A 409 (the head moved) re-reads and re-signs.

export interface ChainView {
  links: HubChainLink[]
  /** Bundles with a `policy {kind: bundle}` link. */
  defined: Set<string>
  /** Each user's bundles after every role link. */
  held: Map<string, Set<string>>
}

/** Read `hubId`'s whole chain as `seedHex`, and fold the role links (test-side view; the crate is the verifier). */
export async function readChainViaApi(request: APIRequestContext, hubId: string, seedHex: string): Promise<ChainView> {
  const links: HubChainLink[] = []
  for (;;) {
    const res = await apiGet<{ links: HubChainLink[]; hasMore: boolean }>(request, `/hubs/${hubId}/chain?from=${links.length + 1}`, seedHex)
    if (res.status !== 200) throw new Error(`GET /hubs/${hubId}/chain failed: ${res.status}`)
    links.push(...res.data.links)
    if (!res.data.hasMore || res.data.links.length === 0) break
  }
  const defined = new Set<string>()
  const held = new Map<string, Set<string>>()
  for (const l of links) {
    const b = l.body as Record<string, unknown>
    if (b.type === 'genesis') for (const m of b.members as Array<{ user: string; bundles: string[] }>) held.set(m.user, new Set(m.bundles))
    if (b.type === 'policy' && b.kind === 'bundle') defined.add(b.bundle as string)
    if (b.type === 'role_grant') held.set(b.user as string, new Set([...(held.get(b.user as string) ?? []), b.bundle as string]))
    if (b.type === 'role_revoke') held.get(b.user as string)?.delete(b.bundle as string)
  }
  return { links, defined, held }
}

/**
 * Refuse to act as the shared test admin in a hub whose chain it is not a
 * member of (#4077).
 *
 * A scenario hub (`useScenarioHub`, `foundScenarioHubAs`) is founded by an
 * admin of the scenario's own, so the shared admin holds no bundle in it. A
 * helper that defaults its signer to the shared admin, called for such a hub
 * without the hub's admin seed, would otherwise sign that hub's role links or
 * create its reader groups as a user who does not belong to it — a shape no
 * client produces. This turns that silent fallback into an error naming the fix.
 * Any other signer is left to the server: a non-member admin being refused is
 * what the negative scenarios assert (`signAndAppendViaApi` is their raw path).
 */
export function refuseSharedAdminOutsideItsHub(view: ChainView, hubId: string, signerSeedHex: string): void {
  if (signerSeedHex.toLowerCase() !== ADMIN_SIGNING_SEED) return
  const admin = bytesToHex(ed25519.getPublicKey(hexToBytes(ADMIN_SIGNING_SEED)))
  if ((view.held.get(admin)?.size ?? 0) > 0) return
  throw new Error(
    `hub ${hubId} has an admin of its own and the shared test admin is not a member of it: ` +
    "pass that hub's admin seed (useScenarioHub's `adminSeed`) instead of falling back to the shared admin",
  )
}

type Body = HubChainLink['body']

/** Sign `bodies` in order as `signerSeedHex` on `hubId`'s head and append them; rebuild on a lost race. */
async function appendBodiesViaApi(
  request: APIRequestContext,
  hubId: string,
  signerSeedHex: string,
  decide: (view: ChainView) => Promise<Body[]> | Body[],
): Promise<void> {
  const signer = bytesToHex(ed25519.getPublicKey(hexToBytes(signerSeedHex)))
  const head = await founderHead(request, signerSeedHex)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const view = await readChainViaApi(request, hubId, signerSeedHex)
    refuseSharedAdminOutsideItsHub(view, hubId, signerSeedHex)
    const bodies = await decide(view)
    let prev = view.links[view.links.length - 1]
    let lost = false
    for (const body of bodies) {
      const link = signHubLinkMock({ hub: hubId, seq: prev.seq + 1, prevHash: prev.entryHash, signerUser: signer, signerUserHead: head, body }, signerSeedHex)
      const res = await apiPost(request, `/hubs/${hubId}/chain`, { link }, signerSeedHex)
      if (res.status === 409 && (res.data as { code?: string })?.code === 'chain_head_moved') { lost = true; break }
      if (res.status !== 201) throw new Error(`appending ${body.type} to ${hubId} failed: ${res.status} ${JSON.stringify(res.data)}`)
      prev = link
    }
    if (!lost) return
  }
  throw new Error(`appending to ${hubId}: the head kept moving`)
}

/** The policy bodies defining whichever of `bundleIds` the chain lacks, with the permissions the server names. */
async function missingPolicies(request: APIRequestContext, hubId: string, seedHex: string, view: ChainView, bundleIds: readonly string[]): Promise<Body[]> {
  const missing = [...new Set(bundleIds)].filter(b => !view.defined.has(b))
  if (missing.length === 0) return []
  const res = await apiGet<HubFoundingResponse>(request, `/hubs/${hubId}/bundles`, seedHex)
  if (res.status !== 200) throw new Error(`GET /hubs/${hubId}/bundles failed: ${res.status}`)
  return missing.map(bundle => {
    const def = res.data.bundles.find(b => b.bundle === bundle)
    if (!def) throw new Error(`bundle ${bundle} is not grantable in hub ${hubId}`)
    const permissions = [...def.permissions].sort()
    return { type: 'policy', kind: 'bundle', bundle, permissions, permsHash: bundlePermsHashMock(permissions) }
  })
}

/**
 * Make `user` hold exactly `bundleIds` in `hubId`, signed by `signerSeedHex`
 * (an admin of the hub's chain): define missing bundles, grant what they
 * lack, revoke what they hold beyond it. `[]` removes them from the hub.
 */
export async function setHubMemberBundlesViaChain(
  request: APIRequestContext,
  hubId: string,
  signerSeedHex: string,
  user: string,
  bundleIds: readonly string[],
): Promise<void> {
  await appendBodiesViaApi(request, hubId, signerSeedHex, async view => {
    const held = view.held.get(user) ?? new Set<string>()
    const wanted = new Set(bundleIds)
    return [
      ...(await missingPolicies(request, hubId, signerSeedHex, view, bundleIds)),
      ...[...wanted].filter(b => !held.has(b)).sort().map(bundle => ({ type: 'role_grant', user, bundle }) as Body),
      ...[...held].filter(b => !wanted.has(b)).sort().map(bundle => ({ type: 'role_revoke', user, bundle }) as Body),
    ]
  })
}

/**
 * The anchor an invite into `hubId` carries (#3133): the signer's view of the
 * chain head after defining `bundleIds`, as the inviting admin's device takes it.
 */
export async function inviteAnchorViaChain(
  request: APIRequestContext,
  hubId: string,
  signerSeedHex: string,
  bundleIds: readonly string[],
): Promise<{ hub: string; seq: number; hash: string }> {
  await appendBodiesViaApi(request, hubId, signerSeedHex, view => missingPolicies(request, hubId, signerSeedHex, view, bundleIds))
  const { links } = await readChainViaApi(request, hubId, signerSeedHex)
  const head = links[links.length - 1]
  return { hub: hubId, seq: head.seq, hash: head.entryHash }
}

/**
 * The fields an invite body carries beyond its name, phone and roles (#3133,
 * #3142), as the inviting admin's client produces them: the anchor (this
 * signer's verified head after defining `bundleIds`), the code the inviter chose
 * and the inviter's device signature over `{hub, inviteCodeHash, bundles,
 * anchor, inviter}`. `define: false` signs without first defining the bundles
 * in the chain — for a test whose invite is refused before the server verifies it.
 */
export async function inviteFieldsViaChain(
  request: APIRequestContext,
  hubId: string,
  signerSeedHex: string,
  bundleIds: readonly string[],
  opts: { define?: boolean } = {},
): Promise<{ anchor: { hub: string; seq: number; hash: string }; code: string; inviterSignature: InviterSignature }> {
  const anchor = opts.define === false
    ? await currentAnchor(request, hubId, signerSeedHex)
    : await inviteAnchorViaChain(request, hubId, signerSeedHex, bundleIds)
  const inviter = bytesToHex(ed25519.getPublicKey(hexToBytes(signerSeedHex)))
  const code = crypto.randomUUID()
  const signed = signHubInviteMock({
    hub: hubId,
    code,
    bundles: [...bundleIds],
    anchor: { seq: anchor.seq, hash: anchor.hash },
    inviter,
    inviterUserHead: await founderHead(request, signerSeedHex),
  }, signerSeedHex)
  return { anchor, code, inviterSignature: { inviterDevice: signed.inviterDevice, inviterUserHead: signed.inviterUserHead, sig: signed.sig } }
}

async function currentAnchor(request: APIRequestContext, hubId: string, signerSeedHex: string): Promise<{ hub: string; seq: number; hash: string }> {
  const { links } = await readChainViaApi(request, hubId, signerSeedHex)
  const head = links[links.length - 1]
  return { hub: hubId, seq: head.seq, hash: head.entryHash }
}

/**
 * The grants half of an admin's approval of a pending member
 * (`approvePendingMember`, src/client/lib/admin-jobs.ts): a role_grant for each
 * bundle their invite chose, signed here and never leaving the test process.
 *
 * The approval also rotates every group those grants gave its first member;
 * `admitPendingMemberViaChain` (./v2-keyring-helpers) does both, and is what
 * a suite against the local dev server uses. This half alone is for the live
 * suite: the keyring ops run on the dev server's `/test-crypto/v2` route with
 * the device's seeds, which a deployment does not serve and must never be sent.
 * There, the deployment's own admin clients' `maintain-groups` job rotates.
 */
export async function grantPendingMemberViaChain(
  request: APIRequestContext,
  hubId: string,
  signerSeedHex: string,
  user: string,
): Promise<void> {
  const res = await apiGet<{ members: Array<{ pubkey: string; bundles: string[] }> }>(request, `/hubs/${hubId}/pending-members`, signerSeedHex)
  if (res.status !== 200) throw new Error(`GET /hubs/${hubId}/pending-members failed: ${res.status}`)
  const pending = res.data.members.find(m => m.pubkey === user)
  if (!pending) throw new Error(`${user.slice(0, 8)} is not a pending member of ${hubId}`)
  await setHubMemberBundlesViaChain(request, hubId, signerSeedHex, user, pending.bundles)
}

/**
 * Sign ONE link with `body` as `signerSeedHex` on `hubId`'s current head and
 * append it, returning the server's answer — for a scenario that asserts on a
 * refusal (the crate's code comes back as a 400).
 */
export async function signAndAppendViaApi(
  request: APIRequestContext,
  hubId: string,
  signerSeedHex: string,
  body: HubChainLink['body'],
): Promise<{ status: number; data: unknown }> {
  const signer = bytesToHex(ed25519.getPublicKey(hexToBytes(signerSeedHex)))
  const head = await founderHead(request, signerSeedHex)
  const { links } = await readChainViaApi(request, hubId, signerSeedHex)
  const prev = links[links.length - 1]
  const link = signHubLinkMock({ hub: hubId, seq: prev.seq + 1, prevHash: prev.entryHash, signerUser: signer, signerUserHead: head, body }, signerSeedHex)
  return apiPost(request, `/hubs/${hubId}/chain`, { link }, signerSeedHex)
}
