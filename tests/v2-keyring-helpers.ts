/**
 * A test device's format-2 keyring (#2961), for steps that write what a client
 * seals: hub roles, tags, teams — `hub`-tier documents to the `members` group.
 *
 * The steps run under Node, where the crate's `bun:ffi` binding cannot load,
 * and a JS re-implementation of format 2 would be a second sealer the suite
 * could pass against while the real one differs (#2104). So every operation
 * runs the REAL `group_keys::call` on the dev server (`/api/test-crypto/v2`,
 * op `mockClientCall`) — the same route the desktop IPC mock's `v2_call`
 * forwards to — with the device's seeds and the keyring snapshot carried here.
 *
 * The admin-client jobs a hub admin's app runs (src/client/lib/group-keys.ts:
 * create the reader-purpose groups, grant every member device its epoch) are
 * played by {@link ensureHubGroupsViaApi}; a step that only needs a sealed hub
 * value calls {@link sealHubValueViaApi}, which runs them first.
 *
 * Pure of Playwright fixtures: callers pass an APIRequestContext.
 */
import type { APIRequestContext } from '@playwright/test'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import type { HubChainInput, HubChainLink } from '@protocol/schemas/hub-chain'
import {
  HUB_VALUE_SCHEMA_VERSION,
  MEMBERS_GROUP,
  RESPONDER_GROUPS,
  type CurrentEpochsResponse,
  type GroupGrant,
  type GroupGrantIndexResponse,
  type GroupGrantsResponse,
  type HubTier,
  type V2ClientOps,
} from '@protocol/schemas/sealed'
import type { SigchainLinkRecord } from '@protocol/schemas/sigchain'
import { READER_PURPOSE_PERMISSIONS } from '@shared/permissions'
import { ADMIN_SEED, apiGet, apiPost, devPost } from './api-helpers'
import { founderHead, readChainViaApi } from './hub-chain-helpers'
import { getSigchainViaApi, testDevice } from './identity-helpers'

/**
 * Every purpose group a hub keeps, as the admin client creates them: the
 * reader purposes (the client reads hub-chain-permissions.json
 * `readerPurposes`, which this table is pinned to by
 * hub-chain-permissions-vocabulary.test.ts), then each channel's responders.
 */
const HUB_PURPOSE_GROUPS: ReadonlyArray<{ kind: 'purpose'; subject: string }> = [
  ...Object.keys(READER_PURPOSE_PERMISSIONS).sort().map(subject => ({ kind: 'purpose' as const, subject })),
  ...RESPONDER_GROUPS,
]

/** Each device's keyring snapshot, by signing seed: the crate's own state, carried between calls. */
const snapshots = new Map<string, unknown>()

/** One `group_keys::call` on `seedHex`'s device keyring. Throws `code: message` like the apps' bindings. */
export async function v2CallViaApi<K extends keyof V2ClientOps>(
  request: APIRequestContext,
  seedHex: string,
  op: K,
  req: V2ClientOps[K]['request'],
): Promise<V2ClientOps[K]['answer']> {
  const device = testDevice(seedHex)
  const res = await devPost<{ answer?: V2ClientOps[K]['answer']; error?: string; snapshot: unknown; code?: string }>(request, '/test-crypto/v2', {
    op: 'mockClientCall',
    device: {
      signingSeed: seedHex,
      encryptionSeed: bytesToHex(device.encryptionSeed),
      kemSeed: bytesToHex(device.kemSeed),
    },
    user: device.signingPubkeyHex,
    snapshot: snapshots.get(seedHex) ?? { hubs: [] },
    request: { op, ...req },
  })
  if (res.status !== 200) throw new Error(`${res.data.code ?? res.status}: ${res.data.error ?? JSON.stringify(res.data)}`)
  snapshots.set(seedHex, res.data.snapshot)
  if (res.data.error !== undefined) throw new Error(res.data.error)
  return res.data.answer as V2ClientOps[K]['answer']
}

function toCrateLink(record: SigchainLinkRecord) {
  return {
    id: record.id,
    seq: record.seqNo,
    prevHash: record.prevHash === '' ? null : record.prevHash,
    entryHash: record.hash,
    signerDeviceId: record.signerDeviceId,
    signerPubkey: record.signerPubkey,
    signature: record.signature,
    timestamp: record.timestamp,
    payloadJson: JSON.stringify(record.payload),
  }
}

/** The verifier input for `hubId` as a client assembles it: the hub chain and every user chain it names. */
async function chainInputViaApi(request: APIRequestContext, hubId: string, seedHex: string): Promise<HubChainInput> {
  const { links } = await readChainViaApi(request, hubId, seedHex)
  const named = await devPost<{ users?: string[]; error?: string }>(request, '/test-crypto/hub-chain', { op: 'usersNamed', links })
  if (named.status !== 200 || !named.data.users) throw new Error(`usersNamed failed: ${named.status} ${JSON.stringify(named.data)}`)
  const userChains = (await Promise.all(named.data.users.map(u => getSigchainViaApi(request, u, seedHex))))
    .map(chain => chain.map(toCrateLink))
    .filter(chain => chain.length > 0)
  return { links, userChains } as HubChainInput
}

/** Load `hubId`'s chain into `seedHex`'s keyring and adopt the grants addressed to its devices. */
export async function loadHubKeyringViaApi(request: APIRequestContext, hubId: string, seedHex: string = ADMIN_SEED): Promise<void> {
  await v2CallViaApi(request, seedHex, 'loadHub', { chain: await chainInputViaApi(request, hubId, seedHex) })
  const res = await apiGet<GroupGrantsResponse>(request, `/hubs/${hubId}/keys/grants`, seedHex)
  if (res.status !== 200) throw new Error(`GET /hubs/${hubId}/keys/grants failed: ${res.status} ${JSON.stringify(res.data)}`)
  const { alerts } = await v2CallViaApi(request, seedHex, 'adoptGrants', { hub: hubId, grants: res.data.grants })
  if (alerts.length > 0) throw new Error(`hub ${hubId}: grants refused: ${alerts.map(a => a.code).join(', ')}`)
}

/**
 * Play the admin client's jobs on `hubId` as `seedHex` (an admin of its chain):
 * create every missing reader-purpose group, then grant every epoch this
 * device holds to every member device that lacks it. Leaves the keyring loaded.
 */
export async function ensureHubGroupsViaApi(request: APIRequestContext, hubId: string, seedHex: string = ADMIN_SEED): Promise<void> {
  const signerUserHead = await founderHead(request, seedHex)
  await loadHubKeyringViaApi(request, hubId, seedHex)
  for (;;) {
    const epochs = await apiGet<CurrentEpochsResponse>(request, `/hubs/${hubId}/keys/epochs`, seedHex)
    if (epochs.status !== 200) throw new Error(`GET /hubs/${hubId}/keys/epochs failed: ${epochs.status} ${JSON.stringify(epochs.data)}`)
    const missing = HUB_PURPOSE_GROUPS.find(t => !epochs.data.groups.some(g => g.kind === t.kind && g.subject === t.subject))
    if (missing === undefined) break
    const link: HubChainLink = await v2CallViaApi(request, seedHex, 'rotateGroup', {
      hub: hubId, signerUserHead, target: missing, reason: 'create',
    })
    const appended = await apiPost(request, `/hubs/${hubId}/chain`, { link }, seedHex)
    if (appended.status !== 201) throw new Error(`appending the ${missing.subject} group to ${hubId} failed: ${appended.status} ${JSON.stringify(appended.data)}`)
    await loadHubKeyringViaApi(request, hubId, seedHex)
  }
  await grantPendingEpochsViaApi(request, hubId, seedHex)
}

/** The pending-grant job: grant every epoch `seedHex` holds to each member device that has none. */
export async function grantPendingEpochsViaApi(request: APIRequestContext, hubId: string, seedHex: string = ADMIN_SEED): Promise<GroupGrant[]> {
  const index = await apiGet<GroupGrantIndexResponse>(request, `/hubs/${hubId}/keys/grants/index`, seedHex)
  if (index.status !== 200) throw new Error(`GET /hubs/${hubId}/keys/grants/index failed: ${index.status} ${JSON.stringify(index.data)}`)
  const { grants } = await v2CallViaApi(request, seedHex, 'pendingGrants', { hub: hubId, existing: index.data.existing })
  if (grants.length > 0) {
    const stored = await apiPost(request, `/hubs/${hubId}/keys/grants`, { grants }, seedHex)
    if (stored.status !== 200 && stored.status !== 201) throw new Error(`POST /hubs/${hubId}/keys/grants failed: ${stored.status} ${JSON.stringify(stored.data)}`)
  }
  return grants
}

/**
 * Seal a hub-vocabulary value (a hub role's `{name, description}`, a tag, a
 * team) as `seedHex`'s device does: the `hub` tier of `(hubId, typeRef,
 * docId)`, to the `members` group's current epoch, with a fresh DEK.
 */
export async function sealHubValueViaApi(
  request: APIRequestContext,
  hubId: string,
  typeRef: string,
  docId: string,
  value: unknown,
  seedHex: string = ADMIN_SEED,
): Promise<HubTier> {
  await ensureHubGroupsViaApi(request, hubId, seedHex)
  const sealed = await v2CallViaApi(request, seedHex, 'sealTier', {
    doc: { hub: hubId, typeRef, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION },
    tier: 'hub',
    plaintextHex: bytesToHex(utf8ToBytes(JSON.stringify(value))),
    groups: [MEMBERS_GROUP],
  })
  return sealed as HubTier
}

/** Open a hub-vocabulary value with `seedHex`'s device keyring (after loading the hub and adopting its grants). */
export async function openHubValueViaApi<T>(
  request: APIRequestContext,
  hubId: string,
  typeRef: string,
  docId: string,
  sealed: { format: number; blob: string; headers: HubTier['headers'] },
  seedHex: string = ADMIN_SEED,
): Promise<T> {
  await loadHubKeyringViaApi(request, hubId, seedHex)
  const { plaintextHex } = await v2CallViaApi(request, seedHex, 'openTier', {
    format: sealed.format,
    doc: { hub: hubId, typeRef, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION },
    tier: 'hub',
    blob: sealed.blob,
    headers: sealed.headers,
  })
  return JSON.parse(new TextDecoder().decode(hexToBytes(plaintextHex))) as T
}

