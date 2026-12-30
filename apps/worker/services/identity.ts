/**
 * IdentityService — replaces IdentityDO.
 *
 * Manages volunteers, sessions, invite codes, WebAuthn credentials/challenges,
 * devices, provisioning rooms, hub roles, and admin bootstrap.
 * All state is stored in PostgreSQL via Drizzle ORM.
 */
import { clearTables } from '../db/reset-tables'
import { eq, and, or, lt, sql, inArray, asc, isNotNull, isNull, ne, type SQL } from 'drizzle-orm'
import { timingSafeCompare } from '../lib/timing-safe'
import { newUserHandle } from '../lib/webauthn'
import { isHubMember } from '../lib/hub-membership'
import { openDeviceName, openInviteContact, openPushToken, openUserName, openUserPhone, sealDeviceName, sealInviteContact, sealPushToken, sealUserName, sealUserPhone, type InviteContact } from '../lib/crypto'
import { buildReaderPubkeys, resolveEncryptionPubkeys } from '../lib/encryption-keys'
import { contactReadersFor, readersFor, subjectReadersFor, type ContactReaders } from '../lib/readers'
import { hpkeRecipientPubkey } from '../lib/hpke-recipient'
import type { ReaderPurpose } from '@protocol/schemas/hubs'
import type { Database } from '../db'
import { legacyDeviceDetails, legacyInviteContacts, legacyUserContacts } from '../db/legacy-plaintext-columns'
import { signedHubInviteSchema, type SignedHubInvite } from '@protocol/schemas/hub-chain'
import {
  users,
  roles as roleDefinitions,
  sessions,
  inviteCodes,
  webauthnCredentials,
  webauthnChallenges,
  devices,
  provisionRooms,
  systemSettings,
  securityEvents,
  deviceVerifications,
  authNonces,
  envelopeRevocationJobs,
  deviceKeyClaims,
  hubPendingMembers,
  hubPendingInvites,
  groupGrants,
  sigchainLinks,
} from '../db/schema'
import type {
  User,
  InviteCode,
  WebAuthnCredential,
  WebAuthnSettings,
  ServerSession,
  DeviceRecord,
} from '../types'
import { ErasedIdentityError, ServiceError } from './service-error'
import { cacheChainRolesOfRegistrant } from './hub-chain'
import { releaseAssignedConversations, removeUserRow } from './erasure-user-references'
import { assertKeyNotErased, lockIdentityForErasure } from './erased-actors'
import { chainDeviceEncryptionKeys, claimDeviceKeys, DeviceKeyReusedError, DeviceNotInChainError, DEVICE_ADDING_LINKS, namesDevice, revokeDeviceKeys, revokedDeviceKeysAmong, type DeviceKeyClaim } from '../lib/device-key-claims'
import type { SampleIdentity } from '../lib/sample-identities'
import { destructiveResetRefusal, type DevSurfacesEnv } from '../lib/dev-surfaces'
import { isRevokedSigningKey } from '../lib/revoked-signing-keys'
import { createLogger } from '../lib/logger'
import { withRetry, isRetryableDbError } from '../lib/retry'
import {
  permissionGranted,
  resolveAccountPermissions,
  resolveHubPermissions,
  resolveHubRoleIds,
  type Role,
} from '@shared/permissions'
import { getCircuitBreaker } from '../lib/circuit-breaker'
import { adminStateOf, assertHubsKeepEffectiveAuthority, assertInstanceKeepsSuperAdmin } from '../lib/hub-admin'
import { SINGLETON_ID } from './system-settings-row'

const log = createLogger('services.identity')

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

import {
  SESSION_DURATION_MS,
  RENEWAL_THRESHOLD_MS,
  decideSessionRenewal,
  type RenewalDecision,
} from '../lib/session-renewal'
import { decideDeviceRegistration } from '../lib/device-eviction'
import type { HpkeRecipientPubkey } from '../lib/hpke-recipient'
import { getUserHpkeRecipients } from '../lib/device-recipients'
/**
 * Refusal for revoking the account's own signing key or the requesting device
 * (#3945). Until #3051 gives devices their own keys, linked devices share the
 * identity key, so one linked device cannot be revoked separately.
 */
export const UNREVOCABLE_DEVICE_MESSAGE = 'This device signs with the account identity key or made this request, and cannot be revoked'

const INVITE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
const CHALLENGE_TTL_MS = 5 * 60 * 1000 // 5 minutes
const PROVISION_ROOM_TTL_MS = 5 * 60 * 1000 // 5 minutes

/** Fields a non-admin volunteer may self-update */
const VOLUNTEER_SAFE_FIELDS = new Set([
  'name', 'phone', 'spokenLanguages', 'uiLanguage', 'profileCompleted',
  'transcriptionEnabled', 'onBreak', 'callPreference',
  'specializations', // Epic 340: volunteers can self-update specializations
])

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// isDuplicateKeyError imported from shared utility
import { isDuplicateKeyError } from '../lib/db-errors'

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

/** Generate a cryptographically random hex token of `bytes` length */
function randomHexToken(bytes: number): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return Array.from(buf).map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * A call preference that rings the volunteer's own phone over the PSTN (#2181).
 * The server needs their number only for that leg, so it keeps one only while the
 * preference is one of these; `browser` clears it. An unset preference reads as
 * `phone`, the account default.
 */
const PSTN_CALL_PREFERENCES: ReadonlySet<string> = new Set(['phone', 'both'])
function ringsPstn(callPreference: string | null | undefined): boolean {
  return PSTN_CALL_PREFERENCES.has(callPreference ?? 'phone')
}

/**
 * A user as far as a server-side decision needs them — who a call rings or a
 * conversation is assigned to, who is paged for an incident, who a record key
 * is wrapped for, whose SIP endpoint is torn down (#2181). It carries no opened
 * value: no name, and the phone only as whether one is stored. Reading it
 * decrypts nothing, so a seal anywhere on the instance that will not open
 * cannot stop any of those decisions. Display paths, which do need the name or
 * number, read a {@link User} and fail loudly on a seal that will not open.
 */
export type UserFacts = Omit<User, 'name' | 'phone' | 'encryptedSecretKey'> & {
  hasPhone: boolean
}

/** Map a DB volunteer row to {@link UserFacts}, opening nothing. */
function rowToUserFacts(row: typeof users.$inferSelect): UserFacts {
  return {
    pubkey: row.pubkey,
    roles: row.roles,
    hubRoles: (row.hubRoles as User['hubRoles']) ?? [],
    active: row.active,
    createdAt: row.createdAt.toISOString(),
    transcriptionEnabled: row.transcriptionEnabled ?? true,
    spokenLanguages: row.spokenLanguages ?? [],
    uiLanguage: row.uiLanguage ?? 'en',
    profileCompleted: row.profileCompleted ?? false,
    onBreak: row.onBreak ?? false,
    callPreference: (row.callPreference as User['callPreference']) ?? 'phone',
    supportedMessagingChannels: (row.supportedMessagingChannels as User['supportedMessagingChannels']),
    messagingEnabled: row.messagingEnabled ?? undefined,
    specializations: row.specializations ?? [],
    maxCaseAssignments: row.maxCaseAssignments ?? undefined,
    teamId: row.teamId ?? undefined,
    supervisorPubkey: row.supervisorPubkey ?? undefined,
    hasPhone: row.phoneSealed !== null,
  }
}

/** Map a DB volunteer row to the legacy User interface shape; `phone` and `name` are the opened values. */
function rowToUser(row: typeof users.$inferSelect, phone: string, name: string): User {
  const { hasPhone: _hasPhone, ...facts } = rowToUserFacts(row)
  return { ...facts, name, phone, encryptedSecretKey: row.encryptedSecretKey ?? '' }
}

/** The display name a configured (ADMIN_PUBKEY) or bootstrapped admin starts with. */
const DEFAULT_ADMIN_NAME = 'Admin'

/** The user row created for a configured (ADMIN_PUBKEY) platform admin; `nameSealed` is DEFAULT_ADMIN_NAME sealed to it. */
function platformAdminRow(pubkey: string, nameSealed: string | null): typeof users.$inferInsert {
  return {
    pubkey,
    nameSealed,
    roles: ['role-super-admin'],
    active: true,
    encryptedSecretKey: '',
    transcriptionEnabled: true,
    spokenLanguages: ['en', 'es'],
    uiLanguage: 'en',
    profileCompleted: true,
    onBreak: false,
    callPreference: 'phone',
  }
}

/** Strip encryptedSecretKey from volunteer for external responses */
function sanitizeUser(vol: User): Omit<User, 'encryptedSecretKey'> & { encryptedSecretKey?: undefined } {
  return { ...vol, encryptedSecretKey: undefined }
}

/**
 * One row of the admin member directory (`GET /api/identity/members`, #1701) —
 * the shape the iOS admin Volunteers screen decodes (`ClientUser`).
 *
 * Deliberately narrower than the user record. It carries no `phone`, and no
 * `hubRoles` and no role ids or role names: which hubs a person belongs to
 * and which (possibly custom, possibly implicating) roles they hold there is
 * org structure, and the screen needs only the admin/volunteer distinction.
 */
export interface MemberDirectoryEntry {
  id: string
  pubkey: string
  displayName: string | null
  role: 'admin' | 'volunteer'
  status: 'active' | 'inactive'
  createdAt: string
}

/**
 * What the call-ring resolver knows about a volunteer (#2181). It carries no
 * opened value: no name, and the phone only as whether one is stored. Picking
 * who a call rings decrypts nothing, so no seal that fails to open can stop
 * that choice, for this hub or for any other. The ring path opens the numbers
 * of the volunteers it dials with {@link IdentityService.openRingPhones},
 * one row at a time.
 */
export type RingCandidate = Pick<UserFacts, 'pubkey' | 'roles' | 'hubRoles' | 'active' | 'onBreak' | 'callPreference' | 'hasPhone'>

/**
 * The phones a call's PSTN legs dial. `unopenable` lists the volunteers whose
 * stored number did not open. Each one has already been logged as an error,
 * and none of them stopped the rest from opening.
 */
export interface RingPhones {
  phones: ReadonlyMap<string, string>
  unopenable: string[]
}

/**
 * "Admin" is the same predicate the auth middleware uses for the admin
 * passkey requirement: the roles grant `settings:manage`. From inside a hub
 * only the roles that carry authority THERE count (`resolveHubPermissions`),
 * so a hub never learns that one of its volunteers administers another hub.
 * Outside a hub — the instance view, readable only by a global `users:read`
 * holder — it is an admin anywhere (`resolveAccountPermissions`).
 */
function toMemberDirectoryEntry(
  user: Pick<User, 'pubkey' | 'name' | 'roles' | 'hubRoles' | 'active' | 'createdAt'>,
  allRoles: Role[],
  hubId: string | undefined,
): MemberDirectoryEntry {
  const hubRoles = user.hubRoles ?? []
  const permissions = hubId
    ? resolveHubPermissions(user.roles, hubRoles, allRoles, hubId)
    : resolveAccountPermissions(user.roles, hubRoles, allRoles)
  return {
    id: user.pubkey,
    pubkey: user.pubkey,
    displayName: user.name ? user.name : null,
    role: permissionGranted(permissions, 'settings:manage') ? 'admin' : 'volunteer',
    status: user.active ? 'active' : 'inactive',
    createdAt: user.createdAt,
  }
}

/**
 * SQL predicate: the user is a member of `hubId`. A user can belong to several
 * hubs at once, so this matches any `hub_roles` entry for the hub. Super-admins
 * (a global role granting `*`) reach every hub through hubContext, so they count
 * as members of each; role-super-admin is also matched by id because
 * resolvePermissions falls back to DEFAULT_ROLES when the roles table lacks it.
 */
function hubMember(hubId: string): SQL {
  return sql`(
    ${users.hubRoles} @> jsonb_build_array(jsonb_build_object('hubId', ${hubId}::text))
    OR ${users.roles} @> ARRAY['role-super-admin']::text[]
    OR EXISTS (
      SELECT 1 FROM ${roleDefinitions}
      WHERE ${roleDefinitions.id} = ANY(${users.roles})
        AND ${roleDefinitions.permissions} @> ARRAY['*']::text[]
    )
  )`
}

/** A user as seen from inside one hub: their role assignments in other hubs are not its business */
function scopeToHub<U extends Pick<User, 'hubRoles'>>(user: U, hubId: string | undefined): U {
  if (!hubId) return user
  return { ...user, hubRoles: (user.hubRoles ?? []).filter(hr => hr.hubId === hubId) }
}

/**
 * A user as seen from inside one hub (#1044). A hub's admins must not learn
 * which OTHER hubs a person belongs to, nor their roles there:
 * - `hubRoles` is trimmed to this hub's assignment;
 * - `roles` is the set that carries authority in this hub — the hub
 *   assignment, plus the global roles of a super-admin (the only global roles
 *   that reach into a hub). Other global roles are not disclosed.
 */
function sanitizeUserForHub(vol: User, hubId: string, allRoles: Role[]): ReturnType<typeof sanitizeUser> {
  const assignment = (vol.hubRoles ?? []).filter(hr => hr.hubId === hubId)
  return {
    ...sanitizeUser(vol),
    roles: resolveHubRoleIds(vol.roles, assignment, allRoles, hubId),
    hubRoles: assignment,
  }
}

/**
 * An invite admits someone to a hub AS the roles it names (#2194): one that
 * names none admits a member nobody can schedule, ring or grant anything to.
 * `routes/invites.ts` resolves an empty REQUEST to the hub template's default
 * and refuses when that is empty too — this is the same refusal at the two
 * writers behind it (minting the invite, and admitting the pending member on
 * redemption), so a caller that is not that route cannot write one either.
 */
function refuseRolelessAdmission(roleIds: readonly string[]): void {
  if (roleIds.length === 0) {
    throw new ServiceError(400, 'An invite must grant at least one role')
  }
}

/** Map a DB invite row to InviteCode interface; `contact` is the opened invitee details. */
function rowToInvite(row: typeof inviteCodes.$inferSelect, contact: InviteContact): InviteCode {
  return {
    code: row.code,
    name: contact.name,
    phone: contact.phone,
    roleIds: row.roleIds,
    hubId: row.hubId,
    createdBy: row.createdBy ?? '',
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    usedAt: row.usedAt?.toISOString(),
    usedBy: row.usedBy ?? undefined,
    anchor: row.hubId && row.anchorSeq !== null && row.anchorHash !== null
      ? { hub: row.hubId, seq: row.anchorSeq, hash: row.anchorHash }
      : null,
  }
}

/** The verdict on a stored session: a renewal decision, or that its signing key was revoked. */
type SessionVerdict = RenewalDecision | { action: 'revoked_key' }

/**
 * The single definition of whether a stored session may authenticate.
 * `validateSession` acts on the verdict (renew, delete, reject); `countLiveSessions`
 * only reads it, so the two can never disagree about what "live" means.
 */
function classifySession(
  row: Pick<typeof sessions.$inferSelect, 'pubkey' | 'devicePubkey' | 'expiresAt' | 'createdAt'>,
  deviceRevokedAt: Date | null,
  now: Date,
): SessionVerdict {
  if (isRevokedSigningKey(row.pubkey)) return { action: 'revoked_key' }
  // A session belongs to a device (#3945). One that names none cannot be ended
  // by revoking its device, and one whose device was revoked is over.
  if (!row.devicePubkey || isRevokedSigningKey(row.devicePubkey) || deviceRevokedAt !== null) {
    return { action: 'revoked_key' }
  }
  return decideSessionRenewal(row.expiresAt, now, RENEWAL_THRESHOLD_MS, SESSION_DURATION_MS, row.createdAt)
}

/**
 * A session row with the revocation time of the device it belongs to — the one
 * read every session verdict is made from, so a revoked device's session never
 * counts as live anywhere.
 */
const sessionWithDevice = {
  session: sessions,
  deviceRevokedAt: deviceKeyClaims.revokedAt,
}

function isSessionLive(verdict: SessionVerdict): boolean {
  return verdict.action === 'valid' || verdict.action === 'renew'
}

/** Map a DB session row to ServerSession interface */
function rowToSession(row: typeof sessions.$inferSelect, devicePubkey: string): ServerSession {
  return {
    token: row.token,
    pubkey: row.pubkey,
    devicePubkey,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  }
}

/** Map a DB webauthn credential row to WebAuthnCredential interface */
function rowToWebAuthnCredential(row: typeof webauthnCredentials.$inferSelect): WebAuthnCredential {
  return {
    id: row.credentialId,
    publicKey: row.publicKey,
    counter: row.counter,
    transports: row.transports ?? [],
    backedUp: row.backedUp ?? false,
    label: row.label,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? '',
  }
}

/** Map a DB device row to DeviceRecord interface; `pushToken` is the opened token. */
function rowToDevice(row: typeof devices.$inferSelect, pushToken: string): DeviceRecord {
  return {
    platform: row.platform as DeviceRecord['platform'],
    pushToken,
    wakeKeyPublic: row.wakeKeyPublic ?? '',
    x25519Pubkey: row.x25519Pubkey ?? null,
    registeredAt: row.registeredAt.toISOString(),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? row.registeredAt.toISOString(),
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class IdentityService {
  /**
   * @param adminPubkey The platform admin configured via ADMIN_PUBKEY. This user
   *   is the root of trust for the deployment and must always hold
   *   role-super-admin — see `enforceAdminRoles`.
   * @param serverKek SERVER_KEK, which seals a volunteer's identity at rest (#2181):
   *   their phone (opened to dial it), a device's push tokens (opened to send to
   *   them), and the names of users, devices and invitees (opened only to answer
   *   the clients that show them). Without it nothing can be sealed or opened, and
   *   a write or read that needs it is refused, never stored or returned in the clear.
   */
  constructor(
    protected db: Database,
    protected adminPubkey?: string,
    protected serverKek?: string,
    /**
     * HMAC_SECRET: reads the erased-actor marker. Every path that creates a user refuses a key
     * whose identity was erased (#4185), and a deployment without the secret cannot tell, so
     * those paths refuse rather than create.
     */
    protected markerSecret?: string,
  ) {}

  /** Refuse to create a user for an identity key that was erased (#4185). On the creating transaction. */
  private refuseErasedKey(tx: Pick<Database, 'execute' | 'select'>, pubkey: string): Promise<void> {
    return assertKeyNotErased(tx, pubkey, this.markerSecret)
  }

  private kekFor(what: string): string {
    if (!this.serverKek) throw new ServiceError(500, `SERVER_KEK is not configured: cannot handle ${what}`)
    return this.serverKek
  }

  /** Seal a phone for the user's row; an empty number is stored as nothing. */
  private sealPhone(userPubkey: string, phone: string | null | undefined): string | null {
    if (!phone) return null
    return sealUserPhone(phone, userPubkey, this.kekFor(`the phone of user ${userPubkey}`))
  }

  /** Open a user's stored phone ('' when none). A row that will not open is an error naming the user, never ''. */
  private openPhone(row: { pubkey: string; phoneSealed: string | null }): string {
    if (!row.phoneSealed) return ''
    const kek = this.kekFor(`the phone of user ${row.pubkey}`)
    try {
      return openUserPhone(row.phoneSealed, row.pubkey, kek)
    } catch (err) {
      log.error('Sealed phone does not open', { pubkeyPrefix: row.pubkey.slice(0, 8), error: err instanceof Error ? err.message : String(err) })
      throw new ServiceError(500, `The sealed phone number of user ${row.pubkey} does not open`)
    }
  }

  /** Seal a display name for the user's row; an empty name is stored as nothing. */
  private sealName(userPubkey: string, name: string | null | undefined): string | null {
    if (!name) return null
    return sealUserName(name, userPubkey, this.kekFor(`the name of user ${userPubkey}`))
  }

  /** Open a user's stored display name ('' when none). A row that will not open is an error naming the user, never ''. */
  private openName(row: { pubkey: string; nameSealed: string | null }): string {
    if (!row.nameSealed) return ''
    const kek = this.kekFor(`the name of user ${row.pubkey}`)
    try {
      return openUserName(row.nameSealed, row.pubkey, kek)
    } catch (err) {
      log.error('Sealed name does not open', { pubkeyPrefix: row.pubkey.slice(0, 8), error: err instanceof Error ? err.message : String(err) })
      throw new ServiceError(500, `The sealed name of user ${row.pubkey} does not open`)
    }
  }

  private toUser(row: typeof users.$inferSelect): User {
    return rowToUser(row, this.openPhone(row), this.openName(row))
  }

  /** Seal a device's name for its row; an empty name is stored as nothing. */
  private sealDeviceNameFor(deviceId: string, name: string | null | undefined): string | null {
    if (!name) return null
    return sealDeviceName(name, deviceId, this.kekFor(`the name of device ${deviceId}`))
  }

  /** Open a device's stored name (null when none). A row that will not open is an error naming the device. */
  private openDeviceNameFor(deviceId: string, sealed: string | null): string | null {
    if (!sealed) return null
    const kek = this.kekFor(`the name of device ${deviceId}`)
    try {
      return openDeviceName(sealed, deviceId, kek)
    } catch (err) {
      log.error('Sealed device name does not open', { deviceId, error: err instanceof Error ? err.message : String(err) })
      throw new ServiceError(500, `The sealed name of device ${deviceId} does not open`)
    }
  }

  /** Seal the invitee's name and phone for the invite's row. */
  private sealInvite(code: string, contact: InviteContact): string {
    return sealInviteContact(contact, code, this.kekFor(`the invitee of invite ${code}`))
  }

  /**
   * Open an invite's sealed invitee details. An invite without them (only a
   * previous-release pod writes one) has none to give; a row that will not open is
   * an error naming the invite, never an empty contact.
   */
  private openInvite(row: { code: string; contactSealed: string | null }): InviteContact {
    if (!row.contactSealed) return { name: '', phone: '' }
    const kek = this.kekFor(`the invitee of invite ${row.code}`)
    try {
      return openInviteContact(row.contactSealed, row.code, kek)
    } catch (err) {
      log.error('Sealed invite contact does not open', { codePrefix: row.code.slice(0, 8), error: err instanceof Error ? err.message : String(err) })
      throw new ServiceError(500, `The sealed invitee details of invite ${row.code.slice(0, 8)}… do not open`)
    }
  }

  private toInvite(row: typeof inviteCodes.$inferSelect): InviteCode {
    return rowToInvite(row, this.openInvite(row))
  }

  private sealToken(deviceId: string, token: string | null | undefined): string | null {
    if (!token) return null
    return sealPushToken(token, deviceId, this.kekFor(`a push token of device ${deviceId}`))
  }

  /** Open a device's stored token ('' when none). A row that will not open is an error naming the device, never ''. */
  private openToken(deviceId: string, sealed: string | null): string {
    if (!sealed) return ''
    const kek = this.kekFor(`a push token of device ${deviceId}`)
    try {
      return openPushToken(sealed, deviceId, kek)
    } catch (err) {
      log.error('Sealed push token does not open', { deviceId, error: err instanceof Error ? err.message : String(err) })
      throw new ServiceError(500, `The sealed push token of device ${deviceId} does not open`)
    }
  }

  /**
   * Enforce the platform-admin invariant: the user identified by ADMIN_PUBKEY
   * always holds role-super-admin.
   *
   * Any write path that can assign roles (createUser, updateUser, invite
   * redemption) must funnel role arrays through this. Without it, a user row
   * for the configured admin can be (re-)created with the default
   * `role-volunteer` — for example when a request races a database reset that
   * has momentarily deleted the row — and the deployment is left with no admin.
   * The scattered per-route "restore the admin" patches only papered over
   * individual paths; this closes the class at the data layer.
   */
  protected enforceAdminRoles(pubkey: string, roles: string[]): string[] {
    if (!this.adminPubkey || pubkey !== this.adminPubkey) return roles
    if (roles.includes('role-super-admin')) return roles
    log.warn('Refusing to demote the configured platform admin', {
      pubkeyPrefix: pubkey.slice(0, 8),
      attemptedRoles: roles,
    })
    return ['role-super-admin']
  }

  // =========================================================================
  // Admin Bootstrap & Init
  // =========================================================================

  /**
   * Whether this instance has ever had an admin, which closes first-admin
   * bootstrap for good (#3947): the record of it, or any account holding
   * role-super-admin, whatever its state (deactivated, or under a revoked key).
   */
  async hasAdmin(db: Database | Tx = this.db): Promise<{ hasAdmin: boolean }> {
    const [settings] = await db
      .select({ firstAdminClaimedAt: systemSettings.firstAdminClaimedAt })
      .from(systemSettings)
      .where(eq(systemSettings.id, SINGLETON_ID))
    if (settings?.firstAdminClaimedAt) return { hasAdmin: true }
    return { hasAdmin: await this.superAdminRowExists(db) }
  }

  private async superAdminRowExists(db: Database | Tx): Promise<boolean> {
    const rows = await db
      .select({ pubkey: users.pubkey })
      .from(users)
      .where(sql`${users.roles} @> ARRAY['role-super-admin']::text[]`)
      .limit(1)
    return rows.length > 0
  }

  /**
   * Record that this instance has had an admin. The first record is kept, and
   * nothing clears it, so removing every admin later does not reopen bootstrap.
   * Everything that can give an instance its first admin calls this. True when
   * this call made the record.
   */
  private async recordFirstAdmin(db: Database | Tx): Promise<boolean> {
    const recorded = await db
      .insert(systemSettings)
      .values({ id: SINGLETON_ID, firstAdminClaimedAt: sql`now()` })
      .onConflictDoUpdate({
        target: systemSettings.id,
        set: { firstAdminClaimedAt: sql`now()` },
        setWhere: isNull(systemSettings.firstAdminClaimedAt),
      })
      .returning({ id: systemSettings.id })
    return recorded.length > 0
  }

  /**
   * Build the HPKE recipient list for a record the SERVER seals: the admin's
   * X25519 recipient key plus the device encryption keys of the given users.
   *
   * Never pass a `users.pubkey` / `c.get('pubkey')` / `conversations.assignedTo`
   * value straight to `hpkeSeal` — those are Ed25519 auth keys and sealing to
   * one silently produces an envelope nobody holds the secret for (#1021).
   */
  async buildReaderPubkeys(
    adminDecryptionPubkey: string | undefined,
    userPubkeys: string[],
  ): Promise<string[]> {
    return buildReaderPubkeys(this.db, adminDecryptionPubkey, userPubkeys)
  }

  /**
   * Map each given user (Ed25519) pubkey to the X25519 encryption pubkeys of
   * their registered devices.
   *
   * Users with no registered device key are absent from the map rather than
   * mapped to an empty array, so a caller cannot mistake "cannot be addressed"
   * for "addressed by their identity key" — the substitution behind #1021.
   *
   * Unlike `buildReaderPubkeys` this adds no admin recipient and flattens
   * nothing: callers that must know *which* member a recipient key belongs to
   * (`GET /api/records/envelope-recipients`) need the association preserved.
   */
  async resolveDeviceEncryptionPubkeys(
    userPubkeys: string[],
  ): Promise<Map<string, string[]>> {
    return resolveEncryptionPubkeys(this.db, userPubkeys)
  }

  /**
   * The reader set of `hubId` for `purpose` (PROTOCOL §2.4.2): the device X25519
   * keys of every member holding the purpose's permissions in that hub. See
   * `lib/readers.ts`.
   */
  async readersFor(hubId: string, purpose: ReaderPurpose): Promise<HpkeRecipientPubkey[]> {
    return readersFor(this.db, hubId, purpose)
  }

  /**
   * The readers of `hubId`'s contacts, per tier (PROTOCOL §4.30). 503 when the
   * hub has no admin reader. See `lib/readers.ts`.
   */
  async contactReadersFor(hubId: string): Promise<ContactReaders> {
    return contactReadersFor(this.db, hubId)
  }

  /**
   * Every key an admin envelope may be addressed to for a record of `hubId`:
   * the hub's `admin` reader set (its admins' devices, see
   * {@link readersFor}), plus `transitionalInstanceKey`.
   *
   * `transitionalInstanceKey` is the instance-wide `ADMIN_DECRYPTION_PUBKEY`.
   * It is NOT a reader of any hub (D1: "the global ADMIN_DECRYPTION_PUBKEY ...
   * [is] removed"); it is listed here only because every shipped client still
   * seals to it and nothing else, so refusing it would refuse every note. It is
   * deleted, with this parameter, once the clients seal to the reader set.
   * Super-admins are never recipients. A record with no hub has no reader set,
   * so only the transitional key.
   *
   * The one definition of "a key an admin holds": server-sealed records are
   * wrapped to it, and client-sealed ones are checked against it.
   */
  async listAdminEnvelopeRecipients(transitionalInstanceKey: string | undefined, hubId?: string): Promise<HpkeRecipientPubkey[]> {
    const readers: HpkeRecipientPubkey[] = hubId === undefined ? [] : await readersFor(this.db, hubId, 'admin')
    const instance = hpkeRecipientPubkey(transitionalInstanceKey?.trim().toLowerCase())
    return instance && !readers.includes(instance) ? [instance, ...readers] : readers
  }

  /**
   * Every key a finished call's §2.5 record of `hubId` is sealed to (#1342):
   *
   * - {@link listAdminEnvelopeRecipients}: the hub's `admin` reader set and the
   *   transitional instance key — the admin system of record (D1);
   * - the hub's `call-history` reader set: holders of `calls:read-history` (D2);
   * - the `call-history-own` subject readers: `answeredBy`'s own devices, when
   *   they hold `calls:read-own-history` in this hub (D3). Never any other
   *   volunteer's.
   *
   * Fixed at seal time (§2.4.2). Deduplicated, admin recipients first. Empty
   * only when the hub has no admin reader and no instance key is configured;
   * the caller treats that as the A8 alarm it is.
   */
  async listCallRecordRecipients(
    transitionalInstanceKey: string | undefined,
    hubId: string,
    answeredBy: string | null,
  ): Promise<string[]> {
    const admin = await this.listAdminEnvelopeRecipients(transitionalInstanceKey, hubId)
    const history = await readersFor(this.db, hubId, 'call-history')
    const own = answeredBy ? await subjectReadersFor(this.db, hubId, 'call-history-own', answeredBy) : []
    return [...new Set<string>([...admin, ...history, ...own])]
  }

  /**
   * Pubkeys of all active super-admins — recipients of client-reported
   * security alerts (e.g. certificate pin mismatches).
   */
  async listActiveSuperAdminPubkeys(): Promise<string[]> {
    const rows = await this.db
      .select({ pubkey: users.pubkey })
      .from(users)
      .where(
        and(
          eq(users.active, true),
          sql`${users.roles} @> ARRAY['role-super-admin']::text[]`,
        ),
      )
    return rows.map((r) => r.pubkey).filter(pubkey => !isRevokedSigningKey(pubkey))
  }

  /**
   * Bootstrap the first admin. Refused on an instance that has ever had one.
   */
  async bootstrapAdmin(pubkey: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.refuseErasedKey(tx, pubkey)
      // Recording comes first: it takes the settings row, so keys claiming a new
      // instance at the same moment take turns and only one of them records it.
      const first = await this.recordFirstAdmin(tx)
      if (!first || await this.superAdminRowExists(tx)) throw new ServiceError(403, 'Admin already exists')

      // Use onConflictDoUpdate instead of onConflictDoNothing:
      // If the user row already exists with role-volunteer (e.g. race between
      // test-reset and concurrent requests), onConflictDoNothing silently skips
      // the insert, leaving the user with the wrong role. onConflictDoUpdate
      // guarantees the admin always ends up with role-super-admin.
      await tx.insert(users).values({
        pubkey,
        nameSealed: this.sealName(pubkey, DEFAULT_ADMIN_NAME),
        roles: ['role-super-admin'],
        active: true,
        encryptedSecretKey: '',
        transcriptionEnabled: true,
        spokenLanguages: ['en', 'es'],
        uiLanguage: 'en',
        profileCompleted: false,
        onBreak: false,
        callPreference: 'phone',
      }).onConflictDoUpdate({
        target: users.pubkey,
        set: {
          roles: ['role-super-admin'],
          active: true,
        },
      })
    })
  }

  /**
   * Seed (or restore) the given admin as an active super-admin. Used by the
   * the dev-surface reset; server startup uses ensurePlatformAdmin, which does
   * not overwrite an existing row.
   */
  async ensureInit(adminPubkey?: string): Promise<void> {
    if (!adminPubkey) return
    // Use onConflictDoUpdate to ensure admin always has role-super-admin.
    // A race condition in test-add-hub-member can create the admin user
    // with role-volunteer; this corrects that on the next ensureInit call
    // (e.g., during test-reset).
    await this.db.transaction(async (tx) => {
      await this.refuseErasedKey(tx, adminPubkey)
      await tx.insert(users).values(platformAdminRow(adminPubkey, this.sealName(adminPubkey, DEFAULT_ADMIN_NAME))).onConflictDoUpdate({
        target: users.pubkey,
        set: {
          roles: ['role-super-admin'],
          active: true,
        },
      })
    })
    await this.recordFirstAdmin(this.db)
  }

  /**
   * Register the sample cast. The identities can only come from
   * `sampleIdentities(env)`, which refuses anywhere the dev surface is closed.
   *
   * A live account is left as it is. An account a removal left behind as a
   * shredded, pubkey-only row is put back (#3278): the sample admin founds the
   * sample hub, so it holds a sigchain, and removing a chain-holder keeps that row
   * (`removeUserRow`) instead of deleting it. The dev teardown removes the cast and
   * the next seed asks for the same per-process keys, so without this the admin
   * stays an erased, inactive founder and every seed after the first is refused.
   *
   * Put back means every column becomes what this insert would have created
   * (`excluded`, the cast's values and the column defaults), except `hub_roles`:
   * the chain is its one writer (#3185), the shredded row already holds `[]`, and
   * the seed's signed links derive it again. The chain itself is not touched.
   */
  async ensureSampleAccounts(identities: readonly SampleIdentity[]): Promise<void> {
    const excluded = (column: { name: string }) => sql`excluded.${sql.identifier(column.name)}`
    for (const account of identities) {
      await this.db.transaction(async (tx) => {
        // The marker is refused; a row left erased and unmarked is the one the dev teardown
        // keeps for a chain and puts back (below).
        await assertKeyNotErased(tx, account.pubkey, this.markerSecret, { allowErasedRow: true })
        await tx.insert(users).values({
          pubkey: account.pubkey,
          nameSealed: this.sealName(account.pubkey, account.name),
          phoneSealed: this.sealPhone(account.pubkey, account.phone),
          roles: account.roleIds,
          active: account.name !== 'Fatima Al-Rashid',
          encryptedSecretKey: '',
          transcriptionEnabled: true,
          spokenLanguages: account.spokenLanguages,
          uiLanguage: 'en',
          profileCompleted: true,
          onBreak: false,
          callPreference: 'phone',
        }).onConflictDoUpdate({
          target: users.pubkey,
          set: {
            roles: excluded(users.roles),
            nameSealed: excluded(users.nameSealed),
            phoneSealed: excluded(users.phoneSealed),
            webauthnUserHandle: excluded(users.webauthnUserHandle),
            status: excluded(users.status),
            availability: excluded(users.availability),
            onBreak: excluded(users.onBreak),
            callPreference: excluded(users.callPreference),
            spokenLanguages: excluded(users.spokenLanguages),
            uiLanguage: excluded(users.uiLanguage),
            transcriptionEnabled: excluded(users.transcriptionEnabled),
            profileCompleted: excluded(users.profileCompleted),
            active: excluded(users.active),
            encryptedSecretKey: '',
            supportedMessagingChannels: excluded(users.supportedMessagingChannels),
            messagingEnabled: excluded(users.messagingEnabled),
            specializations: excluded(users.specializations),
            maxCaseAssignments: excluded(users.maxCaseAssignments),
            teamId: excluded(users.teamId),
            supervisorPubkey: excluded(users.supervisorPubkey),
            updatedAt: new Date(),
          },
          setWhere: eq(users.status, 'erased'),
        })
      })
      if (account.roleIds.includes('role-super-admin')) await this.recordFirstAdmin(this.db)
    }
  }

  /**
   * Server-startup initialisation of the ADMIN_PUBKEY platform admin. Runs on
   * every boot, so unlike `ensureInit` it never overwrites an existing row: it
   * creates the admin when missing and otherwise only restores the
   * `enforceAdminRoles` invariant — appending role-super-admin if the row lacks
   * it, keeping any other roles. `active` is left alone, so an admin who
   * deliberately deactivated the configured admin is not overruled by a restart.
   *
   * An ADMIN_PUBKEY whose identity was erased is not created again (#4185), and the boot goes on:
   * refusing to start would take every volunteer's hotline down over one setting. The operator is
   * told, loudly, to replace it, and first-admin bootstrap stays closed.
   */
  async ensurePlatformAdmin(): Promise<void> {
    if (!this.adminPubkey) return
    const adminPubkey = this.adminPubkey
    try {
      await this.db.transaction(async (tx) => {
        await this.refuseErasedKey(tx, adminPubkey)
        await tx.insert(users).values(platformAdminRow(adminPubkey, this.sealName(adminPubkey, DEFAULT_ADMIN_NAME))).onConflictDoUpdate({
          target: users.pubkey,
          set: {
            roles: sql`array_append(${users.roles}, 'role-super-admin')`,
            updatedAt: new Date(),
          },
          setWhere: sql`NOT (${users.roles} @> ARRAY['role-super-admin']::text[])`,
        })
      })
    } catch (err) {
      if (!(err instanceof ErasedIdentityError)) throw err
      // A configured admin key claims the instance on every boot; an erased one still must, or
      // first-admin bootstrap would be open to whoever calls it first. A replacement key gets its
      // row from this method on the next boot regardless of the record.
      await this.recordFirstAdmin(this.db)
      log.error('ADMIN_PUBKEY names an identity that was erased, so no platform admin account was created for it. Replace ADMIN_PUBKEY with a new key.')
      return
    }
    await this.recordFirstAdmin(this.db)
  }

  /**
   * Seal the identity details an older release stored in the clear (#2181): a
   * volunteer's phone and display name, a device's push / VoIP tokens and name,
   * and an invite's name and phone. Run at boot, before the server takes a
   * request: the migration added the sealed columns but cannot fill them, because
   * SERVER_KEK lives in the application's environment, not in the database. Each
   * row is sealed and its legacy columns cleared in ONE statement guarded on the
   * values it read, so a row is never both, and a row a concurrent write changed
   * is left for the next boot. Idempotent. A volunteer whose call preference no
   * longer rings the PSTN has their number dropped, not sealed (the same rule
   * `updateUser` applies).
   *
   * The legacy columns are not declared in the drizzle schema (the previous
   * release still owns them), hence `legacy-plaintext-columns.ts`. Fails closed: a
   * row that cannot be sealed stops the boot rather than staying in the clear.
   */
  async sealStoredContactDetails(): Promise<{ users: number; devices: number; invites: number }> {
    const userRows = await this.db
      .select({
        pubkey: legacyUserContacts.pubkey,
        phone: legacyUserContacts.phone,
        displayName: legacyUserContacts.displayName,
        callPreference: legacyUserContacts.callPreference,
      })
      .from(legacyUserContacts)
      .where(or(
        and(isNotNull(legacyUserContacts.phone), ne(legacyUserContacts.phone, '')),
        and(isNotNull(legacyUserContacts.displayName), ne(legacyUserContacts.displayName, '')),
      ))
    let sealedUsers = 0
    for (const row of userRows) {
      const phone = row.phone && ringsPstn(row.callPreference) ? this.sealPhone(row.pubkey, row.phone) : null
      const name = this.sealName(row.pubkey, row.displayName)
      const done = await this.db
        .update(legacyUserContacts)
        .set({
          phoneSealed: sql`COALESCE(${legacyUserContacts.phoneSealed}, ${phone}::text)`,
          nameSealed: sql`COALESCE(${legacyUserContacts.nameSealed}, ${name}::text)`,
          phone: null,
          displayName: null,
        })
        .where(and(
          eq(legacyUserContacts.pubkey, row.pubkey),
          sql`${legacyUserContacts.phone} IS NOT DISTINCT FROM ${row.phone}::text`,
          sql`${legacyUserContacts.displayName} IS NOT DISTINCT FROM ${row.displayName}::text`,
        ))
        .returning({ pubkey: legacyUserContacts.pubkey })
      sealedUsers += done.length
    }

    const deviceRows = await this.db
      .select({
        id: legacyDeviceDetails.id,
        pushToken: legacyDeviceDetails.pushToken,
        voipToken: legacyDeviceDetails.voipToken,
        deviceName: legacyDeviceDetails.deviceName,
      })
      .from(legacyDeviceDetails)
      .where(or(
        and(isNotNull(legacyDeviceDetails.pushToken), ne(legacyDeviceDetails.pushToken, '')),
        and(isNotNull(legacyDeviceDetails.voipToken), ne(legacyDeviceDetails.voipToken, '')),
        and(isNotNull(legacyDeviceDetails.deviceName), ne(legacyDeviceDetails.deviceName, '')),
      ))
    let sealedDevices = 0
    for (const row of deviceRows) {
      const push = this.sealToken(row.id, row.pushToken)
      const voip = this.sealToken(row.id, row.voipToken)
      const name = this.sealDeviceNameFor(row.id, row.deviceName)
      const done = await this.db
        .update(legacyDeviceDetails)
        .set({
          pushTokenSealed: sql`COALESCE(${legacyDeviceDetails.pushTokenSealed}, ${push}::text)`,
          voipTokenSealed: sql`COALESCE(${legacyDeviceDetails.voipTokenSealed}, ${voip}::text)`,
          deviceNameSealed: sql`COALESCE(${legacyDeviceDetails.deviceNameSealed}, ${name}::text)`,
          pushToken: null,
          voipToken: null,
          deviceName: null,
        })
        .where(and(
          eq(legacyDeviceDetails.id, row.id),
          sql`${legacyDeviceDetails.pushToken} IS NOT DISTINCT FROM ${row.pushToken}::text`,
          sql`${legacyDeviceDetails.voipToken} IS NOT DISTINCT FROM ${row.voipToken}::text`,
          sql`${legacyDeviceDetails.deviceName} IS NOT DISTINCT FROM ${row.deviceName}::text`,
        ))
        .returning({ id: legacyDeviceDetails.id })
      sealedDevices += done.length
    }

    // `invite_codes.name` / `phone` are NOT NULL DEFAULT '' in the previous
    // release's schema, so they are cleared to '' rather than NULL.
    const inviteRows = await this.db
      .select({ code: legacyInviteContacts.code, name: legacyInviteContacts.name, phone: legacyInviteContacts.phone })
      .from(legacyInviteContacts)
      .where(or(ne(legacyInviteContacts.name, ''), ne(legacyInviteContacts.phone, '')))
    let sealedInvites = 0
    for (const row of inviteRows) {
      const contact = this.sealInvite(row.code, { name: row.name ?? '', phone: row.phone ?? '' })
      const done = await this.db
        .update(legacyInviteContacts)
        .set({
          contactSealed: sql`COALESCE(${legacyInviteContacts.contactSealed}, ${contact}::text)`,
          name: '',
          phone: '',
        })
        .where(and(
          eq(legacyInviteContacts.code, row.code),
          sql`${legacyInviteContacts.name} IS NOT DISTINCT FROM ${row.name}::text`,
          sql`${legacyInviteContacts.phone} IS NOT DISTINCT FROM ${row.phone}::text`,
        ))
        .returning({ code: legacyInviteContacts.code })
      sealedInvites += done.length
    }
    return { users: sealedUsers, devices: sealedDevices, invites: sealedInvites }
  }

  // =========================================================================
  // User CRUD
  // =========================================================================

  /**
   * List users (encryptedSecretKey stripped). Users under revoked signing
   * keys are not members of anything — never listed, never an envelope recipient.
   *
   * With a hubId: only that hub's members (see `hubMember`), each showing only
   * their role assignment in that hub. Without one: every user on the instance.
   */
  async getUsers(hubId?: string): Promise<{ users: ReturnType<typeof sanitizeUser>[] }> {
    const rows = await this.listableUserRows(hubId)
    return { users: rows.map(r => sanitizeUser(scopeToHub(this.toUser(r), hubId))) }
  }

  /**
   * The same people {@link getUsers} lists — a hub's members, each scoped to
   * their assignment in it, or every user on the instance; never a revoked
   * signing key — as {@link UserFacts}, opening no seal (#2181). For every
   * caller that decides something about users without showing their name or
   * number: one row whose seal will not open cannot fail that decision for
   * everyone else.
   */
  async listUserFacts(hubId?: string): Promise<{ users: UserFacts[] }> {
    const rows = await this.listableUserRows(hubId)
    return { users: rows.map(r => scopeToHub(rowToUserFacts(r), hubId)) }
  }

  private async listableUserRows(hubId?: string): Promise<(typeof users.$inferSelect)[]> {
    const rows = hubId
      ? await this.db.select().from(users).where(hubMember(hubId))
      : await this.db.select().from(users)
    return rows.filter(r => !isRevokedSigningKey(r.pubkey))
  }

  /**
   * The volunteers named by `pubkeys`, as far as choosing who a call rings needs
   * them (#2181). Reads only those rows, and opens no seal: see {@link RingCandidate}.
   * A revoked signing key is never a candidate, as in `getUsers`.
   */
  async getRingCandidates(pubkeys: readonly string[]): Promise<{ users: RingCandidate[] }> {
    if (pubkeys.length === 0) return { users: [] }
    const rows = await this.db
      .select({
        pubkey: users.pubkey,
        roles: users.roles,
        hubRoles: users.hubRoles,
        active: users.active,
        onBreak: users.onBreak,
        callPreference: users.callPreference,
        phoneSealed: users.phoneSealed,
      })
      .from(users)
      .where(inArray(users.pubkey, [...new Set(pubkeys)]))
    return {
      users: rows
        .filter(r => !isRevokedSigningKey(r.pubkey))
        .map(r => ({
          pubkey: r.pubkey,
          roles: r.roles,
          hubRoles: (r.hubRoles as User['hubRoles']) ?? [],
          active: r.active,
          onBreak: r.onBreak ?? false,
          callPreference: (r.callPreference as User['callPreference']) ?? 'phone',
          hasPhone: r.phoneSealed !== null,
        })),
    }
  }

  /**
   * Open the stored phones of the volunteers a call is about to dial (#2181).
   *
   * Each row is opened on its own. A number that does not open is logged as an
   * error naming the volunteer, listed in `unopenable`, and left out of
   * `phones`. The other numbers still open, so the other volunteers' phones
   * still ring. A damaged, mis-keyed or half-migrated row costs only that
   * volunteer's own phone leg. It never silences the line for everyone else.
   * Nothing falls back to a plaintext value: an unopenable number is simply
   * not dialled.
   */
  async openRingPhones(pubkeys: readonly string[]): Promise<RingPhones> {
    const phones = new Map<string, string>()
    const unopenable: string[] = []
    if (pubkeys.length === 0) return { phones, unopenable }
    const rows = await this.db
      .select({ pubkey: users.pubkey, phoneSealed: users.phoneSealed })
      .from(users)
      .where(inArray(users.pubkey, [...new Set(pubkeys)]))
    for (const row of rows) {
      if (!row.phoneSealed) continue
      try {
        phones.set(row.pubkey, this.openPhone(row))
      } catch (err) {
        unopenable.push(row.pubkey)
        log.error('Ring: a volunteer\'s sealed phone number does not open — their phone leg is not dialled', {
          pubkeyPrefix: row.pubkey.slice(0, 8),
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return { phones, unopenable }
  }

  /**
   * List the members of one hub, as seen from inside that hub (#1044).
   * Users without a role assignment in `hubId` are not returned.
   */
  async getHubUsers(hubId: string, allRoles: Role[]): Promise<{ users: ReturnType<typeof sanitizeUser>[] }> {
    const rows = await this.db.select().from(users).where(isHubMember(hubId))
    return {
      users: rows.map(r => sanitizeUserForHub(this.toUser(r), hubId, allRoles)),
    }
  }

  /**
   * The admin member directory (#1701). The same people `getUsers` lists —
   * a hub's members under a hub, every user on the instance without one, and
   * never a revoked signing key — projected to {@link MemberDirectoryEntry}.
   */
  async getMemberDirectory(allRoles: Role[], hubId?: string): Promise<{ members: MemberDirectoryEntry[] }> {
    // The directory carries no phone, so no stored number is opened for it.
    const rows = await this.listableUserRows(hubId)
    return { members: rows.map(r => toMemberDirectoryEntry(scopeToHub(rowToUser(r, '', this.openName(r)), hubId), allRoles, hubId)) }
  }

  /**
   * The display names of the given users, opened from their seals (#2181). A user
   * with no stored name, or no row, is absent from the map. A seal that will not
   * open is an error naming the user, never a missing entry.
   */
  async getDisplayNames(pubkeys: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (pubkeys.length === 0) return new Map()
    const rows = await this.db
      .select({ pubkey: users.pubkey, nameSealed: users.nameSealed })
      .from(users)
      .where(inArray(users.pubkey, [...new Set(pubkeys)]))
    const names = new Map<string, string>()
    for (const row of rows) {
      const name = this.openName(row)
      if (name) names.set(row.pubkey, name)
    }
    return names
  }

  /**
   * Get a single volunteer by pubkey. With a hubId, 404 unless they are a
   * member of that hub, and only their role assignment in it.
   */
  async getUser(pubkey: string, hubId?: string): Promise<ReturnType<typeof sanitizeUser>> {
    const rows = await this.db
      .select()
      .from(users)
      .where(and(eq(users.pubkey, pubkey), hubId ? hubMember(hubId) : undefined))
      .limit(1)
    if (rows.length === 0) throw new ServiceError(404, 'Not found')
    return sanitizeUser(scopeToHub(this.toUser(rows[0]), hubId))
  }

  /**
   * Get one member of a hub, as seen from inside that hub. A user who exists
   * but is not a member of `hubId` is indistinguishable from one who does not
   * exist (404) — the hub must not learn about other hubs' people (#1044).
   */
  async getHubUser(pubkey: string, hubId: string, allRoles: Role[]): Promise<ReturnType<typeof sanitizeUser>> {
    const rows = await this.db
      .select()
      .from(users)
      .where(and(eq(users.pubkey, pubkey), isHubMember(hubId)))
      .limit(1)
    if (rows.length === 0) throw new ServiceError(404, 'Not found')
    return sanitizeUserForHub(this.toUser(rows[0]), hubId, allRoles)
  }

  /**
   * Get a volunteer's full record (including encryptedSecretKey) — internal use only.
   * Every authority decision resolves the acting key here, so a revoked signing
   * key resolves to no user at all.
   */
  async getUserInternal(pubkey: string): Promise<User | null> {
    if (isRevokedSigningKey(pubkey)) return null
    const rows = await this.db
      .select()
      .from(users)
      .where(eq(users.pubkey, pubkey))
      .limit(1)
    return rows.length > 0 ? this.toUser(rows[0]) : null
  }

  /**
   * Create a new user.
   *
   * No role is implied: `roleIds` are the GLOBAL roles they hold, and none
   * means none — only an instance-level caller (a super-admin on the unscoped
   * route) can ask for one. Hub membership is never written here: it is a
   * signed role_grant on the hub's chain (#3133), and the account-wide `roles`
   * column is authority over the whole instance, so a hub grant written to it
   * would make a hub admin an admin of every hub (#2153).
   */
  async createUser(data: {
    pubkey: string
    name: string
    /** Omitted or `''` = no phone (#3556); a present one was validated dialable at the boundary. */
    phone?: string
    roleIds?: string[]
    roles?: string[]
    encryptedSecretKey: string
    specializations?: string[]
    maxCaseAssignments?: number
    supervisorPubkey?: string
  }): Promise<{ volunteer: ReturnType<typeof sanitizeUser> }> {
    if (isRevokedSigningKey(data.pubkey)) throw new ServiceError(400, 'This signing key is revoked')
    // Global roles only: a hub role is a signed role_grant on the hub's chain (#3133).
    const roles = this.enforceAdminRoles(data.pubkey, data.roleIds ?? data.roles ?? [])
    // onConflictDoNothing (not onConflictDoUpdate): a second create for a pubkey
    // that already belongs to a DIFFERENT person must never overwrite their row —
    // unlike bootstrapAdmin/ensureInit above, which intentionally re-assert one
    // known admin's fields. Without this, re-running demo-mode setup (its demo
    // accounts have fixed pubkeys) let a bare Postgres unique-violation escape
    // past Drizzle into app.ts's catch-all handler as an opaque 500 instead of a
    // clean, catchable error (#1197).
    const row = await this.db.transaction(async (tx) => {
      await this.refuseErasedKey(tx, data.pubkey)
      const [inserted] = await tx.insert(users).values({
        pubkey: data.pubkey,
        nameSealed: this.sealName(data.pubkey, data.name),
        // callPreference below is 'phone', so the number is kept (#2181).
        phoneSealed: this.sealPhone(data.pubkey, data.phone),
        roles,
        encryptedSecretKey: data.encryptedSecretKey,
        transcriptionEnabled: true,
        spokenLanguages: ['en'],
        uiLanguage: 'en',
        profileCompleted: false,
        onBreak: false,
        callPreference: 'phone',
        specializations: data.specializations ?? [],
        maxCaseAssignments: data.maxCaseAssignments,
        supervisorPubkey: data.supervisorPubkey,
      })
        .onConflictDoNothing({ target: users.pubkey })
        .returning()
      if (!inserted) throw new ServiceError(409, 'A user with this pubkey already exists')
      // A hub chain may already grant this pubkey a role, signed before the
      // account existed (#1700): derive its cache from the verified chain.
      await cacheChainRolesOfRegistrant(tx, data.pubkey)
      const [cached] = await tx.select().from(users).where(eq(users.pubkey, data.pubkey)).limit(1)
      return cached
    })

    return { volunteer: sanitizeUser(this.toUser(row)) }
  }

  /**
   * Update a volunteer's fields. Non-admin callers are restricted to safe fields.
   *
   * With a hubId, the returned volunteer shows only their role assignment in
   * it, and `roles` replaces their assignment IN THAT HUB — it never touches the
   * account-wide `roles` column, which is authority over every hub (#2153).
   * Without a hubId, `roles` is that global column.
   */
  async updateUser(
    pubkey: string,
    data: Partial<User>,
    isAdmin: boolean,
    hubId?: string,
  ): Promise<{ volunteer: ReturnType<typeof sanitizeUser> }> {
    // RACE-11: Removed redundant SELECT — the UPDATE...RETURNING below handles
    // the "not found" case. The old SELECT was a read-before-write pattern that
    // added latency without value.

    // Build update payload — map User fields to DB columns
    // `phoneSealed` may be a SQL expression (see below), which the insert type does not allow.
    const updates: Partial<Omit<typeof users.$inferInsert, 'phoneSealed'> & { phoneSealed: string | SQL | null }> = {}
    let phoneInput: string | undefined

    const applyField = (key: string, value: unknown) => {
      switch (key) {
        case 'name': updates.nameSealed = this.sealName(pubkey, value as string); break
        case 'phone': phoneInput = value as string; break
        case 'roles':
          // A hub role is a signed link on the hub's chain (#3133); the route
          // refuses one under a hub, and nothing here writes `hub_roles`.
          if (hubId) throw new ServiceError(400, 'A hub role is changed by a signed link on the hub chain', 'role_write_unsigned')
          updates.roles = this.enforceAdminRoles(pubkey, value as string[])
          break
        case 'active': updates.active = value as boolean; break
        case 'encryptedSecretKey': updates.encryptedSecretKey = value as string; break
        case 'transcriptionEnabled': updates.transcriptionEnabled = value as boolean; break
        case 'spokenLanguages': updates.spokenLanguages = value as string[]; break
        case 'uiLanguage': updates.uiLanguage = value as string; break
        case 'profileCompleted': updates.profileCompleted = value as boolean; break
        case 'onBreak': updates.onBreak = value as boolean; break
        case 'callPreference': updates.callPreference = value as string; break
        case 'supportedMessagingChannels': updates.supportedMessagingChannels = value as string[]; break
        case 'messagingEnabled': updates.messagingEnabled = value as boolean; break
        case 'specializations': updates.specializations = value as string[]; break
        case 'maxCaseAssignments': updates.maxCaseAssignments = value as number; break
        case 'teamId': updates.teamId = value as string; break
        case 'supervisorPubkey': updates.supervisorPubkey = value as string; break
      }
    }

    for (const [key, value] of Object.entries(data)) {
      if (key === 'pubkey') continue // never overwrite PK
      if (key === 'active' && !isAdmin) {
        throw new ServiceError(403, 'Only admins can change user active status')
      }
      if (isAdmin || VOLUNTEER_SAFE_FIELDS.has(key)) {
        applyField(key, value)
      }
    }
    // The number is kept only while the call preference rings the PSTN (#2181):
    // moving to `browser` clears it, whatever the same request says about it.
    // A request that sets the number but not the preference is judged against the
    // stored preference, in the UPDATE itself, so it cannot race a preference change.
    if (updates.callPreference !== undefined && !ringsPstn(updates.callPreference)) {
      updates.phoneSealed = null
    } else if (phoneInput !== undefined) {
      const sealed = this.sealPhone(pubkey, phoneInput)
      updates.phoneSealed = updates.callPreference !== undefined
        ? sealed
        : sql`CASE WHEN COALESCE(${users.callPreference}, 'phone') IN ('phone', 'both') THEN ${sealed}::text ELSE NULL END`
    }
    updates.updatedAt = new Date()

    // Deactivating can take away admin authority; that update runs under the
    // admin invariant (#2126, #2190). Global `roles` carry none over a hub: only
    // a role held in it makes a user its admin. They do decide who is a
    // super-admin, and the instance must not lose its last one (#3947).
    const deactivates = updates.active === false
    const demotes = updates.roles !== undefined && !updates.roles.includes('role-super-admin')
    const [row] = deactivates || demotes
      ? await this.db.transaction(async (tx) => {
          const [current] = await tx.select().from(users).where(eq(users.pubkey, pubkey)).for('update').limit(1)
          if (!current) throw new ServiceError(404, 'Not found')
          await assertInstanceKeepsSuperAdmin(tx, pubkey, deactivates ? 'deactivate this user' : 'remove the super-admin role')
          if (deactivates) {
            await assertHubsKeepEffectiveAuthority(
              tx,
              pubkey,
              adminStateOf(current),
              adminStateOf({ active: false, status: current.status, hubRoles: current.hubRoles }),
              'deactivate this user',
            )
            await releaseAssignedConversations(tx, pubkey)
          }
          return tx.update(users).set(updates).where(eq(users.pubkey, pubkey)).returning()
        })
      : await this.db.update(users).set(updates).where(eq(users.pubkey, pubkey)).returning()

    if (!row) throw new ServiceError(404, 'Not found')
    return { volunteer: sanitizeUser(scopeToHub(this.toUser(row), hubId)) }
  }

  /**
   * Delete (hard-remove) a volunteer. Cascading FKs clean up sessions, creds, devices.
   * A user with a sigchain keeps a shredded, pubkey-only row: the chain is never
   * deleted (`removeUserRow`, #3278).
   */
  async deleteUser(pubkey: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockIdentityForErasure(tx, pubkey)
      const [current] = await tx.select().from(users).where(eq(users.pubkey, pubkey)).for('update').limit(1)
      if (!current) return
      await assertInstanceKeepsSuperAdmin(tx, pubkey, 'delete this user')
      await assertHubsKeepEffectiveAuthority(tx, pubkey, adminStateOf(current), null, 'delete this user')
      await removeUserRow(tx, pubkey, this.markerSecret)
    })
  }

  // =========================================================================
  // Invite Code Management
  // =========================================================================

  /**
   * List unredeemed invites. With `hubId`, only that hub's invites (#1044) —
   * a hub's admins must not see the names and phone numbers another hub is
   * inviting. Without it, every invite on the server (super-admin only).
   */
  async getInvites(hubId?: string): Promise<{ invites: InviteCode[] }> {
    const unused = sql`${inviteCodes.usedAt} IS NULL`
    const rows = await this.db
      .select()
      .from(inviteCodes)
      .where(hubId ? and(unused, eq(inviteCodes.hubId, hubId)) : unused)
    return { invites: rows.map(r => this.toInvite(r)) }
  }

  /**
   * Create a new invite code.
   *
   * `hubId` is the hub the invite admits the invitee to: redemption grants
   * `roleIds` in that hub only (#1037). Both are required: an invite that
   * names no hub, or grants no role, admits someone nobody can see, schedule
   * or ring (#2194).
   */
  async createInvite(data: {
    name: string
    phone: string
    roleIds: string[]
    /** The hub the redeemer joins, resolved by the caller (routes/invites.ts). */
    hubId: string
    /** The inviter's verified head of `hubId`'s chain (#3133); the caller checked it is in the stored chain. */
    anchor: { seq: number; hash: string }
    /** The code the inviter's device signed the hash of (#3142); the caller checked the record names it. */
    code: string
    /** The inviter's signed invite record, which the caller verified through the crate (#3142). */
    signedInvite: SignedHubInvite
    createdBy: string
  }): Promise<{ invite: InviteCode }> {
    refuseRolelessAdmission(data.roleIds)
    const code = data.code
    const now = new Date()
    const expiresAt = new Date(now.getTime() + INVITE_EXPIRY_MS)

    const [row] = await this.db.insert(inviteCodes).values({
      code,
      contactSealed: this.sealInvite(code, { name: data.name, phone: data.phone }),
      // No `role-volunteer` fallback: refused above when empty, so these are
      // the roles the inviter or the hub's template named.
      roleIds: data.roleIds,
      createdBy: data.createdBy,
      hubId: data.hubId,
      anchorSeq: data.anchor.seq,
      anchorHash: data.anchor.hash,
      signedInvite: data.signedInvite,
      createdAt: now,
      expiresAt,
    }).onConflictDoNothing({ target: inviteCodes.code }).returning()
    if (!row) throw new ServiceError(409, 'This invite code is already in use')

    return { invite: this.toInvite(row) }
  }

  /**
   * Whether `code` can still be redeemed: it exists, is unused and unexpired.
   * A valid answer names the hub the invite admits its redeemer into, so a
   * client holding an invite link's anchor can refuse a link whose anchor names another hub BEFORE it pins
   * anything (#3975, wire spec §5.7). The code is the bearer token for that
   * hub, so its holder learns nothing it could not learn by redeeming.
   */
  async validateInvite(code: string): Promise<{
    valid: boolean
    error?: string
    name?: string
    roleIds?: string[]
    hubId?: string
  }> {
    const rows = await this.db
      .select()
      .from(inviteCodes)
      .where(eq(inviteCodes.code, code))
      .limit(1)

    if (rows.length === 0) return { valid: false, error: 'not_found' }
    const invite = rows[0]
    if (invite.usedAt) return { valid: false, error: 'already_used' }
    if (invite.expiresAt < new Date()) return { valid: false, error: 'expired' }
    return { valid: true, name: this.openInvite(invite).name, roleIds: invite.roleIds, ...(invite.hubId ? { hubId: invite.hubId } : {}) }
  }

  /**
   * Redeem an invite code — marks it used, and makes the redeemer a member of
   * the invite's hub.
   *
   * The membership grant is the point. Without it (the state #1037 records)
   * redemption produced a user with `hubRoles: []`, which
   * `GET /api/hubs/:hubId/users` filters out — so the operator could not see
   * the volunteer they had just invited, could not put them on a shift, and
   * could not add them to a ring group. The volunteer authenticated fine and
   * could never be rung.
   */
  async redeemInvite(data: { code: string; pubkey: string }): Promise<{
    volunteer: ReturnType<typeof sanitizeUser>
    /** What the invite admitted the redeemer to, and who issued it — for the audit entry. */
    admission: { hubId: string; roleIds: string[]; invitedBy: string | null }
  }> {
    return this.db.transaction(async (tx) => {
      // RACE-01: Atomic claim — single UPDATE collapses read+check+write.
      // PostgreSQL's row-level lock on UPDATE ensures only one concurrent
      // redemption matches the WHERE clause.
      const [invite] = await tx
        .update(inviteCodes)
        .set({ usedAt: new Date(), usedBy: data.pubkey })
        .where(
          and(
            eq(inviteCodes.code, data.code),
            sql`${inviteCodes.usedAt} IS NULL`,
            sql`${inviteCodes.expiresAt} > NOW()`,
          ),
        )
        .returning()

      if (!invite) throw new ServiceError(400, 'Invalid, expired, or already-used invite code')

      // The bundles the invite chose, verbatim: the role_grants an admin device
      // signs for the redeemer (#3133). No `role-volunteer` fallback.
      const grantedRoleIds = invite.roleIds
      const hubId = invite.hubId
      // An invite admits someone to a hub, and every invite is minted naming
      // one (#2194). A row without one predates that and can grant nothing: no
      // hub is guessed for it, and falling back to a global role would hand the
      // redeemer authority over every hub (#2153). Throwing rolls back the
      // claim above. Nor can an invite without an anchor (#3133): the pending
      // member verifies the hub chain against it.
      if (!hubId) {
        throw new ServiceError(409, 'This invite is not tied to a hub — ask for a new invite')
      }
      if (invite.anchorSeq === null || invite.anchorHash === null) {
        throw new ServiceError(409, 'This invite carries no hub-chain anchor — ask for a new invite')
      }
      // The pending member's bundles are exactly these. An empty list would
      // admit a member no admin device is ever asked to sign a grant for —
      // pending for good, rung by nothing. createInvite refuses to mint one;
      // this refuses a row that reached the table some other way.
      refuseRolelessAdmission(grantedRoleIds)
      // Nor can an invite its inviter did not sign (#3142): an admin device
      // signs a pending member in only against such a record.
      const signedInvite = signedHubInviteSchema.safeParse(invite.signedInvite)
      if (!signedInvite.success) {
        throw new ServiceError(409, 'This invite carries no inviter signature — ask for a new invite')
      }
      const admission = { hubId, roleIds: grantedRoleIds, invitedBy: invite.createdBy }

      // An erased identity is not admitted, whether its row is gone or shredded in place:
      // the invite redeems under a new key (#4185). Rolls back the claim above.
      await this.refuseErasedKey(tx, data.pubkey)

      // An already-registered pubkey is a person being invited into a SECOND
      // hub, not an error. Their identity is left alone: an invite admits
      // someone to a hub, it does not re-provision or reactivate one.
      const existing = await tx
        .select()
        .from(users)
        .where(eq(users.pubkey, data.pubkey))
        .for('update')
        .limit(1)

      let volunteer: ReturnType<typeof sanitizeUser>
      const registers = existing.length === 0
      if (!registers) {
        volunteer = sanitizeUser(this.toUser(existing[0]))
      } else {
        // Create the volunteer. The SELECT above is not a lock on a row that
        // does not exist, so a concurrent redemption can still insert first: ON
        // CONFLICT DO NOTHING + explicit 409 keeps that a 409 rather than an
        // unhandled unique-key violation (500), and rolls back the claim.
        // The invitee's details move from the invite's seal to the user's own (#2181).
        const invitee = this.openInvite(invite)
        const [volRow] = await tx.insert(users).values({
          pubkey: data.pubkey,
          nameSealed: this.sealName(data.pubkey, invitee.name),
          // callPreference below is 'phone', so the number is kept (#2181).
          phoneSealed: this.sealPhone(data.pubkey, invitee.phone),
          // Global roles stay empty (#2153); the configured platform admin is
          // the one exception — enforceAdminRoles keeps their super-admin role.
          roles: this.enforceAdminRoles(data.pubkey, []),
          // No hub_roles from the invite: membership is the chain's (#3133).
          // A grant the chain already holds for this pubkey is cached below,
          // from the verified chain; the rest when an admin device signs them.
          encryptedSecretKey: '',
          transcriptionEnabled: true,
          spokenLanguages: ['en'],
          uiLanguage: 'en',
          profileCompleted: false,
          onBreak: false,
          callPreference: 'phone',
        }).onConflictDoNothing({ target: users.pubkey }).returning()
        if (!volRow) throw new ServiceError(409, 'A user with this key already exists')
        volunteer = sanitizeUser(this.toUser(volRow))
      }

      // A pending member: no chain-derived permission until an admin device
      // signs a role_grant per invited bundle (the admin-client job, #3133).
      await tx.insert(hubPendingMembers).values({
        hubId,
        pubkey: data.pubkey,
        bundles: grantedRoleIds,
        invitedBy: invite.createdBy,
        anchorSeq: invite.anchorSeq,
        anchorHash: invite.anchorHash,
      }).onConflictDoUpdate({
        target: [hubPendingMembers.hubId, hubPendingMembers.pubkey],
        // Re-invited while still pending: every bundle either invite chose.
        set: {
          bundles: sql`ARRAY(SELECT DISTINCT b FROM unnest(${hubPendingMembers.bundles} || ARRAY[${sql.join(grantedRoleIds.map(r => sql`${r}`), sql`, `)}]::text[]) AS b ORDER BY b)`,
          invitedBy: invite.createdBy,
          anchorSeq: invite.anchorSeq,
          anchorHash: invite.anchorHash,
        },
      })

      // The inviter-signed record behind it; the admin device verifies it.
      await tx.insert(hubPendingInvites).values({
        hubId,
        pubkey: data.pubkey,
        inviteCodeHash: signedInvite.data.inviteCodeHash,
        record: signedInvite.data,
      }).onConflictDoNothing()

      // A chain may already grant this pubkey a role — granted before they
      // registered, with no row to cache into (#1700). Derive their cache from
      // the verified chain now, or the chain and the server would disagree
      // about them for good. After the pending upsert: an append locks pending
      // rows before the registrant's cache lock, so taking that lock first
      // could deadlock with it.
      if (registers) {
        await cacheChainRolesOfRegistrant(tx, data.pubkey)
        const [row] = await tx.select().from(users).where(eq(users.pubkey, data.pubkey)).limit(1)
        volunteer = sanitizeUser(this.toUser(row))
      }

      return { volunteer, admission }
    })
  }

  /**
   * Revoke (delete) an invite code. With `hubId`, only an invite issued for
   * that hub can be revoked; otherwise 404, exactly as if it did not exist.
   */
  async revokeInvite(code: string, hubId?: string): Promise<void> {
    const deleted = await this.db
      .delete(inviteCodes)
      .where(hubId ? and(eq(inviteCodes.code, code), eq(inviteCodes.hubId, hubId)) : eq(inviteCodes.code, code))
      .returning({ code: inviteCodes.code })
    if (deleted.length === 0) throw new ServiceError(404, 'Invite not found')
  }

  // =========================================================================
  // Server Sessions
  // =========================================================================

  /**
   * Create a new session for a pubkey (8h expiry), belonging to the device whose
   * Ed25519 signing key is `devicePubkey` (#3945): revoking that device ends it.
   * A revoked device gets no session.
   */
  async createSession(pubkey: string, devicePubkey: string): Promise<ServerSession> {
    const device = devicePubkey.toLowerCase()
    if (isRevokedSigningKey(pubkey) || await this.isDeviceKeyRevoked(device)) {
      throw new ServiceError(403, 'This signing key is revoked')
    }
    const token = randomHexToken(32)
    const now = new Date()
    const expiresAt = new Date(now.getTime() + SESSION_DURATION_MS)

    const [row] = await this.db.insert(sessions).values({
      token,
      pubkey,
      devicePubkey: device,
      createdAt: now,
      expiresAt,
    }).returning()

    return rowToSession(row, device)
  }

  /**
   * Whether `key` may no longer authenticate: a published sample key, or the
   * signing key of a device its owner revoked (#3945). Consulted by every
   * authentication path — signed requests, sessions, sign-in, the relay.
   */
  async isDeviceKeyRevoked(key: string): Promise<boolean> {
    if (isRevokedSigningKey(key)) return true
    return (await revokedDeviceKeysAmong(this.db, [key])).length > 0
  }

  /**
   * Validate a session token. Implements sliding expiry: if remaining time < 1h,
   * extend to now + 8h.
   */
  async validateSession(token: string): Promise<ServerSession> {
    const rows = await this.db
      .select(sessionWithDevice)
      .from(sessions)
      .leftJoin(deviceKeyClaims, eq(deviceKeyClaims.key, sessions.devicePubkey))
      .where(eq(sessions.token, token))
      .limit(1)

    if (rows.length === 0) throw new ServiceError(401, 'Invalid session')
    const { session: row, deviceRevokedAt } = rows[0]

    // B-M15: Constant-time verification of the token after DB retrieval
    // prevents timing oracle attacks even if SQL comparison leaks timing
    if (!timingSafeCompare(row.token, token)) {
      throw new ServiceError(401, 'Invalid session')
    }

    // Checked before any renewal: a session under a revoked key, or of a revoked
    // device, is removed, never extended.
    const decision = classifySession(row, deviceRevokedAt, new Date())
    // Past this point the verdict established the session names its device.
    const devicePubkey = row.devicePubkey ?? ''

    if (decision.action === 'revoked_key') {
      await this.db.delete(sessions).where(eq(sessions.token, token))
      throw new ServiceError(401, 'Invalid session')
    }

    if (decision.action === 'max_lifetime_exceeded') {
      await this.db.delete(sessions).where(eq(sessions.token, token))
      throw new ServiceError(401, 'Session max lifetime exceeded')
    }

    if (decision.action === 'expired') {
      await this.db.delete(sessions).where(eq(sessions.token, token))
      throw new ServiceError(401, 'Session expired')
    }

    // RACE-06 + replay fix: Atomic renewal with token rotation.
    // Generating a new token value on each renewal limits the replay window:
    // a captured token is only valid until the next renewal event (~7h after
    // last renewal). The token field acts as a one-time-use credential per window.
    if (decision.action === 'renew') {
      const newToken = randomHexToken(32)
      const [updated] = await this.db
        .update(sessions)
        .set({ token: newToken, expiresAt: decision.newExpiresAt })
        .where(
          and(
            eq(sessions.token, token),
            sql`${sessions.expiresAt} > NOW()`,
          ),
        )
        .returning()

      if (!updated) throw new ServiceError(401, 'Session expired or revoked')
      return {
        ...rowToSession({ ...row, token: newToken }, devicePubkey),
        expiresAt: decision.newExpiresAt.toISOString(),
        newToken,
      }
    }

    return rowToSession(row, devicePubkey)
  }

  /**
   * Revoke a single session by token.
   */
  async revokeSession(token: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.token, token))
  }

  /**
   * How many sessions this pubkey can still authenticate with.
   *
   * "Live" is exactly the verdict `validateSession` (and so the auth
   * middleware) reaches — `classifySession` — evaluated without its side
   * effects: no renewal, which would rotate another device's token out from
   * under it, and no deletion. A row that is expired, past its absolute
   * lifetime, under a revoked signing key or of a revoked device does not count.
   */
  async countLiveSessions(pubkey: string): Promise<number> {
    const rows = await this.db
      .select(sessionWithDevice)
      .from(sessions)
      .leftJoin(deviceKeyClaims, eq(deviceKeyClaims.key, sessions.devicePubkey))
      .where(eq(sessions.pubkey, pubkey))
    const now = new Date()
    return rows.filter(({ session, deviceRevokedAt }) => isSessionLive(classifySession(session, deviceRevokedAt, now))).length
  }

  /**
   * Revoke all sessions for a given pubkey.
   */
  async revokeAllSessions(pubkey: string): Promise<{ revoked: number }> {
    const deleted = await this.db
      .delete(sessions)
      .where(eq(sessions.pubkey, pubkey))
      .returning({ token: sessions.token })
    return { revoked: deleted.length }
  }

  // =========================================================================
  // WebAuthn Credentials
  // =========================================================================

  /**
   * The user handle to register a passkey under, made on the member's first
   * registration and the same ever after. One statement, so two first
   * registrations at once cannot each be given their own.
   */
  async getOrCreateWebAuthnUserHandle(pubkey: string): Promise<string> {
    const [row] = await this.db
      .update(users)
      .set({ webauthnUserHandle: sql`COALESCE(${users.webauthnUserHandle}, ${newUserHandle()})` })
      .where(eq(users.pubkey, pubkey))
      .returning({ userHandle: users.webauthnUserHandle })
    if (!row?.userHandle) throw new ServiceError(404, 'User not found')
    return row.userHandle
  }

  /** The stored user handle, or null for a member who never asked to register. */
  async getWebAuthnUserHandle(pubkey: string): Promise<string | null> {
    const [row] = await this.db
      .select({ userHandle: users.webauthnUserHandle })
      .from(users)
      .where(eq(users.pubkey, pubkey))
      .limit(1)
    return row?.userHandle ?? null
  }

  /**
   * Get all WebAuthn credentials for a pubkey.
   */
  async getWebAuthnCredentials(pubkey: string): Promise<{ credentials: WebAuthnCredential[] }> {
    const rows = await this.db
      .select()
      .from(webauthnCredentials)
      .where(eq(webauthnCredentials.pubkey, pubkey))
    return { credentials: rows.map(rowToWebAuthnCredential) }
  }

  /**
   * Store a new WebAuthn credential, registered by the device whose Ed25519
   * signing key is `devicePubkey` (#3945). Sessions it signs in belong to that
   * device, and revoking the device deletes it.
   */
  async addWebAuthnCredential(pubkey: string, credential: WebAuthnCredential, devicePubkey: string): Promise<void> {
    await this.db.insert(webauthnCredentials).values({
      credentialId: credential.id,
      pubkey,
      devicePubkey: devicePubkey.toLowerCase(),
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports,
      backedUp: credential.backedUp,
      label: credential.label,
      lastUsedAt: credential.lastUsedAt ? new Date(credential.lastUsedAt) : null,
    })
  }

  /**
   * Delete a specific WebAuthn credential for a pubkey.
   */
  async deleteWebAuthnCredential(pubkey: string, credId: string): Promise<void> {
    const result = await this.db
      .delete(webauthnCredentials)
      .where(
        and(
          eq(webauthnCredentials.pubkey, pubkey),
          eq(webauthnCredentials.credentialId, credId),
        ),
      )
      .returning({ credentialId: webauthnCredentials.credentialId })

    if (result.length === 0) throw new ServiceError(404, 'Credential not found')
  }

  /**
   * Rename one of a pubkey's own WebAuthn credentials. The pubkey is part of the
   * match, so a caller can never relabel a credential that belongs to someone else —
   * a foreign credId is indistinguishable from a missing one (404).
   */
  async renameWebAuthnCredential(pubkey: string, credId: string, label: string): Promise<void> {
    const result = await this.db
      .update(webauthnCredentials)
      .set({ label })
      .where(
        and(
          eq(webauthnCredentials.pubkey, pubkey),
          eq(webauthnCredentials.credentialId, credId),
        ),
      )
      .returning({ credentialId: webauthnCredentials.credentialId })

    if (result.length === 0) throw new ServiceError(404, 'Credential not found')
  }

  /**
   * Update the signature counter and lastUsedAt for a credential.
   */
  async updateWebAuthnCounter(data: {
    pubkey: string
    credId: string
    counter: number
    lastUsedAt: string
  }): Promise<void> {
    const result = await this.db
      .update(webauthnCredentials)
      .set({
        counter: data.counter,
        lastUsedAt: new Date(data.lastUsedAt),
      })
      .where(
        and(
          eq(webauthnCredentials.pubkey, data.pubkey),
          eq(webauthnCredentials.credentialId, data.credId),
        ),
      )
      .returning({ credentialId: webauthnCredentials.credentialId })

    if (result.length === 0) throw new ServiceError(404, 'Credential not found')
  }

  /**
   * Get all WebAuthn credentials across all volunteers (admin view).
   */
  async getAllWebAuthnCredentials(): Promise<{
    credentials: Array<WebAuthnCredential & { ownerPubkey: string; devicePubkey: string | null }>
  }> {
    const rows = await this.db.select().from(webauthnCredentials)
    return {
      credentials: rows.map(r => ({
        ...rowToWebAuthnCredential(r),
        ownerPubkey: r.pubkey,
        devicePubkey: r.devicePubkey,
      })),
    }
  }

  // =========================================================================
  // WebAuthn Challenges
  // =========================================================================

  /**
   * Store a WebAuthn challenge (5-minute TTL, consumed on read).
   */
  async storeWebAuthnChallenge(id: string, challenge: string, pubkey?: string): Promise<void> {
    await this.db.insert(webauthnChallenges).values({
      challengeId: id,
      challenge,
      pubkey: pubkey ?? null,
    })
  }

  /**
   * Retrieve and consume a WebAuthn challenge. Throws if not found or expired.
   * Returns the stored pubkey binding (if any) for caller-side verification (B-M14).
   */
  async getWebAuthnChallenge(id: string): Promise<{ challenge: string; pubkey: string | null }> {
    // RACE-08: Atomic consume — DELETE...RETURNING with TTL in WHERE clause.
    // Fixes two issues: (1) concurrent consume race, (2) delete-before-validate
    // bug where expired challenges were deleted then errored, wasting the entry.
    const ttlSeconds = Math.floor(CHALLENGE_TTL_MS / 1000)
    const [row] = await this.db
      .delete(webauthnChallenges)
      .where(
        and(
          eq(webauthnChallenges.challengeId, id),
          sql`${webauthnChallenges.createdAt} > NOW() - INTERVAL '${sql.raw(String(ttlSeconds))} seconds'`,
        ),
      )
      .returning()

    if (row) return { challenge: row.challenge, pubkey: row.pubkey ?? null }

    // No row deleted — either doesn't exist or expired. Check which case
    // to return the appropriate error code (H08 error differentiation).
    const [stale] = await this.db
      .select()
      .from(webauthnChallenges)
      .where(eq(webauthnChallenges.challengeId, id))
      .limit(1)

    if (stale) {
      // Expired — clean up the stale row
      await this.db
        .delete(webauthnChallenges)
        .where(eq(webauthnChallenges.challengeId, id))
      throw new ServiceError(410, 'Challenge expired')
    }

    throw new ServiceError(404, 'Challenge not found')
  }

  // =========================================================================
  // WebAuthn Settings (stored in systemSettings table)
  // =========================================================================

  /**
   * Get WebAuthn enforcement settings.
   */
  async getWebAuthnSettings(): Promise<WebAuthnSettings> {
    const rows = await this.db
      .select({ webauthnSettings: systemSettings.webauthnSettings })
      .from(systemSettings)
      .limit(1)

    const defaults: WebAuthnSettings = { requireForAdmins: false, requireForUsers: false }
    if (rows.length === 0 || !rows[0].webauthnSettings) {
      return defaults
    }
    // DB stores {} when no settings have been explicitly set — merge with safe defaults
    return { ...defaults, ...(rows[0].webauthnSettings as Partial<WebAuthnSettings>) }
  }

  /**
   * Update WebAuthn enforcement settings.
   */
  async updateWebAuthnSettings(data: Partial<WebAuthnSettings>): Promise<WebAuthnSettings> {
    const current = await this.getWebAuthnSettings()
    const updated = { ...current, ...data }

    // Upsert into systemSettings — assumes a single row exists (created by SettingsBootstrapService.ensureInit)
    await this.db
      .update(systemSettings)
      .set({ webauthnSettings: updated })

    return updated
  }

  // =========================================================================
  // Device Push Token Management (Epic 86)
  // =========================================================================

  /**
   * List all devices for a volunteer.
   */
  async getDevices(pubkey: string): Promise<{ devices: DeviceRecord[] }> {
    const rows = await this.db
      .select()
      .from(devices)
      .where(eq(devices.pubkey, pubkey))
    return { devices: rows.map(r => rowToDevice(r, this.openToken(r.id, r.pushTokenSealed))) }
  }

  /**
   * Register (upsert) a device. Enforces max 5 devices per volunteer.
   */
  async registerDevice(pubkey: string, data: {
    platform: 'ios' | 'android' | 'desktop'
    /** Absent on clients with no push distributor (the Tauri desktop). */
    pushToken?: string
    /** Only meaningful alongside a pushToken. */
    wakeKeyPublic?: string
    /** Phase 6: Ed25519 signing public key (hex, optional for legacy clients) */
    ed25519Pubkey?: string
    /** Phase 6: X25519 key-agreement public key (hex, optional for legacy clients) */
    x25519Pubkey?: string
    deviceName?: string
    deviceModel?: string
    osVersion?: string
    appVersion?: string
  }): Promise<void> {
    // RACE-05: Row locking — lock the user row with FOR UPDATE to serialize
    // concurrent device registrations. Without this, two concurrent registrations
    // could both see room for one more device and exceed the max limit.
    await this.db.transaction(async (tx) => {
      const [user] = await tx
        .select({ pubkey: users.pubkey })
        .from(users)
        .where(eq(users.pubkey, pubkey))
        .for('update')
        .limit(1)

      if (!user) throw new ServiceError(404, 'User not found')

      // #2496: a device key belongs to ONE user. Registering a key another user
      // holds (in their sigchain or their own device row) is refused, never
      // overwritten or silently accepted — otherwise a member could register
      // another user's X25519 key and match envelopes sealed to its owner.
      // Once the user has a sigchain, a registration may name only a device the
      // chain authorises, with the X25519 key the chain gives that device: the
      // chain's genesis / device_add is the signed statement of which keys are
      // this user's. A user with no chain yet is bound by uniqueness alone.
      const chainDevices = await chainDeviceEncryptionKeys(tx, pubkey)
      if (chainDevices && data.ed25519Pubkey) {
        const device = data.ed25519Pubkey.toLowerCase()
        if (!chainDevices.has(device)) {
          throw new ServiceError(409, new DeviceNotInChainError('the device is not authorised by it').message)
        }
        const chainX25519 = chainDevices.get(device)
        if (data.x25519Pubkey && chainX25519 && data.x25519Pubkey.toLowerCase() !== chainX25519) {
          throw new ServiceError(409, new DeviceNotInChainError('the X25519 key is not the one it names for this device').message)
        }
      } else if (chainDevices && data.x25519Pubkey) {
        const x25519 = data.x25519Pubkey.toLowerCase()
        if (![...chainDevices.values()].includes(x25519)) {
          throw new ServiceError(409, new DeviceNotInChainError('the X25519 key is not one it names').message)
        }
      }
      const presented: DeviceKeyClaim[] = [
        ...(data.ed25519Pubkey ? [{ key: data.ed25519Pubkey, kind: 'signing' as const }] : []),
        ...(data.x25519Pubkey ? [{ key: data.x25519Pubkey, kind: 'encryption' as const }] : []),
      ]
      // A key another user holds, or a revoked device's (#3945) — registering
      // it again would make that device an HPKE recipient once more — is
      // refused by the claim, with one message for both.
      try {
        await claimDeviceKeys(tx, pubkey, presented)
      } catch (e) {
        if (e instanceof DeviceKeyReusedError) throw new ServiceError(e.status, e.message)
        throw e
      }

      const now = new Date()
      const allDevices = await tx
        .select({
          id: devices.id,
          lastSeenAt: devices.lastSeenAt,
          pushTokenSealed: devices.pushTokenSealed,
          ed25519Pubkey: devices.ed25519Pubkey,
          x25519Pubkey: devices.x25519Pubkey,
        })
        .from(devices)
        .where(eq(devices.pubkey, pubkey))

      // A sealed token cannot be matched in SQL (every seal is randomised), so the
      // registration opens the user's own rows — at most five — and compares here.
      const known = allDevices.map(({ pushTokenSealed, ...d }) => ({
        ...d,
        pushToken: pushTokenSealed ? this.openToken(d.id, pushTokenSealed) : null,
      }))

      const decision = decideDeviceRegistration(known, {
        ed25519Pubkey: data.ed25519Pubkey,
        pushToken: data.pushToken,
      })

      if (decision.action === 'update_existing') {
        // The key's age is the time its VALUE last changed. A client re-registers
        // the same key on every launch; that must not make the key look new.
        // `registered_at` is no substitute — it never moves when the key is
        // overwritten (#2143). Stamped by the database clock, the one
        // `messages.created_at` also uses, so the re-wrap gate compares two
        // times from the same source and app/database skew cannot reorder them.
        const current = known.find((d) => d.id === decision.deviceId)
        const x25519Changed =
          data.x25519Pubkey !== undefined && data.x25519Pubkey !== current?.x25519Pubkey
        await tx
          .update(devices)
          .set({
            ...(data.pushToken !== undefined && { pushTokenSealed: this.sealToken(decision.deviceId, data.pushToken) }),
            ...(data.wakeKeyPublic !== undefined && { wakeKeyPublic: data.wakeKeyPublic }),
            ...(data.ed25519Pubkey !== undefined && { ed25519Pubkey: data.ed25519Pubkey }),
            ...(data.x25519Pubkey !== undefined && { x25519Pubkey: data.x25519Pubkey }),
            ...(x25519Changed && { x25519SetAt: sql`clock_timestamp()` }),
            ...(data.deviceName !== undefined && { deviceNameSealed: this.sealDeviceNameFor(decision.deviceId, data.deviceName) }),
            ...(data.deviceModel !== undefined && { deviceModel: data.deviceModel }),
            ...(data.osVersion !== undefined && { osVersion: data.osVersion }),
            ...(data.appVersion !== undefined && { appVersion: data.appVersion }),
            lastSeenAt: now,
          })
          .where(eq(devices.id, decision.deviceId))
        return
      }

      if (decision.evictDeviceId) {
        await tx.delete(devices).where(eq(devices.id, decision.evictDeviceId))
      }

      // The id is chosen here, not by the column default, because the sealed
      // token is bound to it.
      const deviceId = crypto.randomUUID()
      await tx.insert(devices).values({
        id: deviceId,
        pubkey,
        platform: data.platform,
        pushTokenSealed: this.sealToken(deviceId, data.pushToken),
        wakeKeyPublic: data.wakeKeyPublic,
        ed25519Pubkey: data.ed25519Pubkey,
        x25519Pubkey: data.x25519Pubkey,
        x25519SetAt: sql`clock_timestamp()`,
        deviceNameSealed: this.sealDeviceNameFor(deviceId, data.deviceName),
        deviceModel: data.deviceModel,
        osVersion: data.osVersion,
        appVersion: data.appVersion,
        registeredAt: now,
        lastSeenAt: now,
      })
    })
  }

  /**
   * The X25519 keys of every device a user has registered — the only keys
   * anything may HPKE-seal to for that user.
   *
   * A user's `users.pubkey` is their **Ed25519** identity key. Sealing to it
   * produces a well-formed envelope no secret key can open (#1283), which is
   * why the return type is branded: there is no path from a user id to a
   * recipient key except through this lookup.
   *
   * An empty array is a real and meaningful answer — the user has no device
   * carrying an X25519 key, so nobody can address E2EE content to them. Callers
   * must treat it as "this reader cannot be served" and say so, never
   * substitute another key and never pretend the content was delivered.
   */
  async getHpkeRecipients(pubkey: string): Promise<HpkeRecipientPubkey[]> {
    return getUserHpkeRecipients(this.db, pubkey)
  }

  /**
   * List all registered devices for a user.
   */
  async listDevices(pubkey: string): Promise<Array<{
    id: string
    platform: string
    deviceName: string | null
    deviceModel: string | null
    osVersion: string | null
    appVersion: string | null
    wakeKeyPublic: string | null
    ed25519Pubkey: string | null
    x25519Pubkey: string | null
    registeredAt: Date
    lastSeenAt: Date | null
    lastIpHash: string | null
  }>> {
    const rows = await this.db
      .select({
        id: devices.id,
        platform: devices.platform,
        deviceNameSealed: devices.deviceNameSealed,
        deviceModel: devices.deviceModel,
        osVersion: devices.osVersion,
        appVersion: devices.appVersion,
        wakeKeyPublic: devices.wakeKeyPublic,
        ed25519Pubkey: devices.ed25519Pubkey,
        x25519Pubkey: devices.x25519Pubkey,
        registeredAt: devices.registeredAt,
        lastSeenAt: devices.lastSeenAt,
        lastIpHash: devices.lastIpHash,
      })
      .from(devices)
      .where(eq(devices.pubkey, pubkey))
      // Deterministic order, oldest first. Without it Postgres returns rows in
      // whatever order it likes, so callers that index into the list — "the
      // device I just registered is the last one" — silently get a different
      // device on some runs. That non-determinism made `PUK Rotation >
      // Distribute envelopes for multiple devices` flake: it picked the same
      // device twice and the multi-row upsert hit "ON CONFLICT DO UPDATE
      // cannot affect row a second time", surfacing as a 500.
      .orderBy(asc(devices.registeredAt), asc(devices.id))
    return rows.map(({ deviceNameSealed, ...row }) => ({ ...row, deviceName: this.openDeviceNameFor(row.id, deviceNameSealed) }))
  }

  async deleteDeviceById(pubkey: string, deviceId: string): Promise<boolean> {
    const result = await this.db
      .delete(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.pubkey, pubkey)))
      .returning({ id: devices.id })
    return result.length > 0
  }

  /**
   * Rename a device. Only the device owner can rename their own devices.
   */
  async renameDevice(pubkey: string, deviceId: string, deviceName: string): Promise<boolean> {
    const result = await this.db
      .update(devices)
      .set({ deviceNameSealed: this.sealDeviceNameFor(deviceId, deviceName) })
      .where(and(eq(devices.id, deviceId), eq(devices.pubkey, pubkey)))
      .returning({ id: devices.id })
    return result.length > 0
  }

  /**
   * Revoke a device — atomically: append sigchain link, delete device, emit
   * security event, and return the user's hub IDs.
   *
   * The revoke transaction deletes this device's format-2 `group_grants` rows
   * under every affected hub's exclusive chain lock. Its post-removal hub
   * acknowledgement makes the epochs it held rotation-pending on the clients.
   *
   * The client signs a `device_remove` sigchain link before calling this endpoint.
   * The server validates hash-chain continuity, persists the link, then deletes
   * the device record — all within a single transaction.
   *
   * Everything — the device/user lookups, the sigchain append, the device
   * deletion, and the security event — runs inside ONE transaction. Before
   * #1146 the device/user reads happened outside any transaction, so two
   * concurrent revokes of the same device both passed the "device exists"
   * check and both proceeded; and the sigchain insert trusted the client's
   * `sigchainSeqNo` directly with no continuity check at all, so a client
   * could plant a duplicate/out-of-order link outright rather than merely
   * race into one.
   */
  async revokeDevice(
    pubkey: string,
    deviceId: string,
    sigchainData?: {
      signature?: string
      sigchainHash?: string
      sigchainSeqNo?: number
      sigchainPrevHash?: string
    },
    /** The signing key the revoke request authenticated with. */
    requestingDevicePubkey?: string,
  ): Promise<{ hubIds: string[]; pukRotationNeeded: boolean; devicePubkey: string | null } | null> {
    return await this.db.transaction(async (tx) => {
      // Verify device belongs to caller. FOR UPDATE locks the device row so
      // a concurrent revoke of the SAME device can't also pass this check
      // before the first revoke's deletion commits (#1146).
      const [device] = await tx
        .select()
        .from(devices)
        .where(and(eq(devices.id, deviceId), eq(devices.pubkey, pubkey)))
        .for('update')
        .limit(1)

      if (!device) return null

      // Get user's hub memberships for key rotation
      const [user] = await tx
        .select({ hubRoles: users.hubRoles, pubkey: users.pubkey })
        .from(users)
        .where(eq(users.pubkey, pubkey))
        .limit(1)

      const hubIds = user?.hubRoles
        ? (user.hubRoles as Array<{ hubId: string }>).map(hr => hr.hubId)
        : []

      // Revocation is permanent. Revoking the account's own signing key would
      // lock out every device that signs with it — until #3051 gives each
      // device its own key, that is every linked device — with no way to enrol
      // again, and for the ADMIN_PUBKEY account the instance would lose its
      // super-admin. Revoking the device making the request locks the caller
      // out mid-request. Both are refused here, not left to the client.
      const target = device.ed25519Pubkey?.toLowerCase()
      if (target && (target === user?.pubkey.toLowerCase() || target === requestingDevicePubkey?.toLowerCase())) {
        throw new ServiceError(409, UNREVOCABLE_DEVICE_MESSAGE)
      }

      // 1. Append device_remove sigchain link (if client provided signed data).
      //
      // Routed through appendValidatedSigchainLink — the same continuity +
      // hash/signature validation every other sigchain append uses — instead
      // of inserting the client-supplied seqNo directly. The caller must
      // acquire the per-user advisory lock itself before calling it (the lock
      // is NOT taken inside appendValidatedSigchainLink — see sigchainLockKey
      // in crypto-keys.ts): this transaction takes the same lock the public
      // POST /sigchain route and recovery-group completion take, so this
      // insert serializes against them and a racing append rejects with a
      // clean 409 continuity conflict instead of an unhandled unique-index
      // 500.
      //
      // signerDeviceId/signerPubkey/timestamp are not yet part of the
      // revoke-device wire contract (packages/protocol/schemas/devices.ts
      // only carries signature/sigchainHash/sigchainSeqNo/sigchainPrevHash),
      // so they default to '' here — the same convention every row on this
      // path has used since the signer_device_id/signer_pubkey/timestamp
      // columns were added (migration 0050). Extending the wire contract to
      // carry real values, so the canonical hash can bind to an actual
      // signer and timestamp instead of just the payload, is tracked
      // separately as a protocol change outside this fix's scope.
      if (sigchainData?.signature && sigchainData.sigchainHash != null && sigchainData.sigchainSeqNo != null) {
        // Deferred import: crypto-keys.ts pulls in the native crypto FFI
        // (@llamenos/crypto/ffi → bun:ffi) at module scope. identity.ts is
        // imported by code paths that never touch a sigchain (e.g. plain
        // Node/vitest integration tests constructing IdentityService), so a
        // static import here would force that native binding to load just
        // to construct the service. Loading it only when a device is
        // actually being revoked keeps IdentityService's own import graph
        // native-FFI-free.
        const { appendValidatedSigchainLink, sigchainLockKey, CryptoKeyError } = await import('./crypto-keys')
        try {
          // Per-user advisory lock BEFORE the chain-head read inside
          // appendValidatedSigchainLink — same lock, same ordering as
          // CryptoKeysService.appendSigchainLink and recovery-group
          // completion.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sigchainLockKey(pubkey)}))`)
          // PUK and group-grant cleanup runs below, after either this append
          // or an already-stored device_remove.
          await appendValidatedSigchainLink(tx, pubkey, {
            seqNo: sigchainData.sigchainSeqNo,
            linkType: 'device_remove',
            payload: {
              deviceId,
              devicePubkey: device.ed25519Pubkey,
              platform: device.platform,
            },
            signature: sigchainData.signature,
            prevHash: sigchainData.sigchainPrevHash ?? '',
            hash: sigchainData.sigchainHash,
          })
        } catch (e) {
          // Translate to ServiceError — the app-wide error handler
          // (app.ts's app.onError) only special-cases ServiceError; a raw
          // CryptoKeyError would fall through to a misleading 500 instead
          // of the 409/400/403 the continuity/hash/signature check actually
          // means.
          if (e instanceof CryptoKeyError) {
            throw new ServiceError(e.status, e.message)
          }
          throw e
        }
      }

      if (device.ed25519Pubkey) {
        // Two independent deletions: a device whose link names no format-2 key
        // holds no group grant, but its PUK envelopes must still go.
        await deleteRevokedDeviceGrantsInTx(tx, pubkey, device.ed25519Pubkey, hubIds)
        const { deletePukEnvelopesForDevicePubkey } = await import('./crypto-keys')
        await deletePukEnvelopesForDevicePubkey(tx, pubkey, device.ed25519Pubkey)
      }

      // 2. Delete device record
      await tx.delete(devices).where(eq(devices.id, deviceId))

      // 3. End everything the device holds (#3945), atomically with its deletion
      // (C02). Its keys are marked revoked, which outlives the row: from here
      // its signing key authenticates nothing and neither key can be registered
      // again. Every session that belongs to it ends — passkey sessions
      // included — and so does every passkey it registered, which would
      // otherwise sign it straight back in.
      const devicePubkey = device.ed25519Pubkey?.toLowerCase() ?? null
      await revokeDeviceKeys(tx, pubkey, [
        ...(devicePubkey ? [{ key: devicePubkey, kind: 'signing' as const }] : []),
        ...(device.x25519Pubkey ? [{ key: device.x25519Pubkey, kind: 'encryption' as const }] : []),
      ])
      if (devicePubkey) {
        await tx.delete(sessions).where(eq(sessions.devicePubkey, devicePubkey))
        await tx.delete(webauthnCredentials).where(
          and(eq(webauthnCredentials.pubkey, pubkey), eq(webauthnCredentials.devicePubkey, devicePubkey)),
        )
      }

      // 4. Emit security event
      await tx.insert(securityEvents).values({
        userPubkey: pubkey,
        eventType: 'device_remove',
        deviceId,
        metadata: {
          revokedDeviceId: deviceId,
          platform: device.platform,
          sigchainSeqNo: sigchainData?.sigchainSeqNo,
        },
      })

      // Tell the client its PUK needs rotating (excluding the revoked device)
      return { hubIds, pukRotationNeeded: true, devicePubkey }
    })
  }

  /**
   * Verify a device (SAS emoji verification). Admin only.
   */
  async verifyDevice(
    verifierPubkey: string,
    deviceId: string,
    signedAuditEntry: string,
  ): Promise<{ id: string } | null> {
    // Look up device to get target pubkey
    const [device] = await this.db
      .select({ ed25519Pubkey: devices.ed25519Pubkey, pubkey: devices.pubkey })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1)

    if (!device || !device.ed25519Pubkey) return null

    const [verification] = await this.db
      .insert(deviceVerifications)
      .values({
        verifierPubkey,
        targetDeviceId: deviceId,
        targetPubkey: device.ed25519Pubkey,
        signedAuditEntry,
      })
      .returning({ id: deviceVerifications.id })

    // Emit security event for device owner
    await this.db.insert(securityEvents).values({
      userPubkey: device.pubkey,
      eventType: 'device_fingerprint_verified',
      deviceId,
      metadata: { verifierPubkey },
    })

    return verification
  }

  /**
   * Remove devices with specific push tokens (e.g., after APNS feedback).
   */
  async cleanupDevices(pubkey: string, tokens: string[]): Promise<{ removed: number }> {
    if (tokens.length === 0) return { removed: 0 }

    // Sealed tokens cannot be matched in SQL: open the user's devices and compare.
    const rows = await this.db
      .select({ id: devices.id, pushTokenSealed: devices.pushTokenSealed })
      .from(devices)
      .where(eq(devices.pubkey, pubkey))
    const stale = new Set(tokens)
    const ids = rows
      .filter((r) => r.pushTokenSealed && stale.has(this.openToken(r.id, r.pushTokenSealed)))
      .map((r) => r.id)
    if (ids.length === 0) return { removed: 0 }

    const deleted = await this.db
      .delete(devices)
      .where(and(eq(devices.pubkey, pubkey), inArray(devices.id, ids)))
      .returning({ id: devices.id })

    return { removed: deleted.length }
  }

  /**
   * Delete all devices for a volunteer.
   */
  async deleteAllDevices(pubkey: string): Promise<void> {
    await this.db.delete(devices).where(eq(devices.pubkey, pubkey))
  }

  /**
   * Register or update a VoIP push token for a device.
   * Updates the voipToken on the device matching the pubkey + platform,
   * or creates a new device entry if none exists.
   */
  async registerVoipToken(pubkey: string, data: {
    platform: 'ios' | 'android'
    voipToken: string
  }): Promise<void> {
    const now = new Date()

    // Find existing device for this pubkey + platform
    const existing = await this.db
      .select()
      .from(devices)
      .where(
        and(
          eq(devices.pubkey, pubkey),
          eq(devices.platform, data.platform),
        ),
      )
      .limit(1)

    if (existing.length > 0) {
      await this.db
        .update(devices)
        .set({ voipTokenSealed: this.sealToken(existing[0].id, data.voipToken), lastSeenAt: now })
        .where(eq(devices.id, existing[0].id))
    } else {
      // Create a device record just for the voip token. The id is chosen here
      // because the sealed token is bound to it.
      const deviceId = crypto.randomUUID()
      await this.db.insert(devices).values({
        id: deviceId,
        pubkey,
        platform: data.platform,
        voipTokenSealed: this.sealToken(deviceId, data.voipToken),
        registeredAt: now,
        lastSeenAt: now,
      })
    }
  }

  /**
   * Get VoIP tokens for multiple volunteers (batch).
   * Used by VoIP push dispatch during incoming calls.
   */
  async getVoipTokens(pubkeys: string[]): Promise<{
    devices: Array<{ pubkey: string; platform: 'ios' | 'android'; voipToken: string }>
  }> {
    if (pubkeys.length === 0) return { devices: [] }

    const rows = await this.db
      .select({
        id: devices.id,
        pubkey: devices.pubkey,
        platform: devices.platform,
        voipTokenSealed: devices.voipTokenSealed,
      })
      .from(devices)
      .where(
        and(
          inArray(devices.pubkey, pubkeys),
          sql`${devices.voipTokenSealed} IS NOT NULL`,
        ),
      )

    return {
      devices: rows
        .filter((r): r is typeof r & { voipTokenSealed: string } => r.voipTokenSealed !== null)
        .map(r => ({
          pubkey: r.pubkey,
          platform: r.platform as 'ios' | 'android',
          voipToken: this.openToken(r.id, r.voipTokenSealed),
        })),
    }
  }

  /**
   * Remove VoIP push token from all devices for a volunteer.
   */
  async deleteVoipToken(pubkey: string): Promise<void> {
    await this.db
      .update(devices)
      .set({ voipTokenSealed: null })
      .where(eq(devices.pubkey, pubkey))
  }

  // =========================================================================
  // Device Provisioning Rooms
  // =========================================================================

  /**
   * Create a provisioning room for cross-device key transfer.
   */
  async createProvisionRoom(ephemeralPubkey: string): Promise<{ roomId: string; token: string }> {
    const roomId = crypto.randomUUID()
    const token = randomHexToken(16)
    const now = new Date()
    const expiresAt = new Date(now.getTime() + PROVISION_ROOM_TTL_MS)

    await this.db.insert(provisionRooms).values({
      roomId,
      ephemeralPubkey,
      token,
      status: 'waiting',
      createdAt: now,
      expiresAt,
    })

    return { roomId, token }
  }

  /**
   * Get provisioning room status. Consumes the room if payload is ready.
   */
  async getProvisionRoom(id: string, token: string): Promise<{
    status: 'waiting' | 'ready' | 'expired'
    ephemeralPubkey?: string
    encryptedNsec?: string
    primaryPubkey?: string
  }> {
    // RACE-03: Atomic consume — attempt DELETE...RETURNING for ready rooms first.
    // Only one concurrent caller can delete the row; others fall through to the
    // SELECT path which distinguishes waiting/expired/not-found.
    const [consumed] = await this.db
      .delete(provisionRooms)
      .where(
        and(
          eq(provisionRooms.roomId, id),
          eq(provisionRooms.token, token),
          sql`${provisionRooms.encryptedNsec} IS NOT NULL`,
          sql`${provisionRooms.expiresAt} > NOW()`,
        ),
      )
      .returning()

    if (consumed) {
      return {
        status: 'ready',
        ephemeralPubkey: consumed.ephemeralPubkey,
        encryptedNsec: consumed.encryptedNsec!,
        primaryPubkey: consumed.primaryPubkey ?? undefined,
      }
    }

    // Fall back to SELECT to distinguish waiting/expired/not-found
    const [existing] = await this.db
      .select()
      .from(provisionRooms)
      .where(eq(provisionRooms.roomId, id))
      .limit(1)

    if (!existing) throw new ServiceError(404, 'Room not found')
    if (existing.token !== token) throw new ServiceError(403, 'Invalid token')

    if (existing.expiresAt < new Date()) {
      await this.db.delete(provisionRooms).where(eq(provisionRooms.roomId, id))
      return { status: 'expired' }
    }

    return { status: 'waiting', ephemeralPubkey: existing.ephemeralPubkey }
  }

  /**
   * Set the encrypted payload on a provisioning room.
   */
  async setProvisionPayload(id: string, data: {
    token: string
    encryptedNsec: string
    primaryPubkey: string
    senderPubkey: string
  }): Promise<void> {
    const rows = await this.db
      .select()
      .from(provisionRooms)
      .where(eq(provisionRooms.roomId, id))
      .limit(1)

    if (rows.length === 0) throw new ServiceError(404, 'Room not found')
    const room = rows[0]
    if (room.token !== data.token) throw new ServiceError(403, 'Invalid token')

    if (room.expiresAt < new Date()) {
      await this.db.delete(provisionRooms).where(eq(provisionRooms.roomId, id))
      throw new ServiceError(410, 'Room expired')
    }

    await this.db
      .update(provisionRooms)
      .set({
        encryptedNsec: data.encryptedNsec,
        primaryPubkey: data.primaryPubkey,
        status: 'ready',
      })
      .where(eq(provisionRooms.roomId, id))
  }

  // =========================================================================
  // Session Management (EP02)
  // =========================================================================

  /**
   * A user's sessions, each with the id of the registered device it belongs to
   * (#3945) — null when that device has no row (not registered yet, or gone).
   */
  async listSessions(pubkey: string) {
    return this.db
      .select({ session: sessions, deviceId: devices.id })
      .from(sessions)
      .leftJoin(devices, and(
        eq(devices.pubkey, sessions.pubkey),
        sql`lower(${devices.ed25519Pubkey}) = ${sessions.devicePubkey}`,
      ))
      .where(eq(sessions.pubkey, pubkey))
      .orderBy(sessions.createdAt)
  }

  async terminateSession(pubkey: string, token: string): Promise<boolean> {
    const result = await this.db
      .delete(sessions)
      .where(and(eq(sessions.token, token), eq(sessions.pubkey, pubkey)))
      .returning({ token: sessions.token })
    return result.length > 0
  }

  async terminateSessionById(pubkey: string, id: string): Promise<boolean> {
    const result = await this.db
      .delete(sessions)
      .where(and(eq(sessions.id, id), eq(sessions.pubkey, pubkey)))
      .returning({ token: sessions.token })
    return result.length > 0
  }

  async terminateOtherSessions(pubkey: string, currentToken: string): Promise<number> {
    const result = await this.db
      .delete(sessions)
      .where(
        and(
          eq(sessions.pubkey, pubkey),
          sql`${sessions.token} != ${currentToken}`,
        ),
      )
      .returning({ token: sessions.token })
    return result.length
  }

  async emitSecurityEvent(
    /** null for events reported by an unauthenticated client (e.g. cert pin mismatch). */
    userPubkey: string | null,
    eventType: string,
    deviceId: string | null,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.db.insert(securityEvents).values({
      userPubkey,
      eventType,
      deviceId,
      metadata,
    })
  }

  // =========================================================================
  // Security Events (EP02)
  // =========================================================================

  /**
   * How many events of one type were ever recorded about this pubkey.
   *
   * security_events is append-only, which makes a count of one event type a
   * monotonic counter that needs no column of its own. The SIP registrar uses
   * `sipIdentityRevoked` this way, as the epoch its per-volunteer secret is
   * derived under, so a re-admitted volunteer is issued a credential they
   * never held before.
   *
   * Matched on `metadata->>'pubkey'` as well as `user_pubkey`, because the
   * revocations that matter most happen as the user row is deleted — the FK
   * sets `user_pubkey` to NULL — and the count must survive that.
   */
  async countSecurityEvents(pubkey: string, eventType: string): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(securityEvents)
      .where(
        and(
          eq(securityEvents.eventType, eventType),
          or(
            eq(securityEvents.userPubkey, pubkey),
            sql`${securityEvents.metadata}->>'pubkey' = ${pubkey}`,
          ),
        ),
      )
    return Number(row?.count ?? 0)
  }

  async listSecurityEvents(pubkey: string, limit: number, offset: number) {
    const [countResult] = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(securityEvents)
      .where(eq(securityEvents.userPubkey, pubkey))

    const events = await this.db
      .select()
      .from(securityEvents)
      .where(eq(securityEvents.userPubkey, pubkey))
      .orderBy(sql`${securityEvents.createdAt} desc`)
      .limit(limit)
      .offset(offset)

    return { events, total: Number(countResult.count) }
  }

  async listAllSecurityEvents(limit: number, offset: number) {
    const [countResult] = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(securityEvents)

    const events = await this.db
      .select()
      .from(securityEvents)
      .orderBy(sql`${securityEvents.createdAt} desc`)
      .limit(limit)
      .offset(offset)

    return { events, total: Number(countResult.count) }
  }

  // =========================================================================
  // Account Management (EP02)
  // =========================================================================

  async getUserHubIds(pubkey: string): Promise<string[]> {
    const [user] = await this.db
      .select({ hubRoles: users.hubRoles })
      .from(users)
      .where(eq(users.pubkey, pubkey))
      .limit(1)

    if (!user?.hubRoles) return []
    return (user.hubRoles as Array<{ hubId: string }>).map(hr => hr.hubId)
  }

  /**
   * Verify that a device ID belongs to the specified user.
   * Returns true if the device exists and is owned by the given pubkey.
   */
  async verifyDeviceOwnership(pubkey: string, deviceId: string): Promise<boolean> {
    const [device] = await this.db
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.pubkey, pubkey)))
      .limit(1)
    return !!device
  }

  /**
   * Get all device IDs belonging to active members of a specific hub.
   * Used to validate that MLS recipient device IDs are legitimate hub members.
   */
  async getHubMemberDeviceIds(hubId: string): Promise<Set<string>> {
    // Get all active users who are members of this hub
    const allUsers = await this.db
      .select({ pubkey: users.pubkey, hubRoles: users.hubRoles })
      .from(users)
      .where(eq(users.active, true))

    const memberPubkeys = allUsers
      .filter(u => {
        const roles = u.hubRoles as Array<{ hubId: string }> | null
        return roles?.some(hr => hr.hubId === hubId)
      })
      .map(u => u.pubkey)

    if (memberPubkeys.length === 0) return new Set()

    const memberDevices = await this.db
      .select({ id: devices.id })
      .from(devices)
      .where(inArray(devices.pubkey, memberPubkeys))

    return new Set(memberDevices.map(d => d.id))
  }

  // =========================================================================
  // Admin Device Overview (EP02)
  // =========================================================================

  async getAdminDeviceOverview(
    hubId: string | undefined,
    limit: number,
    offset: number,
  ) {
    // Get users with their devices, optionally filtered by hub membership
    const userQuery = this.db
      .select({
        pubkey: users.pubkey,
        nameSealed: users.nameSealed,
        hubRoles: users.hubRoles,
      })
      .from(users)
      .where(eq(users.active, true))

    const allUsers = await userQuery

    // Filter by hub membership if hubId provided
    const filteredUsers = hubId
      ? allUsers.filter(u => {
          const roles = u.hubRoles as Array<{ hubId: string }> | null
          return roles?.some(hr => hr.hubId === hubId)
        })
      : allUsers

    const total = filteredUsers.length
    const pagedUsers = filteredUsers.slice(offset, offset + limit)

    // Get devices and verification status for each user
    const entries = await Promise.all(
      pagedUsers.map(async (u) => {
        const userDevices = await this.db
          .select()
          .from(devices)
          .where(eq(devices.pubkey, u.pubkey))

        const verifications = await this.db
          .select({ targetDeviceId: deviceVerifications.targetDeviceId })
          .from(deviceVerifications)

        const verifiedDeviceIds = new Set(verifications.map(v => v.targetDeviceId))

        return {
          userPubkey: u.pubkey,
          displayName: this.openName(u) || null,
          deviceCount: userDevices.length,
          lastSeenAt: userDevices
            .map(d => d.lastSeenAt)
            .filter(Boolean)
            .sort()
            .pop()?.toISOString() ?? null,
          verified: userDevices.length > 0 && userDevices.every(d => verifiedDeviceIds.has(d.id)),
          devices: userDevices.map(d => ({
            id: d.id,
            platform: d.platform,
            deviceName: this.openDeviceNameFor(d.id, d.deviceNameSealed),
            deviceModel: d.deviceModel,
            osVersion: d.osVersion,
            appVersion: d.appVersion,
            ed25519Pubkey: d.ed25519Pubkey,
            x25519Pubkey: d.x25519Pubkey,
            registeredAt: d.registeredAt.toISOString(),
            lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
            lastIpHash: d.lastIpHash,
            isCurrent: false,
          })),
        }
      }),
    )

    return { entries, total }
  }

  // =========================================================================
  // Auth Token Nonce Tracking (replay prevention)
  // =========================================================================

  /**
   * Check whether a Bearer auth token nonce has been used, and mark it used if not.
   *
   * The nonce is the SHA-256 hash of the Ed25519 signature bytes (the `token`
   * field in `AuthPayload`). Because Ed25519 is deterministic, two requests
   * with identical pubkey+timestamp+method+path produce the same signature —
   * storing used signatures prevents replay within the TOKEN_MAX_AGE_MS window.
   *
   * @param nonceHash  SHA-256 of the token signature hex string
   * @param pubkey     Pubkey that issued the token (for audit)
   * @param expiresAt  When to expire the nonce record (= token issue time + max age)
   * @returns `true` if the nonce is fresh (first use), `false` if it is a replay
   */
  async checkAndMarkAuthNonce(
    nonceHash: string,
    pubkey: string,
    expiresAt: Date,
  ): Promise<boolean> {
    try {
      await this.db.insert(authNonces).values({ nonceHash, pubkey, expiresAt })
      return true
    } catch (e: unknown) {
      // Unique primary key violation = replay detected.
      // Check both the outer error and the cause — Bun's native SQL driver wraps
      // PG errors with code 'ERR_POSTGRES_SERVER_ERROR' instead of the raw '23505',
      // while Drizzle wraps the whole thing in DrizzleQueryError.
      if (isDuplicateKeyError(e)) return false
      throw e
    }
  }

  // =========================================================================
  // Cleanup (replaces DO alarm)
  // =========================================================================

  /**
   * Expire old sessions, challenges, provisioning rooms, and redeemed/expired invites.
   * Intended to be called from a scheduled worker or cron trigger.
   */
  async cleanup(): Promise<{
    expiredSessions: number
    expiredChallenges: number
    expiredProvisionRooms: number
    expiredInvites: number
    expiredAuthNonces: number
  }> {
    log.info('Starting identity cleanup')

    const cb = getCircuitBreaker({
      name: 'identity-cleanup',
      failureThreshold: 5,
      resetTimeoutMs: 5 * 60 * 1000, // 5 minutes
      onStateChange: (_name, _from, to) => {
        if (to === 'open') {
          log.error(
            'CRITICAL: Identity cleanup circuit opened — persistent cleanup failures detected',
            new Error('Circuit opened: identity-cleanup'),
          )
        } else if (to === 'closed') {
          log.info('Identity cleanup circuit recovered')
        }
      },
    })

    try {
      return await cb.execute(() =>
        withRetry(
          async () => {
            const now = new Date()

            // Expired sessions
            const deletedSessions = await this.db
              .delete(sessions)
              .where(lt(sessions.expiresAt, now))
              .returning({ token: sessions.token })

            // Expired challenges (5 min TTL)
            const challengeCutoff = new Date(now.getTime() - CHALLENGE_TTL_MS)
            const deletedChallenges = await this.db
              .delete(webauthnChallenges)
              .where(lt(webauthnChallenges.createdAt, challengeCutoff))
              .returning({ challengeId: webauthnChallenges.challengeId })

            // Expired provisioning rooms
            const deletedRooms = await this.db
              .delete(provisionRooms)
              .where(lt(provisionRooms.expiresAt, now))
              .returning({ roomId: provisionRooms.roomId })

            // Redeemed invites (clean up after 24h) and expired-unredeemed invites (clean up after 7 days)
            const redeemedCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000)
            const expiredCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)

            const deletedRedeemedInvites = await this.db
              .delete(inviteCodes)
              .where(
                and(
                  sql`${inviteCodes.usedAt} IS NOT NULL`,
                  lt(inviteCodes.usedAt, redeemedCutoff),
                ),
              )
              .returning({ code: inviteCodes.code })

            const deletedExpiredInvites = await this.db
              .delete(inviteCodes)
              .where(
                and(
                  sql`${inviteCodes.usedAt} IS NULL`,
                  lt(inviteCodes.expiresAt, expiredCutoff),
                ),
              )
              .returning({ code: inviteCodes.code })

            // Expired auth nonces (Bearer token replay prevention records)
            const deletedAuthNonces = await this.db
              .delete(authNonces)
              .where(lt(authNonces.expiresAt, now))
              .returning({ nonceHash: authNonces.nonceHash })

            const result = {
              expiredSessions: deletedSessions.length,
              expiredChallenges: deletedChallenges.length,
              expiredProvisionRooms: deletedRooms.length,
              expiredInvites: deletedRedeemedInvites.length + deletedExpiredInvites.length,
              expiredAuthNonces: deletedAuthNonces.length,
            }

            log.info('Identity cleanup complete', result)
            return result
          },
          {
            maxAttempts: 3,
            baseDelayMs: 1_000,
            maxDelayMs: 10_000,
            isRetryable: isRetryableDbError,
            onRetry: (attempt, error) => {
              log.warn('Identity cleanup attempt failed, retrying', {
                attempt,
                error: error instanceof Error ? error.message : String(error),
              })
            },
          },
        ),
      )
    } catch (err) {
      log.error('Identity cleanup failed', err instanceof Error ? err : new Error(String(err)))
      throw err
    }
  }

  // =========================================================================
  // Test Reset (the secret-gated dev surface only)
  // =========================================================================

  /**
   * Truncate all identity-related tables.
   *
   * Gated by `destructiveResetRefusal` (lib/dev-surfaces.ts), the same
   * predicate the whole `/api/test-*` surface uses: `ENVIRONMENT=production` is
   * refused before any secret is read, `staging` additionally needs
   * `DEV_ROUTES_ENABLED=true` and a 32-character `DEV_RESET_SECRET`, and the
   * REQUEST must present that secret. `presentedSecret` is the caller's
   * `X-Test-Secret` header, which `routes/dev.ts` has already checked — this is
   * the service layer's own copy of the check, not the gate.
   */
  async reset(env: DevSurfacesEnv, presentedSecret?: string): Promise<void> {
    const refusal = destructiveResetRefusal(env, presentedSecret)
    if (refusal) throw new ServiceError(403, refusal)

    await this.db.transaction(async (tx) => {
      // The order is derived from the schema's foreign keys (db/reset-tables.ts).
      // Claims are permanent in real data (no FK to users, #2496); this is the
      // destructive test wipe, after which no user that named them exists.
      await clearTables(tx, [
        devices,
        webauthnCredentials,
        webauthnChallenges,
        sessions,
        authNonces,
        provisionRooms,
        inviteCodes,
        users,
        deviceKeyClaims,
      ])
    })
  }

  /**
   * Skip admin seed on next init (for bootstrap tests).
   * Deletes all volunteers — used only in test setup.
   */
  async testSkipAdminSeed(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await clearTables(tx, [devices, webauthnCredentials, webauthnChallenges, sessions, users, deviceKeyClaims])
    })
  }
}

export async function deleteRevokedDeviceGrantsInTx(
  tx: Tx,
  pubkey: string,
  devicePubkey: string,
  hubIds: readonly string[],
): Promise<void> {
  // By link type, never `payload.type`: the link `revokeDevice` appends itself carries none.
  const links = await tx
    .select({ linkType: sigchainLinks.linkType, payload: sigchainLinks.payload })
    .from(sigchainLinks)
    .where(eq(sigchainLinks.userPubkey, pubkey))
    .orderBy(asc(sigchainLinks.seqNo))
  const addedIndex = links.findIndex(link => DEVICE_ADDING_LINKS.has(link.linkType) && namesDevice(link.payload, devicePubkey))
  const added = links[addedIndex]?.payload as { encryptionPubkey?: unknown; format?: unknown } | undefined
  if (typeof added?.encryptionPubkey !== 'string' || typeof added.format !== 'number') return
  const removed = links.slice(addedIndex + 1).some(link => link.linkType === 'device_remove' && namesDevice(link.payload, devicePubkey))
  if (!removed) return
  const { v2ServerCall } = await import('@llamenos/crypto/ffi')
  const { rkeyId } = v2ServerCall('rkeyId', { format: added.format, rkey: added.encryptionPubkey })
  const { lockHubChainExclusive } = await import('./hub-chain')
  for (const hubId of hubIds) {
    await lockHubChainExclusive(tx, hubId)
    await tx.delete(groupGrants).where(and(
      eq(groupGrants.hubId, hubId),
      eq(groupGrants.ownerUser, pubkey),
      eq(groupGrants.rkind, 1),
      eq(groupGrants.rkeyId, rkeyId),
    ))
  }
}

/**
 * Revoke the access a hub membership gave `pubkey`, inside the transaction
 * that appended the chain link after which the chain no longer lists them
 * (#1601; since #3133 a departure is only ever a signed `role_revoke`).
 *
 * The chain dropping the member revokes nothing cryptographically: they keep
 * an HPKE envelope copy on every format-1 note, note reply and record they
 * could read. So, atomically with the link (whose `hub_roles` cache write
 * already dropped the hub's roles), this enqueues a user-scope envelope
 * revocation job for THIS hub, which the envelope revocation worker
 * (apps/worker/lib/envelope-revocation-worker.ts) picks up to strip that
 * member's envelope copies from the hub's records.
 *
 * Scoping is the correctness question: a user may be a member of several
 * hubs at once, so the job carries `hubId`. Removal from one hub must never
 * strip envelopes in another.
 *
 * The envelope strip is for format-1 content. It is enqueued inside this
 * transaction (the same reason the erasure cascade's enqueue is inside its
 * own, RACE-10): a crash between the role removal and the enqueue would
 * otherwise commit the removal while silently losing the revocation.
 *
 * **Format 2.** The member's grant rows in this hub are deleted here, the
 * counterpart of deleting their hub-key wrap: an epoch their devices had not
 * adopted is no longer there to fetch. That takes back nothing they did adopt,
 * so it protects no later write by itself. The removal rotation does (#2961
 * Model 3), and only a device can sign it: until an admin's does, the groups
 * they could read are "rotation pending" and those epochs stay current.
 *
 * A thread assigned to them is sealed to their own user group, which nobody
 * else can rotate, so it is released here as erasure releases it
 * ({@link releaseAssignedConversations}).
 */
export async function revokeHubDepartureInTx(tx: Tx, hubId: string, pubkey: string): Promise<void> {
  await tx.delete(groupGrants).where(and(eq(groupGrants.hubId, hubId), eq(groupGrants.ownerUser, pubkey)))
  await releaseAssignedConversations(tx, pubkey, hubId)

  // Idempotent: a member may leave, rejoin and leave again before the worker
  // runs, and a second strip of the same (user, hub) would be pure duplicate work —
  // one job no worker has taken yet strips every envelope the member holds in
  // this hub at the moment it runs. A job a worker HAS taken does not cover this
  // departure: it may already be past what the member was given since (#4221).
  // The row lock keeps a claim off the job until this departure commits.
  //
  // A re-add before the queued job runs does NOT cancel it. Removal
  // revoking historical access and re-adding not restoring it is the
  // semantics either way — once the job has run, re-adding cannot bring the
  // stripped envelopes back — so letting it run keeps the outcome
  // independent of when the worker happens to wake up. An admin who
  // re-adds a member re-shares what that member should see.
  const pending = await tx
    .select({ id: envelopeRevocationJobs.id })
    .from(envelopeRevocationJobs)
    .where(
      and(
        eq(envelopeRevocationJobs.scope, 'user'),
        eq(envelopeRevocationJobs.userId, pubkey),
        eq(envelopeRevocationJobs.hubId, hubId),
        eq(envelopeRevocationJobs.status, 'queued'),
        isNull(envelopeRevocationJobs.lastAttemptedAt),
      ),
    )
    .limit(1)
    .for('update')

  if (pending.length === 0) {
    await tx.insert(envelopeRevocationJobs).values({
      scope: 'user',
      userId: pubkey,
      hubId: hubId,
      status: 'queued',
    })
  }
}
