/**
 * Saving the custom-field list keeps every field's id and settings (#4320),
 * against real PostgreSQL, Bun-native driver, through the real settings router
 * and its body validator.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/custom-field-save.test.ts
 *
 * The defect: `PUT /settings/custom-fields` replaces the whole list, but its body
 * schema named only some of a stored field. The rest (`id`, `validation`,
 * `editableByUsers`, the file limits) was stripped by the validator and the
 * replacement wrote defaults, so a save of one label reset every field's
 * settings and gave every field a new id.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test'
import { Hono } from 'hono'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { customFieldDefinitions } from '../../db/schema'
import { AuditService } from '../../services/audit'
import { ServiceError } from '../../services/service-error'
import { createSettingsDomain } from '../../services/settings-domain'
import settingsRoutes from '../../routes/settings'
import type { AppEnv } from '../../types'
import type { CustomFieldDefinition } from '@shared/types'
import { DEFAULT_ROLES, resolvePermissions, type Role } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const svc = { ...createSettingsDomain(db), audit: new AuditService(db) }

const ALL_ROLES: Role[] = DEFAULT_ROLES.map(r => ({
  ...r,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}))

const ADMIN = { pubkey: 'c1'.repeat(32), roles: ['role-super-admin'], hubRoles: [] }

const app = new Hono<AppEnv>()
app.onError((err, c) => {
  if (err instanceof ServiceError) return c.json({ error: err.message }, err.status as 400)
  throw err
})
app.use('*', async (c, next) => {
  c.set('pubkey', ADMIN.pubkey)
  c.set('user', ADMIN as unknown as AppEnv['Variables']['user'])
  c.set('allRoles', ALL_ROLES)
  c.set('permissions', resolvePermissions(ADMIN.roles, ALL_ROLES))
  c.set('services', svc as unknown as AppEnv['Variables']['services'])
  await next()
})
app.route('/api/settings', settingsRoutes)

const ENV = { ENVIRONMENT: 'test', HMAC_SECRET: 'f'.repeat(64) }

async function put(fields: unknown[]) {
  const res = await app.request('/api/settings/custom-fields', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fields }),
  }, ENV)
  return res
}

async function save(fields: unknown[]): Promise<CustomFieldDefinition[]> {
  const res = await put(fields)
  expect(res.status).toBe(200)
  return (await res.json() as { fields: CustomFieldDefinition[] }).fields
}

async function read(): Promise<CustomFieldDefinition[]> {
  const res = await app.request('/api/settings/custom-fields', {}, ENV)
  expect(res.status).toBe(200)
  return (await res.json() as { fields: CustomFieldDefinition[] }).fields
}

/** A new field as an editor sends it: every setting, and no id yet. */
const attachment = {
  name: 'evidence',
  label: 'Evidence',
  type: 'file',
  required: true,
  visibleToUsers: false,
  editableByUsers: false,
  context: 'reports',
  maxFileSize: 5_000_000,
  allowedMimeTypes: ['image/png', 'application/pdf'],
  maxFiles: 3,
}
const summary = {
  name: 'summary',
  label: 'Summary',
  type: 'text',
  required: false,
  validation: { minLength: 3, maxLength: 80 },
  visibleToUsers: true,
  editableByUsers: false,
  context: 'call-notes',
}

// The definitions are one list for the deployment: put back what was there.
let before: (typeof customFieldDefinitions.$inferSelect)[] = []

beforeAll(async () => {
  before = await db.select().from(customFieldDefinitions)
})

beforeEach(async () => {
  await db.delete(customFieldDefinitions)
})

afterAll(async () => {
  await db.delete(customFieldDefinitions)
  for (const row of before) await db.insert(customFieldDefinitions).values(row)
})

describe('PUT /api/settings/custom-fields', () => {
  it('stores every setting of a new field and gives it an id', async () => {
    const [file, text] = await save([attachment, summary])

    expect(file).toMatchObject(attachment)
    expect(text).toMatchObject(summary)
    expect(file.id).toBeTruthy()
    expect(file.id).not.toBe(text.id)
    expect(await read()).toEqual([file, text])
  })

  it('a change to one label leaves the other field, and both ids, as they were', async () => {
    await save([attachment, summary])
    const [file, text] = await read()

    // What an editor does: send the list back as read, with one label changed.
    await save([file, { ...text, label: 'Short summary' }])

    expect(await read()).toEqual([file, { ...text, label: 'Short summary' }])
  })

  it('a setting the client leaves out of the list is removed, not kept', async () => {
    const [, text] = await save([attachment, summary])

    const [saved] = await save([{ ...text, validation: undefined }])

    expect(saved.id).toBe(text.id)
    expect(saved.validation).toBeUndefined()
  })

  for (const setting of ['required', 'visibleToUsers', 'editableByUsers', 'context'] as const) {
    it(`refuses a field without ${setting} instead of resetting it to a default`, async () => {
      const [, text] = await save([attachment, summary])

      const res = await put([{ ...text, [setting]: undefined }])

      expect(res.status).toBe(400)
      expect((await read()).map(f => f.name)).toEqual(['evidence', 'summary'])
    })
  }

  it('refuses two fields with one id', async () => {
    const [file, text] = await save([attachment, summary])

    const res = await put([file, { ...text, id: file.id }])

    expect(res.status).toBe(400)
    expect(await read()).toEqual([file, text])
  })
})
