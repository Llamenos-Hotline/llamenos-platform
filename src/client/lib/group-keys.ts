/**
 * Format-2 group keys on desktop (#2961; wire spec §2.7–§2.9).
 *
 * The keyring lives in Rust (`v2_call`): epoch and thread-key secrets never
 * enter the webview. This module keeps it in step with the hub chain:
 *
 * - every verification of a hub's chain (`loadHubChain`, the one entry point)
 *   loads that chain into the keyring and adopts the grants addressed to this
 *   device — in EVERY member hub, not only the one on screen (multi-hub axiom);
 *   a new epoch is adopted on the chain event, never at the next unlock (#2831);
 * - each grant passes all four checks in the crate; a refused one is a
 *   visible alert, never a silent skip (#2961 A2). A refusal is judged on a
 *   chain read AFTER the grants: they are two requests, so a rotation that
 *   commits between them serves a grant ahead of the chain ({@link syncKeyring});
 * - sealing goes to the declared groups' CURRENT epochs per the chain, and a
 *   forked hub refuses, here (`assertHubSealable`) and in the crate (`chain_fork`);
 * - a fresh epoch is never held by this keyring alone: the crate's
 *   `rotateGroup` answers the signed link WITH the epoch's grants, signed
 *   against the chain the link extends, and the link is appended with them —
 *   the server stores both in one transaction (#3247). A lock, a crash or a
 *   lost response after the append loses nothing: every holder, this device
 *   included, re-adopts the epoch from the server.
 * - grants the pending-grant job makes later (a member's new device) keep this
 *   user's own in a durable outbox (`platform.ts` `updateGrantOutbox`) until
 *   the server's index lists them; every verification re-adopts them. Grants
 *   that did not upload stay visibly pending (`grantsPending`).
 */
import type { ChainHead, HubChainInput, HubChainState } from '@protocol/schemas/hub-chain'
import {
  type GroupGrant,
  ADMINS_GROUP,
  HUB_VALUE_SCHEMA_VERSION,
  MEMBERS_GROUP,
  NOTES_EXPORT_TYPE,
  SCHEDULED_ROTATION,
  SEALED_TIER_NUMBER,
  type NotesExportFile,
  type DocRef,
  type HeaderWorkItem,
  type HeaderWorkResponse,
  type SealedHeader,
  type SealedTier,
  type HostOpenableTierName,
  type HostSealableTierName,
  type SealedTierName,
  type V2KeyAlert,
  type V2Rotation,
  type V2RotationPending,
  type V2SealTierRequest,
  type V2Unreachable,
} from '@protocol/schemas/sealed'
import { getGrantIndex, getMyGrants, postGrants, postHeaderWork, postRewrap } from './api'
import { ApiError } from './api/client'
import { CRYPTO_FORMAT_V2 } from '@protocol/crypto-format'
import { getErasureNotices, getGrantOutbox, updateErasureNotices, updateGrantOutbox, v2Call, v2OpenTier, v2SealTier, type ErasureNotices } from './platform'
import { KeyLockedError, getPublicKeyHex, isUnlocked, onLock, onUnlock } from './key-manager'
import { utf8ToBytes, bytesToUtf8 } from '@shared/encoding'
import { catalogVersionOf, hubPurposeGroups } from '@shared/permissions'

/**
 * The unlocked user, whose devices' grants the keyring adopts — the key
 * manager's state, never a second copy of it. `null` while locked.
 */
function keyringUser(): string | null {
  return isUnlocked() ? getPublicKeyHex() : null
}

function user(): string {
  const pubkey = keyringUser()
  if (!pubkey) throw new KeyLockedError()
  return pubkey
}

/** Per hub, the grant alerts of the last adoption (the alert banner's source). */
const alerts = new Map<string, V2KeyAlert[]>()
/** Per hub, the tiers with a header that wraps another key than their blob commits to (#3674), by document and tier. */
const headerAlerts = new Map<string, Map<string, V2KeyAlert>>()
/** Per hub, the `(group, epoch)` pairs this device holds. */
const held = new Map<string, { group: string; epoch: number }[]>()
/** Per hub, the current epochs of groups the verified chain puts this user in. */
const required = new Map<string, { group: string; epoch: number }[]>()
/** Per hub, the admin jobs' outstanding work, as the last run left it (admin view). */
const pendingWork = new Map<string, GroupKeysPendingWork>()

/** What the admin-client jobs could not finish in a hub. */
export interface GroupKeysPendingWork {
  /** What the pending-grant job did not grant, each with its reason (#1105). */
  unreachable: V2Unreachable[]
  /** Groups whose current epoch a departed member or escrow key still holds: "rotation pending". */
  rotationPending: V2RotationPending[]
  /** Headers still below their group's current epoch: "re-wrap pending". */
  rewrapPending: number
  /**
   * Headers naming a lapsed group (the user group of someone who left, a
   * revoked connector's group): nobody can rotate it or act on them, so they
   * are reported apart from re-wrap pending, which can then clear (#4035).
   */
  rewrapLapsed: number
  /** Groups an epoch of which this device made whose grants the server has not stored: the outbox. */
  grantsPending: string[]
  /**
   * The members whose removal this device is re-keying now (`setMemberBundles`'
   * `rekeyed`): until it lands, the crate refuses to seal to the groups they
   * could read (`rotation_pending`), and the admin is told why.
   */
  rekeying: string[]
  /**
   * Removal re-keys this device could not finish, each with what stopped it.
   * Shown until the rotation lands — the admin job `maintain-groups` retries
   * it on every run — and dropped as soon as the crate no longer lists a group
   * the member could read as rotation pending (derived, never a stale flag).
   */
  rekeyFailures: RekeyFailure[]
  /**
   * While this device creates the reader groups of a hub it has just founded
   * (#4000): how many of the purpose groups the founding creates the verified
   * chain carries, of how many. Read from the chain before each group's link,
   * and cleared when the step ends — landed, or stopped and left to
   * `maintain-groups` — so it is never a stale flag.
   */
  foundingGroups: FoundingGroupsProgress | null
}

/** {@link GroupKeysPendingWork.foundingGroups}: `created` of the `total` purpose groups a founding creates. */
export interface FoundingGroupsProgress {
  created: number
  total: number
}

/** A removal re-key that did not finish: whose removal, and the error that stopped it. */
export interface RekeyFailure {
  user: string
  error: string
}
const listeners = new Set<(hubId: string) => void>()

// Locking drops what this module remembers about the keyring; Rust zeroes the
// secrets themselves (`lockCrypto`).
// The erasure-revoke notices are not memory: they stay in the secure store
// until an admin dismisses them; only their mirror here is dropped.
onLock(() => {
  const hubs = [...held.keys(), ...required.keys(), ...alerts.keys(), ...headerAlerts.keys(), ...pendingWork.keys(), ...Object.keys(erasureNotices?.notices ?? {})]
  alerts.clear()
  headerAlerts.clear()
  held.clear()
  required.clear()
  pendingWork.clear()
  erasureNotices = null
  for (const hubId of new Set(hubs)) changed(hubId)
})

export function onGroupKeysChange(listener: (hubId: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function changed(hubId: string): void {
  for (const l of listeners) l(hubId)
}

/** The key alerts for `hubId`, each by the crate's closed code: refused grants, and headers wrapping another key. */
export function groupKeyAlerts(hubId: string): readonly V2KeyAlert[] {
  return [...(alerts.get(hubId) ?? []), ...(headerAlerts.get(hubId)?.values() ?? [])]
}

/**
 * Raise (`error`: the crate's `header_key_mismatch`) or clear (`null`) the alert of one tier, from an attempt to
 * open it (#3674). The server's audit entry of that header's write names who wrote it.
 */
export function noteHeaderKey(doc: DocRef, tier: SealedTierName, error: unknown): void {
  const key = `${doc.typeRef}/${doc.doc}/${doc.schemaVersion}/${tier}`
  const tiers = headerAlerts.get(doc.hub) ?? new Map<string, V2KeyAlert>()
  if (error === null) {
    if (tiers.delete(key)) changed(doc.hub)
    return
  }
  if (tiers.has(key)) return
  const detail = error instanceof Error ? error.message : String(error)
  console.error(`[group-keys] hub ${doc.hub}: ${detail}`)
  headerAlerts.set(doc.hub, tiers.set(key, { hub: doc.hub, group: '', epoch: 0, code: 'header_key_mismatch', detail }))
  changed(doc.hub)
}

/** Whether the keyring has loaded `hubId` since unlock — before that, holding nothing says nothing. */
export function keyringLoaded(hubId: string): boolean {
  return held.has(hubId)
}

/** The epochs this device holds in `hubId`. Empty = "waiting for an admin to finish setup". */
export function heldEpochs(hubId: string): readonly { group: string; epoch: number }[] {
  return held.get(hubId) ?? []
}

/** Current group epochs this user's grants must cover, from the verified chain. */
export function requiredGroupEpochs(hubId: string): readonly { group: string; epoch: number }[] {
  return required.get(hubId) ?? []
}

/** The admin jobs' outstanding work in `hubId`, or `undefined` before their first run. */
export function groupKeysPendingWork(hubId: string): GroupKeysPendingWork | undefined {
  return pendingWork.get(hubId)
}

/**
 * The unlocked admin's erasure-revoke notices, as last read from or written to
 * the secure store (`getErasureNotices`). Memory only mirrors the store: a lock
 * drops the mirror, an unlock reads the store again.
 */
let erasureNotices: { by: string; notices: ErasureNotices } | null = null

/** Read the unlocked user's notices from the secure store into the mirror. */
async function loadErasureNotices(): Promise<void> {
  const by = keyringUser()
  if (!by) return
  const notices = await getErasureNotices(by)
  if (keyringUser() !== by) return
  erasureNotices = { by, notices }
  for (const hubId of Object.keys(notices)) changed(hubId)
}

function reloadErasureNotices(): void {
  loadErasureNotices().catch((err: unknown) => console.error('[group-keys] the erasure-revoke notices could not be read', err))
}
onUnlock(reloadErasureNotices)
reloadErasureNotices()

/**
 * The members this device signed out of `hubId` because the server reported
 * their account erased (`revoke-erased-members`, #2961 Model 3). Who is erased
 * is the server's word: a lying one could have this device revoke a real
 * member. The server's audit entry for the removal is the server's to write —
 * or not — so the admin whose device signed it is told here, on the device.
 * The job runs unattended, so the notice is kept in the secure store —
 * through a lock and a restart — until that admin dismisses it
 * ({@link dismissErasureRevocations}); a locked device shows nothing.
 */
export function erasureRevocations(hubId: string): readonly string[] {
  const by = keyringUser()
  if (!by || erasureNotices?.by !== by) return []
  return erasureNotices.notices[hubId] ?? []
}

/**
 * Apply `change` to `by`'s notices: the mirror at once, while `by` is the
 * unlocked user (so the banner shows it this session even if the store
 * refuses the write), then the secure store.
 */
async function changeErasureNotices(by: string, hubId: string, change: (prev: ErasureNotices) => ErasureNotices): Promise<void> {
  if (keyringUser() === by) {
    const prev = erasureNotices?.by === by ? erasureNotices.notices : {}
    const next = change(prev)
    if (next === prev && erasureNotices?.by === by) return
    erasureNotices = { by, notices: next }
    changed(hubId)
  }
  const stored = await updateErasureNotices(by, change)
  if (keyringUser() === by) {
    erasureNotices = { by, notices: stored }
    changed(hubId)
  }
}

/**
 * Record that `by`'s device signed `member` out of `hubId` on the server's
 * report of their erasure. `by` is the signer the job ran as, so the notice is
 * stored even if the device locked between the revoke and this call.
 */
export function noteErasureRevoked(hubId: string, member: string, by: string): Promise<void> {
  return changeErasureNotices(by, hubId, prev => {
    const members = prev[hubId] ?? []
    return members.includes(member) ? prev : { ...prev, [hubId]: [...members, member] }
  })
}

/** The admin has read `hubId`'s erasure-revoke notice: forget it. */
export async function dismissErasureRevocations(hubId: string): Promise<void> {
  const by = keyringUser()
  if (!by) return
  await changeErasureNotices(by, hubId, prev => {
    if (!(hubId in prev)) return prev
    const { [hubId]: _dismissed, ...rest } = prev
    return rest
  })
}

function notePending(hubId: string, patch: Partial<GroupKeysPendingWork>): void {
  const prev = pendingWork.get(hubId) ?? { unreachable: [], rotationPending: [], rewrapPending: 0, rewrapLapsed: 0, grantsPending: [], rekeying: [], rekeyFailures: [], foundingGroups: null }
  pendingWork.set(hubId, { ...prev, ...patch })
  changed(hubId)
}

/**
 * Record a removal re-key starting (`'running'`), landing (`'landed'`), or
 * stopping on `{ failed }` in `hubId`, for the admin view. A re-key that a
 * lock stopped is not recorded: locking dropped this state, and the next
 * unlock's job run takes the rotation up again from the chain.
 */
export function noteRekey(hubId: string, removed: string, outcome: 'running' | 'landed' | { failed: unknown }): void {
  if (outcome !== 'running' && keyringUser() === null) return
  const prev = pendingWork.get(hubId)
  const rekeying = (prev?.rekeying ?? []).filter(u => u !== removed)
  const rekeyFailures = (prev?.rekeyFailures ?? []).filter(f => f.user !== removed)
  if (outcome === 'running') rekeying.push(removed)
  else if (outcome !== 'landed') rekeyFailures.push({ user: removed, error: describeError(outcome.failed) })
  notePending(hubId, { rekeying, rekeyFailures })
}

/**
 * Record how far this device's founding of `hubId` has got with its reader
 * groups, as the verified `state` shows it, or `null` when the step has ended
 * (#4000). Not recorded while locked: locking dropped this state, and the
 * founding's group step stops with the keyring.
 */
export function noteFoundingGroups(hubId: string, state: HubChainState | null): void {
  if (state === null) {
    if (pendingWork.get(hubId)?.foundingGroups) notePending(hubId, { foundingGroups: null })
    return
  }
  if (keyringUser() === null) return
  const wanted = hubPurposeGroups(catalogVersionOf(state))
  const created = wanted.filter(target => state.groups.some(g => g.kind === target.kind && g.subject === target.subject)).length
  notePending(hubId, { foundingGroups: { created, total: wanted.length } })
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The grants one request served, and the user it served them to. */
export interface ServedGrants {
  owner: string
  grants: GroupGrant[]
}

/**
 * Load a just-verified chain into the keyring and adopt this device's grants.
 * Called by `loadHubChain` inside the hub's serialised section, with exactly
 * the input the crate verified. Does nothing while locked.
 *
 * The chain and the grants are two requests, and the server commits a
 * rotation's link with its grants: one landing between the two serves a grant
 * the chain just read cannot vouch for yet. So a refusal is no verdict until
 * the chain has been read AFTER the grants were. Such a sync records nothing
 * and answers the grants it was served; the caller verifies the chain again and
 * passes them back as `served`. That chain holds the link of every grant the
 * server had stored, so whatever the crate refuses then is refused: an alert.
 * Answers `null` when the sync is complete. The crate makes every decision: a
 * grant is adopted only for an epoch on the chain it has verified.
 */
export async function syncKeyring(hubId: string, input: HubChainInput, state?: HubChainState, served?: ServedGrants): Promise<ServedGrants | null> {
  const pubkey = keyringUser()
  if (!pubkey) return null
  required.set(hubId, state?.groups.filter(g => g.members.includes(pubkey)).map(g => ({ group: g.group, epoch: g.epoch })) ?? [])
  await v2Call(pubkey, 'loadHub', { chain: input })
  // Another user's list says nothing about this one's grants: theirs are read afresh.
  const chainIsNewer = served?.owner === pubkey
  const grants = chainIsNewer ? served.grants : (await getMyGrants(hubId)).grants
  // The outbox first: an epoch this device made before a lock or a restart,
  // whose grants never reached the server, is held again from its own grant.
  const outbox = await getGrantOutbox(hubId)
  const adopted = await v2Call(pubkey, 'adoptGrants', { hub: hubId, grants: [...outbox, ...grants] })
  if (adopted.alerts.length > 0 && !chainIsNewer) return { owner: pubkey, grants }
  if (adopted.alerts.length > 0) {
    console.error(`[group-keys] hub ${hubId}: ${adopted.alerts.length} grant(s) refused`, adopted.alerts.map(a => a.code))
  }
  alerts.set(hubId, adopted.alerts)
  const nowHeld = (await v2Call(pubkey, 'heldEpochs', { hub: hubId })).held
  held.set(hubId, nowHeld)
  changed(hubId)
  // An outbox grant of an epoch this device does not hold opens nothing here:
  // the chain never signed it, or it no longer verifies. The rest stay until stored.
  const heldKeys = new Set(nowHeld.map(h => `${h.group}:${h.epoch}`))
  await changeOutbox(hubId, entries => entries.filter(g => heldKeys.has(`${g.group}:${g.epoch}`)))
  return null
}

/**
 * Tell the keyring that `hubId`'s served chain is a fork: the crate then seals
 * nothing there until a verified chain that extends the trusted head loads
 * ({@link syncKeyring}). What this device already holds still opens (§5.7). A
 * locked device has no keyring to stop.
 */
export async function markKeyringForked(hubId: string): Promise<void> {
  const pubkey = keyringUser()
  if (pubkey) await v2Call(pubkey, 'markForked', { hub: hubId })
}

/**
 * The one way to a format-2 seal on desktop: a locked keyring refuses first,
 * before any IPC (KeyLockedError), then a hub whose chain this device has not
 * verified — a fork, a refused, missing or unchecked chain (`assertHubSealable`).
 */
export async function sealFormat2(request: V2SealTierRequest, plaintext: Uint8Array): Promise<SealedTier> {
  user()
  const { assertHubSealable } = await import('./hub-chain')
  await assertHubSealable(request.doc.hub)
  user() // the check may have fetched the chain: the device can have locked since
  return v2SealTier(request, plaintext)
}

// --- The grant outbox (#2961) ---

const grantKey = (g: Pick<GroupGrant, 'group' | 'epoch' | 'rkeyId'>): string => `${g.group}:${g.epoch}:${g.rkeyId}`

/** Change `hubId`'s outbox, keeping one grant per key, and show what it now holds. */
async function changeOutbox(hubId: string, change: (entries: GroupGrant[]) => GroupGrant[]): Promise<void> {
  const next = await updateGrantOutbox(hubId, entries => {
    const byKey = new Map<string, GroupGrant>()
    for (const g of change(entries)) if (!byKey.has(grantKey(g))) byKey.set(grantKey(g), g)
    return [...byKey.values()]
  })
  notePending(hubId, { grantsPending: [...new Set(next.map(g => g.group))].sort() })
}

/** The members group: every user holding a role grant in the hub (#2961 decision 1). */
export const MEMBERS = MEMBERS_GROUP
/** The admins group. */
export const ADMINS = ADMINS_GROUP

/**
 * Seal a hub-vocabulary value (a tag, team, role bundle or shift name) as the
 * `hub` tier of `(hub, typeRef, docId)`, to the `members` group's current
 * epoch. A fresh DEK every write (D5); the head is the one this device verified.
 */
export async function sealHubValue(hubId: string, typeRef: string, docId: string, value: unknown): Promise<SealedTier> {
  return sealFormat2({ doc: hubDoc(hubId, typeRef, docId), tier: 'hub', groups: [MEMBERS] }, utf8ToBytes(JSON.stringify(value)))
}

/** Open a hub-vocabulary value sealed by {@link sealHubValue}. */
export async function openHubValue<T>(hubId: string, typeRef: string, docId: string, sealed: { format: number; blob: string; headers: SealedHeader[] }): Promise<T> {
  return JSON.parse(bytesToUtf8(await openTier(hubDoc(hubId, typeRef, docId), 'hub', sealed))) as T
}

/**
 * Open a hub-vocabulary value, or `null` when this device holds no epoch that
 * opens it yet — a member whose grant an admin's device has not made
 * ("waiting for an admin to finish setup"). The failure is logged with the
 * crate's code; any other failure is a real fault and still reported.
 */
export async function openHubValueOrNull<T>(hubId: string, typeRef: string, docId: string, sealed: { format: number; blob: string; headers: SealedHeader[] }): Promise<T | null> {
  try {
    return await openHubValue<T>(hubId, typeRef, docId, sealed)
  } catch (err) {
    console.warn(`[group-keys] hub ${hubId}: ${typeRef} ${docId} is not readable on this device`, err)
    return null
  }
}

/**
 * Seal any tier to the given groups' current epochs. The crate refuses a group
 * awaiting a removal rotation (`rotation_pending`) until it is rotated.
 */
export async function sealTier(doc: DocRef, tier: HostSealableTierName, plaintext: Uint8Array, groups: { kind: string; subject: string }[]): Promise<SealedTier> {
  return sealFormat2({ doc, tier, groups: groups.map(g => ({ kind: g.kind as 'purpose' | 'user', subject: g.subject })) }, plaintext)
}

/**
 * Seal a notes export (#2961 decision 2): the `export` tier, at format 2, to
 * the exporting user's own user group in `hubId` — a personal artifact only
 * that user's devices open. Throws when the user group has no epoch yet.
 */
export async function sealNotesExport(hubId: string, plaintext: Uint8Array): Promise<NotesExportFile> {
  const me = user()
  const doc: DocRef = { hub: hubId, typeRef: NOTES_EXPORT_TYPE, doc: crypto.randomUUID(), schemaVersion: HUB_VALUE_SCHEMA_VERSION }
  const tier = await sealTier(doc, 'export', plaintext, [{ kind: 'user', subject: me }])
  return { doc, sealed: { ...tier, format: CRYPTO_FORMAT_V2 } }
}

/** Open a notes export sealed by {@link sealNotesExport} on one of its user's devices. */
export async function openNotesExport(file: NotesExportFile): Promise<Uint8Array> {
  return openTier(file.doc, 'export', file.sealed)
}

/** Open any host-openable tier (never `thread-key` or `file`) with whichever epoch or thread secret this device holds. */
export async function openTier(doc: DocRef, tier: HostOpenableTierName, sealed: { format: number; blob: string; headers: SealedHeader[] }): Promise<Uint8Array> {
  user() // a locked keyring refuses here (KeyLockedError), before any IPC
  try {
    const plaintext = await openOnCurrentChain(doc, tier, sealed)
    noteHeaderKey(doc, tier, null)
    return plaintext
  } catch (err) {
    const { rejectionCode } = await import('./hub-chain')
    if (rejectionCode(err) === 'header_key_mismatch') noteHeaderKey(doc, tier, err)
    throw err
  }
}

/** {@link openTier}, loading the hub's chain first when a header names a link past the one this keyring holds. */
async function openOnCurrentChain(doc: DocRef, tier: HostOpenableTierName, sealed: { format: number; blob: string; headers: SealedHeader[] }): Promise<Uint8Array> {
  const request = { format: sealed.format, doc, tier, blob: sealed.blob, headers: sealed.headers }
  try {
    return await v2OpenTier(request)
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('head_ahead:')) throw err
    const required = Math.max(0, ...sealed.headers.map(h => h.head.seq))
    const { loadHubChain } = await import('./hub-chain')
    const status = await loadHubChain(doc.hub)
    if (status.kind === 'verified' && status.verified.state.head.seq >= required) {
      return v2OpenTier(request)
    }
    throw err
  }
}

function hubDoc(hubId: string, typeRef: string, docId: string): DocRef {
  return { hub: hubId, typeRef, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION }
}

// --- The admin-client jobs' steps (#2961 Models 3 and 5, A3, A4; run by lib/admin-jobs.ts) ---

/**
 * The `create` epoch of the first purpose group the hub's chain lacks, or
 * `null` once every purpose group exists: the first step of
 * {@link nextGroupEpochLink}, and all that founding a hub signs after its
 * bundle policies (`foundHub`), so a hub's founder holds every purpose group's
 * first epoch from the moment the hub exists.
 */
export async function nextPurposeGroupLink(hubId: string, state: HubChainState, signerUserHead: ChainHead): Promise<V2Rotation | null> {
  const missing = hubPurposeGroups(catalogVersionOf(state)).find(target => !state.groups.some(g => g.kind === target.kind && g.subject === target.subject))
  if (missing === undefined) return null
  return v2Call(user(), 'rotateGroup', { hub: hubId, signerUserHead, target: missing, reason: 'create' })
}

/**
 * The next `group_epoch` link this device should sign in a hub whose chain it
 * has just verified, or `null`: first a missing purpose group — a reader
 * purpose or a channel's responders (reason `create`), then a group the crate
 * calls rotation pending, under the reason it derived (#2961 Models 3 and 7,
 * #3725), then a group whose declared rotation period has passed (reason
 * `schedule`, decision 4). A user group is left to its subject's device
 * ({@link nextOwnUserGroupLink}), which alone may sign it. The crate's keyring
 * builds and signs the link, keeps the fresh secret and answers the epoch's
 * grants with it; the caller appends both together (`appendKeyringLinks`).
 */
export async function nextGroupEpochLink(hubId: string, state: HubChainState, signerUserHead: ChainHead): Promise<V2Rotation | null> {
  const signer = user()
  const created = await nextPurposeGroupLink(hubId, state, signerUserHead)
  if (created) return created
  const removal = await nextRemovalEpochLink(hubId, signerUserHead)
  if (removal) return removal
  const scheduled = scheduledRotationDue(hubId, state, Date.now())
  if (scheduled === null) return null
  return v2Call(signer, 'rotateGroup', { hub: hubId, signerUserHead, target: { group: scheduled }, reason: 'schedule' })
}

/**
 * The crate's rotation-pending list for `hubId`, judged against the server's
 * grant index: an epoch whose grants a restore lost is unheld, listed with
 * reason `restore` unless the chain derives a cause, and sealed to by nothing
 * until it is rotated (#3729). The crate decides; this only fetches the index.
 */
async function rotationPendingNow(signer: string, hubId: string): Promise<V2RotationPending[]> {
  const { existing } = await getGrantIndex(hubId)
  return (await v2Call(signer, 'rotationPending', { hub: hubId, existing })).pending
}

/**
 * The groups the crate calls rotation pending in `hubId` now (the one
 * departed-holder computation, and every unheld epoch), kept for the admin view.
 */
export async function refreshRotationPending(hubId: string): Promise<V2RotationPending[]> {
  const pending = await rotationPendingNow(user(), hubId)
  // A failed re-key is shown until the crate no longer calls any group its
  // member could read rotation pending: someone else's device, or this one's
  // job run, has rotated it since.
  const stillPending = new Set(pending.flatMap(p => p.departed))
  const rekeyFailures = (pendingWork.get(hubId)?.rekeyFailures ?? []).filter(f => stillPending.has(f.user))
  notePending(hubId, { rotationPending: pending, rekeyFailures })
  return pending
}

/**
 * The next rotation this device may sign among the pending groups `due`
 * accepts, or `null`. A user group is left to its subject's device. The
 * rotation signs the reason the crate derived for it (`device`, `removal` or
 * `first_member`, #3725; `restore` for an epoch the grant index leaves unheld
 * with no other cause, #3729): the verifier refuses any other, so the audit
 * trail records a join as a join and a removal as a removal.
 */
export async function nextRemovalEpochLink(
  hubId: string,
  signerUserHead: ChainHead,
  due: (pending: V2RotationPending) => boolean = () => true,
): Promise<V2Rotation | null> {
  const first = (await refreshRotationPending(hubId)).find(p => p.kind !== 'user' && due(p))
  return first
    ? v2Call(user(), 'rotateGroup', { hub: hubId, signerUserHead, target: { group: first.group }, reason: first.reason })
    : null
}

/** Where a device records when it first saw a group epoch: what the schedule is measured from. */
export interface EpochClock {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The first purpose group whose declared rotation period (a `policy {kind:
 * rotation}` link, #2961 decision 4) has passed since THIS device first saw
 * its current epoch, or `null`. Chain links carry no signed time, so the
 * schedule is measured on the device's own clock rather than on a time the
 * server serves: a server can delay no rotation by more than one period after
 * an admin device first sees the epoch. Several admin devices may all find it
 * due; the first append wins and the rest re-decide against the new epoch.
 */
/**
 * Prefix of the clock entry recording when this device first saw an epoch. A
 * local storage key, not a crypto label, so it stays out of the `llamenos:`
 * label namespace; iOS's `epochFirstSeenKey` and Android's
 * `KEY_EPOCH_FIRST_SEEN` use the same name.
 */
export const EPOCH_FIRST_SEEN_KEY = 'group-key-epoch-first-seen'

export function scheduledRotationDue(hubId: string, state: HubChainState, now: number, clock: EpochClock = localStorage): string | null {
  for (const policy of state.rotations) {
    const group = state.groups.find(g => g.group === policy.group && g.kind === 'purpose')
    if (!group || policy.periodDays <= 0) continue
    const key = `${EPOCH_FIRST_SEEN_KEY}:${hubId}:${group.group}:${group.epoch}`
    const seen = Number(clock.getItem(key))
    if (!Number.isFinite(seen) || seen <= 0) {
      clock.setItem(key, String(now))
      continue
    }
    if (now - seen >= policy.periodDays * DAY_MS) return group.group
  }
  return null
}

/**
 * The next `group_epoch` link of THIS user's own user group: its creation, or
 * its rotation when the crate says it is due (an escrow key since replaced or
 * removed, or this user having left the hub and come back), or `null`. A user
 * group's epochs are signed by its subject's own device (§5.6), so every
 * member's client runs this, not an admin's.
 */
export async function nextOwnUserGroupLink(hubId: string, state: HubChainState, signerUserHead: ChainHead): Promise<V2Rotation | null> {
  const signer = user()
  if (!state.groups.some(g => g.kind === 'user' && g.subject === signer)) {
    return v2Call(signer, 'rotateGroup', { hub: hubId, signerUserHead, target: { kind: 'user', subject: signer }, reason: 'create' })
  }
  // An unheld own user group is due too (#3729 rule 9): only this device may rotate it.
  const pending = await rotationPendingNow(signer, hubId)
  const own = pending.find(p => p.kind === 'user' && p.subject === signer)
  if (!own) return null
  return v2Call(signer, 'rotateGroup', { hub: hubId, signerUserHead, target: { group: own.group }, reason: own.reason })
}

/** The rotation policies decision 4 declares, for the scheduled groups that have none yet. */
export function missingRotationPolicies(state: HubChainState): { type: 'rotationPolicy'; group: string; periodDays: number }[] {
  return state.groups
    .filter(g => g.kind === 'purpose' && (SCHEDULED_ROTATION.subjects as readonly string[]).includes(g.subject))
    .filter(g => !state.rotations.some(r => r.group === g.group))
    .map(g => ({ type: 'rotationPolicy' as const, group: g.group, periodDays: SCHEDULED_ROTATION.periodDays }))
}

/**
 * This hub's grants still to upload, with this user's own written to the
 * outbox first. An outbox grant the server's index lists is stored, and
 * leaves it. Whatever the crate did not grant is kept for the admin view.
 */
async function prepareGrants(hubId: string): Promise<GroupGrant[]> {
  const signer = user()
  const { existing } = await getGrantIndex(hubId)
  const { grants, unreachable } = await v2Call(signer, 'pendingGrants', { hub: hubId, existing })
  notePending(hubId, { unreachable })
  const stored = new Set(existing.map(grantKey))
  const own = grants.filter(g => g.ownerUser === signer)
  const ownKeys = new Set(own.map(grantKey))
  await changeOutbox(hubId, entries => [...entries.filter(g => !stored.has(grantKey(g)) && !ownKeys.has(grantKey(g))), ...own])
  return grants
}

/**
 * The pending-grant job (#2961 Model 5): grant every epoch this device holds
 * to every member device and the escrow key that has none. Whatever the crate
 * did not grant is kept for the admin view — reported, never skipped silently
 * (#1105).
 *
 * A failed upload REJECTS and leaves the outbox as it is: the rotation stays
 * `grantsPending`, the outbox keeps its secret through a lock or a restart, and
 * the next run retries.
 */
export async function grantPendingEpochs(hubId: string): Promise<number> {
  const grants = await prepareGrants(hubId)
  let stored = 0
  // The route takes at most 500 grants a request.
  for (let i = 0; i < grants.length; i += GRANT_BATCH) {
    const batch = grants.slice(i, i + GRANT_BATCH)
    stored += (await postGrants(hubId, { grants: batch })).stored
    const sent = new Set(batch.map(grantKey))
    await changeOutbox(hubId, entries => entries.filter(g => !sent.has(grantKey(g))))
  }
  return stored
}

const GRANT_BATCH = 500

const TIER_NAME = Object.fromEntries(
  Object.entries(SEALED_TIER_NUMBER).map(([name, n]) => [n, name as SealedTierName]),
) as Record<number, SealedTierName>

/**
 * The re-wrap pass (#2961 A4, #3716): walk every header source the server
 * keeps — the generic table, thread-key generations and messages — page by
 * page, and do the work this device can:
 *
 * - `rewrap`: move a header below its group's current epoch up to it, keeping
 *   the DEK, opened through the header itself or (`via`, ruling 2) another
 *   header, the target proven from the generation's signed reader set (#4035);
 * - `add`: give a thread tier the `admin` header it lacks, or (`replaces`)
 *   write this role manager's own in place of a provisional one a responder
 *   added;
 * - `rewrap` with `replaces`: check a provisional `admin` header of a signed
 *   generation by re-wrapping it through itself under the generation (#4035
 *   item 8); one the crate refuses (`decryption_failed`) is discarded;
 * - `mint`: mint the next generation of a thread whose current one needs work.
 *
 * Nothing here moves a message to a later thread generation (#3716 ruling 3):
 * the new generation's readers would be the server's, so that waits for the
 * signed reader set (#4035). A served item of any other kind is left alone.
 *
 * Each write is a compare-and-set, so a lost race is skipped and the next run
 * picks up what is still there. Work this device cannot do is counted and
 * walked past: the server's cursor advances the pass, so it never starves. A
 * mint makes the old generation workable, so the pass then runs once more.
 * Stale headers the server leaves standing that this device is not served
 * (`waiting`) count as pending, so the admin view never reads "done" over them.
 *
 * A device whose user does not manage roles (a responder) passes `adminOnly`,
 * the `admin` group's id from its verified chain, and does exactly one thing
 * here: add that group's header to thread content it reads (the mirror of
 * ruling 4), never a replacement. The server serves it nothing else, and the device does not rely
 * on that: anything else in a page is left alone, and nothing is reported to
 * the admin view.
 */
export async function rewrapStaleHeaders(hubId: string, { adminOnly }: { adminOnly?: string } = {}): Promise<{ replaced: number; pending: number; lapsed: number }> {
  const signer = user()
  let replaced = 0
  let pending = 0
  let lapsed = 0
  const resumeKey = `${hubId}:${adminOnly ?? ''}`
  for (let pass = 0; pass < 2; pass++) {
    pending = 0
    lapsed = 0
    let minted = false
    let cursor: string | undefined = pass === 0 ? resumeAt.get(resumeKey) : undefined
    let finished = false
    for (let page = 0; page < MAX_WORK_PAGES; page++) {
      let work: HeaderWorkResponse
      try {
        work = await postHeaderWork(hubId, { cursor })
      } catch (err) {
        // Rate limited past the client's own retries: stop here and resume at
        // this cursor next run, so the pass's tail is never starved by a
        // restart from the front.
        if (!(err instanceof ApiError && err.status === 429)) throw err
        break
      }
      for (const item of work.items) {
        if (adminOnly !== undefined && !(item.kind === 'add' && !item.replaces && 'group' in item.to && item.to.group === adminOnly)) continue
        try {
          if (await doHeaderWork(hubId, signer, item)) replaced++
          else pending++
          minted ||= item.kind === 'mint'
        } catch (err) {
          pending++
          console.warn(`[group-keys] hub ${hubId}: ${item.kind} of ${item.source} ${item.doc.doc}/${item.tier} was not done`, err)
        }
      }
      pending += work.waiting
      lapsed += work.lapsed
      if (work.cursor === null) {
        finished = true
        break
      }
      cursor = work.cursor
    }
    if (finished) resumeAt.delete(resumeKey)
    else {
      // Unfinished (rate limited, or the page budget spent): the rest is pending.
      if (cursor !== undefined) resumeAt.set(resumeKey, cursor)
      pending++
      break
    }
    if (!minted) break
  }
  if (adminOnly === undefined) notePending(hubId, { rewrapPending: pending, rewrapLapsed: lapsed })
  return { replaced, pending, lapsed }
}

/** A pass walks at most this many pages a run; the next run resumes where it stopped. */
const MAX_WORK_PAGES = 1000

/** Where an unfinished pass resumes, by hub (and job): the cursor of its next page. */
const resumeAt = new Map<string, string>()

/** One item of the pass; whether a header was written (or a generation minted). */
async function doHeaderWork(hubId: string, signer: string, item: HeaderWorkItem): Promise<boolean> {
  const tier = TIER_NAME[item.tier]
  if (!tier) return false
  const { source, doc, header } = item
  if ('thread' in item.to) {
    // A mint seals a fresh secret and wraps no existing content. Nothing is
    // moved to it: that waits for a signed pending window (#3716 ruling 3, #4035).
    if (item.kind !== 'mint') return false
    const { freshGeneration } = await import('./thread-keys')
    await freshGeneration(hubId, { id: item.to.thread, channelType: item.to.channelType, assignedTo: item.to.assignedTo }, true)
    return true
  }
  const group = { group: item.to.group }
  // A target the server says is a reader is proven by this device's crate
  // from `generation` alone — its signed reader set, and its secret's
  // commitment to that record — or refused (#4035).
  const proof = item.generation ? { generation: item.generation } : {}
  const { commit } = item
  if (item.kind === 'add') {
    // With `replaces`, the tier's provisional admin header is left out of
    // `headers`: the crate adds the admin header from this device's own read
    // of the tier, which is written in the provisional one's place.
    const to = await v2Call(signer, 'addReader', { format: CRYPTO_FORMAT_V2, doc, tier, commit, headers: item.headers, to: group, ...proof })
    return (await postRewrap(hubId, { source, doc, from: item.replaces ? headerRef(item.replaces) : null, to })).replaced
  }
  if (!header) return false
  // With `via`, opened through that other header of the tier (#3716 ruling 2).
  // With `replaces` (the provisional `admin` header itself) and `generation`,
  // this re-wrap is its check (#4035 item 8): the crate re-wraps it only if it
  // opens to the tier's key. Refused `header_key_mismatch` or
  // `decryption_failed`, it does not wrap that key, and is discarded.
  const rewrap = (via?: SealedHeader) =>
    v2Call(signer, 'rewrap', { format: CRYPTO_FORMAT_V2, doc, tier, commit, header, to: group, ...(via ? { via } : {}), ...proof })
  let via = item.via
  let to: SealedHeader | undefined
  try {
    to = await rewrap(via)
  } catch (err) {
    const { rejectionCode } = await import('./hub-chain')
    const code = rejectionCode(err)
    if (item.replaces && item.generation && (code === 'decryption_failed' || code === 'header_key_mismatch')) {
      return (await postRewrap(hubId, { source, doc, from: headerRef(header), to: null })).replaced
    }
    if (code !== 'header_key_mismatch') throw err
    // The header opened from wraps another key than the blob commits to
    // (#3674): alert, and repair it through another header of the tier.
    noteHeaderKey(doc, tier, err)
    for (const other of item.headers.filter(h => h.hk !== header.hk || h.rid !== header.rid)) {
      // One that does not repair it either is passed over: `err` is what stands.
      to = await rewrap(other).catch(() => undefined)
      via = other
      if (to) break
    }
    if (!to) throw err
  }
  const { replaced } = await postRewrap(hubId, { source, doc, from: headerRef(header), ...(via ? { via: headerRef(via) } : {}), to })
  if (replaced) noteHeaderKey(doc, tier, null)
  return replaced
}

const headerRef = (h: SealedHeader) => ({ tier: h.tier, hk: h.hk, rid: h.rid, epoch: h.epoch })

