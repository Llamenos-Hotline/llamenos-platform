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
import { ed25519PubkeyFromSeed, ed25519Sign, hubChainCall, importedIdentityInit, v2ServerCallJson } from '@llamenos/crypto/ffi'
import type { ChainHead, HubChainLink, LinkIntent, UnsignedHubLink } from '@protocol/schemas/hub-chain'
import { HUB_VALUE_SCHEMA_VERSION, MEMBERS_GROUP, type GroupGrant, type GroupRef, type HubTier, type HubValueType, type StoredSealedTier, type V2ClientStepOps } from '@protocol/schemas/sealed'
import type { Hub } from '@shared/types'
import { CATALOG_VERSION, DEFAULT_ROLES, catalogVersionOf, expandPermissions, hubPurposeGroups } from '@shared/permissions'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import type { Database } from '../db'
import { users } from '../db/schema'
import { hubFounderRoleIds, hubGrantableRoleIds, loadRoleCatalog } from '../lib/hub-admin'
import { loadCrateSigchain, type CryptoKeysService } from './crypto-keys'
import type { HubChainService } from './hub-chain'
import type { GroupKeysService } from './group-keys'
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
    private readonly parts: { hubs: HubService; hubChain: HubChainService; cryptoKeys: CryptoKeysService; groupKeys: GroupKeysService },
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
    // It names its seed by the key the epoch claims (#4083).
    const epochBody = toBody(init.pukEpoch, 'puk_epoch')
    await this.parts.cryptoKeys.distributePukEnvelopes(user, [{
      deviceId: init.genesis.signerDeviceId,
      generation: init.pukGeneration,
      envelope: init.pukEnvelope,
      dhPubkey: String(epochBody.payload.dhPubkey),
    }])
    const epoch = await this.parts.cryptoKeys.appendSigchainLink(user, epochBody)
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
   * Play the group jobs the apps run (#2961; `src/client/lib/group-keys.ts`),
   * through the real crate keyring, for the groups a fixture seals content to:
   * the hub admin `adminSeedHex` creates each missing purpose group in
   * `purposes`, each member in `memberSeedHexes` creates their own user group,
   * and each grants what its keyring holds to every member device that lacks
   * it. Purpose groups the fixture does not seal to are left to the admin's
   * app, which creates every one it is missing on first open (`maintain-groups`)
   * — each group here is a signed, server-verified chain append.
   */
  async ensureReaderGroups(hubId: string, adminSeedHex: string, memberSeedHexes: readonly string[], purposes: readonly GroupRef[]): Promise<void> {
    const keyring = await this.keyringFor(hubId, adminSeedHex)
    const adminHead = await this.ensureUserChain(adminSeedHex)
    const existing = (await this.parts.groupKeys.currentEpochs(hubId)).groups
    const has = (ref: GroupRef) => existing.some(g => 'group' in ref ? g.group === ref.group : g.kind === ref.kind && g.subject === ref.subject)
    for (const target of purposes) {
      if (has(target)) continue
      await this.appendKeyringLink(hubId, keyring, adminHead, target)
    }
    const members = [...new Set([adminSeedHex, ...memberSeedHexes])]
    const memberKeyrings = new Map<string, FixtureKeyring>([[adminSeedHex, keyring]])
    for (const seed of members) {
      const own = memberKeyrings.get(seed) ?? await this.keyringFor(hubId, seed)
      memberKeyrings.set(seed, own)
      const target: GroupRef = { kind: 'user', subject: own.user }
      if (has(target)) continue
      await this.appendKeyringLink(hubId, own, await this.ensureUserChain(seed), target)
    }
    for (const own of memberKeyrings.values()) {
      own.call('loadHub', { chain: await this.parts.groupKeys.chainInput(this.db, hubId) })
      const index = await this.parts.groupKeys.grantIndex(hubId)
      const { grants } = own.call('pendingGrants', { hub: hubId, existing: index })
      if (grants.length > 0) await this.parts.groupKeys.putGrants(hubId, own.user, grants as GroupGrant[])
    }
  }

  /**
   * The groups founding a hub creates, as the founder's app creates them right
   * after its bundle policies (`completeFounding`, src/client/lib/hub-chain.ts;
   * #4000): every purpose group the hub's chain is at the catalogue version
   * for ({@link hubPurposeGroups}), each made by `founderSeedHex`'s keyring and
   * granted to every member device. The founder's own user group comes with
   * them, as the founder's admin jobs make it on the same pass.
   */
  async createFoundingGroups(hubId: string, founderSeedHex: string): Promise<void> {
    const catalogVersion = await this.parts.hubChain.catalogVersion(hubId)
    await this.ensureReaderGroups(hubId, founderSeedHex, [], hubPurposeGroups(catalogVersion))
  }

  /**
   * Seal a hub-vocabulary value as the hub admin `adminSeedHex`'s app does
   * (`sealHubValue`, src/client/lib/group-keys.ts): the `hub` tier of
   * `(hubId, typeRef, docId)`, to the `members` group's current epoch, under a
   * fresh DEK. The `members` group is ensured first, which grants its epoch to
   * every member device that lacks one — so a member app opens what this seals.
   */
  async sealHubValue(hubId: string, adminSeedHex: string, typeRef: HubValueType, docId: string, value: unknown): Promise<HubTier> {
    await this.ensureReaderGroups(hubId, adminSeedHex, [], [MEMBERS_GROUP])
    // ensureReaderGroups leaves this keyring loaded at the chain's current head.
    return (await this.keyringFor(hubId, adminSeedHex)).call('sealTier', {
      doc: { hub: hubId, typeRef, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION },
      tier: 'hub',
      plaintextHex: bytesToHex(new TextEncoder().encode(JSON.stringify(value))),
      groups: [MEMBERS_GROUP],
    }) as HubTier
  }

  /**
   * Open a stored hub-vocabulary value with the hub admin `adminSeedHex`'s
   * fixture keyring — a holder of every `members` epoch that keyring created —
   * as any other member would. Throws the crate's error when it does not open.
   */
  async openHubValue(hubId: string, adminSeedHex: string, typeRef: HubValueType, docId: string, sealed: StoredSealedTier): Promise<unknown> {
    const keyring = await this.keyringFor(hubId, adminSeedHex)
    keyring.call('loadHub', { chain: await this.parts.groupKeys.chainInput(this.db, hubId) })
    const { plaintextHex } = keyring.call('openTier', {
      format: sealed.format,
      doc: { hub: hubId, typeRef, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION },
      tier: 'hub',
      blob: sealed.blob,
      headers: sealed.headers,
    })
    return JSON.parse(new TextDecoder().decode(hexToBytes(plaintextHex)))
  }

  /**
   * Each seed's fixture keyring for each hub, kept for the life of this process,
   * as an app keeps its keyring for its session. An epoch a keyring created is held
   * by it alone (no fixture device is on a user chain, so none is granted to it). A
   * keyring made fresh per call would forget every epoch an earlier call created,
   * and could never grant them to a device that joins later: a mobile app's own
   * device, enrolled after a scenario hub's groups exist.
   *
   * One keyring per hub, not per seed: a keyring's snapshot carries every hub it
   * has loaded and crosses the crate boundary on every call, so a seed shared by
   * every scenario (the test admin) would slow each call as the run's hubs piled up.
   */
  private readonly keyrings = new Map<string, FixtureKeyring>()

  /**
   * The keyring of `seedHex` for `hubId`. A hub id that is purged and founded again
   * (the sample hub is, on every seed) starts a new chain, and the crate refuses to
   * load a chain that does not contain the head a keyring holds: one that ends
   * before it is `head_behind`, one with another link at its seq is `chain_fork`.
   * The new chain can be as long as the old one or longer, so length alone does not
   * tell them apart. An app whose hub was wiped starts over, so a keyring whose head
   * is not on the stored chain is replaced.
   */
  private async keyringFor(hubId: string, seedHex: string): Promise<FixtureKeyring> {
    const key = `${hubId}:${seedHex}`
    let keyring = this.keyrings.get(key)
    const held = keyring?.loadedHead
    if (held) {
      const links = await this.parts.hubChain.allLinks(this.db, hubId)
      if (links.find(l => l.seq === held.seq)?.entryHash !== held.hash) keyring = undefined
    }
    if (!keyring) {
      keyring = new FixtureKeyring(seedHex)
      this.keyrings.set(key, keyring)
    }
    return keyring
  }

  /**
   * `rotateGroup` with reason `create` in `keyring`, appended with its grants
   * in one transaction, as the app appends a rotation (#3247).
   */
  private async appendKeyringLink(hubId: string, keyring: FixtureKeyring, signerUserHead: ChainHead, target: GroupRef): Promise<void> {
    for (let attempt = 1; attempt <= APPEND_ATTEMPTS; attempt++) {
      keyring.call('loadHub', { chain: await this.parts.groupKeys.chainInput(this.db, hubId) })
      const { link, grants } = keyring.call('rotateGroup', { hub: hubId, signerUserHead, target, reason: 'create' })
      try {
        await this.parts.hubChain.append(hubId, link, { grants })
        return
      } catch (e) {
        if (!(e instanceof ServiceError && e.code === 'chain_head_moved')) throw e
      }
    }
    throw new ServiceError(409, `Appending to hub ${hubId}: the head kept moving`, 'chain_head_moved')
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

/**
 * One fixture identity's format-2 keyring, run by the crate's own client op
 * surface (`group_keys::call` via `mockClientCall`, the route the desktop IPC
 * mock uses) with the state carried between calls. The device's X25519 and
 * X-Wing seeds are fresh: the keyring only creates groups and grants them, so
 * it never opens a grant addressed to the fixture's registered device.
 */
class FixtureKeyring {
  readonly user: string
  private snapshot: unknown = { hubs: [] }
  /** The head the crate holds this keyring to: the head of the last chain it loaded. */
  loadedHead: ChainHead | null = null
  private readonly device: { signingSeed: string; encryptionSeed: string; kemSeed: string }

  constructor(seedHex: string) {
    this.user = pubkeyOf(seedHex)
    const fresh = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
    this.device = { signingSeed: seedHex, encryptionSeed: fresh(), kemSeed: fresh() }
  }

  call<K extends keyof V2ClientStepOps>(op: K, request: V2ClientStepOps[K]['request']): V2ClientStepOps[K]['answer'] {
    const out = JSON.parse(v2ServerCallJson(JSON.stringify({
      op: 'mockClientCall', device: this.device, user: this.user, snapshot: this.snapshot, request: { op, ...request },
    }))) as { answer?: V2ClientStepOps[K]['answer']; error?: string; code?: string; snapshot: unknown }
    this.snapshot = out.snapshot
    if (op === 'loadHub' && out.error === undefined) {
      this.loadedHead = (out.answer as V2ClientStepOps['loadHub']['answer']).head
    }
    if (out.error !== undefined) throw new ServiceError(400, `${out.code ?? 'invalid_input'}: ${out.error}`)
    return out.answer as V2ClientStepOps[K]['answer']
  }
}
