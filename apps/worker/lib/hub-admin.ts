/**
 * The admin invariant (#2126, #2190): every hub always has at least one admin
 * who can read its records, and a client-sealed record is only accepted if one
 * of those admins can open it.
 *
 * ONE DEFINITION, TWO ENFORCEMENT POINTS. {@link administersHub} is the single
 * predicate for "an admin of hub H". The last-admin guards below use it to count
 * who is left; `IdentityService.listAdminEnvelopeRecipients` uses the same
 * function to decide whose device keys the envelope guard
 * (`lib/admin-envelopes.ts`) accepts. They cannot drift apart because there is
 * no second definition.
 *
 * An admin of hub H is a user who is active, not erased, has no erasure request
 * in flight, and holds IN H (`users.hub_roles`) roles whose permissions,
 * resolved against the live role definitions, include both `settings:manage`
 * (the predicate the auth middleware and the member directory use for "admin")
 * and `notes:read-all` (the reason the invariant exists).
 *
 * Super-admins are NOT admins of any hub (operator decision D1, #2190). A
 * super-admin is zero-knowledge: it manages the instance and is never a reader
 * of any hub's data, so `users.roles` is deliberately not consulted here. A
 * super-admin counts, and receives envelopes, only for a hub in which it also
 * holds an admin role in `hub_roles`, exactly like any other member. A hub whose
 * only "admin" is a super-admin therefore has no admin, and the guards refuse
 * to let its real hub admin leave.
 *
 * The format-1 admin readers of a hub are these admins' devices — the `admin` row of the reader
 * sets in `lib/readers.ts` (PROTOCOL §2.4.2), built on {@link holdsInHub}. The
 * instance-wide `ADMIN_DECRYPTION_PUBKEY` is in no hub's reader set; the write
 * guard still accepts it only as a transitional recipient, because clients
 * seal to it until they seal to `GET /hubs/:hubId/readers` (#2190). Until then
 * a hub admin reads a note only if its sealer addressed them.
 *
 * Not counted: deactivated or erased users, who cannot act; users holding a
 * revoked signing key, whose private half is public; and users with a
 * pending/executing erasure request — they are departing, so a hub whose only
 * other admin is mid-erasure is one step from none.
 *
 * Every path that can take an admin away funnels through
 * {@link assertHubsKeepEffectiveAuthority}, which serialises concurrent changes
 * to a hub's admin set with a per-hub advisory lock: two admins demoting each
 * other at once cannot both pass.
 *
 * CLAIMED VERSUS EFFECTIVE (#3229). A hub must keep two capabilities in hands
 * that can use them — the admin reader and the role manager ({@link CAPABILITIES})
 * — and each can be asked in two senses that must never be confused. The CLAIMED
 * holders ({@link ClaimedAuthority}) are who the signed chain, or the cache that
 * mirrors it, says holds the permissions. The EFFECTIVE holders
 * ({@link EffectiveAuthority}) are the claimed ones the server will honour:
 * {@link loadActionableUsers}. The chain cannot carry that second fact — erasure
 * must be removable from a structure that is append-only, and a revoked key is
 * revoked because its holder can sign anything, including its own continued
 * validity — so the asymmetry is permanent. The two are distinct, branded types
 * and {@link effectiveAuthority} is the only way from one to the other; every
 * guard takes the effective type, so passing the claimed one does not compile.
 *
 * The count is a function of TWO inputs — the users' hub assignments and the
 * role definitions that say which roles are admin — so both must be held still
 * while a guard decides. The lock protocol:
 *
 *  1. user-side guards take the shared role-catalog lock, then the per-hub
 *     locks (sorted), and only THEN read the catalog and count;
 *  2. a role-definition edit ({@link assertRoleChangeKeepsAdmins}) takes the
 *     role-catalog lock exclusively, which waits out every in-flight guard and
 *     holds new ones off until the edit commits.
 *
 * Reading the catalog before the locks would let a role edit commit between
 * the read and the count, so the guard would count an admin whose role no
 * longer confers admin authority.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import type { Database } from '../db'
import { users, roles as roleDefinitions, hubs } from '../db/schema'
import { DEFAULT_ROLES, HUB_ADMIN_PERMISSIONS, assignmentPermissions, expandPermissions, isInstanceLevel, permissionGranted, roleUsableIn, rolesConferHubAdmin, rolesGrantAll, type HubRoleAssignment, type RoleCatalog } from '@shared/permissions'
import { ServiceError } from '../services/service-error'
import vocabulary from '../../../packages/protocol/hub-chain-permissions.json'
import { isRevokedSigningKey } from './revoked-signing-keys'
import type { HubChainState } from '@protocol/schemas/hub-chain'

// The permission minimum and the pure "do these roles confer admin" predicate
// live in @shared/permissions so the client's admin badge calls the very same
// function. Re-exported: this file stays the home of the invariant.
export { HUB_ADMIN_PERMISSIONS, rolesConferHubAdmin, type RoleCatalog }

export type { HubRoleAssignment }

/** The slice of a user row the invariant needs. */
export interface AdminState {
  active: boolean
  status: string
  hubRoles: readonly HubRoleAssignment[]
}

/**
 * The invariant's view of a stored user row. Takes the raw row because `status`
 * is not part of the `User` interface.
 */
export function adminStateOf(row: Pick<typeof users.$inferSelect, 'active' | 'status' | 'hubRoles'>): AdminState {
  return {
    active: row.active,
    status: row.status,
    hubRoles: (row.hubRoles as HubRoleAssignment[] | null) ?? [],
  }
}

/** A query surface that is either the database or a transaction on it. */
type Executor = Pick<Database, 'select' | 'execute'>

/**
 * `hubRoles` with the assignment in `hubId` replaced by `roleIds` (added if
 * absent), each role bounded to its entry in `catalogVersions` (#3648); every
 * other hub is untouched.
 */
export function replaceHubRole(
  hubRoles: readonly HubRoleAssignment[],
  hubId: string,
  roleIds: readonly string[],
  catalogVersions: Readonly<Record<string, number>>,
): HubRoleAssignment[] {
  const next: HubRoleAssignment = { hubId, roleIds: [...roleIds], catalogVersions: { ...catalogVersions } }
  return hubRoles.some(hr => hr.hubId === hubId)
    ? hubRoles.map(hr => (hr.hubId === hubId ? next : hr))
    : [...hubRoles, next]
}

// ---------------------------------------------------------------------------
// Pure predicate
// ---------------------------------------------------------------------------

// The instance-level predicate is shared with the clients, which compose a hub's
// chain-granted permissions with the account's instance-level ones.
export { isInstanceLevel }

/** What a founder's role must grant: the admin minimum plus the chain's role management. */
export const HUB_FOUNDER_PERMISSIONS: readonly string[] = [...HUB_ADMIN_PERMISSIONS, vocabulary.roleManagement]

/**
 * The role a hub's founder is granted, chosen by permission rather than by id:
 * the single role in `catalog` that satisfies the admin minimum
 * ({@link rolesConferHubAdmin}) with the fewest permissions, so the founder
 * gets the least authority that still administers the hub. A hub that renamed,
 * split or re-permissioned its admin role keeps working.
 *
 * The catalog is shared and editable by anyone who can manage roles, so the
 * choice is bounded: a role holding any instance-level permission
 * ({@link isInstanceLevel}: the `*` wildcard, `system:manage-*`, `system:*`…) is
 * never a candidate. That is the super-admin's authority; granting it as a hub
 * role would make a hub's founder an instance administrator (#2153), and a role
 * planted in the catalog could otherwise win this selection by being small.
 * Whatever is chosen therefore confers hub-level authority only. Empty when no
 * role qualifies.
 *
 * The founder must also hold the hub chain's role-management permission
 * (`roleManagement` in packages/protocol/hub-chain-permissions.json). The
 * founder is the chain's only member, so a founder bundle without it leaves no
 * one able to sign a role link: the chain refuses the founder's first
 * `policy {kind: bundle}` link as `chain_last_admin`, and the hub is stranded
 * at birth. The admin minimum alone does not imply it, so a small custom role
 * granting exactly `settings:manage` + `notes:read-all` would otherwise win
 * the selection and break every hub founded after it.
 *
 * Default roles absent from `catalog` (the roles table mid-reset) resolve
 * through DEFAULT_ROLES, exactly as {@link rolesConferHubAdmin} resolves them.
 */
export function hubFounderRoleIds(catalog: RoleCatalog): string[] {
  const known = new Set(catalog.map(r => r.id))
  // A hub-owned role belongs to the hub that made it, never to a new one (#2780).
  const candidates = [...catalog, ...DEFAULT_ROLES.filter(r => !known.has(r.id))]
    .filter(r => (r.hubId ?? null) === null)
    .filter(r => !r.permissions.some(isInstanceLevel) && rolesGrantAll([r.id], HUB_FOUNDER_PERMISSIONS, catalog))
    .sort((a, b) => a.permissions.length - b.permissions.length || a.id.localeCompare(b.id))
  return candidates.length > 0 ? [candidates[0].id] : []
}

/**
 * The subset of `roleIds` a hub's authority chain may place in `hub_roles` for
 * `hubId` (#2963): roles the catalog (or the default set) defines, usable in
 * this hub, and carrying no instance-level permission ({@link isInstanceLevel}).
 * Chain bundles are opaque ids a hub admin chooses; the server resolves a
 * cached role id against ITS catalog, so a bundle named after a role with
 * instance authority (`role-super-admin`) must never reach the cache.
 */
export function hubGrantableRoleIds(
  roleIds: readonly string[],
  catalog: RoleCatalog,
  hubId: string,
  /**
   * The chain's own definition of each bundle: its permission set and the
   * catalogue version it was signed under (#3648). When given, a role is cached
   * only if the chain bundle declares every concrete permission the catalog
   * role confers UNDER THAT VERSION: the server resolves the cached id against
   * ITS catalog (bounded to the same version), so a chain bundle narrower than
   * the catalog role must not inherit the broader set — and a catalogue that
   * grew since the bundle was signed neither strips the role nor widens it.
   */
  chainBundles?: ReadonlyMap<string, ChainBundle>,
): string[] {
  const known = new Set(catalog.map(r => r.id))
  const defs = [...catalog, ...DEFAULT_ROLES.filter(r => !known.has(r.id))]
  return roleIds.filter(id => {
    const def = defs.find(r => r.id === id)
    if (def === undefined || !roleUsableIn(id, defs, hubId) || def.permissions.some(isInstanceLevel)) return false
    if (!chainBundles) return true
    const bundle = chainBundles.get(id)
    if (!bundle) return false
    const declared = new Set(bundle.permissions)
    return expandPermissions(def.permissions, bundle.catalogVersion).every(p => declared.has(p))
  })
}

/** A bundle as a hub's verified chain defines it: what it declares, and under which catalogue version. */
export interface ChainBundle {
  permissions: readonly string[]
  catalogVersion: number
}

function canAct(state: AdminState): boolean {
  return state.active && state.status === 'active'
}

/**
 * The hubs in which `state`'s roles, together, grant every permission in
 * `required` — read from `hubRoles` only, never from the global `roles`, so a
 * super-admin's `*` reaches no hub. Empty for a user who is inactive or erased.
 */
function hubsWhereGranted(state: AdminState, catalog: RoleCatalog, required: readonly string[], resolve?: typeof expandPermissions): string[] {
  return canAct(state) ? hubsWhereRolesGrant(state.hubRoles, catalog, required, resolve) : []
}

/** {@link hubsWhereGranted} for roles alone: whether the user can act is a separate, server-side fact. */
function hubsWhereRolesGrant(hubRoles: readonly HubRoleAssignment[], catalog: RoleCatalog, required: readonly string[], resolve?: typeof expandPermissions): string[] {
  const grantedByHub = new Map<string, Set<string>>()
  for (const assignment of hubRoles) {
    // Same backstop as resolveHubRoleIds: another hub's role confers nothing here.
    const usable = { ...assignment, roleIds: assignment.roleIds.filter(id => roleUsableIn(id, catalog, assignment.hubId)) }
    // Each role bounded to its chain bundle's catalogue version (#3648) — the
    // same resolution resolveHubPermissions makes for the permission guards.
    const granted = grantedByHub.get(assignment.hubId) ?? new Set<string>()
    for (const p of assignmentPermissions(usable, catalog, resolve)) granted.add(p)
    grantedByHub.set(assignment.hubId, granted)
  }
  return [...grantedByHub]
    .filter(([, granted]) => required.every(permission => permissionGranted([...granted], permission)))
    .map(([hubId]) => hubId)
}

/** The hubs `state` holds admin authority in. Empty for a user who is inactive or erased. */
function hubsWhereHubAdmin(state: AdminState, catalog: RoleCatalog): string[] {
  return hubsWhereGranted(state, catalog, HUB_ADMIN_PERMISSIONS)
}

/**
 * True when `state` holds, IN `hubId` (its `hubRoles` there, never its global
 * roles), every permission in `required`. The general form of
 * {@link administersHub}: `holdsInHub(state, hubId, HUB_ADMIN_PERMISSIONS, c)`
 * is the same answer. Reader sets and hub-controlled settings
 * use it so that a global super-admin gains nothing in a hub it has no role in.
 */
export function holdsInHub(state: AdminState, hubId: string, required: readonly string[], catalog: RoleCatalog): boolean {
  return hubsWhereGranted(state, catalog, required).includes(hubId)
}

/**
 * {@link holdsInHub}, counting only what `state`'s signed bundles declare
 * (#3949): a version-1 `shifts:*` still passes the guards of the two ids it
 * reached before they were catalogued, but no signature names it a reader. The
 * crate derives a purpose group's members from the same declared ids.
 */
export function declaredInHub(state: AdminState, hubId: string, required: readonly string[], catalog: RoleCatalog): boolean {
  return hubsWhereGranted(state, catalog, required, expandPermissions).includes(hubId)
}

/**
 * THE definition of "an admin of hub `hubId`": an active member who holds an
 * admin role in that hub. Both the last-admin guards and the envelope guard's
 * recipient list are built from this.
 */
export function administersHub(state: AdminState, hubId: string, catalog: RoleCatalog): boolean {
  return hubsWhereHubAdmin(state, catalog).includes(hubId)
}

/** Which of `hubIds` `state` administers. */
export function hubsAdministered(state: AdminState, catalog: RoleCatalog, hubIds: readonly string[]): string[] {
  const administered = new Set(hubsWhereHubAdmin(state, catalog))
  return hubIds.filter(hubId => administered.has(hubId))
}

// ---------------------------------------------------------------------------
// Database reads
// ---------------------------------------------------------------------------

/** The live role definitions. Default roles missing from the table resolve through DEFAULT_ROLES. */
export async function loadRoleCatalog(db: Executor): Promise<RoleCatalog> {
  return db.select({ id: roleDefinitions.id, permissions: roleDefinitions.permissions, hubId: roleDefinitions.hubId }).from(roleDefinitions)
}

/** Every hub id. */
async function listHubIds(db: Executor): Promise<string[]> {
  return (await db.select({ id: hubs.id }).from(hubs)).map(h => h.id)
}

/** A user who could count toward a hub's admin set. */
type Candidate = { pubkey: string } & AdminState

/**
 * THE definition of a user who can act (#2126, #3133): active, `status =
 * 'active'`, no user-scope erasure pending or executing, and a signing key
 * that is not revoked. Every guard that asks "is there still someone who can
 * act here" — the hub-admin count below and the hub chain's last-role-manager
 * guard (services/hub-chain.ts) — reads users through this one query, so the
 * two cannot drift. `scope` narrows which users are read.
 */
async function loadActionableUsers(db: Executor, scope: SQL) {
  const rows = await db
    .select({ pubkey: users.pubkey, active: users.active, status: users.status, hubRoles: users.hubRoles })
    .from(users)
    .where(
      and(
        eq(users.active, true),
        eq(users.status, 'active'),
        scope,
        sql`NOT EXISTS (
          SELECT 1 FROM erasure_requests er
          WHERE er.user_id = ${users.pubkey} AND er.scope = 'user' AND er.status IN ('pending', 'executing')
        )`,
      ),
    )
  // A revoked signing key's private half is public: whoever holds it can sign as
  // that user, so it carries no authority and must neither satisfy the
  // invariant nor receive an envelope (lib/revoked-signing-keys.ts).
  return rows.filter(row => !isRevokedSigningKey(row.pubkey))
}

/**
 * Refuse to remove the last super-admin, by deactivation, demotion, deletion or
 * erasure (#3947). First-admin bootstrap stays closed once an instance has had
 * an admin, so an instance left with none could not get one back through the API.
 *
 * Call inside the transaction that makes the change, after locking the user's
 * row and before any hub lock. These changes take turns on one lock, or two
 * super-admins removing each other at once would both see the other still there.
 */
export async function assertInstanceKeepsSuperAdmin(tx: Executor, pubkey: string, action: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('identity:super-admins'))`)
  const superAdmins = await loadActionableUsers(tx, sql`${users.roles} @> ARRAY['role-super-admin']::text[]`)
  if (superAdmins.length === 1 && superAdmins[0].pubkey === pubkey) {
    throw new ServiceError(409, `Cannot ${action}: this is the instance's only super-admin. Make someone else a super-admin first.`)
  }
}

/**
 * Which of `pubkeys` belong to a user who can act ({@link loadActionableUsers}).
 * A pubkey with no user row — granted on a chain before it registered — cannot.
 */
export async function listActionablePubkeys(db: Executor, pubkeys: readonly string[]): Promise<string[]> {
  if (pubkeys.length === 0) return []
  return (await loadActionableUsers(db, inArray(users.pubkey, [...pubkeys]))).map(row => row.pubkey)
}

/**
 * Every user who could count toward the admin set of `hubIds`, with their
 * assignments: the members holding any role in one of the hubs who can act
 * ({@link loadActionableUsers}); whether their roles confer admin is decided by
 * {@link administersHub}.
 */
async function loadCandidateAdmins(
  db: Executor,
  hubIds: readonly string[],
): Promise<Candidate[]> {
  if (hubIds.length === 0) return []
  const inScope = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${users.hubRoles}) AS a WHERE a->>'hubId' IN (${sql.join(hubIds.map(id => sql`${id}`), sql`, `)}))`
  return (await loadActionableUsers(db, inScope)).map(row => ({ pubkey: row.pubkey, ...adminStateOf(row) }))
}

// ---------------------------------------------------------------------------
// Claimed versus effective authority (#3229)
// ---------------------------------------------------------------------------

/**
 * What a hub must always keep in hands that can use it. Each capability is a
 * set of permissions from the vocabulary, never a role name or id: roles are
 * permission bundles and nothing branches on which bundle holds them.
 *
 *  - `adminReader`: the admin minimum (`HUB_ADMIN_PERMISSIONS`) — someone who
 *    can open the hub's records (#2126);
 *  - `roleManager`: the hub chain's role management — someone who can sign a
 *    role link, without whom no role can ever be granted or revoked (#3133).
 */
export const CAPABILITIES = {
  adminReader: HUB_ADMIN_PERMISSIONS,
  roleManager: [vocabulary.roleManagement],
} as const satisfies Record<string, readonly string[]>

export type Capability = keyof typeof CAPABILITIES
const CAPABILITY_NAMES = Object.keys(CAPABILITIES) as Capability[]

// Module-private brands: no other file can name these symbols, so no other file
// can write an object literal that satisfies either interface. The only ways to
// obtain one are the minting functions below.
declare const claimedBrand: unique symbol
declare const effectiveBrand: unique symbol

/**
 * Who a hub's chain — or the cache that mirrors it (#3185) — says holds a
 * capability in `hubId`. Verifiable offline, and exactly what a client sees. It
 * says nothing about whether the server will honour them: a holder may be
 * deactivated, erased, mid-erasure or hold a revoked key, none of which the
 * chain can record. Minted only by {@link claimedFromChain} and
 * {@link claimedFromMembers}.
 */
export interface ClaimedAuthority {
  readonly [claimedBrand]: true
  readonly hubId: string
  readonly capability: Capability
  readonly holders: readonly string[]
}

/**
 * The claimed holders the server will honour: those {@link loadActionableUsers}
 * accepts. Minted only by {@link effectiveAuthority}, and the only type a guard
 * accepts.
 */
export interface EffectiveAuthority {
  readonly [effectiveBrand]: true
  readonly hubId: string
  readonly capability: Capability
  readonly holders: readonly string[]
}

function claim(hubId: string, capability: Capability, holders: Iterable<string>): ClaimedAuthority {
  return { hubId, capability, holders: [...new Set(holders)] } as unknown as ClaimedAuthority
}

/**
 * The holders of `capability` the verified chain `state` lists: every member
 * whose bundles' permissions cover it, and the founder while the chain is in
 * bootstrap (they hold every permission until the first bundle policy link).
 */
export function claimedFromChain(state: HubChainState, capability: Capability): ClaimedAuthority {
  const holders = state.members.filter(m => CAPABILITIES[capability].every(p => m.permissions.includes(p))).map(m => m.user)
  if (state.bootstrap === 1) holders.push(state.founder)
  return claim(state.hub, capability, holders)
}

/** A user as the cache lists them: their pubkey and `hub_roles`, whether or not they can act. */
export interface HubMember {
  pubkey: string
  hubRoles: readonly HubRoleAssignment[]
}

/**
 * The holders of every capability in each of `hubIds` among `members`, by the
 * roles the cache gives them resolved against `catalog`: one claim per hub and
 * capability, `hubIds`-major. The cache is proven equal to the chain (#3185),
 * so this is a claim of the same kind as {@link claimedFromChain}; `excluding`
 * leaves one user out, to ask who would remain without them.
 *
 * One pass over the members whatever the number of hubs: each member's grants
 * are resolved once per capability, not once per hub.
 */
export function claimedFromMembers(
  members: readonly HubMember[],
  catalog: RoleCatalog,
  hubIds: readonly string[],
  excluding?: string,
): ClaimedAuthority[] {
  const holders = new Map<string, string[]>()
  for (const member of members) {
    if (member.pubkey === excluding) continue
    for (const capability of CAPABILITY_NAMES) {
      for (const hubId of hubsWhereRolesGrant(member.hubRoles, catalog, CAPABILITIES[capability])) {
        const key = `${hubId}\u0000${capability}`
        holders.set(key, [...(holders.get(key) ?? []), member.pubkey])
      }
    }
  }
  return hubIds.flatMap(hubId => CAPABILITY_NAMES.map(capability => claim(hubId, capability, holders.get(`${hubId}\u0000${capability}`) ?? [])))
}

/** Every user holding any role in one of `hubIds`, able to act or not. */
export async function loadHubMembers(db: Executor, hubIds: readonly string[]): Promise<HubMember[]> {
  if (hubIds.length === 0) return []
  const rows = await db
    .select({ pubkey: users.pubkey, hubRoles: users.hubRoles })
    .from(users)
    .where(sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${users.hubRoles}) AS a WHERE a->>'hubId' IN (${sql.join(hubIds.map(id => sql`${id}`), sql`, `)}))`)
  return rows.map(row => ({ pubkey: row.pubkey, hubRoles: (row.hubRoles as HubRoleAssignment[] | null) ?? [] }))
}

/**
 * THE intersection: the holders in each of `claims` the server will honour.
 * The only function that produces an {@link EffectiveAuthority}; it reads users
 * through {@link loadActionableUsers}, the one definition of "can act", in one
 * query however many claims it is given. A holder with no user row — granted on
 * a chain before it registered — is claimed and not effective.
 */
export async function effectiveAuthorities(db: Executor, claims: readonly ClaimedAuthority[]): Promise<EffectiveAuthority[]> {
  const actionable = new Set(await listActionablePubkeys(db, [...new Set(claims.flatMap(c => c.holders))]))
  return claims.map(c => ({ hubId: c.hubId, capability: c.capability, holders: c.holders.filter(h => actionable.has(h)) }) as unknown as EffectiveAuthority)
}

export async function effectiveAuthority(db: Executor, claimed: ClaimedAuthority): Promise<EffectiveAuthority> {
  return (await effectiveAuthorities(db, [claimed]))[0]
}

/**
 * Whether going from `before` to `after` strands the hub: it ends with nobody
 * the server will honour, having had somebody. `before` is `null` when there is
 * no earlier state to excuse the loss — the capability must simply be held.
 *
 * A hub that already had nobody is not stranded by a change that leaves it with
 * nobody: refusing would wedge every unrelated edit, the repair of the hub
 * included. Stricter than that, never looser: a change that leaves anyone is
 * never refused, and one that takes away the last is always refused.
 */
export function strandsHub(before: EffectiveAuthority | null, after: EffectiveAuthority): boolean {
  return after.holders.length === 0 && (before === null || before.holders.length > 0)
}

/**
 * The pubkeys (Ed25519 auth keys) of every admin of `hubId`; none when `hubId`
 * is undefined (a record with no hub has no hub admins).
 *
 * This is the envelope guard's source of recipients, so it is the same
 * predicate the last-admin guards count with. It takes no locks: it answers
 * "who is an admin right now" for a write that has nothing to serialise against
 * — a note sealed to an admin who departs a moment later is exactly as readable
 * as it was, and the departure is what the guards police.
 */
export async function listAdminPubkeys(db: Executor, hubId: string | undefined): Promise<string[]> {
  return listHolderPubkeys(db, hubId, HUB_ADMIN_PERMISSIONS)
}

/**
 * The pubkeys (Ed25519 auth keys) of every member of `hubId` who holds, in that
 * hub, every permission in `required` by a signed declaration
 * ({@link declaredInHub}) and could act on it: the same candidate
 * filter as the admin count (active, un-erased, no erasure in flight, signing
 * key not revoked). `listAdminPubkeys` is this with the admin minimum. None
 * when `hubId` is undefined.
 */
export async function listHolderPubkeys(
  db: Executor,
  hubId: string | undefined,
  required: readonly string[],
): Promise<string[]> {
  if (hubId === undefined) return []
  const catalog = await loadRoleCatalog(db)
  const candidates = await loadCandidateAdmins(db, [hubId])
  return candidates.filter(candidate => declaredInHub(candidate, hubId, required, catalog)).map(candidate => candidate.pubkey)
}

/**
 * The hubs, out of `hubIds` (default: every hub), that have no admin.
 * The diagnostic for the invariant; empty on a healthy instance.
 */
export async function listHubsWithoutAdmin(db: Executor, hubIds?: readonly string[]): Promise<string[]> {
  const candidates = hubIds ?? (await listHubIds(db))
  if (candidates.length === 0) return []
  const catalog = await loadRoleCatalog(db)
  const members = await loadHubMembers(db, candidates)
  const effective = await effectiveAuthorities(db, claimedFromMembers(members, catalog, candidates))
  return effective.filter(e => e.capability === 'adminReader' && e.holders.length === 0).map(e => e.hubId)
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** Advisory-lock key for the role catalog; exported so tests can hold the very lock the guards contend on. */
export const ROLE_CATALOG_LOCK_KEY = 'hubadmin:roles'

/** Advisory-lock key serialising changes to one hub's admin set. */
export const hubAdminLockKey = (hubId: string): string => `hubadmin:${hubId}`

/**
 * Take the admin-set locks a guard needs BEFORE it reads the role catalog or
 * counts: the role-catalog lock in shared mode (so a role-definition edit
 * cannot commit under the guard), then the per-hub lock for each hub, in a
 * fixed order so two transactions touching overlapping hubs cannot deadlock.
 * Held to commit, so what a guard reads cannot be invalidated before its caller
 * writes. Outside a transaction it releases at once and serialises nothing —
 * callers that need the guarantee must run inside one.
 *
 * Shared mode means guards never wait on each other here; only a role edit,
 * which takes the same lock exclusively, does.
 */
export async function lockHubAdminSets(tx: Executor, hubIds: Iterable<string>): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${ROLE_CATALOG_LOCK_KEY}))`)
  for (const hubId of [...new Set(hubIds)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${hubAdminLockKey(hubId)}))`)
  }
}

/**
 * Take the role-catalog lock exclusively, for a transaction about to change a
 * role definition. It conflicts with {@link lockHubAdminSets}, so it waits for
 * every in-flight guard and no guard can count against the old definitions once
 * it is held. Needs no per-hub locks: while it is held no guard runs at all.
 */
async function lockRoleCatalog(tx: Executor): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_CATALOG_LOCK_KEY}))`)
}

/** What each capability's refusal tells the person who triggered it. */
const STRANDED_HINT: Record<Capability, { lacks: string; remedy: string }> = {
  adminReader: { lacks: 'no admin', remedy: 'Make another active member an admin of the hub first.' },
  roleManager: {
    lacks: 'no member who can manage roles',
    remedy: 'Give another active member a role that can manage the hub\'s roles first.',
  },
}

const strandedMessage = (reason: string, stranded: ReadonlyArray<{ hubId: string; capability: Capability }>): string => {
  const parts = CAPABILITY_NAMES.flatMap(capability => {
    const hubIds = stranded.filter(s => s.capability === capability).map(s => s.hubId)
    return hubIds.length > 0 ? [{ capability, hubIds }] : []
  })
  const lacks = parts.map(p => `hub ${p.hubIds.join(', ')} with ${STRANDED_HINT[p.capability].lacks}`).join(' and ')
  return `Cannot ${reason}: this would leave ${lacks}. ${parts.map(p => STRANDED_HINT[p.capability].remedy).join(' ')}`
}

/**
 * Refuse a change to `pubkey` that would leave a hub with no EFFECTIVE holder of
 * a capability it needs ({@link CAPABILITIES}): the admin reader and the role
 * manager. The one guard of every write that can take a user's authority away —
 * deactivation, deletion, erasure — so a capability added to the list is
 * protected on every path at once.
 *
 * Takes the admin-set locks first and reads the role catalog second. Which hubs
 * the user holds a capability in depends on the catalog, so the locks cover
 * every hub they hold ANY role in — a superset that needs no catalog to compute.
 *
 * `before` is the user's state as stored (read under a row lock by the caller)
 * and `after` the state the change would produce; `null` means the user ceases
 * to exist. A capability in a hub is checked only if the user holds it before
 * and not after — a change that does not touch their authority never fails
 * here, so an already-broken hub does not wedge unrelated edits. Who would
 * remain is the cached roles of everyone else, intersected with who can act
 * ({@link effectiveAuthority}).
 *
 * `reason` completes "Cannot <reason>" in the 409 message.
 */
export async function assertHubsKeepEffectiveAuthority(
  tx: Executor,
  pubkey: string,
  before: AdminState,
  after: AdminState | null,
  reason: string,
): Promise<void> {
  const scope = [...new Set(before.hubRoles.map(hr => hr.hubId))]
  await lockHubAdminSets(tx, scope)
  const catalog = await loadRoleCatalog(tx)
  const lost = CAPABILITY_NAMES.flatMap(capability => {
    const required = CAPABILITIES[capability]
    const stillHeld = new Set(after ? hubsWhereGranted(after, catalog, required).filter(h => scope.includes(h)) : [])
    return hubsWhereGranted(before, catalog, required)
      .filter(hubId => scope.includes(hubId) && !stillHeld.has(hubId))
      .map(hubId => ({ hubId, capability }))
  })
  if (lost.length === 0) return

  const lostHubs = [...new Set(lost.map(l => l.hubId))]
  const claims = claimedFromMembers(await loadHubMembers(tx, lostHubs), catalog, lostHubs, pubkey)
    .filter(c => lost.some(l => l.hubId === c.hubId && l.capability === c.capability))
  const stranded = (await effectiveAuthorities(tx, claims)).filter(r => strandsHub(null, r))
  if (stranded.length === 0) return

  throw new ServiceError(409, strandedMessage(reason, stranded))
}

/**
 * Refuse a role-definition change (`permissions` replaced, or `null` for
 * deletion) that would strip a hub of its last effective holder of a
 * capability. Roles are shared, so one edit can reach every hub that assigns
 * the role.
 *
 * Takes the role-catalog lock exclusively before reading anything, so the
 * catalog it edits and the assignments it counts are the committed state that
 * no guard can change until this transaction ends. The caller must write the
 * new definition in the same transaction.
 */
export async function assertRoleChangeKeepsAdmins(
  tx: Executor,
  roleId: string,
  permissions: readonly string[] | null,
): Promise<void> {
  await lockRoleCatalog(tx)
  const current = await loadRoleCatalog(tx)
  const next: RoleCatalog = permissions === null
    ? current.filter(r => r.id !== roleId)
    : current.map(r => (r.id === roleId ? { ...r, permissions: [...permissions] } : r))

  // ONE read of the users, counted under both catalogs. The catalog lock holds
  // role edits and user-side guards still, but not everything that changes an
  // admin set: purging a hub deletes its admins under no lock at all, and the
  // transaction is READ COMMITTED. Two reads would let such a commit land
  // between them and read as the role edit stripping that hub of its admin —
  // refusing, with a 409, the deletion of a role that confers no admin authority.
  // The claims under both catalogs are therefore intersected with ONE actionable
  // read, so a user who vanishes mid-guard vanishes from both sides alike.
  const everyHub = await listHubIds(tx)
  const members = await loadHubMembers(tx, everyHub)
  const claimsBefore = claimedFromMembers(members, current, everyHub)
  const claimsAfter = claimedFromMembers(members, next, everyHub)
  const effective = await effectiveAuthorities(tx, [...claimsBefore, ...claimsAfter])
  const effectiveBefore = effective.slice(0, claimsBefore.length)
  const effectiveAfter = effective.slice(claimsBefore.length)
  const stranded = effectiveBefore
    .map((b, i) => ({ before: b, after: effectiveAfter[i] }))
    .filter(({ before, after }) => before.holders.length > 0 && strandsHub(before, after))
    .map(({ before }) => ({ hubId: before.hubId, capability: before.capability }))
  if (stranded.length === 0) return

  throw new ServiceError(409, strandedMessage(`${permissions === null ? 'delete' : 'change'} this role`, stranded))
}

/**
 * Refuse a hub chain link that would strand the hub's role management: after
 * it, no one the server will honour could sign a role link again. Two
 * conditions, both required of the state after the link:
 *
 *  1. the chain lists a role manager at all;
 *  2. one of them is effective ({@link effectiveAuthority}). A chain-listed
 *     manager who was deactivated or erased, or whose key is revoked, signs
 *     nothing, and the chain cannot say so.
 *
 * The second refuses only a link that takes the last effective manager away
 * ({@link strandsHub}): a hub whose every listed manager stopped being able to
 * act OUTSIDE the chain already has none, so a link that leaves it with none
 * takes nothing away — refusing it would wedge every further append, the
 * recovery that could repair the hub included. A genesis has no "before", so
 * its founder must be able to act.
 *
 * Runs under the hub's admin lock (taken by the append). Deactivating, deleting
 * or erasing a user takes the same lock for every hub their cached `hub_roles`
 * names ({@link assertHubsKeepEffectiveAuthority}), so a registered manager
 * cannot stop being able to act between this read and the link's commit.
 */
export async function assertChainKeepsRoleManagers(tx: Executor, before: HubChainState | null, after: HubChainState): Promise<void> {
  const refuse = (message: string) => new ServiceError(409, message, 'chain_last_admin')
  const claimedAfter = claimedFromChain(after, 'roleManager')
  if (claimedAfter.holders.length === 0) throw refuse('After this link no member of the hub could manage roles')
  const effectiveAfter = await effectiveAuthority(tx, claimedAfter)
  if (effectiveAfter.holders.length > 0) return
  const effectiveBefore = before === null ? null : await effectiveAuthority(tx, claimedFromChain(before, 'roleManager'))
  if (strandsHub(effectiveBefore, effectiveAfter)) {
    throw refuse('After this link no member of the hub who can act could manage roles: every remaining role manager is deactivated, erased, mid-erasure or holds a revoked key')
  }
}

/**
 * Who can open `hubId`'s records right now, as the cache has it: claimed from
 * the cached roles, intersected with who can act. Read before and after an
 * append's cache write so {@link assertAppendKeepsAdminReaders} can compare.
 */
export async function effectiveAdminReaders(tx: Executor, hubId: string): Promise<EffectiveAuthority> {
  const catalog = await loadRoleCatalog(tx)
  const claims = claimedFromMembers(await loadHubMembers(tx, [hubId]), catalog, [hubId])
  const [adminReaders] = claims.filter(c => c.capability === 'adminReader')
  return effectiveAuthority(tx, adminReaders)
}

/**
 * Refuse a chain append whose cache write left the hub with no effective admin
 * reader, having had one. Admin authority is the cache's notion (the role
 * catalog resolves a cached role id), which a chain link changes only through
 * the cache write, so this runs after it, in the same transaction: the refusal
 * rolls the link back with it.
 */
export function assertAppendKeepsAdminReaders(before: EffectiveAuthority, after: EffectiveAuthority): void {
  if (strandsHub(before, after)) {
    throw new ServiceError(409, `After this link hub ${after.hubId} would have no admin who can open its records`, 'chain_last_admin')
  }
}
