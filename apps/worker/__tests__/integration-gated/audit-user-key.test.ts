/**
 * Issue #1684 (item 3): the per-user audit key (CRYPTO_ARCHITECTURE.md →
 * packages/crypto/src/audit_key.rs) must be WIRED, not just implemented.
 * `ErasureService.upsertAuditUserKey` had no caller, so no `audit_user_keys`
 * row was ever created, `LABEL_AUDIT_DETAILS` encryption never happened, and
 * the erasure-time key deletion shredded nothing.
 *
 * Proven here against real PostgreSQL with the real service wiring:
 *
 *  1. A user's first audit entry creates their `audit_user_keys` row, the key
 *     HPKE-wrapped to each admin under LABEL_AUDIT_USER_KEY_WRAP (AAD binds
 *     the wrap to the user, matching audit_key.rs).
 *  2. The entry's `details` are encrypted at rest under LABEL_AUDIT_DETAILS
 *     (AAD binds ciphertext to user AND entry id) — the stored row does not
 *     contain the plaintext.
 *  3. An admin holding the X25519 secret unwraps the key and decrypts the
 *     details offline — the byte-for-byte E2EE property.
 *  4. The API read path (list) returns decrypted details, so clients and the
 *     hash-chain recomputation contract are unchanged.
 *  5. verifyChain validates a chain containing encrypted entries.
 *  6. Destroying the key row makes the details permanently undecryptable
 *     (crypto-shredding) — via the raw decrypt path AND the service read path.
 *  7. `system` entries are never encrypted (no user key exists for them).
 *  8. createServices — the production construction path — arms all of it.
 *  8b. A key stored before any admin recipient existed gets its admin envelopes
 *     backfilled by the next write once one does.
 *  9. Erasure is final: no write after (or racing) executeErasure re-mints the
 *     shredded key or seals anything under it — the entry is anonymised
 *     instead, and the chain still verifies.
 *
 * Requires postgres at DATABASE_URL. Own database, dropped on teardown.
 */
// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'
import '../mocks/llamenos-crypto-ffi'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { shapeOpen, symmetricDecrypt } from '@llamenos/crypto/ffi'
import { hexToBytes, utf8ToBytes } from '@shared/encoding'
import { LABEL_AUDIT_DETAILS } from '@shared/crypto-labels'
import * as schema from '../../db/schema'
import { AuditService, computeEntryHash } from '../../services/audit'
import { ErasureService } from '../../services/erasure'
import { auditKeyLockKey } from '../../services/erased-actors'
import { erasedActorMarker } from '../../lib/crypto'
import { freshHubDb, reader } from './hub-shred-helpers'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const fresh = freshHubDb('audit_user_key')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

const SERVER_SECRET_HEX = 'ef'.repeat(32)
/** HMAC_SECRET: keys the erased-actor marker. */
const HMAC_SECRET_HEX = '1a'.repeat(32)

/** The actors the tests below log as: real users, because an append for an unknown actor is refused (#3672). */
const SEEDED_ACTORS = ['aa', 'bb', 'cd', 'cc', 'dd', 'ee', 'b1', 'ff'].map((b) => b.repeat(32))
beforeAll(async () => {
  await fresh.db
    .insert(schema.users)
    .values(SEEDED_ACTORS.map((pubkey) => ({ pubkey })))
    .onConflictDoNothing()
}, 60_000)

/** The audit-details ciphertext marker written into the JSONB details column. */
const MARKER = '$encrypted'

function wiredAudit(adminPubkeys: string[]) {
  const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
  return new AuditService(fresh.db, {
    serverSecret: hexToBytes(SERVER_SECRET_HEX),
    resolveAdminRecipients: async () => adminPubkeys,
    keyStore: erasure,
  })
}

/** Read the raw stored row — what a database snapshot attacker would see. */
async function rawEntry(id: string) {
  const [row] = await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.id, id))
  return row
}

async function keyRow(userPubkey: string) {
  const [row] = await fresh.db
    .select()
    .from(schema.auditUserKeys)
    .where(eq(schema.auditUserKeys.userPubkey, userPubkey))
  return row
}

/** The offline admin path: unwrap the audit key from its envelope. */
function unwrapAuditKey(admin: ReturnType<typeof reader>, envelope: { enc: string; ct: string }, userPubkey: string): Uint8Array {
  return shapeOpen('audit-user-key', admin.secret, [userPubkey], envelope)
}

/** audit_key.rs-compatible details decryption: nonce_hex:ciphertext_hex. */
function openDetails(auditKey: Uint8Array, encrypted: string, userPubkey: string, entryId: string): string {
  const [nonceHex, ctHex] = encrypted.split(':')
  const data = new Uint8Array([...hexToBytes(nonceHex!), ...hexToBytes(ctHex!)])
  return new TextDecoder().decode(
    symmetricDecrypt(auditKey, data, utf8ToBytes(`${LABEL_AUDIT_DETAILS}:${userPubkey}:${entryId}`)),
  )
}

describe('per-user audit key — wired', () => {
  it('creates the audit_user_keys row on a user\'s first entry and encrypts details at rest', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const user = 'aa'.repeat(32)
    const details = { noteId: 'n-secret-1', topic: 'call-xyz' }

    const entry = await audit.log('noteCreated', user, details, 'hub-ak-1')

    // The row exists — fails today: upsertAuditUserKey has no caller.
    const key = await keyRow(user)
    expect(key).toBeTruthy()
    const envelopes = key!.adminEnvelopes as Array<{ pubkey: string; enc: string; ct: string }>
    expect(envelopes.map((e) => e.pubkey)).toContain(admin.pubkey)

    // Details at rest are the encrypted marker, not the plaintext.
    const stored = await rawEntry(entry.id)
    const storedDetails = stored!.details as Record<string, unknown>
    expect(typeof storedDetails[MARKER]).toBe('string')
    expect(JSON.stringify(storedDetails)).not.toContain('n-secret-1')
    expect(JSON.stringify(storedDetails)).not.toContain('call-xyz')

    // The log() return contract is unchanged: callers get their plaintext back.
    expect(entry.details).toEqual(details)
  })

  it('an admin unwraps the key and decrypts the details offline (audit_key.rs format)', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const user = 'bb'.repeat(32)

    const entry = await audit.log('callAnswered', user, { topic: 'call-secret-2' }, 'hub-ak-1')

    const key = await keyRow(user)
    const envelopes = key!.adminEnvelopes as Array<{ pubkey: string; enc: string; ct: string }>
    const auditKey = unwrapAuditKey(admin, envelopes[0]!, user)
    expect(auditKey).toHaveLength(32)

    const stored = await rawEntry(entry.id)
    const marker = (stored!.details as Record<string, string>)[MARKER]!
    const plaintext = openDetails(auditKey, marker, user, entry.id)
    expect(JSON.parse(plaintext)).toEqual({ topic: 'call-secret-2' })
  })

  it('list() names the window it cut — the page and limit auditListResponseSchema requires (#2521)', async () => {
    const audit = wiredAudit([reader().pubkey])
    const user = 'cd'.repeat(32)
    for (let i = 0; i < 3; i++) await audit.log('shiftCreated', user, { shiftId: `window-${i}` }, 'hub-ak-window')

    expect(await audit.list('hub-ak-window', { limit: 2, page: 2 })).toMatchObject({ total: 3, page: 2, limit: 2 })
    expect((await audit.list('hub-ak-window', { limit: 2, page: 2 })).entries).toHaveLength(1)
    // An offset-addressed caller still gets the page its offset falls on.
    expect(await audit.list('hub-ak-window', { limit: 2, offset: 2 })).toMatchObject({ page: 2, limit: 2 })
    expect(await audit.list('hub-ak-window')).toMatchObject({ page: 1, limit: 50 })
  })

  it('list() returns decrypted details; entryHash commits to the plaintext', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const user = 'cc'.repeat(32)
    const details = { shiftId: 'shift-secret-3' }

    const entry = await audit.log('shiftCreated', user, details, 'hub-ak-2')

    const { entries } = await audit.list('hub-ak-2')
    const listed = entries.find((e) => e.id === entry.id)
    expect(listed).toBeTruthy()
    expect(listed!.details).toEqual(details)

    // Client-side recomputation (tests/integrity-helpers, audit-integrity
    // BDD) hashes the API-visible details and must match the stored hash.
    const stored = await rawEntry(entry.id)
    const createdAt = stored!.createdAt instanceof Date ? stored!.createdAt.toISOString() : String(stored!.createdAt)
    expect(
      computeEntryHash({
        id: entry.id,
        action: 'shiftCreated',
        actorPubkey: user,
        createdAt,
        details,
        previousEntryHash: stored!.previousEntryHash,
      }),
    ).toBe(stored!.entryHash)
  })

  it('verifyChain validates a chain containing encrypted entries', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const user = 'dd'.repeat(32)

    await audit.log('userAdded', user, { name: 'secret-name-4' }, 'hub-ak-3')
    await audit.log('login', user, {}, 'hub-ak-3')
    await audit.log('callMissed', 'system', { topic: 'sys-1' }, 'hub-ak-3')

    const result = await audit.verifyFullChain('hub-ak-3')
    expect(result.valid).toBe(true)
    expect(result.checkedEntries).toBe(3)
  })

  it('destroying the key row makes the details permanently undecryptable', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const user = 'ee'.repeat(32)

    const entry = await audit.log('noteCreated', user, { noteId: 'n-shred-5' }, 'hub-ak-4')
    const stored = await rawEntry(entry.id)
    const marker = (stored!.details as Record<string, string>)[MARKER]!

    // Sanity: admin CAN read it before the shred.
    const keyBefore = await keyRow(user)
    const envBefore = (keyBefore!.adminEnvelopes as Array<{ enc: string; ct: string }>)[0]!
    const auditKey = unwrapAuditKey(admin, envBefore, user)
    expect(JSON.parse(openDetails(auditKey, marker, user, entry.id))).toEqual({ noteId: 'n-shred-5' })

    // The shred: erasure deletes the audit_user_keys row (erasure.ts).
    await fresh.db.delete(schema.auditUserKeys).where(eq(schema.auditUserKeys.userPubkey, user))
    expect(await keyRow(user)).toBeUndefined()

    // Any key an attacker might hold is wrong; AES-GCM refuses the ciphertext.
    const wrongKey = new Uint8Array(32)
    crypto.getRandomValues(wrongKey)
    expect(() => openDetails(wrongKey, marker, user, entry.id)).toThrow()

    // The service read path no longer returns the plaintext either.
    const { entries } = await audit.list('hub-ak-4')
    const listed = entries.find((e) => e.id === entry.id)
    expect(JSON.stringify(listed!.details)).not.toContain('n-shred-5')

    // And chain verification refuses to vouch for an entry it cannot read.
    const verify = await audit.verifyChain('hub-ak-4')
    expect(verify.valid).toBe(false)
    expect(verify.firstBrokenEntry?.reason).toContain('undecryptable')
  })

  it('with no admin recipient the entry is still written, encrypted at rest, and readable via the service', async () => {
    const audit = wiredAudit([])
    const user = 'ee'.repeat(32)

    // Must not throw: a bootstrap-time audit write cannot depend on an admin
    // recipient existing yet.
    const entry = await audit.log('noteCreated', user, { noteId: 'n-norecip-7' }, 'hub-ak-6')

    const stored = await rawEntry(entry.id)
    expect(typeof (stored!.details as Record<string, unknown>)[MARKER]).toBe('string')
    expect(JSON.stringify(stored!.details)).not.toContain('n-norecip-7')
    expect((await keyRow(user))!.adminEnvelopes).toEqual([])

    const { entries } = await audit.list('hub-ak-6')
    expect(entries.find((e) => e.id === entry.id)?.details).toEqual({ noteId: 'n-norecip-7' })
  })

  it('backfills admin envelopes once a recipient exists, so the offline unwrap path is not lost', async () => {
    const admin = reader()
    const user = 'b1'.repeat(32)
    let recipients: string[] = []
    const audit = new AuditService(fresh.db, {
      serverSecret: hexToBytes(SERVER_SECRET_HEX),
      resolveAdminRecipients: async () => recipients,
      keyStore: new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX),
    })

    // First entry predates any admin recipient: key stored with no envelopes.
    const first = await audit.log('noteCreated', user, { noteId: 'n-backfill-1' }, 'hub-ak-10')
    expect((await keyRow(user))!.adminEnvelopes).toEqual([])

    // Still no recipient: a later write leaves the row alone.
    await audit.log('login', user, {}, 'hub-ak-10')
    expect((await keyRow(user))!.adminEnvelopes).toEqual([])

    // An admin registers; the next write repairs the row.
    recipients = [admin.pubkey]
    await audit.log('login', user, {}, 'hub-ak-10')
    const envelopes = (await keyRow(user))!.adminEnvelopes as Array<{ pubkey: string; enc: string; ct: string }>
    expect(envelopes.map((e) => e.pubkey)).toEqual([admin.pubkey])

    // The admin unwraps offline and reads the entry written BEFORE the backfill.
    const auditKey = unwrapAuditKey(admin, envelopes[0]!, user)
    const marker = (await rawEntry(first.id))!.details as Record<string, string>
    expect(JSON.parse(openDetails(auditKey, marker[MARKER]!, user, first.id))).toEqual({ noteId: 'n-backfill-1' })

    // Compare-and-set: a row that already has envelopes is never rewritten.
    const other = reader()
    recipients = [other.pubkey]
    await audit.log('login', user, {}, 'hub-ak-10')
    expect(((await keyRow(user))!.adminEnvelopes as Array<{ pubkey: string }>).map((e) => e.pubkey)).toEqual([admin.pubkey])
  })

  it('never encrypts system entries and never creates a key row for them', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])

    const entry = await audit.log('callMissed', 'system', { topic: 'sys-secret-6' }, 'hub-ak-5')

    const stored = await rawEntry(entry.id)
    expect(stored!.details).toEqual({ topic: 'sys-secret-6' })
    expect(await keyRow('system')).toBeUndefined()
  })

  it('production wiring: createServices arms the audit key path when SERVER_SECRET is set', async () => {
    const { createServices } = await import('../../services')
    const admin = reader()
    await fresh.db.insert(schema.users).values({
      pubkey: admin.pubkey,
      roles: ['role-super-admin'],
      active: true,
    })
    await fresh.db.insert(schema.devices).values({
      pubkey: admin.pubkey,
      platform: 'test',
      x25519Pubkey: admin.pubkey,
    })

    const services = createServices(fresh.db, {
      hmacSecret: HMAC_SECRET_HEX,
      serverKek: 'c'.repeat(64),
      env: {
        ENVIRONMENT: 'test',
        SERVER_SECRET: SERVER_SECRET_HEX,
      },
    })

    const user = 'ff'.repeat(32)
    const entry = await services.audit.log('noteCreated', user, { noteId: 'n-wired-7' }, 'hub-ak-6')

    // Fails today: nothing calls upsertAuditUserKey.
    expect(await keyRow(user)).toBeTruthy()
    const stored = await rawEntry(entry.id)
    expect(JSON.stringify(stored!.details)).not.toContain('n-wired-7')

    const { entries } = await services.audit.list('hub-ak-6')
    expect(entries.find((e) => e.id === entry.id)!.details).toEqual({ noteId: 'n-wired-7' })
  })

  it('erasure deletes the key row (crypto-shredding) inside the user-erasure transaction', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const user = 'ab'.repeat(32)

    // The user must exist for the erasure transaction's user-row update.
    await fresh.db.insert(schema.users).values({ pubkey: user })
    await audit.log('noteCreated', user, { noteId: 'n-erasure-8' }, 'hub-ak-7')
    expect(await keyRow(user)).toBeTruthy()

    // ErasureService.executeErasure is the production path; it needs a full
    // request row. The key deletion itself is a single statement inside that
    // transaction — drive it through the real service method that owns it.
    const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
    await erasure.destroyAuditUserKey(user)

    expect(await keyRow(user)).toBeUndefined()
    const stored = await fresh.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actorPubkey, user))
    // Entries remain (audit floor), but the key is gone.
    expect(stored.length).toBeGreaterThan(0)
  })

  it('a write after executeErasure mints no new key and is stored anonymised', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
    const user = 'ac'.repeat(32)
    const hub = 'hub-ak-8'
    await fresh.db.insert(schema.users).values({ pubkey: admin.pubkey })

    await fresh.db.insert(schema.users).values({ pubkey: user })
    await audit.log('noteCreated', user, { noteId: 'n-pre-erasure-9' }, hub)
    expect(await keyRow(user)).toBeTruthy()

    await erasure.executeErasure(user, admin.pubkey, 'test erasure', audit)
    expect(await keyRow(user)).toBeUndefined()

    // An in-flight request finishing after the erasure: before the fix this
    // created a brand-new audit_user_keys row for the erased pubkey.
    const late = await audit.log('noteCreated', user, { noteId: 'n-post-erasure-9' }, hub)

    expect(await keyRow(user)).toBeUndefined()
    expect(late.actorPubkey).toBe('[erased]')
    expect(late.details).toBeNull()
    const stored = await rawEntry(late.id)
    expect(stored!.actorPubkey).toBe('[erased]')
    expect(stored!.details).toBeNull()
    expect(stored!.erasedAt).toBeTruthy()

    // No row for the erased user carries their pubkey, and nothing is
    // sealed under the destroyed key — so the chain still verifies.
    const byUser = await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.actorPubkey, user))
    expect(byUser).toHaveLength(0)
    const verify = await audit.verifyFullChain(hub)
    expect(verify.valid).toBe(true)
    expect(verify.checkedEntries).toBe(2)
  })

  describe('an erased actor is remembered after the user row is gone (#3672)', () => {
    async function erasedMarkers() {
      return await fresh.db.select().from(schema.erasedActors)
    }

    it('delete-mode erasure leaves a keyed marker, and a later append mints no key and starts no chain', async () => {
      const admin = reader()
      const audit = wiredAudit([admin.pubkey])
      const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
      const user = '5a'.repeat(32)
      const hub = 'hub-ak-3672-delete'

      await fresh.db.insert(schema.users).values({ pubkey: admin.pubkey })
      await fresh.db.insert(schema.users).values({ pubkey: user })
      await audit.log('noteCreated', user, { noteId: 'n-before-delete' }, hub)
      expect(await keyRow(user)).toBeTruthy()

      await erasure.executeErasure(user, admin.pubkey, 'admin delete', audit, 'delete')

      // The row is gone — the state in which the erased check used to answer "no".
      expect(await fresh.db.select().from(schema.users).where(eq(schema.users.pubkey, user))).toHaveLength(0)
      expect(await keyRow(user)).toBeUndefined()

      // In its place: the keyed hash, never the pubkey the erasure removed.
      const markers = await erasedMarkers()
      expect(markers.map((m) => m.actorHash)).toContain(erasedActorMarker(user, HMAC_SECRET_HEX))
      expect(JSON.stringify(markers)).not.toContain(user)

      // An in-flight write naming the deleted account: no key, no entry that names them.
      const late = await audit.log('noteCreated', user, { noteId: 'n-after-delete' }, hub)

      expect(await keyRow(user)).toBeUndefined()
      expect(late.actorPubkey).toBe('[erased]')
      expect(late.details).toBeNull()
      const stored = await rawEntry(late.id)
      expect(stored!.actorPubkey).toBe('[erased]')
      expect(stored!.details).toBeNull()
      expect(stored!.erasedAt).toBeTruthy()
      expect(await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.actorPubkey, user))).toHaveLength(0)
      expect((await audit.verifyFullChain(hub)).valid).toBe(true)
    })

    it('an actor that never existed is refused with a named error, and nothing is created for it', async () => {
      const audit = wiredAudit([reader().pubkey])
      const ghost = '5b'.repeat(32)
      const hub = 'hub-ak-3672-ghost'

      await expect(audit.log('noteCreated', ghost, { noteId: 'n-ghost' }, hub)).rejects.toMatchObject({
        name: 'UnknownAuditActorError',
        status: 403,
      })

      expect(await keyRow(ghost)).toBeUndefined()
      expect(await fresh.db.select().from(schema.auditLog).where(eq(schema.auditLog.hubId, hub))).toHaveLength(0)
      expect(await erasedMarkers()).not.toContainEqual(expect.objectContaining({ actorHash: erasedActorMarker(ghost, HMAC_SECRET_HEX) }))
    })

    it('ensureAuditUserKey refuses an unknown actor and never calls the key factory', async () => {
      const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
      const ghost = '5c'.repeat(32)
      const create = vi.fn(async () => ({ encryptedKey: 'unused', adminEnvelopes: [] }))

      await expect(erasure.ensureAuditUserKey(ghost, create)).rejects.toMatchObject({ name: 'UnknownAuditActorError' })
      expect(create).not.toHaveBeenCalled()
      expect(await keyRow(ghost)).toBeUndefined()
    })

    it('system appends need no user row and are unaffected', async () => {
      const audit = wiredAudit([reader().pubkey])
      const entry = await audit.log('callMissed', 'system', { topic: 'sys-3672' }, 'hub-ak-3672-system')
      expect(entry.actorPubkey).toBe('system')
      expect(entry.details).toEqual({ topic: 'sys-3672' })
    })

    it('a registered non-user actor (a firehose agent) still logs, with a key of its own', async () => {
      const audit = wiredAudit([reader().pubkey])
      const agent = '5d'.repeat(32)
      const hub = 'hub-ak-3672-agent'
      await fresh.db.insert(schema.hubs).values({ id: hub, name: hub, slug: hub, createdBy: 'seed' }).onConflictDoNothing()
      await fresh.db.insert(schema.firehoseConnections).values({
        id: 'fh-3672',
        hubId: hub,
        reportTypeId: 'rt',
        agentPubkey: agent,
        sealedAgentKey: 'sealed',
      })

      const entry = await audit.log('firehoseReportExtracted', agent, { clusterId: 'c' }, hub)

      expect(entry.actorPubkey).toBe(agent)
      expect(await keyRow(agent)).toBeTruthy()
    })

    it('without HMAC_SECRET the standing of a row-less actor is an error, not a guess', async () => {
      const erasure = new ErasureService(fresh.db)
      await expect(
        fresh.db.transaction((tx) => erasure.auditActorStanding(tx, '5e'.repeat(32))),
      ).rejects.toThrow(/HMAC_SECRET/)
    })
  })

  it('ensureAuditUserKey refuses to re-create a shredded key for an erased user', async () => {
    const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
    const user = 'ad'.repeat(32)
    await fresh.db.insert(schema.users).values({ pubkey: user, status: 'erased' })

    const create = vi.fn(async () => ({ encryptedKey: 'unused', adminEnvelopes: [] }))
    expect(await erasure.ensureAuditUserKey(user, create)).toBeNull()
    expect(create).not.toHaveBeenCalled()
    expect(await keyRow(user)).toBeUndefined()
  })

  it('an append holding the audit-key lock commits before the erasure shreds, and the erasure rewrites it', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
    const user = 'ae'.repeat(32)
    const hub = 'hub-ak-9'
    await fresh.db.insert(schema.users).values({ pubkey: admin.pubkey })

    await fresh.db.insert(schema.users).values({ pubkey: user })
    await audit.log('login', user, {}, hub)

    // Stand in for an AuditService.log append that is mid-transaction when
    // the erasure starts: it holds the shared audit-key lock, has seen the
    // user as active, and has written its row but not committed.
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let held!: () => void
    const holding = new Promise<void>((resolve) => { held = resolve })
    let sawStanding: string | undefined
    const racingId = crypto.randomUUID()
    const append = fresh.db.transaction(async (tx) => {
      sawStanding = (await erasure.lockAuditActor(user, tx)).standing
      await tx.insert(schema.auditLog).values({
        id: racingId,
        hubId: hub,
        action: 'noteCreated',
        actorPubkey: user,
        details: { noteId: 'n-racing-10' },
        previousEntryHash: null,
        entryHash: '0'.repeat(64),
      })
      held()
      await gate
    })

    let erasureDone = false
    let erasing: Promise<void> | undefined
    try {
      // The erasure starts only once the append HOLDS the lock — the state this
      // test is about. Started together, the erasure can take the lock first on
      // a slow round trip, and the test would be about the other ordering (#3241).
      await Promise.race([holding, append])
      expect(sawStanding).toBe('active')

      erasing = erasure
        .executeErasure(user, admin.pubkey, 'race', audit)
        .then(() => { erasureDone = true })

      // The erasure must be parked on THIS user's audit-key lock, not past it.
      // pg_locks is cluster-wide and other databases hold advisory locks of
      // their own (in CI, every concurrently running integration file), so the
      // waiter counted is the exclusive one on this key in this database — a
      // bare count passed on a stranger's lock before the erasure had reached
      // this one (#3241). bigint advisory keys are split across classid (high
      // 32 bits) and objid (low 32 bits).
      const key = auditKeyLockKey(user)
      await expect.poll(async () => {
        const [row] = await fresh.db.execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND mode = 'ExclusiveLock'
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND objsubid = 1
            AND classid::bigint = ((hashtext(${key})::bigint >> 32) & 4294967295)
            AND objid::bigint = (hashtext(${key})::bigint & 4294967295)
        `)
        return row?.waiting ?? 0
      }, { timeout: 15_000 }).toBe(1)
      expect(erasureDone).toBe(false)
    } finally {
      // A failed expectation above must not leave the append holding the lock
      // and its connection open past the test: teardown would wait on it.
      release()
    }

    await append
    await erasing

    // The racing row committed first, so the erasure's rewrite caught it.
    const stored = await rawEntry(racingId)
    expect(stored!.actorPubkey).toBe('[erased]')
    expect(stored!.details).toBeNull()
    expect(stored!.erasedAt).toBeTruthy()
    expect(await keyRow(user)).toBeUndefined()
  })

  it('an admin erasing their own account completes, with the erasure entry anonymised', async () => {
    const admin = reader()
    const audit = wiredAudit([admin.pubkey])
    const erasure = new ErasureService(fresh.db, undefined, HMAC_SECRET_HEX)
    const self = 'af'.repeat(32)

    await fresh.db.insert(schema.users).values({ pubkey: self })
    await audit.log('login', self, {}, null)

    // Would deadlock if the userErasureExecuted append ran while the erasure
    // transaction still held this user's audit-key lock.
    await erasure.executeErasure(self, self, 'self', audit)

    const rows = await fresh.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'userErasureExecuted'))
    // Every other erasure in this file is executed by a non-erased admin, so
    // the self-erasure is the only anonymised userErasureExecuted entry.
    const anonymised = rows.filter((r) => r.actorPubkey === '[erased]')
    expect(anonymised).toHaveLength(1)
    expect(anonymised[0]!.details).toBeNull()
    expect(rows.some((r) => r.actorPubkey === self)).toBe(false)
    expect(await keyRow(self)).toBeUndefined()
  })
})
