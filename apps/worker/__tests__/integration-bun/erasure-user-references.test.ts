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
 *
 * Both `ErasureMode`s run the same table decisions: an administrator's delete
 * (`delete`, #3259) removes the users row only afterwards, and each case that
 * depends on the mode runs under both.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { eq, inArray, or, sql } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import {
  auditChainHeads, auditLog, devices, envelopeRevocationJobs, erasureRequests, hubPendingInvites, hubPendingMembers, hubs, inviteCodes,
  pukEnvelopes, roles, securityEvents, sessions, setupProgress, sigchainLinks, teamMembers, teams, userRoleEnvelopes,
  userSecurityPrefs, userSignalContacts, users, webauthnCredentials,
} from '../../db/schema'
import { ErasureService, type ErasureMode } from '../../services/erasure'
import { USER_REFERENCE_DECISIONS } from '../../services/erasure-user-references'
import { createSettingsDomain } from '../../services/settings-domain'
import { AuditService } from '../../services/audit'
import { IdentityService } from '../../services/identity'
import { SIP_REVOCATION_EVENT } from '../../telephony/registrar'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db)
const erasure = new ErasureService(db, undefined, '1a'.repeat(32))
const audit = new AuditService(db)
const identity = new IdentityService(db)

const suite = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const createdHubs: string[] = []
const createdUsers: string[] = []
const createdRoles: string[] = []
const createdTeams: string[] = []
let counter = 0
const nextId = (label: string) => `${label}-${suite}-${counter++}`

async function makeUser(_label: string): Promise<string> {
  const pubkey = randomBytes(32).toString('hex')
  await db.insert(users).values({ pubkey })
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
  await db.insert(teams).values({ id, hubId, sealedBlob: 'x', createdBy })
  createdTeams.push(id)
  return id
}

async function makeRole(): Promise<string> {
  const id = nextId('role')
  await db.insert(roles).values({ id, slug: id })
  createdRoles.push(id)
  return id
}

/** One row per decided table, keyed by table name — each is `userPubkey`'s own. */
type Seeder = (userPubkey: string, ctx: { hubId: string; teamId: string; roleId: string }) => Promise<void>
const SEEDS: Record<string, Seeder> = {
  sessions: async u => { await db.insert(sessions).values({ token: nextId('tok'), pubkey: u, expiresAt: new Date(Date.now() + 3_600_000) }) },
  webauthn_credentials: async u => { await db.insert(webauthnCredentials).values({ credentialId: nextId('cred'), pubkey: u, publicKey: 'pk' }) },
  devices: async u => { await db.insert(devices).values({ pubkey: u, platform: 'ios', pushTokenSealed: 'tok' }) },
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
  setup_progress: async u => {
    await db.insert(setupProgress).values({
      userPubkey: u,
      draft: {
        hotlineName: 'Night Line', organization: '', hubUrl: '', language: 'en', selectedChannels: ['reports'],
        voiceSettings: { queueTimeout: 60, voicemailMaxDuration: 120 },
        messagingSettings: { autoResponse: '', inactivityTimeout: 60, maxConcurrent: 3 },
        reportCategories: [],
      },
    })
  },
  team_members: async (u, c) => { await db.insert(teamMembers).values({ teamId: c.teamId, userPubkey: u, addedBy: u }) },
  hub_pending_members: async (u, c) => {
    await db.insert(hubPendingMembers).values({ hubId: c.hubId, pubkey: u, bundles: ['role-volunteer'], invitedBy: 'some-admin', anchorSeq: 1, anchorHash: 'ab'.repeat(32) })
  },
}

afterAll(async () => {
  await db.delete(inviteCodes).where(inArray(inviteCodes.hubId, createdHubs))
  await db.delete(auditLog).where(inArray(auditLog.hubId, createdHubs))
  await db.delete(auditChainHeads).where(inArray(auditChainHeads.chainKey, createdHubs))
  await db.delete(erasureRequests).where(inArray(erasureRequests.userId, createdUsers))
  await db.delete(envelopeRevocationJobs).where(inArray(envelopeRevocationJobs.userId, createdUsers))
  if (createdTeams.length > 0) await db.delete(teams).where(inArray(teams.id, createdTeams))
  if (createdHubs.length > 0) await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  if (createdRoles.length > 0) await db.delete(roles).where(inArray(roles.id, createdRoles))
  await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
  await db.delete(securityEvents).where(or(
    inArray(securityEvents.userPubkey, createdUsers),
    inArray(sql`${securityEvents.metadata}->>'pubkey'`, createdUsers),
  ))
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

  const MODES: readonly ErasureMode[] = ['anonymize', 'delete']

  for (const mode of MODES) {
    it(`leaves no row in any table decided as delete (${mode})`, async () => {
      const founder = await makeUser('founder')
      const hubId = await makeHub('refs', founder)
      const teamId = await makeTeam(hubId, founder)
      const roleId = await makeRole()
      const victim = await makeUser('victim')
      const bystander = await makeUser('bystander')
      const ctx = { hubId, teamId, roleId }
      for (const seed of Object.values(SEEDS)) await seed(victim, ctx)
      // The inviter-signed record behind the pending membership (#3142): it names the erased
      // pubkey and the inviter, and goes only by the cascade a real DELETE of its parent fires.
      await db.insert(hubPendingInvites).values({ hubId, pubkey: victim, inviteCodeHash: nextId('ich'), record: { inviter: 'some-admin' } })
      // A second user with the same shape, so a delete that forgot its WHERE is caught.
      await db.insert(sessions).values({ token: nextId('tok'), pubkey: bystander, expiresAt: new Date(Date.now() + 3_600_000) })
      await db.insert(userSecurityPrefs).values({ userPubkey: bystander })

      const deletes = USER_REFERENCE_DECISIONS.filter(d => d.decision === 'delete')
      for (const entry of deletes) {
        expect(await rowsFor(entry, victim), `${getTableConfig(entry.table).name} was not seeded`).toBeGreaterThan(0)
      }

      await erasure.executeErasure(victim, 'system', 'right to erasure', audit, mode)

      for (const entry of deletes) {
        expect(await rowsFor(entry, victim), `${getTableConfig(entry.table).name} survived erasure`).toBe(0)
      }
      expect(await db.select().from(hubPendingInvites).where(eq(hubPendingInvites.pubkey, victim))).toHaveLength(0)
      expect(await db.select().from(sessions).where(eq(sessions.pubkey, bystander))).toHaveLength(1)
      expect(await db.select().from(userSecurityPrefs).where(eq(userSecurityPrefs.userPubkey, bystander))).toHaveLength(1)
      const [row] = await db.select().from(users).where(eq(users.pubkey, victim))
      if (mode === 'anonymize') {
        // The row is shredded, never deleted: that is the whole reason the cascades do not fire.
        expect(row?.status).toBe('erased')
      } else {
        expect(row, 'an administrator delete removes the row').toBeUndefined()
      }
    })

    it(`scrubs the security events before the row can go (${mode})`, async () => {
      const user = await makeUser('events')
      // Unique per case: a detached row is found by these, and must be this case's own.
      const deviceId = nextId('dev')
      const ipHash = nextId('iphash')
      await db.insert(securityEvents).values([
        { userPubkey: user, eventType: 'loginSuccess', deviceId, ipHash, metadata: {} },
        { userPubkey: null, eventType: SIP_REVOCATION_EVENT, metadata: { pubkey: user, username: 'sip-u' } },
      ])

      await erasure.executeErasure(user, 'system', 'right to erasure', audit, mode)

      // security_events.user_pubkey is ON DELETE SET NULL: had the row gone first, the login event
      // would survive here detached from the pubkey the scrub matches on.
      const left = await db.execute(
        sql`SELECT event_type, user_pubkey, device_id, ip_hash FROM security_events
            WHERE user_pubkey = ${user} OR metadata->>'pubkey' = ${user} OR (ip_hash = ${ipHash} AND device_id = ${deviceId})`,
      ) as unknown as { event_type: string; user_pubkey: string | null; device_id: string | null; ip_hash: string | null }[]
      expect(left.map(r => r.event_type)).toEqual(['sipIdentityRevoked'])
      expect(left[0]?.device_id).toBeNull()
      expect(left[0]?.ip_hash).toBeNull()
      // The SIP epoch is a count of these, found by the pubkey left in metadata.
      expect(await identity.countSecurityEvents(user, SIP_REVOCATION_EVENT)).toBe(1)
    })
  }

  it('keeps the sigchain through an anonymising erasure: append-only, hash-linked, public keys only', async () => {
    const user = await makeUser('chain')
    await db.insert(sigchainLinks).values({
      userPubkey: user, seqNo: 1, linkType: 'genesis', payload: { type: 'user_init', deviceId: 'd1' },
      signature: 'sig', hash: 'h1',
    })

    await erasure.executeErasure(user, 'system', 'right to erasure', audit)

    expect(await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, user))).toHaveLength(1)
  })

  it('an administrator delete keeps the sigchain too: its foreign key is restrict, and the row of a user with a chain stays (#3278)', async () => {
    const user = await makeUser('chain-delete')
    await db.insert(sigchainLinks).values({
      userPubkey: user, seqNo: 1, linkType: 'genesis', payload: { type: 'user_init', deviceId: 'd1' },
      signature: 'sig', hash: 'h1',
    })
    const sigchain = USER_REFERENCE_DECISIONS.find(d => d.table === sigchainLinks)
    expect(sigchain?.decision === 'keep' && sigchain.whenRowDeleted).toBe('restrict')

    await erasure.executeErasure(user, 'system', 'account deleted by an administrator', audit, 'delete')

    expect(await db.select().from(sigchainLinks).where(eq(sigchainLinks.userPubkey, user))).toHaveLength(1)
    // The row it hangs off stays, shredded to the pubkey.
    const [row] = await db.select().from(users).where(eq(users.pubkey, user))
    expect(row?.status).toBe('erased')
    expect(row?.nameSealed).toBeNull()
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
      { code: redeemedByPerson, contactSealed: 'their sealed name and phone', hubId, createdBy: founder, expiresAt: future, usedAt: new Date(), usedBy: person },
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
