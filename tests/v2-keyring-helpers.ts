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
 * value calls {@link sealHubValueViaApi}, which runs them for the `members` group alone.
 *
 * Pure of Playwright fixtures: callers pass an APIRequestContext.
 */
import type { APIRequestContext } from '@playwright/test'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import type { HubChainInput } from '@protocol/schemas/hub-chain'
import {
  HUB_VALUE_SCHEMA_VERSION,
  MEMBERS_GROUP,
  RESPONDER_GROUPS,
  type CurrentEpochsResponse,
  type GroupGrant,
  type GroupGrantIndexResponse,
  type GroupGrantsResponse,
  type HubTier,
  type SealedTier,
  type ThreadGeneration,
  type ThreadGenerationsResponse,
  type V2ClientStepOps,
  messageDocRef,
  threadReadersFor,
} from '@protocol/schemas/sealed'
import type { SigchainLinkRecord } from '@protocol/schemas/sigchain'
import { READER_PURPOSE_PERMISSIONS } from '@shared/permissions'
import { ADMIN_SEED, apiGet, apiPost, devPost } from './api-helpers'
import { founderHead, grantPendingMemberViaChain, readChainViaApi } from './hub-chain-helpers'
import { getSigchainViaApi, testDevice, type TestDevice } from './identity-helpers'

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

/**
 * Each device's keyring snapshot for each hub, by `signing seed:hub`: the
 * crate's own state, carried between calls.
 *
 * One snapshot per hub, not per seed — as `DevFixtureService` keeps its
 * keyrings. A snapshot carries every hub it has loaded and crosses the dev
 * route whole on every call, where the server parses it in a synchronous FFI
 * call. The test admin acts in every scenario's hub, so one snapshot per seed
 * grew by every hub a worker had touched: ~35 KB at the start of a run, ~740 KB
 * sixty-five scenarios in, each call paying for all of it while the call blocked
 * every other worker's request — the backend BDD suite went from 8 to over 15
 * minutes (#3247). Every op names exactly one hub ({@link hubOf}), so a keyring
 * per hub holds everything any op on that hub reads.
 */
const snapshots = new Map<string, unknown>()

/** The hub a keyring op acts in: every `V2ClientStepOps` request names exactly one. */
function hubOf(req: V2ClientStepOps[keyof V2ClientStepOps]['request']): string {
  if ('hub' in req) return req.hub
  if ('doc' in req) return req.doc.hub
  if ('wrap' in req) return req.wrap.hub
  const hub = req.chain.links[0]?.hub
  if (hub === undefined) throw new Error('loadHub: the chain has no links, so it names no hub')
  return hub
}

/** Each seed's test device; the X-Wing keygen is not free and a seed's device never changes. */
const devices = new Map<string, TestDevice>()
function deviceOf(seedHex: string): TestDevice {
  let device = devices.get(seedHex)
  if (!device) {
    device = testDevice(seedHex)
    devices.set(seedHex, device)
  }
  return device
}

/**
 * A linked device's user — the genesis signing key of the user chain whose
 * `device_add` names it — by the device's signing seed. A first device IS its
 * user's genesis key, so it needs no entry.
 */
const linkedUsers = new Map<string, string>()

/** Record that `seedHex`'s device is a linked device of `userPubkey` (its keyring's user from now on). */
export function registerLinkedDevice(seedHex: string, userPubkey: string): void {
  linkedUsers.set(seedHex, userPubkey)
}

/** One `group_keys::call` on `seedHex`'s device keyring. Throws `code: message` like the apps' bindings. */
export async function v2CallViaApi<K extends keyof V2ClientStepOps>(
  request: APIRequestContext,
  seedHex: string,
  op: K,
  req: V2ClientStepOps[K]['request'],
): Promise<V2ClientStepOps[K]['answer']> {
  const device = deviceOf(seedHex)
  const keyring = `${seedHex}:${hubOf(req)}`
  const res = await devPost<{ answer?: V2ClientStepOps[K]['answer']; error?: string; snapshot: unknown; code?: string }>(request, '/test-crypto/v2', {
    op: 'mockClientCall',
    device: {
      signingSeed: seedHex,
      encryptionSeed: bytesToHex(device.encryptionSeed),
      kemSeed: bytesToHex(device.kemSeed),
    },
    user: linkedUsers.get(seedHex) ?? device.signingPubkeyHex,
    snapshot: snapshots.get(keyring) ?? { hubs: [] },
    request: { op, ...req },
  })
  if (res.status !== 200) throw new Error(`${res.data.code ?? res.status}: ${res.data.error ?? JSON.stringify(res.data)}`)
  snapshots.set(keyring, res.data.snapshot)
  if (res.data.error !== undefined) throw new Error(res.data.error)
  return res.data.answer as V2ClientStepOps[K]['answer']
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

/**
 * Load `hubId`'s chain into `seedHex`'s keyring and adopt the grants addressed
 * to its device. `authSeed` signs the requests: the device itself, except for
 * a linked device, which the server cannot authenticate until device linking
 * lands (K-E, #2975) — its user's first device fetches for it. What is fetched
 * is public chain state and per-user grants; the crate adopts only the grants
 * addressed to this device's own X-Wing key, each through all four checks.
 */
export async function loadHubKeyringViaApi(request: APIRequestContext, hubId: string, seedHex: string = ADMIN_SEED, authSeed: string = seedHex): Promise<void> {
  await v2CallViaApi(request, seedHex, 'loadHub', { chain: await chainInputViaApi(request, hubId, authSeed) })
  const res = await apiGet<GroupGrantsResponse>(request, `/hubs/${hubId}/keys/grants`, authSeed)
  if (res.status !== 200) throw new Error(`GET /hubs/${hubId}/keys/grants failed: ${res.status} ${JSON.stringify(res.data)}`)
  const { alerts } = await v2CallViaApi(request, seedHex, 'adoptGrants', { hub: hubId, grants: res.data.grants })
  if (alerts.length > 0) throw new Error(`hub ${hubId}: grants refused: ${alerts.map(a => a.code).join(', ')}`)
}

/**
 * Play the admin client's jobs on `hubId` as `seedHex` (an admin of its chain):
 * create each of `purposes` the hub is missing — by default every purpose group
 * the admin app keeps — then grant every epoch this device holds to every
 * member device that lacks it. Leaves the keyring loaded.
 */
export async function ensureHubGroupsViaApi(
  request: APIRequestContext,
  hubId: string,
  seedHex: string = ADMIN_SEED,
  purposes: ReadonlyArray<{ kind: 'purpose'; subject: string }> = HUB_PURPOSE_GROUPS,
): Promise<void> {
  const signerUserHead = await founderHead(request, seedHex)
  await loadHubKeyringViaApi(request, hubId, seedHex)
  for (;;) {
    const epochs = await apiGet<CurrentEpochsResponse>(request, `/hubs/${hubId}/keys/epochs`, seedHex)
    if (epochs.status !== 200) throw new Error(`GET /hubs/${hubId}/keys/epochs failed: ${epochs.status} ${JSON.stringify(epochs.data)}`)
    const missing = purposes.find(t => !epochs.data.groups.some(g => g.kind === t.kind && g.subject === t.subject))
    if (missing === undefined) break
    const { link, grants } = await v2CallViaApi(request, seedHex, 'rotateGroup', {
      hub: hubId, signerUserHead, target: missing, reason: 'create',
    })
    // With its grants, as the app appends a rotation (#3247).
    const appended = await apiPost(request, `/hubs/${hubId}/chain`, { link, grants }, seedHex)
    // 409: the head moved under us — another admin client of this hub (a
    // logged-in admin app's job runner) appended first, possibly this very
    // group. Re-read and re-decide, as the app's own job does.
    if (appended.status !== 201 && appended.status !== 409) throw new Error(`appending the ${missing.subject} group to ${hubId} failed: ${appended.status} ${JSON.stringify(appended.data)}`)
    await loadHubKeyringViaApi(request, hubId, seedHex)
  }
  await grantPendingEpochsViaApi(request, hubId, seedHex)
}

/**
 * Play the admin client's removal rotation on `hubId` as `seedHex`: rotate
 * every group but the user groups (their subjects' to sign) that a departed
 * member's devices still hold an epoch of (`rotationPending`), each to a fresh
 * keypair, then grant the new epochs to
 * every remaining member device. A head that moved (another admin client
 * rotated first) is re-read and re-decided. Returns each rotated group's new
 * epoch, as the chain names it afterwards.
 */
export async function rotateDepartedGroupsViaApi(
  request: APIRequestContext,
  hubId: string,
  seedHex: string = ADMIN_SEED,
): Promise<{ group: string; epoch: number }[]> {
  await loadHubKeyringViaApi(request, hubId, seedHex)
  const adminDue = async () => (await v2CallViaApi(request, seedHex, 'rotationPending', { hub: hubId })).pending.filter(p => p.kind !== 'user')
  const due = (await adminDue()).map(p => p.group)
  if (due.length === 0) throw new Error(`hub ${hubId}: no group is due a rotation`)
  for (let attempt = 0; attempt < 10; attempt++) {
    const pending = await adminDue()
    if (pending.length === 0) break
    const { link, grants } = await v2CallViaApi(request, seedHex, 'rotateGroup', {
      hub: hubId, signerUserHead: await founderHead(request, seedHex), target: { group: pending[0].group }, reason: pending[0].reason,
    })
    const appended = await apiPost(request, `/hubs/${hubId}/chain`, { link, grants }, seedHex)
    if (appended.status !== 201 && appended.status !== 409) throw new Error(`rotating ${pending[0].group} in ${hubId} failed: ${appended.status} ${JSON.stringify(appended.data)}`)
    await loadHubKeyringViaApi(request, hubId, seedHex)
  }
  const left = await adminDue()
  if (left.length > 0) throw new Error(`hub ${hubId}: still due a rotation: ${left.map(p => p.group).join(', ')}`)
  await grantPendingEpochsViaApi(request, hubId, seedHex)
  const epochs = await apiGet<CurrentEpochsResponse>(request, `/hubs/${hubId}/keys/epochs`, seedHex)
  if (epochs.status !== 200) throw new Error(`GET /hubs/${hubId}/keys/epochs failed: ${epochs.status}`)
  return due.map(group => {
    const g = epochs.data.groups.find(x => x.group === group)
    if (!g) throw new Error(`hub ${hubId}: rotated group ${group} is not on the chain`)
    return { group, epoch: g.epoch }
  })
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
 * Sign a pending member in, as an admin's approval does (`approvePendingMember`
 * → `signMemberIn`, src/client/lib/admin-jobs.ts and hub-chain.ts): a
 * role_grant for each bundle their invite chose ({@link grantPendingMemberViaChain}),
 * then, in the same pass, the first-member rotation the client's
 * `rotateForFirstMember` runs ({@link rotateForFirstMemberViaApi}). Local dev
 * server only: the keyring ops carry the signer's seeds to `/test-crypto/v2`.
 *
 * Without that rotation a group the member is the first of (a channel's
 * responders, in a hub nobody else answers) stays on a memberless epoch until
 * some admin client's `maintain-groups` backstop rotates it, and whatever a
 * test seals or reads in between races that job (#4077).
 */
export async function admitPendingMemberViaChain(
  request: APIRequestContext,
  hubId: string,
  signerSeedHex: string,
  user: string,
): Promise<FirstMemberRotation[]> {
  await grantPendingMemberViaChain(request, hubId, signerSeedHex, user)
  return rotateForFirstMemberViaApi(request, hubId, signerSeedHex, user)
}

/**
 * One first-member rotation {@link admitPendingMemberViaChain} made: the group,
 * the reason the crate derived (`first_member`, unless the group was also due
 * for something else), and whether this append landed or an admin client's own
 * job had rotated first (`409`, re-read and re-decided).
 */
export interface FirstMemberRotation {
  group: string
  reason: string
  outcome: 'appended' | 'raced'
}

/**
 * Every first-member rotation the harness has made in this worker, by
 * `${hubId}:${member}` — test-only evidence that admission took the
 * rotation branch, for a spec whose admission runs inside a UI helper
 * (`inviteVolunteerAndJoin`) that does not hand the result back.
 */
const firstMemberRotationLog = new Map<string, FirstMemberRotation[]>()

/** The first-member rotations admission made for `member` in `hubId` (see {@link firstMemberRotationLog}). */
export function firstMemberRotationsFor(hubId: string, member: string): readonly FirstMemberRotation[] {
  return firstMemberRotationLog.get(`${hubId}:${member}`) ?? []
}

/**
 * The second half of a grant, as the client's `rotateForFirstMember` →
 * `rotatePendingNow` plays it (src/client/lib/hub-chain.ts): rotate every
 * non-user group the crate calls rotation pending with `member` among its
 * `firstMembers`, one at a time on a freshly loaded chain, each signing the
 * reason the crate derived and appended with its grants; then the
 * pending-grant job. A head that moved (an admin client's own job rotated
 * first) is re-read and re-decided. Resolves once no such rotation is pending.
 */
async function rotateForFirstMemberViaApi(
  request: APIRequestContext,
  hubId: string,
  seedHex: string,
  member: string,
): Promise<FirstMemberRotation[]> {
  const signerUserHead = await founderHead(request, seedHex)
  const rotations: FirstMemberRotation[] = []
  firstMemberRotationLog.set(`${hubId}:${member}`, rotations)
  const nextDue = async () => {
    await loadHubKeyringViaApi(request, hubId, seedHex)
    const index = await apiGet<GroupGrantIndexResponse>(request, `/hubs/${hubId}/keys/grants/index`, seedHex)
    if (index.status !== 200) throw new Error(`GET /hubs/${hubId}/keys/grants/index failed: ${index.status} ${JSON.stringify(index.data)}`)
    const { pending } = await v2CallViaApi(request, seedHex, 'rotationPending', { hub: hubId, existing: index.data.existing })
    return pending.find(p => p.kind !== 'user' && p.firstMembers.includes(member))
  }
  // Each group rotates once; the budget covers that and a lost race per group.
  for (let round = 0; round < 2 * HUB_PURPOSE_GROUPS.length + 2; round++) {
    const due = await nextDue()
    if (due === undefined) {
      await grantPendingEpochsViaApi(request, hubId, seedHex)
      return rotations
    }
    const { link, grants } = await v2CallViaApi(request, seedHex, 'rotateGroup', {
      hub: hubId, signerUserHead, target: { group: due.group }, reason: due.reason,
    })
    const appended = await apiPost(request, `/hubs/${hubId}/chain`, { link, grants }, seedHex)
    if (appended.status !== 201 && appended.status !== 409) throw new Error(`rotating ${due.group} for its first member in ${hubId} failed: ${appended.status} ${JSON.stringify(appended.data)}`)
    rotations.push({ group: due.group, reason: due.reason, outcome: appended.status === 201 ? 'appended' : 'raced' })
  }
  throw new Error(`hub ${hubId}: a first-member rotation for ${member.slice(0, 8)} is still pending`)
}

/**
 * Seal a hub-vocabulary value (a hub role's `{name, description}`, a tag, a
 * team) as `seedHex`'s device does: the `hub` tier of `(hubId, typeRef,
 * docId)`, to the `members` group's current epoch, with a fresh DEK.
 *
 * Only the `members` group is ensured — the one this seals to — as
 * `DevFixtureService.sealHubValue` does. Every other purpose group is a group
 * key the scenario never reads, and each costs a chain append, a full
 * re-verification and a keyring reload: creating all of them on a hub's first
 * sealed value made every scenario that writes a hub role pay for nine groups
 * (#3247). A step that needs them says so with {@link ensureHubGroupsViaApi}.
 */
export async function sealHubValueViaApi(
  request: APIRequestContext,
  hubId: string,
  typeRef: string,
  docId: string,
  value: unknown,
  seedHex: string = ADMIN_SEED,
): Promise<HubTier> {
  await ensureHubGroupsViaApi(request, hubId, seedHex, [MEMBERS_GROUP])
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


/**
 * Per `seed:hub:thread`, the last generation a test keyring minted and the
 * server stored: the record AND the headers it produced, so its readers are
 * known without trusting anything served.
 */
const mintedByKeyring = new Map<string, ThreadGeneration>()

/**
 * Seal a conversation message as `seedHex`'s app does (#2961, wire §2.7;
 * src/client/lib/thread-keys.ts): adopt the thread's generations its groups
 * open, mint the next generation when the current one no longer serves the
 * thread's readers (generation 1, a claim, a transfer, a rotation), then seal
 * the `message` tier of a fresh message id to it. Returns the send body.
 */
export async function sealThreadMessageViaApi(
  request: APIRequestContext,
  hubId: string,
  conversation: { id: string; channelType: string; assignedTo?: string | null },
  text: string,
  seedHex: string = ADMIN_SEED,
): Promise<{ id: string; sealed: SealedTier }> {
  await loadHubKeyringViaApi(request, hubId, seedHex)
  const readers = threadReadersFor(conversation.channelType, conversation.assignedTo)
  const path = `/hubs/${hubId}/conversations/${conversation.id}/thread-keys`
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await apiGet<ThreadGenerationsResponse>(request, path, seedHex)
    if (res.status !== 200) throw new Error(`GET ${path} failed: ${res.status} ${JSON.stringify(res.data)}`)
    for (const generation of res.data.generations) {
      await v2CallViaApi(request, seedHex, 'adoptThread', { hub: hubId, generation }).catch((err: Error) => {
        if (!err.message.startsWith('no_held_epoch')) throw err
      })
    }
    const epochs = await apiGet<CurrentEpochsResponse>(request, `/hubs/${hubId}/keys/epochs`, seedHex)
    const current = res.data.generations.at(-1)
    const want = readers.map(r => epochs.data.groups.find(g => g.kind === r.kind && g.subject === r.subject))
    // Seal only to the generation this keyring minted — its own record and
    // headers — while it is still the thread's latest (same generation, same
    // key) and still sealed to the rule's groups at their current epochs.
    // Served headers are metadata the server could rewrite; they never decide.
    // A generation whose signer left is stale too, as the app and the server
    // call it (the crate's `threadSignerCurrent`, #3247).
    const own = mintedByKeyring.get(`${seedHex}:${hubId}:${conversation.id}`)
    const ownFresh = own !== undefined && current !== undefined &&
      own.record.gen === current.record.gen && own.record.pk === current.record.pk &&
      want.every(g => g !== undefined) && own.sealed.headers.length === want.length &&
      want.every(g => own.sealed.headers.some(h => h.hk === 1 && h.rid === g!.group && h.epoch === g!.epoch)) &&
      (await v2CallViaApi(request, seedHex, 'threadSignerCurrent', { hub: hubId, record: own.record })).current
    let record = ownFresh ? own.record : undefined
    if (!record) {
      const next = await v2CallViaApi(request, seedHex, 'mintThread', { hub: hubId, thread: conversation.id, gen: (current?.record.gen ?? 0) + 1, readers })
      const posted = await apiPost(request, path, { generation: next }, seedHex)
      if (posted.status === 409) continue
      if (posted.status !== 201) throw new Error(`POST ${path} failed: ${posted.status} ${JSON.stringify(posted.data)}`)
      mintedByKeyring.set(`${seedHex}:${hubId}:${conversation.id}`, next)
      record = next.record
    }
    const id = crypto.randomUUID()
    const sealed = await v2CallViaApi(request, seedHex, 'sealTier', {
      doc: messageDocRef(hubId, conversation.id, id),
      tier: 'message',
      plaintextHex: bytesToHex(utf8ToBytes(text)),
      threads: [record],
    })
    return { id, sealed }
  }
  throw new Error(`conversation ${conversation.id}: its thread generation kept moving`)
}

/** Open a stored conversation message with `seedHex`'s keyring, adopting the thread's generations first. */
export async function openThreadMessageViaApi(
  request: APIRequestContext,
  hubId: string,
  message: { id: string; conversationId: string; cryptoFormat: number; encryptedContent: string; headers: SealedTier['headers'] },
  seedHex: string = ADMIN_SEED,
): Promise<string> {
  await loadHubKeyringViaApi(request, hubId, seedHex)
  const res = await apiGet<ThreadGenerationsResponse>(request, `/hubs/${hubId}/conversations/${message.conversationId}/thread-keys`, seedHex)
  if (res.status !== 200) throw new Error(`GET thread-keys failed: ${res.status} ${JSON.stringify(res.data)}`)
  for (const generation of res.data.generations) {
    await v2CallViaApi(request, seedHex, 'adoptThread', { hub: hubId, generation }).catch((err: Error) => {
      if (!err.message.startsWith('no_held_epoch')) throw err
    })
  }
  const { plaintextHex } = await v2CallViaApi(request, seedHex, 'openTier', {
    format: message.cryptoFormat,
    doc: messageDocRef(hubId, message.conversationId, message.id),
    tier: 'message',
    blob: message.encryptedContent,
    headers: message.headers,
  })
  return new TextDecoder().decode(hexToBytes(plaintextHex))
}
