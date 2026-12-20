/**
 * Chain-signed fixtures for the `/api/test-*` dev surface and the sample
 * seeder (#3139).
 *
 * Production has no unsigned write of a hub role (#3133): a hub is founded by
 * its founder's signed genesis and every member joins through a signed
 * `role_grant` on the hub authority chain, and `users.hub_roles` is only the
 * cache the chain's state writes. A fixture hub is built from identities whose
 * SEEDS the fixture holds (the test admin's `ADMIN_SEED`, the in-process sample
 * identities, the declarative seed's `adminSeed`), so it signs exactly the links
 * a client's device would: through the crate (`signingMessage` → Ed25519 →
 * `assemble`), appended through the same `HubChainService` path every client
 * write takes, which validates each link through the crate again.
 *
 * What it adds beyond the clients' code is only the identity bootstrap: the
 * crate refuses a link whose signer has no user chain, so a seed that has none
 * gets one built by the crate (`importedIdentityInit`) before it signs.
 *
 * Reached only from `devRouteDenied`-guarded routes and the sample seeder
 * (which itself refuses unless `devSurfacesEnabled`).
 */
import { eq } from 'drizzle-orm'
import { ed25519PubkeyFromSeed, ed25519Sign, hubChainCall, importedIdentityInit } from '@llamenos/crypto/ffi'
import type { ChainHead, HubChainLink, LinkIntent, UnsignedHubLink } from '@protocol/schemas/hub-chain'
import type { Hub } from '@shared/types'
import { CATALOG_VERSION, DEFAULT_ROLES, catalogVersionOf, expandPermissions } from '@shared/permissions'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import type { Database } from '../db'
import { users } from '../db/schema'
import { hubFounderRoleIds, hubGrantableRoleIds, loadRoleCatalog } from '../lib/hub-admin'
import { loadCrateSigchain, type CryptoKeysService } from './crypto-keys'
import type { HubChainService } from './hub-chain'
import type { HubService } from './hubs'
import { ServiceError } from './service-error'

/**
 * The device id a fixture identity's first device carries: the one
 * `tests/identity-helpers.ts` `testDevice(seed)` and Android's `SimulationClient`
 * name, so every harness that initialises or later extends the chain agrees.
 */
const fixtureDeviceId = (pubkey: string): string => `test-device-${pubkey.slice(0, 12)}`

/** Appends retried when a concurrent fixture write moved the head. */
const APPEND_ATTEMPTS = 3

function pubkeyOf(seedHex: string): string {
  return bytesToHex(ed25519PubkeyFromSeed(hexToBytes(seedHex)))
}

/**
 * The link meaning `intent` on top of `prev` (`null` for a genesis), signed by
 * the device whose Ed25519 seed is `seedHex`. The crate derives every signed
 * field — `seq`, `prevHash`, the sorted sets, `permsHash` — from the intent
 * (`build`), and hashes and assembles the link, so this holds no link layout.
 */
function signIntent(
  hub: string,
  prev: ChainHead | null,
  signerUserHead: ChainHead,
  intent: LinkIntent,
  seedHex: string,
): HubChainLink {
  const seed = hexToBytes(seedHex)
  const unsigned: UnsignedHubLink = hubChainCall('build', { hub, prev, signerUser: pubkeyOf(seedHex), signerUserHead, intent })
  const signerDevice = bytesToHex(ed25519PubkeyFromSeed(seed))
  const { message } = hubChainCall('signingMessage', { unsigned, signerDevice })
  const sig = bytesToHex(ed25519Sign(seed, hexToBytes(message)))
  return hubChainCall('assemble', { unsigned, signerDevice, sig })
}

export class DevFixtureService {
  constructor(
    private readonly db: Database,
    private readonly parts: { hubs: HubService; hubChain: HubChainService; cryptoKeys: CryptoKeysService },
  ) {}

  /**
   * Give the identity `seedHex` its user chain if it has none — the genesis
   * (`user_init`), its PUK envelope, then the `puk_epoch` claiming it, in the
   * order a client uploads them — and return its head. The `users` row must
   * exist already. Idempotent.
   */
  async ensureUserChain(seedHex: string): Promise<ChainHead> {
    const user = pubkeyOf(seedHex)
    const existing = await loadCrateSigchain(this.db, user)
    if (existing.length > 0) {
      const last = existing[existing.length - 1]
      return { seq: last.seq, hash: last.entryHash }
    }
    const [row] = await this.db.select({ pubkey: users.pubkey }).from(users).where(eq(users.pubkey, user)).limit(1)
    if (!row) throw new ServiceError(404, `Fixture identity ${user.slice(0, 8)}… has no user row to give a chain to`)

    const init = importedIdentityInit(hexToBytes(seedHex), fixtureDeviceId(user), new Date().toISOString())
    const toBody = (link: typeof init.genesis, linkType: 'genesis' | 'puk_epoch') => ({
      seqNo: link.seq,
      linkType,
      payload: JSON.parse(link.payloadJson) as Record<string, unknown>,
      signature: link.signature,
      prevHash: link.prevHash,
      hash: link.entryHash,
      signerDeviceId: link.signerDeviceId,
      signerPubkey: link.signerPubkey,
      timestamp: link.timestamp,
    })
    await this.parts.cryptoKeys.appendSigchainLink(user, toBody(init.genesis, 'genesis'))
    // The envelope is stored before the chain claims the PUK, as a client does.
    await this.parts.cryptoKeys.distributePukEnvelopes(user, [{
      deviceId: init.genesis.signerDeviceId,
      generation: init.pukGeneration,
      envelope: init.pukEnvelope,
    }])
    const epoch = await this.parts.cryptoKeys.appendSigchainLink(user, toBody(init.pukEpoch, 'puk_epoch'))
    return { seq: epoch.seqNo, hash: epoch.hash }
  }

  /**
   * The bundle definitions a hub's role links may name: `{bundle, permissions}`,
   * permissions sorted, expanded at the catalogue version the hub's chain is at
   * (a new hub: the newest, which its genesis pins) — #3648.
   */
  private async grantableBundles(hubId: string | null, only?: readonly string[]): Promise<Array<{ bundle: string; permissions: string[] }>> {
    const state = hubId === null ? null : await this.parts.hubChain.state(hubId)
    const catalogVersion = state ? catalogVersionOf(state) : CATALOG_VERSION
    const catalog = await loadRoleCatalog(this.db)
    const known = new Set(catalog.map(r => r.id))
    const defs = [...catalog, ...DEFAULT_ROLES.filter(r => !known.has(r.id))]
    const ids = hubId === null
      ? hubFounderRoleIds(catalog)
      : hubGrantableRoleIds(only ?? defs.map(r => r.id), catalog, hubId)
    return ids.map(bundle => ({
      bundle,
      permissions: [...expandPermissions(defs.find(r => r.id === bundle)?.permissions ?? [], catalogVersion)].sort(),
    }))
  }

  private policyIntent(def: { bundle: string; permissions: string[] }): LinkIntent {
    return { type: 'bundlePolicy', bundle: def.bundle, permissions: def.permissions }
  }

  /**
   * Found `hub` with a signed genesis by the identity `founderSeedHex`, as its
   * client does (#2963): the genesis names the founder's user-chain head, the
   * hub is created with it, and the founder then commits each founder bundle's
   * permissions in a `policy {kind: bundle}` link. The founder's `users` row
   * must exist.
   */
  async foundHub(hub: Hub, founderSeedHex: string): Promise<{ hub: Hub }> {
    const founder = pubkeyOf(founderSeedHex)
    const head = await this.ensureUserChain(founderSeedHex)
    const bundles = await this.grantableBundles(null)
    const genesis = signIntent(hub.id, null, head, { type: 'genesis', bundles: bundles.map(b => b.bundle) }, founderSeedHex)
    const created = await this.parts.hubs.createHub(hub, { pubkey: founder, genesis })
    await this.appendIntents(hub.id, founderSeedHex, bundles.map(b => this.policyIntent(b)))
    return created
  }

  /**
   * Make `user` hold exactly `bundleIds` in `hubId`, signed by `signerSeedHex`
   * (a member of the hub's chain who may manage roles): define the bundles the
   * chain lacks, grant what `user` lacks, revoke what they hold beyond it.
   * `[]` removes them from the hub.
   */
  async setMemberBundles(hubId: string, signerSeedHex: string, user: string, bundleIds: readonly string[]): Promise<void> {
    await this.appendIntents(hubId, signerSeedHex, async (defined, held) => {
      const wanted = new Set(bundleIds)
      const missing = [...wanted].filter(b => !defined.has(b))
      const defs = missing.length > 0 ? await this.grantableBundles(hubId, missing) : []
      const unknown = missing.filter(b => !defs.some(d => d.bundle === b))
      if (unknown.length > 0) throw new ServiceError(400, `Bundle ${unknown.join(', ')} is not grantable in hub ${hubId}`)
      const mine = held.get(user) ?? new Set<string>()
      return [
        ...defs.map(d => this.policyIntent(d)),
        ...[...wanted].filter(b => !mine.has(b)).sort().map((bundle): LinkIntent => ({ type: 'roleGrant', user, bundle })),
        ...[...mine].filter(b => !wanted.has(b)).sort().map((bundle): LinkIntent => ({ type: 'roleRevoke', user, bundle })),
      ]
    })
  }

  /**
   * Sign `intents` in order as `signerSeedHex` on `hubId`'s head and append
   * them. `intents` may be decided from the chain's folded view (which bundles
   * it defines, what each user holds), re-decided when a concurrent append moved
   * the head.
   */
  private async appendIntents(
    hubId: string,
    signerSeedHex: string,
    intents: LinkIntent[] | ((defined: Set<string>, held: Map<string, Set<string>>) => Promise<LinkIntent[]>),
  ): Promise<void> {
    const signerUserHead = await this.ensureUserChain(signerSeedHex)
    for (let attempt = 1; attempt <= APPEND_ATTEMPTS; attempt++) {
      const links = await this.parts.hubChain.allLinks(this.db, hubId)
      if (links.length === 0) throw new ServiceError(409, `Hub ${hubId} has no chain to sign into`)
      const decided = typeof intents === 'function' ? await intents(...definedAndHeld(links)) : intents
      let head: ChainHead = { seq: links[links.length - 1].seq, hash: links[links.length - 1].entryHash }
      let lost = false
      for (const intent of decided) {
        const link = signIntent(hubId, head, signerUserHead, intent, signerSeedHex)
        try {
          await this.parts.hubChain.append(hubId, link)
        } catch (e) {
          if (e instanceof ServiceError && e.code === 'chain_head_moved') { lost = true; break }
          throw e
        }
        head = { seq: link.seq, hash: link.entryHash }
      }
      if (!lost) return
    }
    throw new ServiceError(409, `Appending to hub ${hubId}: the head kept moving`, 'chain_head_moved')
  }
}

/** The bundles a chain defines and what each user holds after every role link — a fixture-side fold; the crate is the verifier. */
function definedAndHeld(links: readonly HubChainLink[]): [Set<string>, Map<string, Set<string>>] {
  const defined = new Set<string>()
  const held = new Map<string, Set<string>>()
  for (const l of links) {
    const b = l.body as Record<string, unknown>
    if (b.type === 'genesis') for (const m of b.members as Array<{ user: string; bundles: string[] }>) held.set(m.user, new Set(m.bundles))
    if (b.type === 'policy' && b.kind === 'bundle') defined.add(b.bundle as string)
    if (b.type === 'role_grant') held.set(b.user as string, new Set([...(held.get(b.user as string) ?? []), b.bundle as string]))
    if (b.type === 'role_revoke') held.get(b.user as string)?.delete(b.bundle as string)
  }
  return [defined, held]
}
