/**
 * A volunteer's phone number and name, a device's push and VoIP tokens and name, and
 * an invite's name and phone are sealed to the server at rest (#2181, D3), against
 * real PostgreSQL, Bun-native driver.
 *
 * MUST run under `bun test`, NOT vitest:
 *   bun test apps/worker/__tests__/integration-bun/sealed-contact-details.test.ts
 *
 * What it asserts, each through the real IdentityService and the real crate:
 *   - after a user with a phone and a device with tokens are written, a raw
 *     `to_jsonb(row)` of `users` and `devices` holds NO plaintext number or token;
 *   - the service still hands back the opened number (what the PSTN ring leg dials)
 *     and the opened tokens (what a push send uses), and matches/removes a device by
 *     the token the push provider reported stale;
 *   - a phone copied onto another user's row, or a token onto another device's,
 *     fails to open, as an error naming that user or device — never `''`;
 *   - a volunteer whose stored name or number will not open does not stop a call from
 *     ringing anyone else: the ring resolver opens no seal, and the phone legs open
 *     each number on its own, so only that volunteer's own phone leg is lost;
 *   - moving the call preference off the PSTN clears the stored phone, and a phone
 *     sent to a browser-only user is not stored;
 *   - the boot re-seal moves rows an older release wrote in the clear into the sealed
 *     columns and NULLs the plaintext, and the database refuses a new plaintext write
 *     to a legacy column (the downgrade path) rather than storing it.
 *
 * Requires postgres at DATABASE_URL with migrations applied. Everything created
 * here is removed on teardown.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { eq, inArray, sql } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { devices, users } from '../../db/schema'
import { IdentityService } from '../../services/identity'
import { resolveRingableVolunteers } from '../../services/ringing'
import { getHubPresence } from '../../services/presence'
import type { Services } from '../../services'
import { DEFAULT_ROLES } from '@shared/permissions'
import { openPushToken, openUserPhone, sealPushToken } from '../../lib/crypto'
import { requireDatabaseUrl } from '../helpers/database-url'

const db = createDatabase(requireDatabaseUrl())
const KEK = 'a'.repeat(64)
const OTHER_KEK = 'b'.repeat(64)
const identity = new IdentityService(db, undefined, KEK, '1a'.repeat(32))

const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, '0')).join('')
const hex = (lead: string) => `${lead}${rand}`.padEnd(64, '0')
const MARIA = hex('e1')
const JUAN = hex('e2')
const BROWSER = hex('e3')
const LEGACY = hex('e4')
const LEGACY_BROWSER = hex('e5')
const DAMAGED = hex('e6')
const BAD_NAME = hex('e7')
const ALL = [MARIA, JUAN, BROWSER, LEGACY, LEGACY_BROWSER, DAMAGED, BAD_NAME]

const PHONE = '+34611222333'
const OTHER_PHONE = '+34699888777'
const PUSH = `fcm-token-PROBE-${rand}`
const VOIP = `voip-token-PROBE-${rand}`

function newUser(pubkey: string, phone: string) {
  return identity.createUser({ pubkey, name: `Probe ${pubkey.slice(0, 4)}`, phone, roleIds: ['role-volunteer'], encryptedSecretKey: '' })
}

/** What the database said when it refused `query` — drizzle wraps Postgres's message in `cause`. */
async function refusal(query: ReturnType<typeof sql>): Promise<string> {
  try {
    await db.execute(query)
  } catch (err) {
    const e = err as Error & { cause?: Error }
    return e.cause?.message ?? e.message
  }
  return 'NOT REFUSED'
}

/** The whole stored row as one JSON string: what a dump of the table holds. */
async function rawUser(pubkey: string): Promise<string> {
  const rows = (await db.execute(sql`SELECT to_jsonb(u)::text AS j FROM users u WHERE pubkey = ${pubkey}`)) as unknown as { j: string }[]
  return rows[0].j
}
async function rawDevices(pubkey: string): Promise<string> {
  const rows = (await db.execute(sql`SELECT COALESCE(string_agg(to_jsonb(d)::text, ' '), '') AS j FROM devices d WHERE pubkey = ${pubkey}`)) as unknown as { j: string }[]
  return rows[0].j
}

beforeAll(async () => {
  await newUser(MARIA, PHONE)
  await newUser(JUAN, OTHER_PHONE)
  await newUser(BROWSER, '')
})

afterAll(async () => {
  await db.delete(users).where(inArray(users.pubkey, ALL))
})

describe('a volunteer phone is sealed at rest', () => {
  it('a raw dump of the users row holds no plaintext number', async () => {
    const dump = await rawUser(MARIA)
    expect(dump).not.toContain('611222333')
    expect(dump).not.toContain(PHONE)
    const [row] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    expect(row.phoneSealed).toBeTruthy()
    expect(row.phoneSealed).not.toContain('611222333')
    // The previous release's plaintext column is empty.
    expect(JSON.parse(dump).phone).toBeNull()
  })

  it('the service opens it where it is used: ringing reads it from openRingPhones, /me from getUserInternal', async () => {
    const { phones } = await identity.openRingPhones([MARIA, JUAN])
    expect(phones.get(MARIA)).toBe(PHONE)
    expect(phones.get(JUAN)).toBe(OTHER_PHONE)
    const { users: listed } = await identity.getUsers()
    expect(listed.find(u => u.pubkey === MARIA)?.phone).toBe(PHONE)
    expect(listed.find(u => u.pubkey === JUAN)?.phone).toBe(OTHER_PHONE)
    expect((await identity.getUserInternal(MARIA))?.phone).toBe(PHONE)
  })

  it('a phone copied onto another user\'s row fails to open, as an error naming that user', async () => {
    const [maria] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    await db.update(users).set({ phoneSealed: maria.phoneSealed }).where(eq(users.pubkey, JUAN))
    try {
      await expect(identity.getUserInternal(JUAN)).rejects.toThrow(JUAN)
      // A listing that includes the bad row fails closed too: no '' for that user.
      await expect(identity.getUsers()).rejects.toThrow(JUAN)
    } finally {
      await identity.updateUser(JUAN, { phone: OTHER_PHONE }, true)
    }
    expect((await identity.getUserInternal(JUAN))?.phone).toBe(OTHER_PHONE)
  })

  it('a row sealed under another key fails to open rather than reading as empty', async () => {
    const [maria] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    const wrongKey = new IdentityService(db, undefined, OTHER_KEK, '1a'.repeat(32))
    await expect(wrongKey.getUserInternal(MARIA)).rejects.toThrow(MARIA)
    expect(maria.phoneSealed).toBeTruthy()
  })

  it('without SERVER_KEK a phone is refused, never stored in the clear', async () => {
    const noKek = new IdentityService(db, undefined, undefined, '1a'.repeat(32))
    await expect(noKek.createUser({ pubkey: hex('f9'), name: 'x', phone: PHONE, roleIds: [], encryptedSecretKey: '' }))
      .rejects.toMatchObject({ status: 500 })
    expect(await db.select().from(users).where(eq(users.pubkey, hex('f9')))).toHaveLength(0)
  })

  it('an update that sets the number seals it again, bound to the user', async () => {
    await identity.updateUser(MARIA, { phone: '+34600000001' }, true)
    const [row] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    expect(openUserPhone(row.phoneSealed as string, MARIA, KEK)).toBe('+34600000001')
    expect(() => openUserPhone(row.phoneSealed as string, JUAN, KEK)).toThrow()
    expect(await rawUser(MARIA)).not.toContain('600000001')
    await identity.updateUser(MARIA, { phone: PHONE }, true)
  })
})

describe('one row whose seal will not open does not stop ringing (#2181)', () => {
  const BAD_NAME_PHONE = '+34622333444'
  const RING_HUB = `hub-ring-isolation-${rand}`
  const RINGABLE = [MARIA, JUAN, DAMAGED, BAD_NAME]

  /** The roster around the real resolver and the real IdentityService: `onShift` is scheduled, clocked in, free. */
  function ringServices(onShift: string[]): Services {
    return {
      messagingConfig: { isHubChannelEnabled: async () => true },
      shifts: { getCurrentVolunteers: async () => onShift },
      activeShifts: { listClockedInPubkeys: async () => new Set(onShift) },
      callSettings: { getFallbackGroup: async () => ({ userPubkeys: [] }) },
      calls: { getBusyPubkeys: async () => new Set<string>(), getActiveCalls: async () => [] },
      roles: { getRoles: async () => ({ roles: DEFAULT_ROLES }) },
      identity,
    } as unknown as Services
  }

  beforeAll(async () => {
    // DAMAGED: a number sealed to another row (its AAD names Maria) and a name
    // that is not a seal at all. BAD_NAME: a sound number, a name that will not open.
    await newUser(DAMAGED, '+34633444555')
    await newUser(BAD_NAME, BAD_NAME_PHONE)
    const [maria] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    await db.update(users).set({ phoneSealed: maria.phoneSealed, nameSealed: 'ab'.repeat(40) }).where(eq(users.pubkey, DAMAGED))
    await db.update(users).set({ nameSealed: 'cd'.repeat(40) }).where(eq(users.pubkey, BAD_NAME))
    // A global role carries no authority inside a hub (#1044): each is a member of the hub rung.
    await db.update(users).set({ hubRoles: [{ hubId: RING_HUB, roleIds: ['role-volunteer'] }] }).where(inArray(users.pubkey, RINGABLE))
  })

  afterAll(async () => {
    await db.update(users).set({ hubRoles: [] }).where(inArray(users.pubkey, [MARIA, JUAN]))
    await db.delete(users).where(inArray(users.pubkey, [DAMAGED, BAD_NAME]))
  })

  it('the instance-wide listing fails closed on the damaged row: the reason ringing no longer reads it', async () => {
    await expect(identity.getUsers()).rejects.toThrow()
  })

  it("a damaged row elsewhere on the instance does not stop another roster's call", async () => {
    const resolved = await resolveRingableVolunteers(ringServices([MARIA, JUAN]), RING_HUB)
    expect(resolved?.available.map(v => v.pubkey).sort()).toEqual([MARIA, JUAN].sort())
    const { phones, unopenable } = await identity.openRingPhones([MARIA, JUAN])
    expect(phones.get(MARIA)).toBe(PHONE)
    expect(phones.get(JUAN)).toBe(OTHER_PHONE)
    expect(unopenable).toEqual([])
  })

  it('presence for a roster holding the damaged rows still answers, and lists them as a call would ring them', async () => {
    const roster = [MARIA, DAMAGED, BAD_NAME]
    const presence = await getHubPresence(ringServices(roster), RING_HUB)
    expect(presence.users.map(u => u.pubkey).sort()).toEqual([...roster].sort())
    expect(presence.users.every(u => u.status === 'available')).toBe(true)
    expect(presence.availableVolunteers).toBe(roster.length)
  })

  it('the seal-free listing every non-display decision reads lists the damaged rows, and carries no name or number', async () => {
    const { users: everyone } = await identity.listUserFacts()
    for (const pubkey of RINGABLE) expect(everyone.some(u => u.pubkey === pubkey)).toBe(true)
    const damaged = everyone.find(u => u.pubkey === DAMAGED)
    expect(damaged?.hasPhone).toBe(true)
    expect(damaged).not.toHaveProperty('name')
    expect(damaged).not.toHaveProperty('phone')
    expect(damaged).not.toHaveProperty('encryptedSecretKey')

    // Under a hub, only its members, each scoped to their assignment in it — as getUsers(hubId).
    const { users: members } = await identity.listUserFacts(RING_HUB)
    expect(members.map(u => u.pubkey).sort()).toEqual([...RINGABLE].sort())
    expect(members.every(u => u.hubRoles?.every(hr => hr.hubId === RING_HUB))).toBe(true)
  })

  it("a damaged row in the roster itself costs only that volunteer's phone leg", async () => {
    const roster = [MARIA, DAMAGED, BAD_NAME]
    const resolved = await resolveRingableVolunteers(ringServices(roster), RING_HUB)
    // Everyone stays in the ring set: choosing who rings opened no seal, and
    // DAMAGED can still answer in the app.
    expect(resolved?.available.map(v => v.pubkey).sort()).toEqual([...roster].sort())
    expect(resolved?.available.every(v => v.hasPhone)).toBe(true)

    // The phone legs open each number on its own. DAMAGED's does not open: it
    // is reported, not dialled and not replaced by anything, and the rest open.
    const { phones, unopenable } = await identity.openRingPhones(roster)
    expect(unopenable).toEqual([DAMAGED])
    expect(phones.has(DAMAGED)).toBe(false)
    expect(phones.get(MARIA)).toBe(PHONE)
    expect(phones.get(BAD_NAME)).toBe(BAD_NAME_PHONE)
  })
})

describe('the phone is kept only while the call preference rings the PSTN', () => {
  it('switching to browser clears the stored phone, and the preference of `both` keeps it', async () => {
    await identity.updateUser(MARIA, { callPreference: 'both' }, true)
    expect((await identity.getUserInternal(MARIA))?.phone).toBe(PHONE)

    await identity.updateUser(MARIA, { callPreference: 'browser' }, true)
    const [row] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    expect(row.phoneSealed).toBeNull()
    expect(await rawUser(MARIA)).not.toContain('611222333')
    expect((await identity.getUserInternal(MARIA))?.phone).toBe('')
  })

  it('a phone sent in the same request as the move off the PSTN is not stored', async () => {
    await identity.updateUser(MARIA, { callPreference: 'browser', phone: PHONE }, true)
    const [row] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    expect(row.phoneSealed).toBeNull()
  })

  it('a phone sent to a browser-only user is judged against the stored preference and not stored', async () => {
    await identity.updateUser(MARIA, { phone: PHONE }, true)
    const [row] = await db.select().from(users).where(eq(users.pubkey, MARIA))
    expect(row.callPreference).toBe('browser')
    expect(row.phoneSealed).toBeNull()
  })

  it('moving back to the PSTN with a number stores it again', async () => {
    await identity.updateUser(MARIA, { callPreference: 'phone', phone: PHONE }, true)
    expect((await identity.getUserInternal(MARIA))?.phone).toBe(PHONE)
  })
})

describe('device push and VoIP tokens are sealed at rest', () => {
  it('a raw dump of the devices row holds no plaintext token', async () => {
    await identity.registerDevice(MARIA, { platform: 'android', pushToken: PUSH, wakeKeyPublic: 'ab'.repeat(32), deviceName: 'Pixel' })
    await identity.registerVoipToken(MARIA, { platform: 'android', voipToken: VOIP })
    const dump = await rawDevices(MARIA)
    expect(dump).not.toContain(PUSH)
    expect(dump).not.toContain(VOIP)
    expect(dump).not.toContain('PROBE')
    const [row] = await db.select().from(devices).where(eq(devices.pubkey, MARIA))
    expect(row.pushTokenSealed).toBeTruthy()
    expect(row.voipTokenSealed).toBeTruthy()
    expect(openPushToken(row.pushTokenSealed as string, row.id, KEK)).toBe(PUSH)
  })

  it('a push send still reads the decrypted token, and VoIP push the decrypted VoIP token', async () => {
    const { devices: listed } = await identity.getDevices(MARIA)
    expect(listed).toHaveLength(1)
    expect(listed[0].pushToken).toBe(PUSH)
    const { devices: voip } = await identity.getVoipTokens([MARIA])
    expect(voip).toEqual([{ pubkey: MARIA, platform: 'android', voipToken: VOIP }])
  })

  it('registering the same token again updates the device it belongs to instead of adding one', async () => {
    await identity.registerDevice(MARIA, { platform: 'android', pushToken: PUSH, wakeKeyPublic: 'cd'.repeat(32) })
    const rows = await db.select().from(devices).where(eq(devices.pubkey, MARIA))
    expect(rows).toHaveLength(1)
    expect(rows[0].wakeKeyPublic).toBe('cd'.repeat(32))
  })

  it('a token a provider reported stale removes its device though it is sealed', async () => {
    expect(await identity.cleanupDevices(MARIA, ['some-other-token'])).toEqual({ removed: 0 })
    expect(await identity.cleanupDevices(MARIA, [PUSH])).toEqual({ removed: 1 })
    expect(await db.select().from(devices).where(eq(devices.pubkey, MARIA))).toHaveLength(0)
  })

  it('a token copied onto another device\'s row fails to open, as an error naming that device', async () => {
    await identity.registerDevice(MARIA, { platform: 'ios', pushToken: PUSH })
    await identity.registerDevice(JUAN, { platform: 'ios', pushToken: `${PUSH}-juan` })
    const [maria] = await db.select().from(devices).where(eq(devices.pubkey, MARIA))
    const [juan] = await db.select().from(devices).where(eq(devices.pubkey, JUAN))
    await db.update(devices).set({ pushTokenSealed: maria.pushTokenSealed }).where(eq(devices.id, juan.id))
    await expect(identity.getDevices(JUAN)).rejects.toThrow(juan.id)
    await db.update(devices).set({ voipTokenSealed: sealPushToken('x', maria.id, KEK) }).where(eq(devices.id, juan.id))
    await expect(identity.getVoipTokens([JUAN])).rejects.toThrow(juan.id)
  })

  it('clearing the VoIP token removes the sealed value', async () => {
    await identity.deleteVoipToken(JUAN)
    const [juan] = await db.select().from(devices).where(eq(devices.pubkey, JUAN))
    expect(juan.voipTokenSealed).toBeNull()
  })
})

describe('the boot re-seal and the downgrade path (#2181)', () => {
  it('seals a plaintext phone and tokens an older release wrote, and leaves nothing behind in the clear', async () => {
    // Rows as the previous release wrote them: plaintext in the legacy columns. The
    // refusing trigger is disabled for this setup only — it is what stops a pod from
    // writing them now.
    await newUser(LEGACY, '')
    await newUser(LEGACY_BROWSER, '')
    const legacyName = `Legacy Name ${rand}`
    const legacyDeviceName = `Legacy Device ${rand}`
    const legacyInvitee = `Legacy Invitee ${rand}`
    const legacyInvite = `legacy-invite-${rand}`
    await db.execute(sql`ALTER TABLE users DISABLE TRIGGER users_refuse_plaintext_identity`)
    await db.execute(sql`ALTER TABLE devices DISABLE TRIGGER devices_refuse_plaintext_details`)
    await db.execute(sql`ALTER TABLE invite_codes DISABLE TRIGGER invite_codes_refuse_plaintext_contact`)
    try {
      await db.execute(sql`UPDATE users SET phone = ${'+34655000111'}, display_name = ${legacyName}, name_sealed = NULL WHERE pubkey = ${LEGACY}`)
      await db.execute(sql`UPDATE users SET phone = ${'+34655000222'}, call_preference = 'browser' WHERE pubkey = ${LEGACY_BROWSER}`)
      await db.execute(sql`INSERT INTO devices (id, pubkey, platform, push_token, voip_token, device_name) VALUES (${`legacy-dev-${rand}`}, ${LEGACY}, 'ios', ${'apns-legacy-token'}, ${'voip-legacy-token'}, ${legacyDeviceName})`)
      await db.execute(sql`INSERT INTO invite_codes (code, name, phone, expires_at) VALUES (${legacyInvite}, ${legacyInvitee}, ${'+34655000333'}, now() + interval '1 day')`)
    } finally {
      await db.execute(sql`ALTER TABLE users ENABLE TRIGGER users_refuse_plaintext_identity`)
      await db.execute(sql`ALTER TABLE devices ENABLE TRIGGER devices_refuse_plaintext_details`)
      await db.execute(sql`ALTER TABLE invite_codes ENABLE TRIGGER invite_codes_refuse_plaintext_contact`)
    }

    const first = await identity.sealStoredContactDetails()
    expect(first.users).toBeGreaterThanOrEqual(2)
    expect(first.devices).toBeGreaterThanOrEqual(1)
    expect(first.invites).toBeGreaterThanOrEqual(1)

    const dumpLegacy = await rawUser(LEGACY)
    expect(dumpLegacy).not.toContain('655000111')
    expect(dumpLegacy).not.toContain(legacyName)
    expect(JSON.parse(dumpLegacy).phone).toBeNull()
    expect(JSON.parse(dumpLegacy).display_name).toBeNull()
    const opened = await identity.getUserInternal(LEGACY)
    expect(opened?.phone).toBe('+34655000111')
    expect(opened?.name).toBe(legacyName)

    // The invite's name and phone move into one seal bound to its code, and still open.
    const inviteDump = (await db.execute(sql`SELECT to_jsonb(i)::text AS j FROM invite_codes i WHERE code = ${legacyInvite}`)) as unknown as { j: string }[]
    expect(inviteDump[0].j).not.toContain(legacyInvitee)
    expect(inviteDump[0].j).not.toContain('655000333')
    expect((await identity.validateInvite(legacyInvite)).name).toBe(legacyInvitee)
    await db.execute(sql`DELETE FROM invite_codes WHERE code = ${legacyInvite}`)

    // A browser-only volunteer's number is dropped, not sealed.
    const [browser] = await db.select().from(users).where(eq(users.pubkey, LEGACY_BROWSER))
    expect(browser.phoneSealed).toBeNull()
    expect(await rawUser(LEGACY_BROWSER)).not.toContain('655000222')

    const dumpDevice = await rawDevices(LEGACY)
    expect(dumpDevice).not.toContain('apns-legacy-token')
    expect(dumpDevice).not.toContain('voip-legacy-token')
    expect(dumpDevice).not.toContain(legacyDeviceName)
    expect((await identity.listDevices(LEGACY)).map(d => d.deviceName)).toEqual([legacyDeviceName])
    const { devices: listed } = await identity.getDevices(LEGACY)
    expect(listed.map(d => d.pushToken)).toEqual(['apns-legacy-token'])
    expect((await identity.getVoipTokens([LEGACY])).devices[0].voipToken).toBe('voip-legacy-token')

    // Idempotent: nothing left to seal.
    const second = await identity.sealStoredContactDetails()
    expect(second.users).toBe(0)
    expect(second.devices).toBe(0)
    expect(second.invites).toBe(0)
  })

  it('the database refuses a plaintext write to a legacy column rather than storing it', async () => {
    expect(await refusal(sql`UPDATE users SET phone = ${'+34600999888'} WHERE pubkey = ${MARIA}`)).toMatch(/is sealed|are sealed/)
    expect(await refusal(sql`INSERT INTO devices (id, pubkey, platform, push_token) VALUES (${`refused-${rand}`}, ${MARIA}, 'ios', ${'plain-token'})`)).toMatch(/is sealed|are sealed/)
    expect(await refusal(sql`UPDATE devices SET voip_token = ${'plain-voip'} WHERE pubkey = ${MARIA}`)).toMatch(/is sealed|are sealed/)
    expect(await refusal(sql`UPDATE users SET display_name = ${'Plain Name'} WHERE pubkey = ${MARIA}`)).toMatch(/is sealed|are sealed/)
    expect(await refusal(sql`UPDATE devices SET device_name = ${'Plain Device'} WHERE pubkey = ${MARIA}`)).toMatch(/is sealed|are sealed/)
    expect(await refusal(sql`INSERT INTO invite_codes (code, name, expires_at) VALUES (${`refused-invite-${rand}`}, ${'Plain Invitee'}, now())`)).toMatch(/is sealed|are sealed/)
    expect(await refusal(sql`INSERT INTO invite_codes (code, phone, expires_at) VALUES (${`refused-invite2-${rand}`}, ${'+34600999777'}, now())`)).toMatch(/is sealed|are sealed/)
    // The boot re-seal's own NULLing, and an empty value, are allowed.
    await db.execute(sql`UPDATE users SET phone = NULL WHERE pubkey = ${MARIA}`)
    await db.execute(sql`UPDATE users SET phone = '' WHERE pubkey = ${MARIA}`)
    await db.execute(sql`UPDATE users SET display_name = NULL WHERE pubkey = ${MARIA}`)
  })
})
