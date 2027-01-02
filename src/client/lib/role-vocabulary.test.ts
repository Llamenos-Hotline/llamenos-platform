/**
 * What a role is called on screen (#2780, #4311). The name labels a role this
 * device is about to sign, so it comes from this client (a shipped role) or from
 * the value the hub's members sealed (a custom one), never from the listing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoleDefinition } from '@/lib/api'
import { DEFAULT_ROLES } from '@shared/permissions'

const mocks = vi.hoisted(() => ({ opened: null as { name: string; description: string } | null }))
vi.mock('@/lib/group-keys', () => ({
  openHubValueOrNull: vi.fn(async () => mocks.opened),
  sealHubValue: vi.fn(),
}))
vi.mock('@/lib/api', () => ({ getActiveHub: vi.fn(), listHubRoles: vi.fn(), listRoles: vi.fn() }))

const { readableRoles } = await import('./role-vocabulary')

const CUSTOM = 'role-0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'
const role = (fields: Partial<RoleDefinition>): RoleDefinition => ({
  id: CUSTOM, name: null, slug: CUSTOM, description: '', permissions: [], isDefault: false, isSystem: false,
  hubId: 'hub-1', createdAt: '', updatedAt: '', ...fields,
} as RoleDefinition)
const sealed = {} as RoleDefinition['sealed']

beforeEach(() => { mocks.opened = null })

describe('readableRoles', () => {
  it('names every shipped role from this client, whatever the listing calls it', async () => {
    const listed = DEFAULT_ROLES.map(r => role({ id: r.id, hubId: null, name: 'Something else', description: 'Something else' }))
    const shown = await readableRoles(listed)
    expect(shown.map(r => r.displayName)).toEqual(DEFAULT_ROLES.map(r => r.name))
    expect(shown.map(r => r.displayDescription)).toEqual(DEFAULT_ROLES.map(r => r.description))
    expect(shown.every(r => r.readable)).toBe(true)
  })

  it('names a custom role from its sealed value, not the listing', async () => {
    mocks.opened = { name: 'Legal observer', description: 'Observes' }
    const [shown] = await readableRoles([role({ name: 'Volunteer', description: 'Listed', sealed })])
    expect(shown).toMatchObject({ displayName: 'Legal observer', displayDescription: 'Observes', readable: true })
  })

  it('shows the id of a custom role it cannot open, even when the listing gives a name', async () => {
    const shown = await readableRoles([
      role({ name: 'Volunteer', description: 'Listed', sealed }),
      role({ name: 'Volunteer', description: 'Listed', hubId: null }),
    ])
    for (const r of shown) expect(r).toMatchObject({ displayName: CUSTOM, displayDescription: '', readable: false })
  })
})
