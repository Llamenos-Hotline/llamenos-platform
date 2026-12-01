/**
 * Every hub must always have at least one admin (#2126) — real PostgreSQL,
 * Bun-native driver.
 *
 * MUST run under `bun test`, NOT vitest (`users.hub_roles` is a `bun-jsonb`
 * column; see hub-member-removal-envelope-revocation.test.ts for why that matters):
 *   bun test apps/worker/__tests__/integration-bun/hub-last-admin.test.ts
 *
 * Requires postgres at DATABASE_URL with migrations applied
 * (`bun scripts/worktree-db.ts use-isolated`).
 *
 * Each `it` tries to take a hub to zero admins by ONE route and asserts the
 * route refuses AND that the admin is still an admin afterwards — a refusal
 * that still wrote the row would pass an assertion on the status alone. The
 * paired "another admin remains" cases prove the guard is not just a blanket
 * refusal of admin removal.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { eq, inArray, sql } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase, outsideTransaction } from '../../db'
import { hubs, users, roles, notes, erasureRequests, envelopeRevocationJobs } from '../../db/schema'
import { IdentityService } from '../../services/identity'
import { seedHubRolesCache } from '../helpers/hub-roles-cache'
import { ServiceError } from '../../services/service-error'
import { createSettingsDomain } from '../../services/settings-domain'
import { ErasureService } from '../../services/erasure'
import { AuditService } from '../../services/audit'
import { RecordsService } from '../../services/records'
import { CallRecordingsService } from '../../services/call-recordings'
import {
  ROLE_CATALOG_LOCK_KEY,
  hubAdminLockKey,
  assertRoleChangeKeepsAdmins,
  listHubsWithoutAdmin,
  lockHubAdminSets,
} from '../../lib/hub-admin'
import { requireDatabaseUrl } from '../helpers/database-url'

const DATABASE_URL = requireDatabaseUrl()

const db = createDatabase(DATABASE_URL)
const identity = new IdentityService(db)
const settings = createSettingsDomain(db)
const erasure = new ErasureService(db)
const audit = new AuditService(db)

const suite = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const createdHubs: string[] = []
const createdUsers: string[] = []
const createdRoles: string[] = []

let counter = 0
const nextId = (label: string) => `${label}-${suite}-${counter++}`

async function makeUser(label: string, extra: Partial<typeof users.$inferInsert> = {}): Promise<string> {
  const pubkey = nextId(`pk-${label}`)
  await db.insert(users).values({ pubkey, displayName: label, ...extra })
  createdUsers.push(pubkey)
  return pubkey
}

/** A hub made the supported way: createHub with its founding admin. */
async function makeHub(label: string, founder: string, roleIds = ['role-hub-admin']): Promise<string> {
  const id = nextId(`hub-${label}`)
  await settings.hubs.createHubWithoutChain(
    {
      id, name: label, slug: id, status: 'active', timezone: 'UTC', createdBy: founder,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    },
    { pubkey: founder, roleIds },
  )
  createdHubs.push(id)
  return id
}

async function hubRolesOf(pubkey: string): Promise<Array<{ hubId: string; roleIds: string[] }>> {
  const [row] = await db.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, pubkey))
  return (row?.hubRoles as Array<{ hubId: string; roleIds: string[] }>) ?? []
}

async function stillAdmin(pubkey: string, hubId: string): Promise<boolean> {
  const assignment = (await hubRolesOf(pubkey)).find(hr => hr.hubId === hubId)
  return assignment?.roleIds.includes('role-hub-admin') ?? false
}

/** Assert `fn` rejects with a 409 ServiceError and return its message. */
async function expectRefused(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn()
  } catch (err) {
    expect(err).toBeInstanceOf(ServiceError)
    expect((err as ServiceError).status).toBe(409)
    return (err as ServiceError).message
  }
  throw new Error('expected the last-admin guard to refuse, but the call succeeded')
}

afterAll(async () => {
  await db.delete(erasureRequests).where(inArray(erasureRequests.userId, createdUsers))
  await db.delete(envelopeRevocationJobs).where(inArray(envelopeRevocationJobs.userId, createdUsers))
  if (createdRoles.length > 0) await db.delete(roles).where(inArray(roles.id, createdRoles))
  if (createdHubs.length > 0) await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  await db.delete(users).where(inArray(users.pubkey, createdUsers))
})

describe('hub creation always yields an admin', () => {
  it('makes the founder an admin in the same transaction as the hub', async () => {
    const founder = await makeUser('founder')
    const hubId = await makeHub('created', founder)
    expect(await stillAdmin(founder, hubId)).toBe(true)
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
  })

  it('leaves no hub behind when the founder cannot be made an admin', async () => {
    const id = nextId('hub-orphan')
    const hub = {
      id, name: 'orphan', slug: id, status: 'active' as const, timezone: 'UTC', createdBy: 'ghost',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
    await expect(settings.hubs.createHubWithoutChain(hub, { pubkey: nextId('pk-ghost'), roleIds: ['role-hub-admin'] }))
      .rejects.toMatchObject({ status: 404 })
    expect(await db.select({ id: hubs.id }).from(hubs).where(eq(hubs.id, id))).toEqual([])
  })

  it('refuses a founder role that confers no admin authority', async () => {
    const founder = await makeUser('founder-volunteer')
    const id = nextId('hub-volunteer-founder')
    await expect(
      settings.hubs.createHubWithoutChain(
        {
          id, name: 'x', slug: id, status: 'active', timezone: 'UTC', createdBy: founder,
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        },
        { pubkey: founder, roleIds: ['role-volunteer'] },
      ),
    ).rejects.toMatchObject({ status: 400 })
    expect(await db.select({ id: hubs.id }).from(hubs).where(eq(hubs.id, id))).toEqual([])
  })
})

// Demoting or removing a member is a signed role_revoke on the hub chain
// (#3133); the chain's own guard (`chain_last_admin`) is tested in
// hub-chain-append.test.ts. What remains here are the account-level routes.
describe('the last admin cannot be removed or demoted', () => {
  it('updateUser refuses to deactivate the only admin', async () => {
    const admin = await makeUser('sole-deactivate')
    const hubId = await makeHub('deactivate', admin)
    await expectRefused(() => identity.updateUser(admin, { active: false }, true))
    const [row] = await db.select({ active: users.active }).from(users).where(eq(users.pubkey, admin))
    expect(row?.active).toBe(true)
    expect(await stillAdmin(admin, hubId)).toBe(true)
  })

  it('deleteUser refuses to delete the only admin', async () => {
    const admin = await makeUser('sole-delete')
    await makeHub('delete', admin)
    await expectRefused(() => identity.deleteUser(admin))
    expect(await db.select({ pubkey: users.pubkey }).from(users).where(eq(users.pubkey, admin))).toHaveLength(1)
  })

  it('an admin who is last in ONE of their hubs cannot be removed from it, even though another hub has admins', async () => {
    const shared = await makeUser('multi')
    const other = await makeUser('multi-other')
    const hubWithPeer = await makeHub('multi-peer', shared)
    await seedHubRolesCache(db, { pubkey: other, hubId: hubWithPeer, roleIds: ['role-hub-admin'] })
    const hubAlone = await makeHub('multi-alone', shared)
    await expectRefused(() => identity.updateUser(shared, { active: false }, true))
    await expectRefused(() => identity.deleteUser(shared))
    expect(await stillAdmin(shared, hubAlone)).toBe(true)
  })

  it('counts only ACTIVE admins: a deactivated peer does not satisfy the invariant', async () => {
    const admin = await makeUser('active-only')
    const hubId = await makeHub('active-only', admin)
    const peer = await makeUser('inactive-peer', { active: false, hubRoles: [{ hubId, roleIds: ['role-hub-admin'] }] })
    await expectRefused(() => identity.deleteUser(admin))
    expect(await stillAdmin(admin, hubId)).toBe(true)
    expect(await stillAdmin(peer, hubId)).toBe(true)
  })

  it('counts a custom role that grants admin authority, and not one that does not', async () => {
    const roleId = nextId('role-custom-admin')
    await db.insert(roles).values({
      id: roleId, slug: roleId, permissions: ['settings:manage', 'notes:read-all'], isDefault: false, isSystem: false, description: '',
    })
    createdRoles.push(roleId)
    const admin = await makeUser('custom-admin')
    const hubId = await makeHub('custom', admin, [roleId])
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
    await expectRefused(() => identity.updateUser(admin, { active: false }, true))
  })
})

describe('a normal admin removal still works when another admin remains', () => {
  it('updateUser deactivates and deleteUser deletes an admin while another remains', async () => {
    const founder = await makeUser('ok-founder')
    const hubId = await makeHub('ok', founder)

    const deactivated = await makeUser('ok-deactivated')
    await seedHubRolesCache(db, { pubkey: deactivated, hubId, roleIds: ['role-hub-admin'] })
    await identity.updateUser(deactivated, { active: false }, true)

    const deleted = await makeUser('ok-deleted')
    await seedHubRolesCache(db, { pubkey: deleted, hubId, roleIds: ['role-hub-admin'] })
    await identity.deleteUser(deleted)

    expect(await stillAdmin(founder, hubId)).toBe(true)
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
  })
})

describe('GDPR erasure of the only admin', () => {
  it('refuses a self-erasure request until a handover, and says why', async () => {
    const admin = await makeUser('erase-request')
    const hubId = await makeHub('erase-request', admin)
    const message = await expectRefused(() => erasure.createSelfRequest(admin, hubId, 'please erase me'))
    expect(message).toContain(hubId)
    // Erasure is a legal obligation: the refusal must say how to get to it.
    expect(message).toContain('Make another active member an admin')
    expect(message).toContain('request it again')
    expect(await erasure.getMyRequest(admin)).toBeNull()
  })

  it('refuses immediate (admin-executed) erasure of the only admin and erases nothing', async () => {
    const admin = await makeUser('erase-exec')
    const hubId = await makeHub('erase-exec', admin)
    await expectRefused(() => erasure.executeErasure(admin, 'system', 'erase', audit))
    const [row] = await db.select({ status: users.status, active: users.active }).from(users).where(eq(users.pubkey, admin))
    expect(row).toEqual({ status: 'active', active: true })
    expect(await stillAdmin(admin, hubId)).toBe(true)
  })

  it('once a successor is admin, erasure proceeds and the hub keeps an admin', async () => {
    const admin = await makeUser('erase-ok')
    const hubId = await makeHub('erase-ok', admin)
    const successor = await makeUser('erase-successor')
    await seedHubRolesCache(db, { pubkey: successor, hubId, roleIds: ['role-hub-admin'] })
    const request = await erasure.createSelfRequest(admin, hubId, 'handover done')
    expect(request.status).toBe('pending')
    await erasure.markExecuting(request.id)
    await erasure.executeErasure(admin, 'system', 'handover done', audit)
    const [row] = await db.select({ status: users.status }).from(users).where(eq(users.pubkey, admin))
    expect(row?.status).toBe('erased')
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
  })

  it('an admin with a pending erasure no longer counts, so the last remaining admin cannot be removed', async () => {
    const leaving = await makeUser('pending-leaving')
    const hubId = await makeHub('pending', leaving)
    const staying = await makeUser('pending-staying')
    await seedHubRolesCache(db, { pubkey: staying, hubId, roleIds: ['role-hub-admin'] })
    await erasure.createSelfRequest(leaving, hubId, 'leaving')
    // `staying` is now the only admin who will still exist after the erasure runs.
    await expectRefused(() => identity.updateUser(staying, { active: false }, true))
    expect(await stillAdmin(staying, hubId)).toBe(true)
  })
})

describe('changing a role definition cannot strip a hub of its last admin', () => {
  it('updateRole refuses to drop admin authority from the role the only admin holds', async () => {
    const roleId = nextId('role-edit')
    await db.insert(roles).values({
      id: roleId, slug: roleId, permissions: ['settings:manage', 'notes:read-all'], isDefault: false, isSystem: false, description: '',
    })
    createdRoles.push(roleId)
    const admin = await makeUser('role-edit-admin')
    const hubId = await makeHub('role-edit', admin, [roleId])
    await expectRefused(() => settings.roles.updateRole(roleId, { permissions: ['notes:read-own'] }))
    const [row] = await db.select({ permissions: roles.permissions }).from(roles).where(eq(roles.id, roleId))
    expect(row?.permissions).toContain('settings:manage')
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
  })

  it('deleteRole refuses to delete the role the only admin holds', async () => {
    const roleId = nextId('role-del')
    await db.insert(roles).values({
      id: roleId, slug: roleId, permissions: ['settings:manage', 'notes:read-all'], isDefault: false, isSystem: false, description: '',
    })
    createdRoles.push(roleId)
    const admin = await makeUser('role-del-admin')
    await makeHub('role-del', admin, [roleId])
    await expectRefused(() => settings.roles.deleteRole(roleId))
    expect(await db.select({ id: roles.id }).from(roles).where(eq(roles.id, roleId))).toHaveLength(1)
  })

  it('a role edit is allowed when the hub has another admin through a different role', async () => {
    const roleId = nextId('role-edit-ok')
    await db.insert(roles).values({
      id: roleId, slug: roleId, permissions: ['settings:manage', 'notes:read-all'], isDefault: false, isSystem: false, description: '',
    })
    createdRoles.push(roleId)
    const founder = await makeUser('role-ok-founder')
    const hubId = await makeHub('role-ok', founder)
    const viaCustom = await makeUser('role-ok-custom')
    await seedHubRolesCache(db, { pubkey: viaCustom, hubId, roleIds: [roleId] })
    await settings.roles.updateRole(roleId, { permissions: ['notes:read-own'] })
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
  })
})

// A hub keeps TWO capabilities in hands that can use them (#3229, #3230): an
// admin who can open its records, and a role manager who can sign a role link.
// The catalog may split them — one role grants `settings:manage` +
// `notes:read-all`, another `hubs:manage-members` — and then the admin guard
// alone lets a deactivation, a deletion or an erasure strand the hub's role
// management while an admin remains. These hubs are built that way on purpose.
describe('the last role manager cannot be removed either (#3230)', () => {
  const MANAGE_ROLES = 'hubs:manage-members'

  /** A hub with one admin reader who cannot manage roles, and one role manager who is not an admin. */
  async function splitHub(label: string) {
    const adminRole = nextId('role-split-admin')
    const managerRole = nextId('role-split-manager')
    await db.insert(roles).values([
      { id: adminRole, slug: adminRole, permissions: ['settings:manage', 'notes:read-all'], isDefault: false, isSystem: false, description: '' },
      { id: managerRole, slug: managerRole, permissions: [MANAGE_ROLES], isDefault: false, isSystem: false, description: '' },
    ])
    createdRoles.push(adminRole, managerRole)
    const admin = await makeUser(`${label}-admin`)
    const hubId = await makeHub(label, admin, [adminRole])
    const manager = await makeUser(`${label}-manager`)
    await seedHubRolesCache(db, { pubkey: manager, hubId, roleIds: [managerRole] })
    return { admin, manager, hubId, adminRole, managerRole }
  }

  /** The refusal names the hub and says what to do, in the vocabulary of roles. */
  const expectNamesTheHub = (message: string, hubId: string) => {
    expect(message).toContain(hubId)
    expect(message).toContain('manage roles')
  }

  it('updateUser refuses to deactivate the only role manager, though an admin remains', async () => {
    const { manager, hubId } = await splitHub('mgr-deactivate')
    expectNamesTheHub(await expectRefused(() => identity.updateUser(manager, { active: false }, true)), hubId)
    const [row] = await db.select({ active: users.active }).from(users).where(eq(users.pubkey, manager))
    expect(row?.active).toBe(true)
  })

  it('deleteUser refuses to delete the only role manager', async () => {
    const { manager, hubId } = await splitHub('mgr-delete')
    expectNamesTheHub(await expectRefused(() => identity.deleteUser(manager)), hubId)
    expect(await db.select({ pubkey: users.pubkey }).from(users).where(eq(users.pubkey, manager))).toHaveLength(1)
  })

  it('refuses a self-erasure request of the only role manager, and keeps erasure deferred rather than denied', async () => {
    const { manager, hubId } = await splitHub('mgr-erase')
    const message = await expectRefused(() => erasure.createSelfRequest(manager, hubId, 'please erase me'))
    expectNamesTheHub(message, hubId)
    expect(message).toContain('request it again')
    expect(await erasure.getMyRequest(manager)).toBeNull()
  })

  it('refuses immediate erasure of the only role manager and erases nothing', async () => {
    const { manager } = await splitHub('mgr-erase-exec')
    await expectRefused(() => erasure.executeErasure(manager, 'system', 'erase', audit))
    const [row] = await db.select({ status: users.status, active: users.active }).from(users).where(eq(users.pubkey, manager))
    expect(row).toEqual({ status: 'active', active: true })
  })

  it('counts only role managers who can act: a deactivated peer is no successor', async () => {
    const { manager, hubId, managerRole } = await splitHub('mgr-inactive-peer')
    await makeUser('mgr-inactive-peer', { active: false, hubRoles: [{ hubId, roleIds: [managerRole] }] })
    expectNamesTheHub(await expectRefused(() => identity.deleteUser(manager)), hubId)
  })

  it('a role manager can leave once another who can act remains', async () => {
    const { manager, hubId, managerRole } = await splitHub('mgr-ok')
    const successor = await makeUser('mgr-ok-successor')
    await seedHubRolesCache(db, { pubkey: successor, hubId, roleIds: [managerRole] })
    await identity.updateUser(manager, { active: false }, true)
    const [row] = await db.select({ active: users.active }).from(users).where(eq(users.pubkey, manager))
    expect(row?.active).toBe(false)
  })

  it('a hub that already lost its role managers outside the chain does not wedge an unrelated edit', async () => {
    const { admin, manager, hubId } = await splitHub('mgr-already-broken')
    await db.update(users).set({ active: false }).where(eq(users.pubkey, manager))
    // `admin` was never a role manager, so deactivating a bystander must not be refused for a loss they did not cause.
    const bystander = await makeUser('mgr-bystander')
    await identity.updateUser(bystander, { active: false }, true)
    expect(await stillAdminOf(admin, hubId)).toBe(true)
  })

  it('updateRole refuses to take role management from the only role the manager holds, and deleteRole to delete it', async () => {
    const { hubId, managerRole } = await splitHub('mgr-role-edit')
    expectNamesTheHub(await expectRefused(() => settings.roles.updateRole(managerRole, { permissions: ['notes:read-own'] })), hubId)
    expectNamesTheHub(await expectRefused(() => settings.roles.deleteRole(managerRole)), hubId)
    const [row] = await db.select({ permissions: roles.permissions }).from(roles).where(eq(roles.id, managerRole))
    expect(row?.permissions).toContain(MANAGE_ROLES)
  })

  async function stillAdminOf(pubkey: string, hubId: string): Promise<boolean> {
    return (await hubRolesOf(pubkey)).some(hr => hr.hubId === hubId)
  }
})

/**
 * The lock protocol itself (#2131). The guards count admins from two inputs —
 * user assignments and role definitions — so a change to EITHER, made while a
 * guard is between "decide" and "write", can commit through it and leave a hub
 * with no admin. These tests build exactly that interleaving: one side is held
 * mid-flight in a real, uncommitted transaction while the other runs, and the
 * outcome is read from the committed state.
 */
describe('concurrent role edits and admin removals cannot strand a hub', () => {
  const ADMIN_PERMISSIONS = ['settings:manage', 'notes:read-all']

  async function adminRole(label: string): Promise<string> {
    const id = nextId(`role-${label}`)
    await db.insert(roles).values({
      id, slug: id, permissions: ADMIN_PERMISSIONS, isDefault: false, isSystem: false, description: '',
    })
    createdRoles.push(id)
    return id
  }

  /**
   * A hub with two admins that are admins through DIFFERENT custom roles: X via
   * `roleX`, Y via `roleY`. Either alone is removable; both together are not.
   */
  async function twoAdminHub(label: string) {
    const roleX = await adminRole(`${label}-x`)
    const roleY = await adminRole(`${label}-y`)
    const x = await makeUser(`${label}-x`)
    const y = await makeUser(`${label}-y`)
    const hubId = await makeHub(label, x, [roleX])
    await seedHubRolesCache(db, { pubkey: y, hubId, roleIds: [roleY] })
    return { roleX, y, hubId }
  }

  /** True once some backend is waiting on one of the given advisory-lock keys. */
  async function someoneWaitsOn(keys: string[]): Promise<boolean> {
    for (const key of keys) {
      const rows = await db.execute(sql`
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND objid::text::bigint = (hashtext(${key})::bigint & 4294967295)
        LIMIT 1`)
      if (rows.length > 0) return true
    }
    return false
  }

  async function waitUntilBlocked(keys: string[]): Promise<void> {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await someoneWaitsOn(keys)) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(`nothing ever waited on ${keys.join(' / ')}: the guard ran past an in-flight change it needed to be serialised with`)
  }

  /** Run `held` inside a transaction and keep it open until `release()` is called. */
  function holdTransaction(held: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>) {
    let release!: () => void
    let ready!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { ready = resolve })
    const done = db.transaction(async tx => {
      await held(tx)
      ready()
      await gate
    })
    return { entered, release, done }
  }

  it('a deactivation waits for an in-flight role edit and then sees its effect', async () => {
    const { roleX, y, hubId } = await twoAdminHub('race-a')
    // The role edit that strips X's authority is mid-flight: it holds the
    // catalog lock and has written, but not committed.
    const edit = holdTransaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_CATALOG_LOCK_KEY}))`)
      await tx.update(roles).set({ permissions: ['notes:read-own'] }).where(eq(roles.id, roleX))
    })
    await edit.entered

    // Y's deactivation must read the catalog only once it holds its locks.
    // Reading it first would still show X as an admin, count X, and pass.
    const outcome = identity
      .updateUser(y, { active: false }, true)
      .then(() => 'committed' as const, (err: unknown) => err)
    try {
      await waitUntilBlocked([ROLE_CATALOG_LOCK_KEY])
    } finally {
      edit.release()
      await edit.done
    }

    const result = await outcome
    expect(result).toBeInstanceOf(ServiceError)
    expect((result as ServiceError).status).toBe(409)
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
    const [row] = await db.select({ active: users.active }).from(users).where(eq(users.pubkey, y))
    expect(row?.active).toBe(true)
  })

  it('a role edit waits for an in-flight demotion and then counts it', async () => {
    const { roleX, y, hubId } = await twoAdminHub('race-b')
    // Y's demotion has passed its guard (it holds the locks) and written, but
    // not committed. X is then the hub's only admin.
    const demotion = holdTransaction(async tx => {
      await lockHubAdminSets(tx, [hubId])
      await tx
        .update(users)
        .set({ hubRoles: [{ hubId, roleIds: ['role-volunteer'] }] })
        .where(eq(users.pubkey, y))
    })
    await demotion.entered

    const outcome = settings.roles
      .updateRole(roleX, { permissions: ['notes:read-own'] })
      .then(() => 'committed' as const, (err: unknown) => err)
    try {
      await waitUntilBlocked([ROLE_CATALOG_LOCK_KEY, hubAdminLockKey(hubId)])
    } finally {
      demotion.release()
      await demotion.done
    }

    const result = await outcome
    expect(result).toBeInstanceOf(ServiceError)
    expect((result as ServiceError).status).toBe(409)
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
    const [row] = await db.select({ permissions: roles.permissions }).from(roles).where(eq(roles.id, roleX))
    expect(row?.permissions).toEqual(ADMIN_PERMISSIONS)
  })

  it('raced head-on, in both directions, the hub never reaches zero admins and nothing deadlocks', async () => {
    for (let i = 0; i < 12; i++) {
      const { roleX, y, hubId } = await twoAdminHub(`race-c${i}`)
      // Alternate which role edit (update / delete) meets which removal
      // (deactivate / delete), and which side starts first.
      const strip = i % 2 === 0
        ? () => settings.roles.updateRole(roleX, { permissions: ['notes:read-own'] })
        : () => settings.roles.deleteRole(roleX)
      // (A demotion or removal is a signed chain link since #3133; it takes the
      // hub's admin lock in HubChainService.appendInTx — hub-chain-append.test.ts.)
      const removeY = [
        () => identity.updateUser(y, { active: false }, true),
        () => identity.deleteUser(y),
      ][i % 2]
      const ops = i % 4 < 2 ? [strip, removeY] : [removeY, strip]
      const settled = await Promise.allSettled(ops.map(op => op()))

      for (const r of settled) {
        if (r.status === 'rejected') {
          expect(r.reason).toBeInstanceOf(ServiceError)
          expect((r.reason as ServiceError).status).toBe(409)
        }
      }
      // Exactly one of the two may win; both would strand the hub.
      expect(settled.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
    }
  })
})

describe('a role-definition guard decides from one view of the users', () => {
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

  /**
   * `tx` with a hook that runs once, right after the first query that reads
   * `users` has returned. It stands in for another connection committing between
   * two of the guard's reads: READ COMMITTED lets that commit show up in the
   * guard's NEXT read. Whatever the guard does with the first result it must not
   * depend on a second read agreeing with it.
   *
   * The hook is that other request, so it runs `outsideTransaction`: the pool
   * guard refuses root-pool work from inside an open transaction (#1208), and
   * a concurrent request never runs inside this one's.
   */
  function afterFirstUsersRead(tx: Tx, hook: () => Promise<void>): { tx: Tx; fired: () => boolean } {
    let usersReads = 0
    let fired = false
    const wrap = (target: object, isUsersRead: boolean): object =>
      new Proxy(target, {
        get(obj, prop) {
          const value = Reflect.get(obj, prop, obj)
          if (prop === 'then' && isUsersRead && typeof value === 'function') {
            return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              value.call(obj, async (rows: unknown) => {
                if (++usersReads === 1) {
                  fired = true
                  await outsideTransaction(hook)
                }
                return rows
              }).then(resolve, reject)
          }
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => {
            const result = value.apply(obj, args)
            return result && typeof result === 'object' ? wrap(result, isUsersRead || args[0] === users) : result
          }
        },
      })
    const proxied = new Proxy(tx, {
      get(obj, prop) {
        const value = Reflect.get(obj, prop, obj)
        if (prop !== 'select' || typeof value !== 'function') return typeof value === 'function' ? value.bind(obj) : value
        return (...args: unknown[]) => wrap(value.apply(obj, args), false)
      },
    })
    return { tx: proxied as Tx, fired: () => fired }
  }

  it('deleting a role that confers no admin authority is not refused because an unrelated hub was purged mid-guard', async () => {
    // Hub H has exactly one admin. The role being deleted has nothing to do with
    // that admin, so no deletion of it can strand H. A purge of H (a scenario's
    // teardown) takes no role-catalog lock, so it can land between the guard's
    // "before" and "after" counts; a guard that counts the two from separate
    // reads then sees H lose its admin and blames the role.
    const adminRoleId = nextId('role-purged-admin')
    await db.insert(roles).values({
      id: adminRoleId, slug: adminRoleId, permissions: ['settings:manage', 'notes:read-all'],
      isDefault: false, isSystem: false, description: '',
    })
    createdRoles.push(adminRoleId)
    const bystanderRoleId = nextId('role-bystander')
    await db.insert(roles).values({
      id: bystanderRoleId, slug: bystanderRoleId, permissions: ['notes:read-own', 'audit:read'],
      isDefault: false, isSystem: false, description: '',
    })
    createdRoles.push(bystanderRoleId)
    const founder = await makeUser('purged-founder')
    const hubId = await makeHub('purged', founder, [adminRoleId])

    const spy = { fired: () => false }
    await db.transaction(async tx => {
      const hooked = afterFirstUsersRead(tx, async () => { await settings.hubs.purgeHub(hubId, new CallRecordingsService(db, undefined, undefined)) })
      spy.fired = hooked.fired
      await assertRoleChangeKeepsAdmins(hooked.tx, bystanderRoleId, null)
    })

    expect(spy.fired()).toBe(true)
    expect((await db.select({ id: hubs.id }).from(hubs).where(eq(hubs.id, hubId)))).toEqual([])
  })
})

describe('migration 0059 repairs hubs that already have no admin', () => {
  const migration = readFileSync(
    join(import.meta.dir, '../../../../drizzle/migrations/0059_hub_admin_invariant.sql'),
    'utf8',
  )

  /** A hub in the legacy state: inserted directly, with no admin assignment. */
  async function legacyHub(label: string, createdBy: string): Promise<string> {
    const id = nextId(`hub-legacy-${label}`)
    await db.insert(hubs).values({ id, name: label, slug: id, createdBy })
    createdHubs.push(id)
    return id
  }

  it('restores an active creator as admin, merging into an assignment they already hold', async () => {
    const creator = await makeUser('legacy-creator')
    const hubNoAssignment = await legacyHub('bare', creator)
    const volunteerCreator = await makeUser('legacy-volunteer-creator')
    const hubVolunteer = await legacyHub('volunteer', volunteerCreator)
    await db.update(users).set({ hubRoles: [{ hubId: hubVolunteer, roleIds: ['role-volunteer'] }] }).where(eq(users.pubkey, volunteerCreator))
    expect(await listHubsWithoutAdmin(db, [hubNoAssignment, hubVolunteer])).toEqual([hubNoAssignment, hubVolunteer])

    await db.execute(sql.raw(migration))

    expect(await listHubsWithoutAdmin(db, [hubNoAssignment, hubVolunteer])).toEqual([])
    expect((await hubRolesOf(volunteerCreator)).find(hr => hr.hubId === hubVolunteer)?.roleIds).toEqual(['role-volunteer', 'role-hub-admin'])
  })

  it('leaves a hub whose creator cannot be restored untouched, rather than promoting someone else', async () => {
    const erased = await makeUser('legacy-erased', { status: 'erased', active: false })
    const orphan = await legacyHub('erased-creator', erased)
    const bystander = await makeUser('legacy-bystander')
    await db.update(users).set({ hubRoles: [{ hubId: orphan, roleIds: ['role-volunteer'] }] }).where(eq(users.pubkey, bystander))

    await db.execute(sql.raw(migration))

    expect(await listHubsWithoutAdmin(db, [orphan])).toEqual([orphan])
    expect(await hubRolesOf(bystander)).toEqual([{ hubId: orphan, roleIds: ['role-volunteer'] }])
  })

  it('counts an admin whose authority is split across several roles, as the application does', async () => {
    const settingsRole = nextId('role-legacy-settings')
    const notesRole = nextId('role-legacy-notes')
    for (const [id, permissions] of [[settingsRole, ['settings:manage']], [notesRole, ['notes:read-all']]] as const) {
      await db.insert(roles).values({ id, slug: id, permissions: [...permissions], isDefault: false, isSystem: false, description: '' })
      createdRoles.push(id)
    }
    const creator = await makeUser('legacy-creator-bystander')
    const split = await makeUser('legacy-split-admin')
    const hubOneAssignment = await legacyHub('union-one-assignment', creator)
    const hubTwoAssignments = await legacyHub('union-two-assignments', creator)
    await db.update(users).set({
      hubRoles: [
        { hubId: hubOneAssignment, roleIds: [settingsRole, notesRole] },
        { hubId: hubTwoAssignments, roleIds: [settingsRole] },
        { hubId: hubTwoAssignments, roleIds: [notesRole] },
      ],
    }).where(eq(users.pubkey, split))
    // The application already considers both hubs healthy; the migration must agree.
    expect(await listHubsWithoutAdmin(db, [hubOneAssignment, hubTwoAssignments])).toEqual([])

    await db.execute(sql.raw(migration))

    expect(await hubRolesOf(creator)).toEqual([])
    expect(await hubRolesOf(split)).toEqual([
      { hubId: hubOneAssignment, roleIds: [settingsRole, notesRole] },
      { hubId: hubTwoAssignments, roleIds: [settingsRole] },
      { hubId: hubTwoAssignments, roleIds: [notesRole] },
    ])
  })

  it('still repairs a hub whose members hold only one half of the admin authority', async () => {
    const settingsRole = nextId('role-legacy-half')
    await db.insert(roles).values({ id: settingsRole, slug: settingsRole, permissions: ['settings:manage'], isDefault: false, isSystem: false, description: '' })
    createdRoles.push(settingsRole)
    const creator = await makeUser('legacy-half-creator')
    const hubId = await legacyHub('half', creator)
    await db.update(users).set({ hubRoles: [{ hubId, roleIds: [settingsRole] }] }).where(eq(users.pubkey, creator))
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([hubId])

    await db.execute(sql.raw(migration))

    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
    expect((await hubRolesOf(creator)).find(hr => hr.hubId === hubId)?.roleIds).toEqual([settingsRole, 'role-hub-admin'])
  })

  it('does not touch a hub that already has an admin', async () => {
    const founder = await makeUser('legacy-fine')
    await makeHub('legacy-fine', founder)
    const before = await hubRolesOf(founder)
    await db.execute(sql.raw(migration))
    expect(await hubRolesOf(founder)).toEqual(before)
  })
})

describe('the note boundary (#2125) is now defence in depth', () => {
  it('a hub that went through the supported lifecycle always has an admin to wrap a note for', async () => {
    const admin = await makeUser('note-admin')
    const hubId = await makeHub('note', admin)
    const records = new RecordsService(db, audit)
    const author = await makeUser('note-author')
    await seedHubRolesCache(db, { pubkey: author, hubId, roleIds: ['role-volunteer'] })
    // Whatever the author does to themselves, the admin who can read the note stays.
    await identity.updateUser(author, { active: false }, true)
    expect(await listHubsWithoutAdmin(db, [hubId])).toEqual([])
    const note = await records.createNote({
      hubId, authorPubkey: author, encryptedContent: 'ct', authorEnvelope: {},
      adminEnvelopes: [{ pubkey: admin, enc: 'e', ct: 'c' }],
    })
    expect(note.adminEnvelopes).toHaveLength(1)
    await db.delete(notes).where(eq(notes.id, note.id))
  })
})
