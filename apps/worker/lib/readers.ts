/**
 * Hub reader sets (PROTOCOL §2.4.2): ONE answer to "whose keys is this hub's
 * content sealed to".
 *
 * Operator decision D1 (2026-10-24): "every device of every user holding, in
 * that hub, a role that grants the critical admin permission bundle". "Global
 * super-admins are NOT readers." "One mechanism: readersFor(hub, permission),
 * shared with D2 (call-history readers)."
 *
 * These are FORMAT-1 reader sets, for the types not yet ported to format 2
 * (records, contacts, notes). The hub's escrow key is no longer one of them:
 * escrow is an `rkind` 3 grant of every format-2 group epoch to the chain's
 * `escrow_set` key (#2961 Model 7) — the chain is its only source, and
 * `hubs.escrow_pubkey` is gone.
 *
 * So a reader set is a function of the hub and a PURPOSE. The purpose is a
 * closed protocol enum mapped to permissions in one table
 * (`READER_PURPOSE_PERMISSIONS`, packages/shared/permissions.ts); the holders
 * are found with the same candidate filter and the same hub-roles-only
 * predicate the last-admin invariant counts with (`lib/hub-admin.ts`), so the
 * `admin` reader set is exactly the admins that invariant guarantees exist.
 * Nothing here reads `users.roles`, and nothing reads a role id or name.
 *
 * Every key returned is an X25519 device encryption key, branded
 * `HpkeRecipientPubkey`. An Ed25519 `users.pubkey` never leaves
 * this module (#1021, #1283).
 *
 * The instance-wide `ADMIN_DECRYPTION_PUBKEY` is NOT a member of any reader
 * set. Until every client seals to these sets it is still accepted, as a
 * separately named transitional recipient, by the write guard
 * (`lib/admin-envelopes.ts`); it is never folded in here.
 */
import type { Database } from '../db'
import { CATALOG_VERSION, READER_PURPOSE_PERMISSIONS, SUBJECT_READER_PURPOSE_PERMISSIONS, permissionIntroducedIn, readerPurposeIntroducedIn, type HubRoleAssignment, type Permission, type RoleCatalog } from '@shared/permissions'
import type { ReaderPurpose, SubjectReaderPurpose } from '@protocol/schemas/hubs'
import { ServiceError } from '../services/service-error'
import { hubCatalogVersion } from '../services/hub-chain'
import { resolveEncryptionPubkeys } from './encryption-keys'
import { adminStateOf, holdsInHub, listHolderPubkeys } from './hub-admin'
import { hpkeRecipientPubkey, type HpkeRecipientPubkey } from './hpke-recipient'

/**
 * What a hub member must hold, IN THE HUB, to be a reader of each tier of a
 * contact (PROTOCOL §4.30, "Contact readers"). Each tier is the union of the
 * holders of ANY listed permission set, and every tier also contains the hub's
 * admin readers — the invariant that a contact is never sealed to a set without
 * an admin in it.
 *
 * - `summary`: `contacts:view` — the permission the contact summary schema
 *   (`contactSummarySchema`) documents as its audience — and `contacts:view-pii`,
 *   so that whoever may open a contact's PII may also open what labels it.
 *   `contacts:search` alone is NOT a reader: it finds a contact, it does not read it.
 * - `pii`: `contacts:view-pii` (identifiers, demographics, emergency contacts).
 *
 * Tested through the same hub-roles-only predicate as the admin set, so a
 * wildcard such as `contacts:*` qualifies and a global super-admin's `*` in
 * `users.roles` does not.
 */
export const CONTACT_TIER_PERMISSIONS = {
  summary: [['contacts:view'], ['contacts:view-pii']],
  pii: [['contacts:view-pii']],
} as const satisfies Record<string, readonly (readonly Permission[])[]>

/**
 * What a member must hold IN THE HUB to set, rotate or clear its escrow key.
 *
 * A7: "set/rotated by hub admins (`hubs:manage-keys`)". The escrow key reads
 * every purpose and every contact tier, so installing one hands its holder a
 * reader of everything the hub seals. Nobody may confer read access they do
 * not hold themselves: the setter needs `hubs:manage-keys` AND every reader purpose's permissions (which
 * include the admin minimum). Otherwise a custom role granting only
 * `hubs:manage-keys` would be a path to reading every note.
 */
export function hubEscrowManagePermissions(catalogVersion: number): string[] {
  // Under the hub chain's catalogue version (#3648): a purpose, or a
  // permission, a later version introduced is no reader in this hub yet, so it
  // is no requirement either — the crate's `escrow_set` rule, bounded the same.
  const purposes = Object.entries(READER_PURPOSE_PERMISSIONS)
    .filter(([purpose]) => readerPurposeIntroducedIn(purpose) <= catalogVersion)
    .flatMap(([, perms]) => perms)
  return [
    ...new Set([
      'hubs:manage-keys',
      ...purposes,
      // The escrow key is a reader of every contact tier too (#2741).
      ...Object.values(CONTACT_TIER_PERMISSIONS).flat(2),
    ]),
  ].filter(p => permissionIntroducedIn(p) <= catalogVersion)
}

/** {@link hubEscrowManagePermissions} under the newest catalogue. */
export const HUB_ESCROW_MANAGE_PERMISSIONS: readonly string[] = hubEscrowManagePermissions(CATALOG_VERSION)

/**
 * The reader set of `hubId` for `purpose`: the registered device X25519 keys
 * of every member whose signed bundles declare the purpose's permissions in
 * that hub. Deduplicated, in a stable order.
 *
 * Empty for a purpose the hub's chain has not adopted (#3949): the hub has no
 * such reader yet, exactly as the crate refuses it a purpose group
 * (`chain_purpose_after_catalog`). What the purpose seals goes to the `admin`
 * set alone until an admin signs the upgrade.
 *
 * A holder with no registered device contributes nothing — there is no key to
 * address them by, and inventing one is the defect `HpkeRecipientPubkey`
 * exists to prevent. An EMPTY `admin` set is possible only on a hub that breaks
 * the last-admin invariant; callers that seal must refuse it (A8), never store
 * under it.
 */
export async function readersFor(db: Database, hubId: string, purpose: ReaderPurpose): Promise<HpkeRecipientPubkey[]> {
  // Every chain has the version-1 purposes, so only a later one costs a chain read.
  const since = readerPurposeIntroducedIn(purpose)
  if (since > 1 && since > await hubCatalogVersion(db, hubId)) return []
  return deviceReaders(db, await listHolderPubkeys(db, hubId, READER_PURPOSE_PERMISSIONS[purpose]))
}

/**
 * The device keys of `holders` (Ed25519 user ids, resolved HERE and never
 * emitted). Deduplicated, in a stable order. A holder with no registered
 * device contributes nothing.
 */
async function deviceReaders(db: Database, holders: readonly string[]): Promise<HpkeRecipientPubkey[]> {
  // An unknown hub has no members: the empty set, which every sealing caller
  // refuses. Routes 404 an unknown hub before asking.
  const byUser = await resolveEncryptionPubkeys(db, [...holders])

  const seen = new Set<string>()
  const readers: HpkeRecipientPubkey[] = []
  const add = (key: HpkeRecipientPubkey | undefined) => {
    if (!key || seen.has(key)) return
    seen.add(key)
    readers.push(key)
  }
  for (const holder of holders) {
    for (const key of byUser.get(holder) ?? []) add(hpkeRecipientPubkey(key))
  }
  return readers
}

/** The readers of one hub's contacts, per tier, every entry an X25519 device key. */
export interface ContactReaders {
  /** Everyone who may open a contact's summary. */
  summary: HpkeRecipientPubkey[]
  /** Everyone who may open a contact's PII. A subset of `summary`. */
  pii: HpkeRecipientPubkey[]
  /**
   * Admin readers only (the `admin` reader set): for the contact-adjacent
   * records no member below an admin may read — affinity groups and
   * relationships.
   */
  admin: HpkeRecipientPubkey[]
}

/**
 * The reader sets of `hubId`'s contacts. See {@link CONTACT_TIER_PERMISSIONS}.
 *
 * Every tier contains {@link ContactReaders.admin}, so when the hub has no
 * admin reader at all (no admin has a registered device — a deployment-level
 * failure) the whole answer is refused with a 503
 * rather than named: a reader set with no admin in it is the defect this
 * exists to prevent (#2741), and the client must not seal one.
 */
export async function contactReadersFor(db: Database, hubId: string): Promise<ContactReaders> {
  const adminHolders = await listHolderPubkeys(db, hubId, READER_PURPOSE_PERMISSIONS.admin)
  const tierHolders = async (anyOf: readonly (readonly string[])[]): Promise<string[]> => {
    const holders = new Set(adminHolders)
    for (const required of anyOf) for (const holder of await listHolderPubkeys(db, hubId, required)) holders.add(holder)
    return [...holders]
  }
  const admin = await deviceReaders(db, adminHolders)
  if (admin.length === 0) {
    throw new ServiceError(503, 'This hub has no admin reader (no admin device registered); contacts cannot be sealed to anyone who can recover them')
  }
  return {
    summary: await deviceReaders(db, await tierHolders(CONTACT_TIER_PERMISSIONS.summary)),
    pii: await deviceReaders(db, await tierHolders(CONTACT_TIER_PERMISSIONS.pii)),
    admin,
  }
}

/**
 * The SUBJECT reader set of a record of `hubId` (PROTOCOL §2.4.2, "Subject
 * readers"): the registered device X25519 keys of `subjectPubkey` — the one
 * member the record is about, e.g. the volunteer who answered a call — when,
 * and only when, they hold the purpose's permissions in that hub. Never anyone
 * else's keys.
 *
 * Resolved with the same candidate filter and hub-roles-only predicate as
 * {@link readersFor}: a subject who has left the hub, is mid-erasure, or holds
 * the permission only through a global role is not a reader. Empty when they
 * hold nothing, or hold it with no registered device — a subject reader set is
 * an ADDITION to a hub-wide set, so empty is not an A8 violation on its own;
 * the caller refuses or alerts on the union, never on this part.
 *
 * Fixed at seal time like every reader set: a member granted the permission
 * later does not gain records sealed before. For `call-history-own` that costs
 * nothing — a volunteer's own calls are answered after they hold it (#1342).
 */
export async function subjectReadersFor(
  db: Database,
  hubId: string,
  purpose: SubjectReaderPurpose,
  subjectPubkey: string,
): Promise<HpkeRecipientPubkey[]> {
  const holders = await listHolderPubkeys(db, hubId, SUBJECT_READER_PURPOSE_PERMISSIONS[purpose])
  if (!holders.includes(subjectPubkey)) return []
  const keys = (await resolveEncryptionPubkeys(db, [subjectPubkey])).get(subjectPubkey) ?? []
  const seen = new Set<string>()
  const readers: HpkeRecipientPubkey[] = []
  for (const raw of keys) {
    const key = hpkeRecipientPubkey(raw)
    if (!key || seen.has(key)) continue
    seen.add(key)
    readers.push(key)
  }
  return readers
}

/**
 * Refuse a hub escrow key change by anyone who does not hold
 * {@link HUB_ESCROW_MANAGE_PERMISSIONS} in that hub's OWN role assignments.
 *
 * The usual route guard resolves hub permissions through
 * `resolveHubPermissions`, which hands a global super-admin `*` in every hub.
 * For this setting that would be a D1 violation by construction: whoever
 * installs the escrow key holds a reader of every purpose, so a super-admin
 * able to install one could read any hub. "The escrow key is controlled by the
 * hub" (D1) means the hub's roles, and only those, decide.
 */
export function assertMayManageHubEscrow(
  actor: { active: boolean; status?: string; hubRoles?: HubRoleAssignment[] },
  hubId: string,
  catalog: RoleCatalog,
  /** The hub chain's catalogue version (the newest for a hub with no chain). */
  catalogVersion: number,
): void {
  const state = adminStateOf({
    active: actor.active,
    status: actor.status ?? 'active',
    hubRoles: actor.hubRoles ?? [],
  })
  const required = hubEscrowManagePermissions(catalogVersion)
  if (!holdsInHub(state, hubId, required, catalog)) {
    throw new ServiceError(
      403,
      `Managing a hub's escrow key requires ${required.join(', ')} from roles in that hub`,
    )
  }
}

