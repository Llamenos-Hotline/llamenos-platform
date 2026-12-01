/**
 * Erasure reaches every table that holds a foreign key to users.pubkey (#3261) —
 * real PostgreSQL, Bun-native driver.
 *
 * MUST run under `bun test`, NOT vitest (see erasure-residue.test.ts):
 *   bun test apps/worker/__tests__/integration-bun/erasure-user-references.test.ts
 *
 * Erasure shreds the users row in place, so an ON DELETE CASCADE onto it never
 * fires. Each case seeds a row in a table the cascade used to be trusted for,
 * erases its owner, and reads the table back; the seed list is checked against
 * the decisions so a new `delete` decision cannot ship without a row proving it.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import {
  auditLog, devices, envelopeRevocationJobs, erasureRequests, hubPendingMembers, hubs, inviteCodes,
  pukEnvelopes, roles, sessions, sigchainLinks, teamMembers, teams, userRoleEnvelopes,
  userSecurityPrefs, userSignalContacts, users, webauthnCredentials,
} from '../../db/schema'
import { ErasureService } from '../../services/erasure'
import { USER_REFERENCE_DECISIONS } from '../../services/erasure-user-references'
import { createSettingsDomain } from '../../services/settings-domain'
import { AuditService } from '../../services/audit'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db)
const erasure = new ErasureService(db)
const audit = new AuditService(db)

const suite = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const createdHubs: string[] = []
const createdUsers: string[] = []
const createdRoles: string[] = []
const createdTeams: string[] = []
let counter = 0
const nextId = (label: string) => `${label}-${suite}-${counter++}`

async function makeUser(label: string): Promise<string> {
  const pubkey = randomBytes(32).toString('hex')
  await db.insert(users).values({ pubkey, displayName: label })
  createdUsers.push(pubkey)
  return pubkey
}

async function makeHub(label: string, founder: string): Promise<string> {
  const id = nextId(`hub-${label}`)
  await settings.hubs.createHubWithoutChain(
    {
      id, name: label, slug: id, status: 'active', timezone: 'UTC', createdBy: founder,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    },
    { pubkey: founder, roleIds: ['role-hub-admin'] },
  )
  createdHubs.push(id)
  return id
}

async function makeTeam(hubId: string, createdBy: string): Promise<string> {
  const id = nextId('team')
  await db.insert(teams).values({ id, hubId, encryptedName: 'x', createdBy })
  createdTeams.push(id)
  return id
}

async function makeRole(): Promise<string> {
  const id = nextId('role')
  await db.insert(roles).values({ id, slug: id, encryptedName: 'x' })
  createdRoles.push(id)
  return id
}

/** One row per decided table, keyed by table name — each is `userPubkey`'s own. */
type Seeder = (userPubkey: string, ctx: { hubId: string; teamId: string; roleId: string }) => Promise<void>
const SEEDS: Record<string, Seeder> = {
  sessions: async u => { await db.insert(sessions).values({ token: nextId('tok'), pubkey: u, expiresAt: new Date(Date.now() + 3_600_000) }) },
  webauthn_credentials: async u => { await db.insert(webauthnCredentials).values({ credentialId: nextId('cred'), pubkey: u, publicKey: 'pk' }) },
  devices: async u => { await db.insert(devices).values({ pubkey: u, platform: 'ios', pushToken: 'tok' }) },
  puk_envelopes: async u => {
    await db.insert(pukEnvelopes).values({ userPubkey: u, deviceId: nextId('dev'), generation: 1, envelope: { v: 3 } as never })
  },
  user_role_envelopes: async (u, c) => {
    await db.insert(userRoleEnvelopes).values({ roleId: c.roleId, userPubkey: u, encryptedPermissions: 'aa', wrappedKey: 'bb', nonce: 'cc' })
  },
  user_signal_contacts: async u => {
    await db.insert(userSignalContacts).values({
      userPubkey: u, identifierHash: nextId('hash'), identifierCiphertext: 'dead',
      identifierEnvelope: [{ recipientPubkey: u, encryptedKey: 'aa' }], identifierType: 'phone',
    })
  },
  user_security_prefs: async u => { await db.insert(userSecurityPrefs).values({ userPubkey: u }) },
  team_members: async (u, c) => { await db.insert(teamMembers).values({ teamId: c.teamId, userPubkey: u, addedBy: u }) },
  hub_pending_members: async (u, c) => {
    await db.insert(hubPendingMembers).values({ hubId: c.hubId, pubkey: u, bundles: ['role-volunteer'], invitedBy: 'some-admin', anchorSeq: 1, anchorHash: 'ab'.repeat(32) })
  },
}

afterAll(async () => {
  await db.delete(inviteCodes).where(inArray(inviteCodes.hubId, createdHubs))
  await db.delete(auditLog).where(inArray(auditLog.hubId, createdHubs))
  await db.delete(erasureRequests).where(inArray(erasureRequests.userId, createdUsers))
  await db.delete(envelopeRevocationJobs).where(inArray(envelopeRevocationJobs.userId, createdUsers))
  if (createdTeams.length > 0) await db.delete(teams).where(inArray(teams.id, createdTeams))
  if (createdHubs.length > 0) await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  if (createdRoles.length > 0) await db.delete(roles).where(inArray(roles.id, createdRoles))
  await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
  await db.delete(users).where(inArray(users.pubkey, createdUsers))
})

async function rowsFor(entry: (typeof USER_REFERENCE_DECISIONS)[number], pubkey: string): Promise<number> {
  const rows = await db.select().from(entry.table as never).where(eq(entry.column, pubkey))
  return rows.length
}

describe('erasure deletes what the cascades were trusted to delete', () => {
  it('has a seeded row for exactly the tables decided as delete', () => {
    const deleted = USER_REFERENCE_DECISIONS.filter(d => d.decision === 'delete').map(d => getTableConfig(d.table).name)
    expect(Object.keys(SEEDS).sort()).toEqual([...deleted].sort())
  })

  it('leaves no row in any table decided as delete', async () => {
    const founder = await makeUser('founder')
    const hubId = await makeHub('refs', founder)
    const teamId = await makeTeam(hubId, founder)
    const roleId = await makeRole()
    const victim = await makeUser('victim')
    const bystander = await makeUser('bystander')
    const ctx = { hubId, teamId, roleId }
    for (const seed of Object.values(SEEDS)) await seed(victim, ctx)
    // A second user with the same shape, so a delete that forgot its WHERE is caught.
    await db.insert(sessions).values({ token: nextId('tok'), pubkey: bystander, expiresAt: new Date(Date.now() + 3_600_000) })
    await db.insert(userSecurityPrefs).values({ userPubkey: bystander })

    const deletes = USER_REFERENCE_DECISIONS.filter(d => d.decision === 'delete')
    for (const entry of deletes) {
      expect(await rowsFor(entry, victim), `${getTableConfig(entry.table).name} was not seeded`).toBeGreaterThan(0)
    }

    await erasure.executeErasure(victim, 'system', 'right to erasure', audit)

    for (const entry of deletes) {
      expect(await rowsFor(entry, victim), `${getTableConfig(entry.table).name} survived erasure`).toBe(0)
    }
    expect(await db.select().from(sessions).where(eq(sessions.pubkey, bystander))).toHaveLength(1)
    expect(await db.select().from(userSecurityPrefs).where(eq(userSecurityPrefs.userPubkey, bystander))).toHaveLength(1)
    // The row is shredded, never deleted: that is the whole reason the cascades do not fire.
    const [row] = await db.select().from(users).where(eq(users.pubkey, victim))
    expect(row?.status).toBe('erased')
  })

  it('keeps the sigchain: append-only, hash-linked, public keys only', async () => {
    const user = await makeUser('chain')
    await db.insert(sigchainLinks).values({
      userPubkey: user, seqNo: 1, linkType: 'genesis', payload: { type: 'user_init', deviceId: 'd1' },
      signature: 'sig', hash: 'h1',
    })

    await erasure.executeErasure(user, 'system', 'right to erasure', audit)

    expect(await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, user))).toHaveLength(1)
  })
})

describe('erasure removes the erased user from OTHER users\' rows', () => {
  it('clears who invited a pending member, and who added a team member', async () => {
    const founder = await makeUser('founder')
    const hubId = await makeHub('others', founder)
    const teamId = await makeTeam(hubId, founder)
    const inviter = await makeUser('inviter')
    const pending = await makeUser('pending')
    const member = await makeUser('member')
    await db.insert(hubPendingMembers).values({ hubId, pubkey: pending, bundles: ['role-volunteer'], invitedBy: inviter, anchorSeq: 1, anchorHash: 'cd'.repeat(32) })
    await db.insert(teamMembers).values({ teamId, userPubkey: member, addedBy: inviter })

    await erasure.executeErasure(inviter, 'system', 'right to erasure', audit)

    const [p] = await db.select().from(hubPendingMembers).where(eq(hubPendingMembers.pubkey, pending))
    expect(p, 'the pending member is someone else, and still pending').toBeDefined()
    expect(p?.invitedBy).toBeNull()
    const [m] = await db.select().from(teamMembers).where(eq(teamMembers.userPubkey, member))
    expect(m?.addedBy).toBe('[erased]')
  })

  it('deletes invites the user redeemed or left unredeemed, and anonymises the issuer of the rest', async () => {
    const founder = await makeUser('founder')
    const hubId = await makeHub('invites', founder)
    const person = await makeUser('person')
    const other = await makeUser('other')
    const future = new Date(Date.now() + 3_600_000)
    const code = (label: string) => nextId(label)
    const redeemedByPerson = code('redeemed-by')
    const unredeemed = code('unredeemed')
    const redeemedByOther = code('redeemed-other')
    const strangers = code('strangers')
    await db.insert(inviteCodes).values([
      { code: redeemedByPerson, name: 'Real Name', phone: '+15550100', hubId, createdBy: founder, expiresAt: future, usedAt: new Date(), usedBy: person },
      { code: unredeemed, hubId, createdBy: person, expiresAt: future },
      { code: redeemedByOther, hubId, createdBy: person, expiresAt: future, usedAt: new Date(), usedBy: other },
      { code: strangers, hubId, createdBy: founder, expiresAt: future },
    ])

    await erasure.executeErasure(person, 'system', 'right to erasure', audit)

    const left = await db.select().from(inviteCodes).where(inArray(inviteCodes.code, [redeemedByPerson, unredeemed, redeemedByOther, strangers]))
    const byCode = Object.fromEntries(left.map(r => [r.code, r]))
    expect(byCode[redeemedByPerson], 'their name and phone must not survive').toBeUndefined()
    expect(byCode[unredeemed], 'a live code issued by an erased account').toBeUndefined()
    expect(byCode[redeemedByOther]?.createdBy).toBeNull()
    expect(byCode[redeemedByOther]?.usedBy).toBe(other)
    expect(byCode[strangers]?.createdBy).toBe(founder)
  })
})
