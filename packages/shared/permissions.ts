/**
 * Permission-Based Access Control (PBAC)
 *
 * Permissions are colon-separated strings: "domain:action"
 * Roles are named bundles of permissions.
 * Users can have multiple roles — effective permissions = union of all.
 * Wildcard "*" grants all permissions; "domain:*" grants all within domain.
 */

import type { ReaderPurpose, SubjectReaderPurpose } from '@protocol/schemas/hubs'
import { RESPONDER_GROUPS, type StoredSealedTier } from '@protocol/schemas/sealed'
import hubChainVocabulary from '../protocol/hub-chain-permissions.json' with { type: 'json' }

// --- Permission Catalog ---

export const PERMISSION_CATALOG = {
  // Calls
  'calls:answer': 'Answer incoming calls',
  'calls:read-active': 'See active calls (caller info redacted)',
  'calls:read-active-full': 'See active calls with full caller info',
  'calls:read-history': 'View call history',
  // #1342 (D3): the calls this user answered, in this hub, inside the hub's
  // volunteer access window (`callHistoryAccessDays`, default 7). Narrower than
  // calls:read-history, never a substitute for it.
  'calls:read-own-history': 'View the calls you answered, within the hub access window',
  'calls:read-presence': 'View volunteer presence',
  'calls:read-recording': 'Listen to call recordings',
  'calls:hangup': 'Hang up an active call',
  'calls:report-spam': 'Report a call as spam',
  'calls:identify-caller': 'Identify caller by hash (screen pop)',
  'calls:debug': 'Debug call state',

  // Notes
  'notes:create': 'Create call notes',
  'notes:read-own': 'Read own notes',
  'notes:read-all': 'Read all notes',
  'notes:read-assigned': 'Read notes from assigned volunteers',
  'notes:update-own': 'Update own notes',
  'notes:reply': 'Reply to notes',

  // Contacts
  'contacts:view': 'View contacts page and contact timelines',
  'contacts:view-history': 'View past interactions from other volunteers for a contact',
  'contacts:search': 'Search contacts directory',
  'contacts:export': 'Export contact data',

  // Reports
  'reports:create': 'Submit reports',
  'reports:read-own': 'Read own reports',
  'reports:read-all': 'Read all reports',
  'reports:read-assigned': 'Read assigned reports',
  'reports:assign': 'Assign reports to reviewers/volunteers',
  'reports:update': 'Update report status',
  'reports:read-types': 'View report type definitions',
  'reports:send-message-own': 'Send messages in own reports',
  'reports:send-message': 'Send messages in any report',

  // Conversations
  'conversations:read-assigned': 'Read assigned + waiting conversations',
  'conversations:read-all': 'Read all conversations',
  'conversations:claim': 'Claim a waiting conversation',
  'conversations:claim-sms': 'Claim SMS conversations',
  'conversations:claim-whatsapp': 'Claim WhatsApp conversations',
  'conversations:claim-signal': 'Claim Signal conversations',
  'conversations:claim-rcs': 'Claim RCS conversations',
  'conversations:claim-web': 'Claim web conversations',
  'conversations:claim-any': 'Claim any channel (bypass restrictions)',
  'conversations:send': 'Send messages in assigned conversations',
  'conversations:send-any': 'Send messages in any conversation',
  'conversations:update': 'Reassign/close/reopen conversations',

  // Users
  'users:read': 'List/view user profiles',
  'users:read-cases': 'View case records assigned to a user',
  'users:read-metrics': 'View user workload metrics',
  'users:create': 'Create new users',
  'users:update': 'Update user profiles',
  'users:delete': 'Deactivate/delete users',
  'users:manage-roles': 'Assign/change user roles',
  'users:manage-devices': 'View and manage user devices (admin device oversight, SAS verification)',

  // Shifts
  // Describes what the route actually grants. Until #1342 this read "Check
  // own shift status" and guarded nothing at all — GET /shifts/my-status is
  // open to any hub member — so the volunteer role advertised a capability
  // the server never implemented. It now gates GET /shifts, which returns
  // the schedule with every roster narrowed to the caller.
  'shifts:read-own': 'View the shift schedule, seeing only own roster entries',
  'shifts:read': 'View all shifts, including who is on each roster',
  'shifts:create': 'Create shifts',
  'shifts:update': 'Modify shifts',
  'shifts:delete': 'Delete shifts',
  'shifts:manage-fallback': 'Manage fallback ring group',
  'shifts:manage-overrides': 'Manage shift overrides',
  'shifts:manage-ring-groups': 'Manage ring groups and membership',
  'shifts:approve-requests': 'Approve/deny shift join/leave requests',
  'shifts:request-join': 'Submit shift join/leave requests',
  'shifts:set-availability': 'Set own availability blocks',
  // #2821: both were enforced by routes and services long before they were
  // catalogued (or, for the read, were spelled `shifts:manage`), so no role
  // could be granted them by name.
  'shifts:read-availability': 'View everyone\'s availability blocks and the reasons given for them',
  'shifts:manage': 'See who is clocked in, change shifts others created, and remove others\' availability blocks',

  // Bans
  'bans:report': 'Report/flag a number',
  'bans:read': 'View ban list',
  'bans:create': 'Ban numbers',
  'bans:bulk-create': 'Bulk ban import',
  'bans:delete': 'Remove bans',

  // Invites
  'invites:read': 'View pending invites',
  'invites:create': 'Create invite codes',
  'invites:revoke': 'Revoke invite codes',

  // Settings
  'settings:read': 'View settings',
  'settings:manage': 'Cleanup metrics and admin-only operations',
  'settings:manage-telephony': 'Modify telephony provider',
  'settings:manage-messaging': 'Modify messaging channels',
  'settings:manage-spam': 'Modify spam settings',
  'settings:manage-ivr': 'Modify IVR/language settings',
  'settings:manage-fields': 'Modify custom fields',
  'settings:manage-transcription': 'Modify transcription settings',
  'settings:manage-calls': 'Modify call timeout and voicemail length',
  'settings:manage-webauthn': 'Modify WebAuthn settings',
  'settings:manage-setup': 'Setup wizard access',
  'settings:manage-ttl': 'Modify TTL/cleanup intervals',
  'settings:manage-cms': 'Toggle case management feature',

  // Audit
  'audit:read': 'View audit log',

  // Blasts (future — Epic 62)
  'blasts:read': 'View blast history',
  'blasts:send': 'Send blasts',
  'blasts:manage': 'Manage subscriber lists and templates',
  'blasts:schedule': 'Schedule future blasts',

  // Files
  'files:upload': 'Upload files',
  'files:download-own': 'Download own/authorized files',
  'files:download-all': 'Download any file',
  'files:manage-all': 'Manage any file (admin upload/status override)',
  'files:share': 'Re-encrypt/share files with others',

  // Cases / Records (CMS)
  'cases:create': 'Create new cases/records',
  'cases:read-own': 'Read records assigned to self',
  'cases:read-assigned': 'Read records assigned to self or team',
  'cases:read-all': 'Read all records in hub',
  'cases:update-own': 'Update records assigned to self',
  'cases:update': 'Update any record',
  'cases:close': 'Close/resolve records',
  'cases:delete': 'Delete records',
  'cases:assign': 'Assign records to volunteers',
  'cases:link': 'Link records to reports/events/contacts',
  'cases:unlink': 'Unlink records from reports/events/contacts',
  'cases:manage': 'Configure auto-assignment settings',
  'cases:manage-types': 'Create/edit entity type definitions',
  'cases:import': 'Bulk import records',
  'cases:export': 'Bulk export records',

  // Contacts — CMS (extends existing contacts:view, contacts:view-history)
  'contacts:create': 'Create new contacts',
  'contacts:edit': 'Edit contact profiles',
  'contacts:delete': 'Delete contacts',
  'contacts:merge': 'Merge duplicate contacts',
  'contacts:view-pii': 'View contact PII (name, phone, demographics)',
  'contacts:manage-relationships': 'Manage contact relationships',
  'contacts:manage-groups': 'Manage affinity groups',

  // Events (CMS)
  'events:create': 'Create events',
  'events:read': 'View events',
  'events:update': 'Update events',
  'events:delete': 'Delete events',
  'events:link': 'Link events to records/reports',

  // Evidence (CMS)
  'evidence:upload': 'Upload evidence files to records',
  'evidence:download': 'Download evidence from records',
  'evidence:manage-custody': 'Manage chain of custody records',
  'evidence:delete': 'Delete evidence files',

  // Hubs
  'hubs:read': 'View hub list and details',
  'hubs:manage-members': 'Add/remove members from hubs',
  'hubs:manage-keys': 'Manage hub key envelopes',

  // Firehose
  'firehose:read': 'View firehose connections and status',
  'firehose:manage': 'Create/update/delete firehose connections',

  // Metrics
  'metrics:read': 'View system metrics (Prometheus, JSON)',

  // Telephony
  'telephony:manage-providers': 'Configure telephony providers',
  'telephony:view-providers': 'View telephony provider configuration',
  'telephony:manage-numbers': 'Provision and manage phone numbers',
  'telephony:view-numbers': 'View owned phone numbers',
  'telephony:manage-a2p': 'Manage A2P 10DLC registration',

  // Messaging
  'messaging:manage-signal': 'Manage Signal bridge registration',

  // Hub Configuration
  'hubs:configure': 'Configure hub provisioning and setup wizard',

  // Teams
  'teams:read': 'View teams and membership',
  'teams:manage': 'Create, edit, delete teams and manage membership',

  // Tags
  'tags:view': 'View tags in picker and on contacts',
  'tags:create': 'Create new tags (inline or via admin UI)',
  'tags:manage': 'Edit and delete existing tags',

  // System (super-admin only)
  'system:view-roles': 'View role definitions',
  'system:manage-roles': 'Create/edit/delete custom roles',
  'system:manage-hubs': 'Create/manage hubs',
  'system:create-hub': 'Create new hubs (self-serve hub creation)',
  'system:manage-instance': 'Instance-level settings',

  // Erasure (EP08)
  'erasure:request-self': 'Request own account erasure',
  'erasure:admin': 'Manage erasure queue, execute immediate erasure, trigger remote wipe',

  // Retention (EP08)
  'retention:manage': 'Configure hub-level data retention periods',

  // Recovery group (EP09, #3292). Hub permissions: a recovery group, its
  // sessions, shares and envelopes all belong to one hub, and every recovery
  // route checks these in the hub the request names. `hold-share` is in no
  // default role — share holders are chosen people, granted through a hub role.
  'recovery:manage': "Enrol, rotate and cancel the hub's recovery group and sessions",
  'recovery:view': "View the hub's recovery group and recovery sessions",
  'recovery:approve': 'Approve an emergency override of a recovery delay',
  'recovery:hold-share': "Hold a share of the hub's recovery secret and contribute it",

  // Bans — platform scope (EP08, extends existing bans domain)
  'bans:read-platform': 'View bans across all hubs',
  'bans:create-platform': 'Create bans that apply across all hubs',
  'bans:delete-platform': 'Remove platform-scoped bans',

  // System (new — platform nav gating)
  'system:view-platform': 'View platform settings',
  'system:view-bans': 'View platform-wide ban list',
  'system:view-audit': 'View platform-wide audit log',
  'system:view-analytics': 'View platform-wide analytics',
  'system:view-health': 'View platform health status',
} as const

export type Permission = keyof typeof PERMISSION_CATALOG

// --- Catalogue versions (#3648) ---
//
// The catalogue grows; a hub's authority must not change because it did. Each
// version of the catalogue is listed in packages/protocol/hub-chain-permissions.json
// (`catalogVersions`): what it introduces, oldest first. A hub's chain pins the
// version it is evaluated under, and each chain bundle records the version it
// was signed under. A role the server resolves from a bundle confers the
// role's permissions BOUNDED to that version ({@link boundToCatalog}): a
// permission a later version introduces reaches the role only when an admin
// re-signs the bundle after the chain adopted that version — never because a
// wildcard in the role definition now covers it.

/** The newest catalogue version: the one a hub founded now is pinned to. */
export const CATALOG_VERSION: number = Math.max(...hubChainVocabulary.catalogVersions.map(v => v.version))

const INTRODUCED_IN: ReadonlyMap<string, number> = new Map(
  hubChainVocabulary.catalogVersions.flatMap(v => v.permissions.map(p => [p, v.version] as const)),
)

const V1_COMPATIBILITY: ReadonlySet<string> = new Set(hubChainVocabulary.v1CompatibilityPermissions)

/**
 * The catalogue version that introduced `permission`. An id the catalogue does
 * not list (an uncatalogued guard reached only by a wildcard) is treated as a
 * version-1 id, exactly as before versioning: the bound withholds what a later
 * version introduced, and nothing else.
 */
export function permissionIntroducedIn(permission: string): number {
  return INTRODUCED_IN.get(permission) ?? 1
}

/**
 * Whether a bundle signed under catalogue `version` may name `permission`: that
 * version had it, or it is one of the two ids a version-1 bundle could already
 * commit before version 2 catalogued them. Mirrors the crate's
 * `bundle_permission_allowed` (packages/crypto/src/hub_chain.rs).
 */
function nameableAt(permission: string, version: number): boolean {
  return permissionIntroducedIn(permission) <= version || (version === 1 && V1_COMPATIBILITY.has(permission))
}

const PURPOSE_INTRODUCED_IN: ReadonlyMap<string, number> = new Map(
  hubChainVocabulary.catalogVersions.flatMap(v => v.readerPurposes.map(p => [p, v.version] as const)),
)

/**
 * The catalogue version that introduced reader purpose `purpose`. A hub chain
 * at an older version has no such purpose group, and an escrow setter there
 * need not hold its permissions — the crate's `escrow_set` rule, mirrored.
 */
export function readerPurposeIntroducedIn(purpose: string): number {
  const v = PURPOSE_INTRODUCED_IN.get(purpose)
  if (v === undefined) throw new Error(`Reader purpose ${purpose} is in no catalogue version`)
  return v
}

/**
 * Every purpose group an admin's app keeps in a hub whose chain is at
 * `catalogVersion`, which are also the groups founding a hub creates (#4000):
 * the reader purposes that version knows
 * (`hub-chain-permissions.json`), then each channel's responders
 * (`perm:conversations:claim-<channel>`), which a waiting conversation's thread
 * key is sealed to (#2961 decision 1, §2.7).
 *
 * A purpose the chain has not adopted has no group there (#3949): the crate
 * refuses its epoch (`chain_purpose_after_catalog`), so asking for one would
 * stop the job before every group after it.
 */
export function hubPurposeGroups(catalogVersion: number): ReadonlyArray<{ kind: 'purpose'; subject: string }> {
  const purposes = Object.keys(hubChainVocabulary.readerPurposes).filter(p => readerPurposeIntroducedIn(p) <= catalogVersion).sort()
  return [...purposes.map(subject => ({ kind: 'purpose' as const, subject })), ...RESPONDER_GROUPS]
}

/**
 * The ids each wildcard covers, in catalogue order: `*` every id, `domain:*`
 * that domain's. A wildcard with no entry covers nothing. Indexed once because
 * the catalogue is fixed at build time and {@link boundToCatalog} runs for
 * every hub of the caller on every authenticated request. Restates what
 * {@link permissionGranted} matches; a unit test holds the two together.
 */
const WILDCARD_COVERAGE: ReadonlyMap<string, readonly string[]> = (() => {
  const ids = Object.keys(PERMISSION_CATALOG)
  const coverage = new Map<string, string[]>([['*', ids]])
  for (const id of ids) {
    const wildcard = `${id.split(':')[0]}:*`
    const covered = coverage.get(wildcard)
    if (covered) covered.push(id)
    else coverage.set(wildcard, [id])
  }
  return coverage
})()

/**
 * `granted` as it stands under catalogue `version`: an explicit id survives if
 * a bundle there could name it ({@link nameableAt}); a wildcard (`domain:*`, `*`) survives unchanged when no
 * later version added anything under it, and otherwise is replaced by the ids
 * under it that `version` had. Under the newest version this is `granted`
 * itself, so a hub whose bundles are current behaves exactly as before.
 *
 * THE bounded expansion (#3648): a hub role's authority
 * ({@link assignmentPermissions}) and every question asked OF that authority
 * in wildcard form ({@link boundedShortfall}) go through this one function, so
 * a resolved set and the requirement it is tested against are bounded alike.
 * A wildcard survives only where nothing later was added under it because
 * some guards name ids the catalogue does not list (they are reachable only by
 * a wildcard), and replacing the wildcard by catalogued ids would strip them.
 *
 * An id the role NAMES survives here exactly when {@link expandPermissions}
 * offers it for signing, so the server never resolves a named id the signed
 * bundle did not have to declare. An id no catalogue version lists is in
 * neither. The one thing resolved without being declared is a wildcard's: a
 * version-1 `shifts:*` keeps the two {@link V1_COMPATIBILITY} ids it already
 * granted before they were catalogued.
 *
 * An empty expansion confers nothing (#3949): a wildcard covering no catalogued
 * id (an unknown domain) is dropped, so a role that is all such wildcards
 * resolves to the empty set on every path — including a role the hub caches
 * because its (empty) expansion is vacuously declared by any bundle.
 */
export function boundToCatalog(granted: readonly string[], version: number): string[] {
  const out = new Set<string>()
  for (const g of granted) {
    if (isWildcard(g)) {
      const covered = WILDCARD_COVERAGE.get(g) ?? []
      // A wildcard over no catalogued id confers nothing (#3949): no bundle can
      // declare anything it covers, so keeping it would pass guards nobody signed.
      if (covered.length > 0 && covered.every(p => nameableAt(p, version))) out.add(g)
      else for (const p of covered) if (nameableAt(p, version)) out.add(p)
    } else if (Object.hasOwn(PERMISSION_CATALOG, g) && nameableAt(g, version)) {
      out.add(g)
    }
  }
  return [...out]
}

/**
 * What `granted` (an already-bounded authority, e.g. {@link resolveHubPermissions})
 * lacks of `required` (role definitions, possibly in wildcard form) under
 * catalogue `version`: the entries of `boundToCatalog(required, version)` that
 * `granted` does not confer. Empty means it holds all of it.
 *
 * Never test a literal `domain:*` against a resolved hub authority: a role
 * bounded to an older version than the newest holds the domain's ids, not the
 * wildcard, once a later version added under it. Ask this instead, at the
 * hub's catalogue version — the same expansion the authority was built with.
 *
 * Only the WILDCARDS of `required` are bounded. An id named explicitly is
 * required as itself even when `version` predates it: an authority bounded to
 * `version` cannot hold it, so naming it is beyond the caller, and dropping it
 * would let a role definition carry an id nobody granting it holds. For the
 * same reason a wildcard over a domain `version` has nothing of is required as
 * itself: it expands to no ids, and an empty requirement would be met by a
 * caller who holds nothing.
 */
export function boundedShortfall(granted: readonly string[], required: readonly string[], version: number): string[] {
  const held = [...granted]
  const asked = required.flatMap(p => (!isWildcard(p) || introducedAfter(p, version) ? [p] : boundToCatalog([p], version)))
  return [...new Set(asked)].filter(p => !permissionGranted(held, p))
}

function isWildcard(permission: string): boolean {
  return permission === '*' || permission.endsWith(':*')
}

/** Whether `permission` can confer nothing at catalogue `version`: no bundle there could name the id, or any id a wildcard covers. */
function introducedAfter(permission: string, version: number): boolean {
  return isWildcard(permission)
    ? boundToCatalog([permission], version).length === 0
    : !nameableAt(permission, version)
}

/**
 * What a caller lacks to GRANT a role carrying `required` in a hub at catalogue
 * `version`: {@link boundedShortfall}, except that an entry `version` predates
 * entirely is not asked for when `callerDefinition` — the caller's own role
 * definitions in that hub, unbounded — names it too.
 *
 * Such an entry confers nothing in the hub: the granted role is bounded to its
 * chain bundle, and no bundle may name an id the chain has not adopted. Nobody
 * there can hold it yet, so asking for it would stop a hub's admins granting
 * their own role from the moment the catalogue gains a domain until the
 * upgrade is signed. A caller whose own role does not name it is refused.
 */
export function grantShortfall(
  granted: readonly string[],
  callerDefinition: readonly string[],
  required: readonly string[],
  version: number,
): string[] {
  return boundedShortfall(granted, required, version)
    .filter(p => !(introducedAfter(p, version) && permissionGranted([...callerDefinition], p)))
}

/**
 * One user's roles in one hub, as the server caches them from the hub's chain
 * (`users.hub_roles`). `catalogVersions` holds, per role id, the catalogue
 * version of the chain bundle it was resolved from; a role without an entry is
 * bounded to version 1 — the narrowest reading, never the newest.
 */
export interface HubRoleAssignment {
  hubId: string
  roleIds: string[]
  catalogVersions?: Record<string, number>
}

/** A crate-served catalogue version (a chain's, or a bundle's): absent is version 1. */
export function catalogVersionOf(x: { catalogVersion?: number }): number {
  return x.catalogVersion ?? 1
}

/** The catalogue version `roleId`'s authority is bounded to in `assignment`. */
export function assignmentCatalogVersion(assignment: Pick<HubRoleAssignment, 'catalogVersions'>, roleId: string): number {
  return assignment.catalogVersions?.[roleId] ?? 1
}

/** Human-readable labels for permission domains, used in the permission picker UI. */
/** Permission group domain keys. Display labels live in i18n at permissions.groups.* */
export const PERMISSION_GROUP_DOMAINS = [
  'audit', 'bans', 'blasts', 'calls', 'cases', 'contacts', 'conversations',
  'erasure', 'events', 'evidence', 'files', 'firehose', 'hubs', 'invites', 'messaging',
  'metrics', 'notes', 'recovery', 'reports', 'retention', 'settings', 'shifts', 'system', 'tags', 'teams', 'telephony', 'users',
] as const

/** All permission domains (first part before the colon) */
export type PermissionDomain = Permission extends `${infer D}:${string}` ? D : never

/** Group permissions by domain for the role editor UI */
export function getPermissionsByDomain(): Record<string, { key: Permission; label: string }[]> {
  const result: Record<string, { key: Permission; label: string }[]> = {}
  for (const [key, label] of Object.entries(PERMISSION_CATALOG)) {
    const domain = key.split(':')[0]
    if (!result[domain]) result[domain] = []
    result[domain].push({ key: key as Permission, label })
  }
  return result
}

// --- Role Definition ---

export interface Role {
  id: string
  /**
   * Plaintext only for the seeded {@link DEFAULT_ROLES}, whose names are public
   * constants shipped in this file. Every custom role is a hub role and `null`
   * here: its `{ name, description }` is `sealed` to the hub's `members` group
   * (#2961). A role vocabulary describes what an organisation does and who
   * does it, so it is never stored in the clear (#2780).
   */
  name: string | null
  /**
   * The hub that owns this role, or null/absent for a deployment-wide role
   * (only the seeded ones: custom roles exist only inside a hub, #2177). A hub-owned role is assignable
   * only inside its hub — see {@link roleUsableIn}.
   */
  hubId?: string | null
  /**
   * A stable identifier, not a label: for every custom role it equals `id`.
   * A slug typed from (or derived from) the name would leak the name it sits
   * next to, so custom roles never carry one. The seeded defaults keep their
   * public slugs (`volunteer`, `hub-admin`).
   */
  slug: string
  permissions: string[]
  isDefault: boolean   // ships with system
  isSystem: boolean    // can't be modified at all (super-admin)
  description: string
  /** A hub role's sealed `{ name, description }` (type `hub-role`); null for a seeded role. */
  sealed?: StoredSealedTier | null
  assignedUserCount?: number
  createdAt: string
  updatedAt: string
}

// --- Default Role Definitions ---

export const DEFAULT_ROLES: Omit<Role, 'createdAt' | 'updatedAt'>[] = [
  {
    id: 'role-super-admin',
    name: 'Super Admin',
    slug: 'super-admin',
    permissions: ['*'],
    isDefault: true,
    isSystem: true,
    description: 'Full system access — creates hubs, manages all settings and users',
  },
  {
    id: 'role-hub-admin',
    name: 'Hub Admin',
    slug: 'hub-admin',
    permissions: [
      'users:*', 'shifts:*', 'settings:*', 'audit:read',
      'bans:*', 'invites:*', 'notes:*',
      'reports:*', 'conversations:*', 'calls:*', 'blasts:*', 'files:*',
      'contacts:*', 'cases:*', 'events:*', 'evidence:*',
      'firehose:*',
      'telephony:manage-providers', 'telephony:view-providers', 'telephony:manage-numbers', 'telephony:view-numbers', 'telephony:manage-a2p',
      'messaging:manage-signal',
      'hubs:configure',
      'hubs:read', 'hubs:manage-members', 'hubs:manage-keys',
      'teams:*', 'tags:*',
      'metrics:read', 'system:view-roles',
      'erasure:*', 'retention:manage',
      // A hub's recovery group is the hub's own business (#3292). Not
      // `recovery:*`: `hold-share` makes its holder a custodian of the hub's
      // recovery secret, which an admin is chosen for, not given by default.
      'recovery:manage', 'recovery:view', 'recovery:approve',
      // No `bans:*-platform`: a platform ban applies to every hub, which is not
      // a hub's to decide. It was inert only because /admin/bans is mounted
      // unscoped, and would have gone live the moment this role was granted
      // globally (#2367).
    ],
    isDefault: true,
    isSystem: false,
    description: 'Full control within assigned hub(s) — manages volunteers, shifts, settings, cases',
  },
  {
    id: 'role-reviewer',
    name: 'Reviewer',
    slug: 'reviewer',
    permissions: [
      'calls:identify-caller',
      'notes:read-own', 'notes:read-assigned', 'notes:reply',
      'contacts:view-pii', 'contacts:view-history', 'contacts:search',
      'reports:read-assigned', 'reports:read-all', 'reports:read-types',
      'reports:assign', 'reports:update', 'reports:send-message',
      'conversations:read-assigned', 'conversations:send',
      'users:read-cases', 'users:read-metrics',
      'shifts:read-own', 'files:download-own', 'files:upload',
      'settings:read',
      'cases:read-assigned', 'cases:update', 'cases:assign', 'cases:link', 'cases:unlink',
      'events:read', 'events:link', 'evidence:download',
      'hubs:read',
      'teams:read', 'tags:view',
    ],
    isDefault: true,
    isSystem: false,
    description: 'Reviews notes, reports, and cases from assigned volunteers or shifts',
  },
  {
    id: 'role-volunteer',
    name: 'Volunteer',
    slug: 'volunteer',
    permissions: [
      'calls:answer', 'calls:read-active', 'calls:hangup', 'calls:report-spam',
      'calls:identify-caller',
      // #1342 (D3): a volunteer reads the calls THEY answered, as a system of
      // record, for the hub's access window. The answering volunteer's device
      // key goes into the record's envelope at seal time (the `call-history-own`
      // subject reader purpose below), so this works from the first call after
      // the invite is redeemed.
      'calls:read-own-history',
      'notes:create', 'notes:read-own', 'notes:update-own', 'notes:reply',
      'contacts:search',
      'conversations:claim', 'conversations:send', 'conversations:read-assigned',
      'conversations:claim-sms', 'conversations:claim-whatsapp',
      'conversations:claim-signal', 'conversations:claim-rcs', 'conversations:claim-web',
      // Self-service availability: a volunteer sets their OWN shift availability
      // and clocks in. `POST /shifts/clock-in` is requirePermission('shifts:set-availability')
      // (apps/worker/routes/shifts.ts). Without it the client shows the control and the
      // server 403s — #1342. #1406 made exactly this grant to every call-answering hub
      // TEMPLATE role; this is the same decision for the global default role, which that
      // PR did not touch.
      //
      // `shifts:request-join` is the same bug class one namespace over (#1518):
      // `POST /hubs/:hubId/shifts/requests` is requirePermission('shifts:request-join'),
      // and EP07's volunteer self-service flow ("request to join or leave a shift")
      // 403'd for the one role that flow exists for.
      'shifts:read-own', 'shifts:set-availability', 'shifts:request-join', 'bans:report',
      'reports:read-assigned', 'reports:read-types', 'reports:send-message',
      'settings:read',
      'files:upload', 'files:download-own',
      'cases:create', 'cases:read-own', 'cases:update-own',
      'events:read', 'evidence:upload',
      'hubs:read',
      'erasure:request-self',
      'teams:read', 'tags:view',
    ],
    isDefault: true,
    isSystem: false,
    description: 'Answers calls, writes notes, handles conversations and assigned cases',
  },
  {
    id: 'role-reporter',
    name: 'Reporter',
    slug: 'reporter',
    permissions: [
      'reports:create', 'reports:read-own', 'reports:read-types', 'reports:send-message-own',
      'files:upload', 'files:download-own',
    ],
    isDefault: true,
    isSystem: false,
    description: 'Submits reports and tracks their own submissions',
  },
]

// --- Permission Resolution ---

/**
 * Check if a set of permissions grants a specific permission.
 * Supports exact match, domain wildcards (e.g. "calls:*"), and global wildcard "*".
 */
export function permissionGranted(grantedPermissions: string[], required: string): boolean {
  // Global wildcard
  if (grantedPermissions.includes('*')) return true
  // Exact match
  if (grantedPermissions.includes(required)) return true
  // Domain wildcard (e.g. "calls:*" matches "calls:answer")
  const domain = required.split(':')[0]
  if (grantedPermissions.includes(`${domain}:*`)) return true
  return false
}

/**
 * The concrete catalog permissions `granted` confers under catalogue version
 * `catalogVersion` (#3648): `*` is every permission, `domain:*` every permission
 * of that domain, anything else itself (when it is a catalog permission) —
 * each only if that version had it. An id `granted` NAMES is also included when
 * a version-1 bundle may name it ({@link nameableAt}): the admin must see it to
 * sign it, and a role naming it is dropped by a bundle that omits it. A
 * wildcard never adds one of those at version 1. Sorted and unique. This is the form a
 * hub-chain bundle commits (#2963): chain links name concrete ids only, never a
 * wildcard. The version is required: a bundle for an existing hub is expanded
 * at the version its chain is at, never silently at the newest.
 */
export function expandPermissions(granted: readonly string[], catalogVersion: number): string[] {
  const all = Object.keys(PERMISSION_CATALOG) as Permission[]
  return all.filter(p => granted.includes(p)
    ? nameableAt(p, catalogVersion)
    : permissionIntroducedIn(p) <= catalogVersion && permissionGranted([...granted], p)).sort()
}

/**
 * A permission whose reach is the deployment, not a hub: the `*` wildcard and
 * every `system:` permission except the read-only `system:view-*` (including
 * the `system:*` wildcard). Such a permission is never a hub permission: no
 * hub authority chain bundle carries one (#2963). The chain verifier enforces
 * that in packages/crypto (`is_instance_level` in hub_chain.rs, refused as
 * `chain_invalid_body`, #3133); hub-chain-append.test.ts pins this predicate
 * to the crate's over the whole catalog, so change both together.
 */
export function isInstanceLevel(permission: string): boolean {
  return permission === '*' || (permission.startsWith('system:') && !permission.startsWith('system:view-'))
}

/**
 * The deployment-wide permissions `granted` confers, as concrete catalog ids —
 * what an account holds across every hub and no hub's authority chain can
 * grant. Inside a hub, authority is the chain's PLUS this set: the server
 * resolves a super-admin's globals into every hub the same way
 * ({@link resolveHubPermissions}).
 */
export function instancePermissions(granted: readonly string[]): string[] {
  return expandPermissions(granted, CATALOG_VERSION).filter(isInstanceLevel)
}

/**
 * Look up a role definition, falling back to DEFAULT_ROLES for system role IDs
 * (see resolvePermissions for why).
 */
export function findRole(roleId: string, roles: Role[]): Pick<Role, 'id' | 'name' | 'permissions'> | undefined {
  return roles.find(r => r.id === roleId) ?? DEFAULT_ROLES.find(r => r.id === roleId)
}

/**
 * Resolve effective permissions from multiple role IDs.
 * Returns the union of all permissions from all roles.
 *
 * Falls back to DEFAULT_ROLES for system role IDs not found in the provided
 * role definitions. This prevents a window during settings.reset() where the
 * roles table is empty — without this fallback, even role-super-admin resolves
 * to zero permissions, causing 403 on every hub-scoped request.
 */
export function resolvePermissions(roleIds: string[], roles: Role[]): string[] {
  const perms = new Set<string>()
  for (const roleId of roleIds) {
    const role = findRole(roleId, roles)
    if (role) {
      for (const p of role.permissions) perms.add(p)
    }
  }
  return Array.from(perms)
}

/**
 * Check if a user with given role IDs has a specific permission.
 */
export function hasPermission(roleIds: string[], roles: Role[], permission: string): boolean {
  const perms = resolvePermissions(roleIds, roles)
  return permissionGranted(perms, permission)
}

// --- The admin permission minimum ---

/** What a role must grant, in union with the user's other roles in the hub, to make them a hub admin. */
export const HUB_ADMIN_PERMISSIONS = ['settings:manage', 'notes:read-all'] as const

/** The slice of a role definition the admin predicate needs. */
export type RoleCatalog = ReadonlyArray<Pick<Role, 'id' | 'permissions' | 'hubId'>>

function permissionsOfRole(roleId: string, catalog: RoleCatalog): readonly string[] {
  return (catalog.find(r => r.id === roleId) ?? DEFAULT_ROLES.find(r => r.id === roleId))?.permissions ?? []
}

/**
 * True when `roleIds`, together, carry hub-admin authority: the permission
 * minimum {@link HUB_ADMIN_PERMISSIONS}, resolved against `catalog` (default
 * roles missing from it resolve through DEFAULT_ROLES).
 *
 * THE definition of "holds admin roles". The worker's last-admin guards and
 * envelope-recipient list (`apps/worker/lib/hub-admin.ts`) and the client's
 * admin badge both call it — roles are user-definable bundles of permissions,
 * so nothing may decide "admin" by a role's id or name.
 */
export function rolesConferHubAdmin(roleIds: readonly string[], catalog: RoleCatalog): boolean {
  return rolesGrantAll(roleIds, HUB_ADMIN_PERMISSIONS, catalog)
}

/**
 * True when `roleIds`, together, grant every permission in `required`, resolved
 * against `catalog` (default roles missing from it resolve through
 * DEFAULT_ROLES). The general form of {@link rolesConferHubAdmin}; reader sets
 * use it with a purpose's permissions ({@link READER_PURPOSE_PERMISSIONS}).
 */
export function rolesGrantAll(roleIds: readonly string[], required: readonly string[], catalog: RoleCatalog): boolean {
  const granted = roleIds.flatMap(id => permissionsOfRole(id, catalog))
  return required.every(permission => permissionGranted(granted, permission))
}

/**
 * The permissions a hub assignment's roles confer, each role bounded to the
 * catalogue version of the chain bundle it was resolved from
 * ({@link boundToCatalog}). THE resolution of a user's authority inside a hub:
 * {@link resolveHubPermissions} and the server's admin and reader predicates
 * both build on it.
 *
 * `resolve` is {@link boundToCatalog}, or {@link expandPermissions} for exactly
 * what each signed bundle had to declare: the two differ only in a version-1
 * wildcard's {@link V1_COMPATIBILITY} ids, which no bundle lists.
 */
export function assignmentPermissions(
  assignment: Pick<HubRoleAssignment, 'roleIds' | 'catalogVersions'>,
  catalog: RoleCatalog,
  resolve: (granted: readonly string[], version: number) => string[] = boundToCatalog,
): string[] {
  const out = new Set<string>()
  for (const id of assignment.roleIds) {
    for (const p of resolve(permissionsOfRole(id, catalog), assignmentCatalogVersion(assignment, id))) out.add(p)
  }
  return [...out]
}

// --- Reader purposes (PROTOCOL §2.4.2) ---

/**
 * What makes a hub member a reader of each purpose's content: the permissions
 * they must hold, IN THAT HUB, to receive an envelope. ONE table, so the admin
 * readers (operator decision D1) and the call-history readers (D2) are two rows
 * of the same mechanism, and nothing anywhere decides a reader by role id or
 * name. The `admin` row IS the admin minimum, so the admin readers of a hub are
 * exactly the admins the last-admin invariant guarantees exist.
 *
 * Keys are the protocol's closed `ReaderPurpose` enum: a client names a
 * purpose, never a permission.
 */
export const READER_PURPOSE_PERMISSIONS = {
  admin: HUB_ADMIN_PERMISSIONS,
  'call-history': ['calls:read-history'],
  'shift-overrides': ['shifts:manage-overrides'],
  // Every user holding a role grant in the hub: no permission is needed, and
  // none (platform permissions included) adds anyone (#2961 stage 2).
  members: [],
  'shift-availability': ['shifts:read-availability'],
} as const satisfies Record<ReaderPurpose, readonly Permission[]>

/**
 * Reader purposes whose reader is the record's own SUBJECT, never every holder
 * (PROTOCOL §2.4.2, "Subject readers"). A member is a subject reader of a record
 * when they ARE its subject (for `call-history-own`: the volunteer who answered
 * the call) and hold, in the record's hub, the purpose's permissions.
 *
 * Kept out of {@link READER_PURPOSE_PERMISSIONS} on purpose:
 * - that table is the client-facing `GET /hubs/:hubId/readers` enum, and its
 *   answer is EVERY holder — for this purpose, every volunteer's device, which
 *   no client may seal one volunteer's call to;
 * - every row there is also required to set a hub's escrow key, and a subject
 *   purpose confers no read over anyone else's records, so it adds nothing an
 *   escrow setter must hold.
 *
 * The server alone seals to these (`lib/readers.ts` `subjectReadersFor`).
 */
export const SUBJECT_READER_PURPOSE_PERMISSIONS = {
  'call-history-own': ['calls:read-own-history'],
} as const satisfies Record<SubjectReaderPurpose, readonly Permission[]>

/**
 * Get the "primary" role for display purposes — the highest-privilege role.
 * Order: super-admin > hub-admin > reviewer > volunteer > reporter > custom
 */
const ROLE_PRIORITY: Record<string, number> = {
  'role-super-admin': 0,
  'role-hub-admin': 1,
  'role-reviewer': 2,
  'role-volunteer': 3,
  'role-reporter': 4,
}

export function getPrimaryRole(roleIds: string[], roles: Role[]): Role | undefined {
  const userRoles = roleIds
    .map(id => roles.find(r => r.id === id))
    .filter((r): r is Role => !!r)
    .sort((a, b) => {
      const pa = ROLE_PRIORITY[a.id] ?? 99
      const pb = ROLE_PRIORITY[b.id] ?? 99
      return pa - pb
    })
  return userRoles[0]
}

// --- Hub-Scoped Permission Resolution ---

/**
 * True when the user's GLOBAL roles grant the `*` wildcard — the deliberate
 * super-admin concept (`role-super-admin`, restored for ADMIN_PUBKEY by the
 * auth middleware). This is the ONLY way a global role carries authority
 * inside a hub.
 */
export function isSuperAdmin(globalRoles: string[], allRoleDefs: Role[]): boolean {
  return permissionGranted(resolvePermissions(globalRoles, allRoleDefs), '*')
}

/**
 * Check if a user has a specific permission within a hub.
 *
 * Hub membership is the isolation boundary: only a super-admin's global roles
 * reach into a hub. Every other global role is ignored here — a volunteer or
 * hub-admin role that is not attached to `hubId` via `hubRoles` grants nothing
 * in that hub (#1037).
 */
export function hasHubPermission(
  globalRoles: string[],
  hubRoles: readonly HubRoleAssignment[],
  allRoleDefs: Role[],
  hubId: string,
  permission: string,
): boolean {
  return permissionGranted(
    resolveHubPermissions(globalRoles, hubRoles, allRoleDefs, hubId),
    permission,
  )
}

/**
 * The role IDs that carry authority for a user inside `hubId`.
 *
 * - Super-admin (global `*`): their global roles plus any hub assignment.
 * - Everyone else: exactly the roles assigned to them in `hubId` via
 *   `hubRoles`. Non-super-admin global roles contribute NOTHING — honouring
 *   them would make hub membership meaningless, because a global role applies
 *   to every hub on the server and survives removal from a hub (#1037).
 */
export function resolveHubRoleIds(
  globalRoles: string[],
  hubRoles: readonly HubRoleAssignment[],
  allRoleDefs: Role[],
  hubId: string,
): string[] {
  const roleIds = new Set<string>()
  if (isSuperAdmin(globalRoles, allRoleDefs)) {
    for (const id of globalRoles) roleIds.add(id)
  }
  const assignment = hubRoles.find(hr => hr.hubId === hubId)
  if (assignment) {
    for (const id of assignment.roleIds) roleIds.add(id)
  }
  // A role another hub owns carries no authority here, however it got into
  // the assignment: the grant paths refuse it, and this is the backstop.
  return Array.from(roleIds).filter(id => roleUsableIn(id, allRoleDefs, hubId))
}

/**
 * True when `roleId` may be granted, and carries authority, in `hubId` — or,
 * with `hubId` null, as an account-wide (global) role.
 *
 * A deployment-wide role (no `hubId`) is usable everywhere. A hub-owned role is
 * usable only in its own hub: its name is sealed under that hub's key, so no
 * other hub's members can even read what it is, and it must never be granted
 * globally, where it would follow the user into every hub (#2780). An unknown
 * id is "usable" here — whether it exists is the grant path's question, asked
 * with its own error.
 */
export function roleUsableIn(roleId: string, allRoleDefs: ReadonlyArray<Pick<Role, 'id' | 'hubId'>>, hubId: string | null): boolean {
  const owner = allRoleDefs.find(r => r.id === roleId)?.hubId ?? null
  return owner === null || owner === hubId
}

/**
 * Resolve all effective permissions for a user within a specific hub —
 * the permissions of {@link resolveHubRoleIds}.
 */
export function resolveHubPermissions(
  globalRoles: string[],
  hubRoles: readonly HubRoleAssignment[],
  allRoleDefs: Role[],
  hubId: string,
): string[] {
  const perms = new Set<string>()
  if (isSuperAdmin(globalRoles, allRoleDefs)) {
    for (const p of resolvePermissions(globalRoles.filter(id => roleUsableIn(id, allRoleDefs, hubId)), allRoleDefs)) perms.add(p)
  }
  // The hub's own assignment: each role bounded to its chain bundle's
  // catalogue version (#3648), so a grown catalogue never widens it unsigned.
  const assignment = hubRoles.find(hr => hr.hubId === hubId)
  if (assignment) {
    const usable = { ...assignment, roleIds: assignment.roleIds.filter(id => roleUsableIn(id, allRoleDefs, hubId)) }
    for (const p of assignmentPermissions(usable, allRoleDefs)) perms.add(p)
  }
  return [...perms]
}

/**
 * Every permission the user holds anywhere: their global roles', plus each
 * hub assignment's as that hub resolves it, bounded to its chain bundles'
 * catalogue versions (#3648) — so the account is never described as holding
 * what every hub guard would refuse. For describing the account (UI gating,
 * "is this person an admin somewhere") — NEVER for authorising an action:
 * authority inside a hub is {@link resolveHubPermissions}, and outside a hub it
 * is the global roles.
 */
export function resolveAccountPermissions(
  globalRoles: string[],
  hubRoles: readonly HubRoleAssignment[],
  allRoleDefs: Role[],
): string[] {
  const perms = new Set(resolvePermissions(globalRoles, allRoleDefs))
  for (const assignment of hubRoles) {
    for (const p of resolveHubPermissions([], [assignment], allRoleDefs, assignment.hubId)) perms.add(p)
  }
  return [...perms]
}

/**
 * Every role ID the user holds anywhere: global roles plus every hub
 * assignment. Names the account's roles; what they confer is
 * {@link resolveAccountPermissions}. Like it, never for authorising an action.
 */
export function resolveAllRoleIds(
  globalRoles: string[],
  hubRoles: readonly HubRoleAssignment[],
): string[] {
  const roleIds = new Set<string>(globalRoles)
  for (const assignment of hubRoles) {
    for (const id of assignment.roleIds) roleIds.add(id)
  }
  return Array.from(roleIds)
}

/**
 * True when the user still holds authority in SOME hub.
 *
 * This is {@link resolveHubPermissions} — the admission rule `hubContext` and
 * ringing's hub filter both use — applied across every hub the user is
 * assigned to, plus a super-admin, who holds every hub. It is deliberately
 * built from that one primitive rather than reading `hubRoles` directly, so
 * "is this person still a member anywhere" can never drift from "may this
 * person act in this hub".
 *
 * Account-wide capabilities that are not scoped to one hub but still require
 * membership somewhere resolve their authority here — the per-volunteer SIP
 * credential above all (`/api/telephony/sip-token`): one endpoint rings for
 * every member hub, so it must stop being issuable, and be torn down at the
 * PBX, the moment the last membership is gone (#1540).
 */
export function hasAnyHubAccess(
  globalRoles: string[],
  hubRoles: readonly HubRoleAssignment[],
  allRoleDefs: Role[],
): boolean {
  if (isSuperAdmin(globalRoles, allRoleDefs)) return true
  return hubRoles.some(hr =>
    resolveHubPermissions(globalRoles, hubRoles, allRoleDefs, hr.hubId).length > 0,
  )
}

/**
 * Get all hub IDs a user has access to (any role assignment).
 * Super-admin has access to all hubs (returns null = all).
 */
export function getUserHubIds(
  globalRoles: string[],
  hubRoles: readonly HubRoleAssignment[],
  allRoleDefs: Role[],
): string[] | null {
  if (isSuperAdmin(globalRoles, allRoleDefs)) return null // all hubs
  return hubRoles.map(hr => hr.hubId)
}

// --- Channel Permission Helpers ---

/** Map of channel types to their claim permission */
export const CHANNEL_CLAIM_PERMISSIONS: Record<string, string> = {
  sms: 'conversations:claim-sms',
  whatsapp: 'conversations:claim-whatsapp',
  signal: 'conversations:claim-signal',
  rcs: 'conversations:claim-rcs',
  web: 'conversations:claim-web',
}

// --- Permission Group Labels (for role editor UI) ---

export const PERMISSION_GROUP_LABELS: Record<string, string> = {
  calls: 'Calls',
  notes: 'Notes',
  contacts: 'Contacts',
  reports: 'Reports',
  conversations: 'Conversations',
  users: 'Users',
  shifts: 'Shifts',
  bans: 'Bans',
  invites: 'Invites',
  settings: 'Settings',
  audit: 'Audit',
  blasts: 'Blasts',
  files: 'Files',
  cases: 'Cases',
  events: 'Events',
  evidence: 'Evidence',
  hubs: 'Hubs',
  firehose: 'Firehose',
  metrics: 'Metrics',
  telephony: 'Telephony',
  messaging: 'Messaging',
  system: 'System',
  teams: 'Teams',
  tags: 'Tags',
  erasure: 'Erasure',
  retention: 'Retention',
  recovery: 'Recovery',
}

// --- Permission Validation ---

/**
 * Check if a permission string exists in the PERMISSION_CATALOG.
 * Accepts exact permissions and domain wildcards (e.g. "cases:*").
 */
export function isValidPermission(perm: string): boolean {
  // Global wildcard
  if (perm === '*') return true
  // Domain wildcard (e.g. "cases:*")
  if (perm.endsWith(':*')) {
    const domain = perm.slice(0, -2)
    return Object.keys(PERMISSION_CATALOG).some(k => k.startsWith(`${domain}:`))
  }
  // Exact match
  return perm in PERMISSION_CATALOG
}

/**
 * Whether `permissions` let their holder claim a conversation on `channelType`:
 * `conversations:claim-any` or the channel's own claim permission (wildcards
 * count for either).
 *
 * A channel with no claim permission (Telegram) has no responders group, so its
 * waiting threads are sealed to the hub's admins alone (#2961). Only someone who
 * is also an admin ({@link HUB_ADMIN_PERMISSIONS}) can read one, so only they may
 * claim it: `claim-any` by itself is not enough there.
 */
export function canClaimChannel(permissions: string[], channelType: string): boolean {
  const claimAny = permissionGranted(permissions, 'conversations:claim-any')
  const channelPerm = CHANNEL_CLAIM_PERMISSIONS[channelType]
  if (!channelPerm) return claimAny && HUB_ADMIN_PERMISSIONS.every(p => permissionGranted(permissions, p))
  return claimAny || permissionGranted(permissions, channelPerm)
}

/**
 * Get the list of channels a user can claim based on their permissions.
 */
export function getClaimableChannels(permissions: string[]): string[] {
  // If has claim-any, return all channels
  if (permissionGranted(permissions, 'conversations:claim-any')) {
    return Object.keys(CHANNEL_CLAIM_PERMISSIONS)
  }

  // Filter to channels they have specific permissions for
  return Object.entries(CHANNEL_CLAIM_PERMISSIONS)
    .filter(([, perm]) => permissionGranted(permissions, perm))
    .map(([channel]) => channel)
}
