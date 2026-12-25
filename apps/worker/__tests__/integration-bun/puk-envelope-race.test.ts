/**
 * A late PUK envelope of an abandoned setup attempt never strands the PUK the
 * chain claims (#4083), against real PostgreSQL and the real sigchain lock.
 *
 *   bun test apps/worker/__tests__/integration-bun/puk-envelope-race.test.ts
 *
 * A client stores the generation-1 envelope, then claims the seed with a
 * `puk_epoch`. When the envelope POST times out client-side, the client
 * retries with a NEW seed — but the first request can still be alive on the
 * server, waiting on the per-user sigchain lock. Each case below parks that
 * request on the lock deterministically: a holder transaction takes the lock,
 * the late write is started, the holder waits until PostgreSQL reports the
 * write blocked on it (`pg_blocking_pids`), and only then lets go. No sleeps
 * decide the order.
 *
 * Requires postgres at DATABASE_URL with migrations applied. Everything created
 * here is removed on teardown.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, inArray, sql } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { deviceKeyClaims, pukEnvelopes, sigchainLinks, users } from '../../db/schema'
import { CryptoKeyError, CryptoKeysService, sigchainLockKey } from '../../services/crypto-keys'
import type { AppendSigchainLinkBody, SigchainLinkType } from '@protocol/schemas/sigchain'
import type { SigchainLink } from '@llamenos/crypto/ffi'
import { requireDatabaseUrl } from '../helpers/database-url'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import { shapeOpenMock, type MockHpkeEnvelope } from '../../../../tests/mocks/hpke-mock'
import { createInitialPukMock, createSigchainLinkMock, derivePukSubkeysMock, userInitPayloadMock } from '../../../../tests/mocks/sigchain-mock'

const db = createDatabase(requireDatabaseUrl())
const keys = new CryptoKeysService(db)
const DEVICE_ID = 'puk-race-device'
const LINK_TYPE: Record<string, SigchainLinkType> = { user_init: 'genesis', puk_epoch: 'puk_epoch' }

/** This run's identity device; a fresh one per test, so a rerun never meets an earlier run's rows. */
let id: { seed: Uint8Array; x25519Secret: Uint8Array; user: string; x25519: string; kem: string }

function body(link: SigchainLink): AppendSigchainLinkBody {
  const payload = JSON.parse(link.payloadJson) as Record<string, unknown>
  return {
    seqNo: link.seq,
    linkType: LINK_TYPE[payload.type as string],
    payload,
    signature: link.signature,
    prevHash: link.prevHash,
    hash: link.entryHash,
    signerDeviceId: link.signerDeviceId,
    signerPubkey: link.signerPubkey,
    timestamp: link.timestamp,
  }
}

async function append(payload: Record<string, unknown> | string): Promise<void> {
  const head = (await keys.getSigchain(id.user)).at(-1)
  const link = createSigchainLinkMock(
    id.seed, crypto.randomUUID(), DEVICE_ID, (head?.seqNo ?? 0) + 1, head?.hash ?? null, new Date().toISOString(),
    typeof payload === 'string' ? payload : JSON.stringify(payload),
  )
  await keys.appendSigchainLink(id.user, body(link))
}

/** One setup attempt's generation-1 PUK: its seed, the state the claim names, and its envelope. */
type Attempt = Awaited<ReturnType<typeof createInitialPukMock>>

const attempt = () => createInitialPukMock(id.x25519, DEVICE_ID)
const store = (a: Attempt) => keys.distributePukEnvelopes(id.user, [{ deviceId: DEVICE_ID, generation: 1, envelope: a.envelope, dhPubkey: a.state.dhPubkeyHex }])
const claim = (a: Attempt) => append({ type: 'puk_epoch', generation: 1, signPubkey: a.state.signPubkeyHex, dhPubkey: a.state.dhPubkeyHex })

async function refusal(run: () => Promise<unknown>): Promise<CryptoKeyError> {
  const err = await run().then(() => null, (e: unknown) => e)
  expect(err).toBeInstanceOf(CryptoKeyError)
  return err as CryptoKeyError
}

/**
 * Run `late` while it is parked on the user's sigchain lock: a holder takes the
 * lock, `late` is started (from outside the holder's transaction, as a separate
 * request would be), the holder waits until PostgreSQL reports a backend
 * blocked on it, then commits. Resolves to `late`'s outcome (its error, or null).
 */
async function whileParkedOnTheLock(late: () => Promise<unknown>): Promise<unknown> {
  let locked!: () => void
  const isLocked = new Promise<void>(resolve => { locked = resolve })
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sigchainLockKey(id.user)}))`)
    const [{ pid }] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
    locked()
    const deadline = Date.now() + 5000
    for (;;) {
      const rows = await tx.execute(sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid)) LIMIT 1`)
      if (rows.length > 0) return
      if (Date.now() > deadline) throw new Error('the late write never waited on the sigchain lock')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  })
  await isLocked
  const outcome = late().then(() => null, (e: unknown) => e)
  await holder
  return outcome
}

/** The stored generation-1 envelope opens, for this device, to the seed the chain's puk_epoch claims. */
async function expectStoredEnvelopeOpensToTheClaimedSeed(): Promise<void> {
  const epoch = (await keys.getSigchain(id.user)).find(l => l.linkType === 'puk_epoch')
  expect(epoch).toBeDefined()
  const stored = await keys.getPukEnvelopeForDevice(id.user, DEVICE_ID)
  expect(stored?.generation).toBe(1)
  const seed = await shapeOpenMock('puk-seed', bytesToHex(id.x25519Secret), [DEVICE_ID], stored!.envelope as MockHpkeEnvelope)
  const derived = derivePukSubkeysMock(seed, 1)
  const claimed = epoch!.payload as { generation: number; signPubkey: string; dhPubkey: string }
  expect({ generation: derived.generation, signPubkey: derived.signPubkeyHex, dhPubkey: derived.dhPubkeyHex })
    .toEqual({ generation: claimed.generation, signPubkey: claimed.signPubkey, dhPubkey: claimed.dhPubkey })
}

async function reset(): Promise<void> {
  if (!id) return
  await db.delete(pukEnvelopes).where(eq(pukEnvelopes.userPubkey, id.user))
  await db.delete(sigchainLinks).where(eq(sigchainLinks.userPubkey, id.user))
  await db.delete(deviceKeyClaims).where(inArray(deviceKeyClaims.key, [id.user, id.x25519, id.kem]))
  await db.delete(users).where(eq(users.pubkey, id.user))
}

beforeEach(async () => {
  const seed = randomBytes(32)
  const x25519Secret = randomBytes(32)
  id = {
    seed,
    x25519Secret,
    user: bytesToHex(ed25519.getPublicKey(seed)),
    x25519: bytesToHex(x25519.getPublicKey(x25519Secret)),
    kem: bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey),
  }
  await db.insert(users).values({ pubkey: id.user })
  await append(userInitPayloadMock(id.seed, DEVICE_ID, id.x25519, id.kem))
})

afterEach(reset)

describe('a late envelope of an abandoned setup attempt (#4083)', () => {
  it('landing between the retry\'s envelope and its claim: the claim is refused, and the next attempt finishes with a PUK that opens', async () => {
    const first = await attempt()
    const retry = await attempt()
    await store(retry)

    // The first attempt's envelope, alive on the server after its client gave up, lands now.
    expect(await whileParkedOnTheLock(() => store(first))).toBeNull()

    const refused = await refusal(() => claim(retry))
    expect(refused.status).toBe(409)
    expect(refused.code).toBe('puk_envelope_seed_mismatch')
    expect((await keys.getSigchain(id.user)).map(l => l.linkType)).toEqual(['genesis'])

    // The client's next attempt draws a new seed; its envelope supersedes the stray one.
    const next = await attempt()
    await store(next)
    await claim(next)

    expect((await keys.getSigchain(id.user)).map(l => l.linkType)).toEqual(['genesis', 'puk_epoch'])
    await expectStoredEnvelopeOpensToTheClaimedSeed()
  })

  it('landing after the claim: refused, and the claimed envelope is untouched', async () => {
    const first = await attempt()
    const retry = await attempt()
    await store(retry)
    await claim(retry)

    const late = await whileParkedOnTheLock(() => store(first))
    expect(late).toBeInstanceOf(CryptoKeyError)
    expect((late as CryptoKeyError).status).toBe(409)
    expect((late as CryptoKeyError).code).toBe('puk_seed_not_claimed')

    const stored = await keys.getPukEnvelopeForDevice(id.user, DEVICE_ID)
    expect(stored?.envelope).toEqual(retry.envelope)
    await expectStoredEnvelopeOpensToTheClaimedSeed()
  })

  it('landing before the retry\'s envelope: superseded by it, and the claim goes through', async () => {
    const first = await attempt()
    const retry = await attempt()
    expect(await whileParkedOnTheLock(() => store(first))).toBeNull()
    await store(retry)
    await claim(retry)

    const rows = await db.select().from(pukEnvelopes).where(eq(pukEnvelopes.userPubkey, id.user))
    expect(rows.map(r => r.pukDhPubkey)).toEqual([retry.state.dhPubkeyHex])
    await expectStoredEnvelopeOpensToTheClaimedSeed()
  })

  it('a claimed envelope re-sent byte for byte (an in-place retry) is accepted', async () => {
    const only = await attempt()
    await store(only)
    await claim(only)
    expect(await whileParkedOnTheLock(() => store(only))).toBeNull()
    await expectStoredEnvelopeOpensToTheClaimedSeed()
  })
})
