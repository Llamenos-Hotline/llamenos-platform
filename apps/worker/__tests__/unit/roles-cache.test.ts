/**
 * The roles catalogue cache (`RolesService.getRoles`, 30s TTL) must never keep
 * a read that a role write overlapped.
 *
 * A read that started before a hub role was created, and finished after the
 * create invalidated the cache, used to write its older list back into the
 * cache. The new role was then missing from the catalogue for the whole TTL,
 * and `GET /hubs/:id/bundles` did not offer it. Backend BDD hit this under
 * load: "bundle role-… is not grantable in hub …" right after the role was
 * created (#3247's dispatched run). On this branch the read makes one sealed
 * value query per hub, which widens that window.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '@worker/db'
import type { GroupKeysService } from '@worker/services/group-keys'
import { RolesService, invalidateRolesCache } from '@worker/services/roles'

const at = new Date('2026-01-01T00:00:00.000Z')
const role = (id: string) => ({
  id, name: null, hubId: null, slug: id, permissions: ['notes:read-own'], isDefault: false, isSystem: false,
  description: '', sealedBlob: null, createdAt: at, updatedAt: at,
})

/** The roles table as the service reads it; a read can be held open part-way. */
let table: ReturnType<typeof role>[] = []
let hold: Promise<void> | null = null

const db = {
  select: (fields?: unknown) => ({
    from: () => fields
      // The per-role user counts: none.
      ? { groupBy: async () => [] }
      // The rows are what the table held when the read was made.
      : (async () => {
          const read = [...table]
          if (hold) await hold
          return read
        })(),
  }),
} as unknown as Database

const service = new RolesService(db, {} as GroupKeysService)
const ids = async () => (await service.getRoles()).roles.map(r => r.id)

beforeEach(() => {
  invalidateRolesCache()
  table = [role('role-a')]
  hold = null
})

describe('the roles cache', () => {
  it('does not keep a read that a role write overlapped', async () => {
    let release!: () => void
    hold = new Promise<void>(resolve => { release = resolve })
    const overlapped = service.getRoles()
    // A hub role is created while that read is still in flight (createHubRole
    // invalidates once its transaction commits).
    table.push(role('role-b'))
    invalidateRolesCache()
    hold = null
    release()
    // The overlapped read answers what it read...
    expect((await overlapped).roles.map(r => r.id)).toEqual(['role-a'])
    // ...but never becomes the catalogue: the next read sees the new role.
    expect(await ids()).toEqual(['role-a', 'role-b'])
  })

  it('still caches a read no write overlapped', async () => {
    expect(await ids()).toEqual(['role-a'])
    // A row that appears without an invalidation is not seen until the TTL
    // ends: the cache is in use.
    table.push(role('role-c'))
    expect(await ids()).toEqual(['role-a'])
  })
})
