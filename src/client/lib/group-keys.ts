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
 *   visible alert, never a silent skip (#2961 A2);
 * - sealing goes to the declared groups' CURRENT epochs per the chain, and a
 *   forked hub refuses (the crate's `chain_fork`).
 */
import type { HubChainInput } from '@protocol/schemas/hub-chain'
import type { DocRef, SealedHeader, SealedTier, SealedTierName, V2KeyAlert } from '@protocol/schemas/sealed'
import { getMyGrants } from './api'
import { v2Call } from './platform'
import { KeyLockedError, getPublicKeyHex, isUnlocked, onLock } from './key-manager'
import { bytesToHex, hexToBytes, utf8ToBytes, bytesToUtf8 } from '@shared/encoding'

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
/** Per hub, the `(group, epoch)` pairs this device holds. */
const held = new Map<string, { group: string; epoch: number }[]>()
const listeners = new Set<(hubId: string) => void>()

// Locking drops what this module remembers about the keyring; Rust zeroes the
// secrets themselves (`lockCrypto`).
onLock(() => {
  const hubs = [...held.keys(), ...alerts.keys()]
  alerts.clear()
  held.clear()
  for (const hubId of new Set(hubs)) changed(hubId)
})

export function onGroupKeysChange(listener: (hubId: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function changed(hubId: string): void {
  for (const l of listeners) l(hubId)
}

/** The grant alerts for `hubId`: each a refused grant, by the crate's closed code. */
export function groupKeyAlerts(hubId: string): readonly V2KeyAlert[] {
  return alerts.get(hubId) ?? []
}

/** The epochs this device holds in `hubId`. Empty = "waiting for an admin to finish setup". */
export function heldEpochs(hubId: string): readonly { group: string; epoch: number }[] {
  return held.get(hubId) ?? []
}

/**
 * Load a just-verified chain into the keyring and adopt this device's grants.
 * Called by `loadHubChain` inside the hub's serialised section, with exactly
 * the input the crate verified. Does nothing while locked.
 */
export async function syncKeyring(hubId: string, input: HubChainInput): Promise<void> {
  const pubkey = keyringUser()
  if (!pubkey) return
  await v2Call(pubkey, 'loadHub', { chain: input })
  const { grants } = await getMyGrants(hubId)
  const adopted = await v2Call(pubkey, 'adoptGrants', { hub: hubId, grants })
  if (adopted.alerts.length > 0) {
    console.error(`[group-keys] hub ${hubId}: ${adopted.alerts.length} grant(s) refused`, adopted.alerts.map(a => a.code))
  }
  alerts.set(hubId, adopted.alerts)
  held.set(hubId, (await v2Call(pubkey, 'heldEpochs', { hub: hubId })).held)
  changed(hubId)
}

/** The members group: every user holding a role grant in the hub (#2961 decision 1). */
export const MEMBERS = { kind: 'purpose', subject: 'members' } as const
/** The admins group. */
export const ADMINS = { kind: 'purpose', subject: 'admin' } as const

/**
 * Seal a hub-vocabulary value (a tag, team, role bundle or shift name) as the
 * `hub` tier of `(hub, typeRef, docId)`, to the `members` group's current
 * epoch. A fresh DEK every write (D5); the head is the one this device verified.
 */
export async function sealHubValue(hubId: string, typeRef: string, docId: string, value: unknown): Promise<SealedTier> {
  return v2Call(user(), 'sealTier', {
    doc: hubDoc(hubId, typeRef, docId),
    tier: 'hub',
    plaintextHex: bytesToHex(utf8ToBytes(JSON.stringify(value))),
    groups: [MEMBERS],
  })
}

/** Open a hub-vocabulary value sealed by {@link sealHubValue}. */
export async function openHubValue<T>(hubId: string, typeRef: string, docId: string, sealed: { format: number; blob: string; headers: SealedHeader[] }): Promise<T> {
  const { plaintextHex } = await v2Call(user(), 'openTier', {
    format: sealed.format,
    doc: hubDoc(hubId, typeRef, docId),
    tier: 'hub',
    blob: sealed.blob,
    headers: sealed.headers,
  })
  return JSON.parse(bytesToUtf8(hexToBytes(plaintextHex))) as T
}

/** Seal any tier to the given groups' current epochs. */
export async function sealTier(doc: DocRef, tier: SealedTierName, plaintext: Uint8Array, groups: { kind: string; subject: string }[], sensitive = false): Promise<SealedTier> {
  return v2Call(user(), 'sealTier', {
    doc,
    tier,
    plaintextHex: bytesToHex(plaintext),
    groups: groups.map(g => ({ kind: g.kind as 'purpose' | 'user', subject: g.subject })),
    sensitive,
  })
}

/** Open any tier with whichever epoch or thread secret this device holds. */
export async function openTier(doc: DocRef, tier: SealedTierName, sealed: { format: number; blob: string; headers: SealedHeader[] }): Promise<Uint8Array> {
  const { plaintextHex } = await v2Call(user(), 'openTier', { format: sealed.format, doc, tier, blob: sealed.blob, headers: sealed.headers })
  return hexToBytes(plaintextHex)
}

/** The definition version hub-vocabulary documents are written under. */
export const HUB_VALUE_SCHEMA_VERSION = 1

function hubDoc(hubId: string, typeRef: string, docId: string): DocRef {
  return { hub: hubId, typeRef, doc: docId, schemaVersion: HUB_VALUE_SCHEMA_VERSION }
}

/** The user the keyring acts as (for the admin jobs). */
export function keyringActor(): string {
  return user()
}
