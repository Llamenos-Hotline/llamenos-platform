/**
 * Referential-integrity Wave 5 (#3442, audit #2510): the ring set and the schedule
 * are in one hub, at the service AND in the database.
 *
 * Before: a hub-A shift could name hub B's ring group (`ShiftsService.create`
 * passed `ringGroupId` through unchecked, `shifts.ring_group_id` was a plain FK on
 * `ring_groups.id`), and approving a join request on it wrote a hub-A user into
 * hub B's group. The same shape sat under overrides, join requests, reminders,
 * team assignments and blast deliveries: each edge was a plain FK on the parent's
 * `id`, or none, so the database accepted a row whose two ends were in different
 * hubs (audit probes 75, 79, 22, 24, 242, 248, 253).
 *
 * Two layers are asserted, because each is the other's backstop:
 *   - the services answer a cross-hub id with the same 404 as a missing one, and
 *     write nothing;
 *   - a raw INSERT that skips the services fails on the composite FK, edge by edge.
 *
 * Real PostgreSQL, in an isolated schema built from the Drizzle declarations
 * (createSchemaTables), so a mocked `db` cannot stand in for the constraint.
 */

// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import { ShiftsService } from '../../services/shifts'
import { ShiftRequestsService } from '../../services/shift-requests'
import { ShiftOverridesService } from '../../services/shift-overrides'
import { GroupKeysService } from '../../services/group-keys'
import { TeamsService } from '../../services/teams'
import { BlastsService } from '../../services/blasts'
import { ServiceError } from '../../services/service-error'
import { requireDatabaseUrl } from '../helpers/database-url'
import { createSchemaTables, insertTestHub } from '../helpers/schema-ddl'

const DATABASE_URL = requireDatabaseUrl()
const TEST_SCHEMA = `test_wave5_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

let adminSql: ReturnType<typeof postgres>
let sql: ReturnType<typeof postgres>
let db: Database

beforeAll(async () => {
  adminSql = postgres(DATABASE_URL, { max: 1 })
  await createSchemaTables(adminSql, TEST_SCHEMA, [
    schema.shifts,
    schema.shiftOverrides,
    schema.shiftJoinRequests,
    schema.pushRemindersSent,
    schema.ringGroups,
    schema.ringGroupMembers,
    schema.contacts,
    schema.teams,
    schema.sealedDocumentHeaders,
    schema.teamMembers,
    schema.contactTeamAssignments,
    schema.blasts,
    schema.subscribers,
    schema.blastDeliveries,
  ])
  sql = postgres(DATABASE_URL, { max: 4, connection: { search_path: TEST_SCHEMA } })
  db = drizzle({ client: sql, schema }) as unknown as Database
})

afterAll(async () => {
  await adminSql`DROP SCHEMA IF EXISTS ${adminSql(TEST_SCHEMA)} CASCADE`
  await adminSql.end()
  await sql.end()
})

beforeEach(async () => {
  // One statement: the tables reference each other, and Postgres refuses to
  // truncate a referenced table on its own.
  await sql`TRUNCATE TABLE blast_deliveries, blasts, subscribers, contact_team_assignments,
    team_members, teams, sealed_document_headers, contacts, push_reminders_sent, shift_overrides, shift_join_requests,
    shifts, ring_group_members, ring_groups, hubs CASCADE`
  await insertTestHub(db, 'hub-a')
  await insertTestHub(db, 'hub-b')
  // One parent of every kind in each hub: `<kind>-a` and `<kind>-b`.
  for (const h of ['a', 'b']) {
    const hub = `hub-${h}`
    await sql`INSERT INTO ring_groups (id, hub_id, encrypted_name) VALUES (${'rg-' + h}, ${hub}, 'enc')`
    await sql`INSERT INTO shifts (id, hub_id, encrypted_name, start_time, end_time)
      VALUES (${'sh-' + h}, ${hub}, 'enc', '09:00', '17:00')`
    await sql`INSERT INTO teams (id, hub_id, sealed_blob, created_by) VALUES (${'tm-' + h}, ${hub}, 'enc', 'admin')`
    await sql`INSERT INTO contacts (id, hub_id, encrypted_summary) VALUES (${'ct-' + h}, ${hub}, 'enc')`
    await sql`INSERT INTO blasts (id, hub_id, name) VALUES (${'bl-' + h}, ${hub}, 'blast')`
    await sql`INSERT INTO subscribers (id, hub_id, identifier_hash) VALUES (${'sub-' + h}, ${hub}, ${'hash-' + h})`
  }
})

/** The constraint a rejected statement names, or null when it was accepted. */
async function rejectedBy(statement: () => Promise<unknown>): Promise<string | null> {
  try {
    await statement()
    return null
  } catch (err) {
    const e = err as { code?: string; constraint_name?: string }
    expect(e.code, 'a foreign-key violation, not some other failure').toBe('23503')
    return e.constraint_name ?? null
  }
}

async function count(table: string, where = sql``): Promise<number> {
  const [row] = await sql`SELECT count(*)::int AS n FROM ${sql(table)} ${where}`
  return (row as { n: number }).n
}

describe('services: a cross-hub id is the same 404 as a missing one, and writes nothing', () => {
  const shiftBody = {
    encryptedName: 'Night',
    startTime: '22:00',
    endTime: '06:00',
    days: [1],
    userPubkeys: [],
  }

  it("ShiftsService.create refuses another hub's ring group", async () => {
    const shifts = new ShiftsService(db)
    const crossHub = await shifts.create('hub-a', { ...shiftBody, ringGroupId: 'rg-b' }).catch((e) => e)
    const missing = await shifts.create('hub-a', { ...shiftBody, ringGroupId: 'rg-nope' }).catch((e) => e)

    expect(crossHub).toBeInstanceOf(ServiceError)
    expect((crossHub as ServiceError).status).toBe(404)
    // The answer for an id that lives in another hub is the answer for one that does not exist.
    expect((missing as ServiceError).status).toBe(404)
    expect((missing as ServiceError).message).toBe((crossHub as ServiceError).message)
    expect(await count('shifts', sql`WHERE encrypted_name = 'enc' AND false`)).toBe(0)
    expect(await count('shifts')).toBe(2) // the two seeded; neither attempt wrote one
  })

  it('ShiftsService.create accepts its own hub\'s ring group', async () => {
    const shift = await new ShiftsService(db).create('hub-a', { ...shiftBody, ringGroupId: 'rg-a' })
    expect(shift.ringGroupId).toBe('rg-a')
    expect(shift.hubId).toBe('hub-a')
  })

  it("ShiftsService.update refuses another hub's ring group and leaves the shift alone", async () => {
    const shifts = new ShiftsService(db)
    await expect(shifts.update('hub-a', 'sh-a', { ringGroupId: 'rg-b' })).rejects.toMatchObject({ status: 404 })
    const [row] = await sql`SELECT ring_group_id FROM shifts WHERE id = 'sh-a'`
    expect(row?.ring_group_id).toBeNull()
  })

  it("ShiftOverridesService.create refuses another hub's shift", async () => {
    const overrides = new ShiftOverridesService(db)
    const input = { hubId: 'hub-a', date: '2030-01-01', type: 'cancel', createdBy: 'admin' }
    await expect(overrides.create('hub-a', { ...input, shiftId: 'sh-b' })).rejects.toMatchObject({ status: 404 })
    await expect(overrides.create('hub-a', { ...input, shiftId: 'sh-nope' })).rejects.toMatchObject({ status: 404 })
    expect(await count('shift_overrides')).toBe(0)

    const ok = await overrides.create('hub-a', { ...input, shiftId: 'sh-a' })
    expect(ok.shiftId).toBe('sh-a')
  })

  it("TeamsService.assignContacts refuses another hub's contact and writes none of the batch", async () => {
    const teams = new TeamsService(db, new GroupKeysService(db))
    await expect(teams.assignContacts('tm-a', 'hub-a', ['ct-a', 'ct-b'], 'admin')).rejects.toMatchObject({ status: 404 })
    expect(await count('contact_team_assignments')).toBe(0)

    await teams.assignContacts('tm-a', 'hub-a', ['ct-a'], 'admin')
    expect(await count('contact_team_assignments')).toBe(1)
  })

  it('BlastsService.expandBlast writes the blast\'s hub on every delivery', async () => {
    await sql`UPDATE subscribers SET status = 'active', double_opt_in_confirmed = true,
      channels = '[{"type":"sms","verified":true}]'::jsonb WHERE id IN ('sub-a', 'sub-b')`
    await sql`UPDATE blasts SET status = 'sending', target_channels = ARRAY['sms'] WHERE id IN ('bl-a', 'bl-b')`

    expect(await new BlastsService(db).expandBlast('bl-a')).toBe(1)

    const rows = await sql`SELECT subscriber_id, hub_id FROM blast_deliveries`
    expect(rows.map((r) => ({ ...r }))).toEqual([{ subscriber_id: 'sub-a', hub_id: 'hub-a' }])
  })
})

describe('approving a join request on a shift that names another hub\'s ring group', () => {
  it('refuses, leaves the request pending, and leaves the other hub\'s ring group unchanged', async () => {
    // A row that predates the composite FK: the constraint is the thing that makes
    // this unrepresentable, so a test that forces it in has to take the constraint away.
    await sql`ALTER TABLE shifts DROP CONSTRAINT shifts_ring_group_hub_fk`
    try {
      await sql`INSERT INTO shifts (id, hub_id, encrypted_name, start_time, end_time, ring_group_id)
        VALUES ('sh-cross', 'hub-a', 'enc', '09:00', '17:00', 'rg-b')`

      const requests = new ShiftRequestsService(db)
      const request = await requests.create('hub-a', { shiftId: 'sh-cross', userPubkey: 'pk-a', type: 'join' })

      await expect(requests.approve('hub-a', request.id, 'admin-a')).rejects.toMatchObject({ status: 404 })

      expect(await count('ring_group_members', sql`WHERE ring_group_id = 'rg-b'`)).toBe(0)
      const [row] = await sql`SELECT status FROM shift_join_requests WHERE id = ${request.id}`
      expect(row?.status).toBe('pending')
    } finally {
      await sql`DELETE FROM shifts WHERE id = 'sh-cross'`
      await sql`ALTER TABLE shifts ADD CONSTRAINT shifts_ring_group_hub_fk
        FOREIGN KEY (ring_group_id, hub_id) REFERENCES ring_groups (id, hub_id) ON DELETE restrict`
    }
  })

  it('still adds the volunteer to the shift\'s own hub\'s ring group', async () => {
    await sql`INSERT INTO shifts (id, hub_id, encrypted_name, start_time, end_time, ring_group_id)
      VALUES ('sh-own', 'hub-a', 'enc', '09:00', '17:00', 'rg-a')`
    const requests = new ShiftRequestsService(db)
    const request = await requests.create('hub-a', { shiftId: 'sh-own', userPubkey: 'pk-a', type: 'join' })

    await requests.approve('hub-a', request.id, 'admin-a')

    expect(await count('ring_group_members', sql`WHERE ring_group_id = 'rg-a' AND user_pubkey = 'pk-a'`)).toBe(1)
  })
})

describe('the database refuses a cross-hub edge, per Wave 5 edge', () => {
  // Each edge: the statement that crosses hubs, the statement that does not (so the
  // refusal is the hub and not a bad fixture), and the constraint that must answer.
  const edges: { name: string; constraint: string; cross: () => Promise<unknown>; same: () => Promise<unknown> }[] = [
    {
      name: 'shifts.ring_group_id',
      constraint: 'shifts_ring_group_hub_fk',
      cross: () => sql`INSERT INTO shifts (id, hub_id, encrypted_name, start_time, end_time, ring_group_id)
        VALUES ('x', 'hub-a', 'enc', '09:00', '17:00', 'rg-b')`,
      same: () => sql`INSERT INTO shifts (id, hub_id, encrypted_name, start_time, end_time, ring_group_id)
        VALUES ('x', 'hub-a', 'enc', '09:00', '17:00', 'rg-a')`,
    },
    {
      name: 'shift_overrides.shift_id',
      constraint: 'shift_overrides_shift_hub_fk',
      cross: () => sql`INSERT INTO shift_overrides (id, hub_id, shift_id, date, type, created_by)
        VALUES ('x', 'hub-a', 'sh-b', '2030-01-01', 'cancel', 'admin')`,
      same: () => sql`INSERT INTO shift_overrides (id, hub_id, shift_id, date, type, created_by)
        VALUES ('x', 'hub-a', 'sh-a', '2030-01-01', 'cancel', 'admin')`,
    },
    {
      name: 'shift_join_requests.shift_id',
      constraint: 'shift_join_requests_shift_hub_fk',
      cross: () => sql`INSERT INTO shift_join_requests (id, hub_id, shift_id, user_pubkey, type)
        VALUES ('x', 'hub-a', 'sh-b', 'pk', 'join')`,
      same: () => sql`INSERT INTO shift_join_requests (id, hub_id, shift_id, user_pubkey, type)
        VALUES ('x', 'hub-a', 'sh-a', 'pk', 'join')`,
    },
    {
      name: 'push_reminders_sent.shift_id',
      constraint: 'push_reminders_sent_shift_hub_fk',
      cross: () => sql`INSERT INTO push_reminders_sent (shift_id, hub_id, reminder_date, pubkey)
        VALUES ('sh-b', 'hub-a', '2030-01-01', 'pk')`,
      same: () => sql`INSERT INTO push_reminders_sent (shift_id, hub_id, reminder_date, pubkey)
        VALUES ('sh-a', 'hub-a', '2030-01-01', 'pk')`,
    },
    {
      name: 'contact_team_assignments.contact_id',
      constraint: 'contact_team_assignments_contact_hub_fk',
      cross: () => sql`INSERT INTO contact_team_assignments (id, contact_id, team_id, hub_id, assigned_by)
        VALUES ('x', 'ct-b', 'tm-a', 'hub-a', 'admin')`,
      same: () => sql`INSERT INTO contact_team_assignments (id, contact_id, team_id, hub_id, assigned_by)
        VALUES ('x', 'ct-a', 'tm-a', 'hub-a', 'admin')`,
    },
    {
      name: 'contact_team_assignments.team_id',
      constraint: 'contact_team_assignments_team_hub_fk',
      cross: () => sql`INSERT INTO contact_team_assignments (id, contact_id, team_id, hub_id, assigned_by)
        VALUES ('x', 'ct-a', 'tm-b', 'hub-a', 'admin')`,
      same: () => sql`INSERT INTO contact_team_assignments (id, contact_id, team_id, hub_id, assigned_by)
        VALUES ('x', 'ct-a', 'tm-a', 'hub-a', 'admin')`,
    },
    {
      name: 'blast_deliveries.blast_id',
      constraint: 'blast_deliveries_blast_hub_fk',
      cross: () => sql`INSERT INTO blast_deliveries (id, blast_id, subscriber_id, hub_id, channel)
        VALUES ('x', 'bl-b', 'sub-a', 'hub-a', 'sms')`,
      same: () => sql`INSERT INTO blast_deliveries (id, blast_id, subscriber_id, hub_id, channel)
        VALUES ('x', 'bl-a', 'sub-a', 'hub-a', 'sms')`,
    },
    {
      name: 'blast_deliveries.subscriber_id',
      constraint: 'blast_deliveries_subscriber_hub_fk',
      cross: () => sql`INSERT INTO blast_deliveries (id, blast_id, subscriber_id, hub_id, channel)
        VALUES ('x', 'bl-a', 'sub-b', 'hub-a', 'sms')`,
      same: () => sql`INSERT INTO blast_deliveries (id, blast_id, subscriber_id, hub_id, channel)
        VALUES ('x', 'bl-a', 'sub-a', 'hub-a', 'sms')`,
    },
  ]

  for (const edge of edges) {
    it(`${edge.name}: a cross-hub row is refused by ${edge.constraint}`, async () => {
      expect(await rejectedBy(edge.cross)).toBe(edge.constraint)
    })

    it(`${edge.name}: a same-hub row is accepted`, async () => {
      expect(await rejectedBy(edge.same)).toBeNull()
    })
  }

  it('an orphan reminder is refused (push_reminders_sent had no FK at all)', async () => {
    expect(
      await rejectedBy(
        () => sql`INSERT INTO push_reminders_sent (shift_id, reminder_date, pubkey) VALUES ('sh-nope', '2030-01-01', 'pk')`,
      ),
    ).toBe('push_reminders_sent_shift_id_shifts_id_fk')
  })

  it('a reminder or delivery with no hub is still tied to a real parent (the plain FKs stay)', async () => {
    expect(
      await rejectedBy(
        () => sql`INSERT INTO blast_deliveries (id, blast_id, subscriber_id, channel) VALUES ('x', 'bl-nope', 'sub-a', 'sms')`,
      ),
    ).toBe('blast_deliveries_blast_id_blasts_id_fk')
  })

  it("deleting a hub's shift takes its reminders, overrides and requests with it", async () => {
    await sql`INSERT INTO shift_overrides (id, hub_id, shift_id, date, type, created_by) VALUES ('o', 'hub-a', 'sh-a', '2030-01-01', 'cancel', 'admin')`
    await sql`INSERT INTO shift_join_requests (id, hub_id, shift_id, user_pubkey, type) VALUES ('r', 'hub-a', 'sh-a', 'pk', 'join')`
    await sql`INSERT INTO push_reminders_sent (shift_id, hub_id, reminder_date, pubkey) VALUES ('sh-a', 'hub-a', '2030-01-01', 'pk')`

    await new ShiftsService(db).reset('hub-a')

    expect(await count('shift_overrides')).toBe(0)
    expect(await count('shift_join_requests')).toBe(0)
    expect(await count('push_reminders_sent')).toBe(0)
  })
})
