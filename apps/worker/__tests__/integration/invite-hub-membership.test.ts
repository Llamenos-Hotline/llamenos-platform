/**
 * Redeeming an invite makes the redeemer a PENDING member of the invite's hub
 * — against real PostgreSQL (#1037, #3133). Membership itself is the hub
 * chain's: an admin device signs a role_grant per invited bundle, and only
 * then does the `hub_roles` cache (and so the operator's member list) name
 * them. Until then the redeemer is in the hub's pending list, nowhere else.
 *
 * This runs against a real database on purpose. `redeemInvite` was broken for
 * the whole of R1's invite path and the unit suite was green throughout: the
 * mocks it drives cannot tell a `hubRoles` write from its absence, and
 * `getUsers(hubId)` filters with a jsonb containment predicate
 * (`hub_roles @> ...`) that no mock evaluates. The assertion that matters here
 * is therefore the one the operator actually makes — "is the volunteer I
 * invited in `GET /api/hubs/:hubId/users`?" — resolved by Postgres.
 *
 * Requires postgres at DATABASE_URL. Each run gets its own database, created
 * with the real migrations and dropped on teardown, so it never touches the
 * shared development database.
 */

// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import type { Database } from '../../db'
import * as schema from '../../db/schema'
import { createSettingsDomain, type SettingsDomainServices } from '../../services/settings-domain'
import { IdentityService } from '../../services/identity'
import { HubChainService } from '../../services/hub-chain'
import { GroupKeysService } from '../../services/group-keys'
import { requireDatabaseUrl } from '../helpers/database-url'
import { storedInvite } from '../helpers/signed-invite'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const DATABASE_URL = requireDatabaseUrl()

const DB_NAME = `invite_hub_membership_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

function urlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

let sql: ReturnType<typeof postgres>
let db: Database
let settings: SettingsDomainServices
let identity: IdentityService

let hubCounter = 0
async function createHub(status = 'active'): Promise<string> {
  const id = `hub-${++hubCounter}-${Math.random().toString(36).slice(2, 8)}`
  await settings.hubs.createHubWithoutChain({
    id,
    name: `Hub ${id}`,
    slug: id,
    status,
    createdBy: 'integration-test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(db))
  return id
}

let pubkeyCounter = 0
/** A pubkey-shaped identifier; nothing here verifies signatures. */
function freshPubkey(): string {
  return `${(++pubkeyCounter).toString(16).padStart(2, '0')}`.repeat(32)
}

async function invite(hubId: string, roleIds: string[]): Promise<string> {
  const { invite: created } = await identity.createInvite({
    name: `Volunteer ${pubkeyCounter}`,
    phone: '+10000000000',
    roleIds,
    hubId,
    // The service stores it; the route checks it names a link of the chain.
    anchor: { seq: 1, hash: 'a'.repeat(64) },
    ...storedInvite(hubId, roleIds, { seq: 1, hash: 'a'.repeat(64) }, 'operator-pk'),
    createdBy: 'operator-pk',
  })
  return created.code
}

/** The hubs `pubkey` waits in, with the bundles their invites chose. */
async function pendingOf(pubkey: string): Promise<Array<{ hubId: string; bundles: string[] }>> {
  return (await new HubChainService(db, new GroupKeysService(db)).pendingHubsOf(pubkey)).map(p => ({ hubId: p.hubId, bundles: p.bundles }))
}

/** The hub member list the operator sees — GET /api/hubs/:hubId/users. */
async function hubMemberPubkeys(hubId: string): Promise<string[]> {
  const { users } = await identity.getUsers(hubId)
  return users.map(u => u.pubkey)
}

beforeAll(async () => {
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`)
  } finally {
    await admin.end()
  }

  const migrate = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: urlFor(DB_NAME) },
    encoding: 'utf-8',
    timeout: 120_000,
  })
  if (migrate.status !== 0) {
    throw new Error(`migrations failed:\n${migrate.stdout}\n${migrate.stderr}`)
  }

  sql = postgres(urlFor(DB_NAME), { max: 4 })
  db = drizzle(sql, { schema }) as unknown as Database
  settings = createSettingsDomain(db, undefined, '1a'.repeat(32))
  identity = new IdentityService(db, undefined, 'a'.repeat(64), '1a'.repeat(32))
}, 180_000)

afterAll(async () => {
  await sql?.end()
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
  } finally {
    await admin.end()
  }
}, 60_000)

describe('redeemInvite makes a pending member, never a member', () => {
  it('puts the redeemer in the hub\'s pending list and NOT in the member list the operator reads', async () => {
    const hubId = await createHub()
    const pubkey = freshPubkey()
    const before = await hubMemberPubkeys(hubId)

    const code = await invite(hubId, ['role-volunteer'])
    const { volunteer } = await identity.redeemInvite({ code, pubkey })

    expect(volunteer.pubkey).toBe(pubkey)
    // No hub grant is written: membership is a signed role_grant (#3133).
    expect(volunteer.hubRoles).toEqual([])
    // Nor a global one: a role in the account-wide column is authority over
    // every hub on unscoped routes (#2153).
    expect(volunteer.roles, 'a hub grant leaked into the global roles column').toEqual([])
    expect(await hubMemberPubkeys(hubId)).toEqual(before)
    expect(await pendingOf(pubkey)).toEqual([{ hubId, bundles: ['role-volunteer'] }])
  })

  it('names the invite\'s hub when validating it, so a client can check an anchored link before pinning (#3975)', async () => {
    const hubId = await createHub()
    await createHub()
    const code = await invite(hubId, ['role-volunteer'])

    const result = await identity.validateInvite(code)
    expect(result.valid).toBe(true)
    expect(result.hubId).toBe(hubId)
  })

  // #3975: only a redeemable code names its hub. A refused one is no oracle for
  // which hub a stale, spent or guessed code belonged to.
  it('names no hub when the code is not found, already used or expired', async () => {
    const hubId = await createHub()
    const used = await invite(hubId, ['role-volunteer'])
    await identity.redeemInvite({ code: used, pubkey: freshPubkey() })
    const expired = await invite(hubId, ['role-volunteer'])
    await sql`UPDATE invite_codes SET expires_at = now() - interval '1 minute' WHERE code = ${expired}`

    const answers = {
      not_found: await identity.validateInvite(crypto.randomUUID()),
      already_used: await identity.validateInvite(used),
      expired: await identity.validateInvite(expired),
    }
    for (const [reason, answer] of Object.entries(answers)) {
      expect(answer, reason).toEqual({ valid: false, error: reason })
      expect(answer, reason).not.toHaveProperty('hubId')
    }
  })

  it('is pending only in the hub they were invited to', async () => {
    const invitedHub = await createHub()
    const otherHub = await createHub()
    const pubkey = freshPubkey()

    await identity.redeemInvite({ code: await invite(invitedHub, ['role-volunteer']), pubkey })

    expect((await pendingOf(pubkey)).map(p => p.hubId)).toEqual([invitedHub])
    expect(await hubMemberPubkeys(otherHub)).not.toContain(pubkey)
  })

  it('a second hub\'s invite makes an existing user pending there too, rather than rejecting them', async () => {
    const hubA = await createHub()
    const hubB = await createHub()
    const pubkey = freshPubkey()

    await identity.redeemInvite({ code: await invite(hubA, ['role-volunteer']), pubkey })
    await identity.redeemInvite({ code: await invite(hubB, ['role-reviewer']), pubkey })

    expect(await pendingOf(pubkey)).toEqual([
      { hubId: hubA, bundles: ['role-volunteer'] },
      { hubId: hubB, bundles: ['role-reviewer'] },
    ])
  })

  it('unions the bundles when re-invited into a hub they already wait in', async () => {
    const hubId = await createHub()
    const pubkey = freshPubkey()

    await identity.redeemInvite({ code: await invite(hubId, ['role-volunteer']), pubkey })
    await identity.redeemInvite({ code: await invite(hubId, ['role-reviewer']), pubkey })

    expect((await pendingOf(pubkey))[0].bundles.sort()).toEqual(['role-reviewer', 'role-volunteer'])
  })

  it('leaves an existing user\'s global roles, name and active flag alone', async () => {
    const hubB = await createHub()
    const pubkey = freshPubkey()

    await identity.createUser({
      pubkey,
      name: 'Already Registered',
      phone: '+15550001111',
      roleIds: ['role-volunteer'],
      encryptedSecretKey: '',
    })
    // Created without a hub, so `role-volunteer` is a GLOBAL role — the state the
    // assertion below is about. (Created under a hub it would be a hub grant and
    // the global column would be empty, #2153.)
    await identity.updateUser(pubkey, { active: false } as never, true)

    await identity.redeemInvite({ code: await invite(hubB, ['role-super-admin']), pubkey })

    const [row] = await sql`SELECT roles, active FROM users WHERE pubkey = ${pubkey}`
    expect((await identity.getUserInternal(pubkey))?.name, 'an invite renamed an existing identity').toBe('Already Registered')
    expect(row.roles, 'an invite escalated an existing identity\'s global roles').toEqual(['role-volunteer'])
    expect(row.active, 'an invite reactivated a deactivated identity').toBe(false)
  })

  it('admits nobody — and substitutes no role — when the invite names none', async () => {
    // The old code substituted a hardcoded `role-volunteer` here — call
    // answering permission on a crisis line that nobody chose (#1446). Nor is
    // a member admitted with NO bundle: no admin device is ever asked to sign
    // a grant for them, so they would sit pending for good. Both writers
    // refuse, whoever calls them — the route's template default is in front.
    const hubId = await createHub()
    const pubkey = freshPubkey()

    await expect(invite(hubId, [])).rejects.toMatchObject({ status: 400 })
    expect(await sql`SELECT code FROM invite_codes WHERE hub_id = ${hubId}`).toEqual([])

    // A roleless row that reached the table without createInvite: redemption
    // refuses it — before it reads the inviter's signed record (#3142), which
    // still names the bundle — and the refusal rolls the whole transaction
    // back, the claim included, so nothing is half-admitted.
    const code = await invite(hubId, ['role-volunteer'])
    await sql`UPDATE invite_codes SET role_ids = '{}' WHERE code = ${code}`

    await expect(identity.redeemInvite({ code, pubkey })).rejects.toMatchObject({ status: 400 })

    const [row] = await sql`SELECT used_at, used_by FROM invite_codes WHERE code = ${code}`
    expect(row, 'the refused redemption still claimed the invite').toEqual({ used_at: null, used_by: null })
    expect(await sql`SELECT pubkey FROM users WHERE pubkey = ${pubkey}`, 'a refused redemption created a user').toEqual([])
    expect(await pendingOf(pubkey)).toEqual([])
  })

  it('puts nobody on a shift roster or in a ring group', async () => {
    // #1446's invariant: membership and rostering are separate steps. A
    // redeemed volunteer must not become rungable without an operator action.
    const hubId = await createHub()
    const pubkey = freshPubkey()

    await identity.redeemInvite({ code: await invite(hubId, ['role-volunteer']), pubkey })

    const shifts = await sql`SELECT user_pubkeys FROM shifts WHERE hub_id = ${hubId}`
    expect(shifts.flatMap(s => s.user_pubkeys ?? [])).not.toContain(pubkey)
    const members = await sql`
      SELECT m.user_pubkey FROM ring_group_members m
      JOIN ring_groups g ON g.id = m.ring_group_id
      WHERE g.hub_id = ${hubId}`
    expect(members.map(m => m.user_pubkey)).not.toContain(pubkey)
    const active = await sql`SELECT pubkey FROM active_shifts WHERE hub_id = ${hubId}`
    expect(active.map(a => a.pubkey)).not.toContain(pubkey)
  })

  // Every invite is minted naming its hub (#2194). A row without one predates
  // that; these strip the hub off a real invite to stand in for it.
  async function hublessInvite(roleIds: string[]): Promise<string> {
    const code = await invite(await createHub(), roleIds)
    await sql`UPDATE invite_codes SET hub_id = NULL WHERE code = ${code}`
    return code
  }

  it('refuses a hub-less invite on a single-hub server rather than guessing the hub (#2194)', async () => {
    // Redemption used to admit the redeemer into "the sole active hub" — a hub
    // the inviter never named. The hubs the tests above created are still
    // active, so retire them: the hub has to actually be sole for this to test
    // that no guess is made.
    await sql`UPDATE hubs SET status = 'archived'`
    const pubkey = freshPubkey()
    const code = await hublessInvite(['role-volunteer'])

    await expect(identity.redeemInvite({ code, pubkey })).rejects.toMatchObject({ status: 409 })
    expect((await sql`SELECT pubkey FROM users WHERE pubkey = ${pubkey}`).length).toBe(0)
  })

  it('refuses a hub-less invite when the hub is ambiguous, instead of granting a global role', async () => {
    // The fallback used to create the redeemer with the invite's roles in the
    // account-wide column and no hub — a global grant from an invite that named
    // no hub (#2153). A missing hub must never widen authority: refuse.
    await sql`UPDATE hubs SET status = 'archived'`
    await createHub()
    const pubkey = freshPubkey()
    const code = await hublessInvite(['role-hub-admin'])

    await expect(identity.redeemInvite({ code, pubkey })).rejects.toMatchObject({ status: 409 })

    const rows = await sql`SELECT pubkey FROM users WHERE pubkey = ${pubkey}`
    expect(rows.length, 'a refused redemption still created a user').toBe(0)
    // The refusal rolled back the claim rather than spending the code.
    expect((await identity.validateInvite(code)).valid).toBe(true)
  })

  it('refuses an invite that carries no hub-chain anchor, and spends nothing (#3133)', async () => {
    // A pending member verifies the hub chain against the anchor its invite
    // recorded (wire spec §5.7). A row without one was written by a pod that
    // predates the anchor: there is nothing to verify against, so redemption
    // refuses rather than admitting a member who cannot check the chain.
    const hubId = await createHub()
    const pubkey = freshPubkey()
    const code = await invite(hubId, ['role-volunteer'])
    await sql`UPDATE invite_codes SET anchor_seq = NULL, anchor_hash = NULL WHERE code = ${code}`

    await expect(identity.redeemInvite({ code, pubkey })).rejects.toMatchObject({ status: 409 })

    expect((await sql`SELECT pubkey FROM users WHERE pubkey = ${pubkey}`).length, 'a refused redemption still created a user').toBe(0)
    expect(await pendingOf(pubkey)).toEqual([])
    // The refusal rolled back the claim rather than spending the code.
    expect((await sql`SELECT used_by FROM invite_codes WHERE code = ${code}`)[0].used_by).toBeNull()
  })

  it('keeps the configured platform admin a super-admin when they redeem an invite', async () => {
    // enforceAdminRoles is the instance recovery path: the hub grant must not
    // strip it, and must not be the reason it is missing.
    const hubId = await createHub()
    const adminPubkey = freshPubkey()
    const withAdmin = new IdentityService(db, adminPubkey, 'a'.repeat(64), '1a'.repeat(32))

    const { volunteer } = await withAdmin.redeemInvite({ code: await invite(hubId, ['role-volunteer']), pubkey: adminPubkey })

    expect(volunteer.roles).toEqual(['role-super-admin'])
    expect(await pendingOf(adminPubkey)).toEqual([{ hubId, bundles: ['role-volunteer'] }])
  })

  it('stays single-use: a spent code cannot mint a second identity', async () => {
    const hubId = await createHub()
    const first = freshPubkey()
    const second = freshPubkey()
    const code = await invite(hubId, ['role-volunteer'])

    await identity.redeemInvite({ code, pubkey: first })
    await expect(identity.redeemInvite({ code, pubkey: second }))
      .rejects.toMatchObject({ status: 400 })

    const rows = await sql`SELECT pubkey FROM users WHERE pubkey = ${second}`
    expect(rows.length, 'a rejected redemption still created a user').toBe(0)
    expect(await hubMemberPubkeys(hubId)).not.toContain(second)
  })
})
