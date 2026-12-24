/**
 * A device restored from a backup under a new local device id still gets its
 * PUK (#4036), against real PostgreSQL and the real crate, under bun:ffi.
 *
 * MUST run under `bun test` (the addresses come from the crate's
 * `hub_chain::call` `pukAddresses`, through `ffi_hub_chain`):
 *   bun test apps/worker/__tests__/integration-bun/puk-restore.test.ts
 *
 * A backup carries no device id (packages/crypto backup.rs), so a restore
 * loads the same keys under a new local id. The user's chain still names the
 * original id, which is what the server authorises PUK envelopes to and what
 * an envelope's AAD binds. The restored device reads its address from the
 * verified chain (the crate's `pukAddresses` / `own_puk_address_in`):
 *   - now: the stored generation-1 envelope is at that address, and opens;
 *   - after a rotation sealed to every address the chain names: the new
 *     envelope is at that address, opens, and reaches generation 1 through
 *     the CLKR link.
 * The restored local id is never an address: nothing is stored under it, and
 * the server refuses an envelope addressed to it.
 *
 * What runs on the real crate and what does not. The addresses
 * (`pukAddresses`) and every OPEN (`shapeOpen('puk-seed', …)`, through
 * `ffi_shape_open`) are the crate's. Creating and ROTATING the PUK are the
 * desktop IPC mock's mirrors (`createInitialPukMock`, `rotatePukInMock`): the
 * server cdylib exports no PUK create or rotate, by design — the server never
 * holds a PUK seed, so it has no reason to rotate one. The crate's own rotate
 * (`hub_chain::rotate_puk_in`: recipients from the verified chain, the
 * rotating device must be one of its active devices) is tested in
 * packages/crypto (`puk.rs`, `ffi_v3.rs`); here the rotation's envelopes are
 * opened by the crate, and its recipients are checked against the crate's
 * `pukAddresses`.
 *
 * Requires postgres at DATABASE_URL with migrations applied. Everything created
 * here is removed on teardown.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { createDatabase } from '../../db'
import { deviceKeyClaims, pukEnvelopes, sigchainLinks, users } from '../../db/schema'
import { CryptoKeyError, CryptoKeysService } from '../../services/crypto-keys'
import type { AppendSigchainLinkBody, SigchainLinkType } from '@protocol/schemas/sigchain'
import { hubChainCall, shapeOpen, type SigchainLink } from '@llamenos/crypto/ffi'
import { requireDatabaseUrl } from '../helpers/database-url'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import type { MockHpkeEnvelope } from '../../../../tests/mocks/hpke-mock'
import {
  createInitialPukMock,
  createSigchainLinkMock,
  DEVICE_KEM_FORMAT,
  decryptClkrLinkMock,
  derivePukSubkeysMock,
  deriveSecretboxKeyMock,
  ownPukAddressMock,
  pukAddressesMock,
  rotatePukInMock,
  signDevicePopMock,
  userInitPayloadMock,
} from '../../../../tests/mocks/sigchain-mock'

const db = createDatabase(requireDatabaseUrl())
const keys = new CryptoKeysService(db)

const ORIGINAL_ID = 'puk-restore-original'
const RESTORED_ID = 'puk-restore-restored'

/** The identity device's keys: what a backup carries (no device id). */
const signingSeed = randomBytes(32)
const x25519Secret = randomBytes(32)
const user = bytesToHex(ed25519.getPublicKey(signingSeed))
const x25519Pub = bytesToHex(x25519.getPublicKey(x25519Secret))
const kemPub = bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey)

const LINK_TYPE: Record<string, SigchainLinkType> = { user_init: 'genesis', puk_epoch: 'puk_epoch' }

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

/** Sign `payload` with the identity keys as `signerDeviceId` and append it through the production path. */
async function append(signerDeviceId: string, payload: Record<string, unknown> | string): Promise<void> {
  const chain = await keys.getSigchain(user)
  const head = chain.at(-1)
  const link = createSigchainLinkMock(
    signingSeed,
    crypto.randomUUID(),
    signerDeviceId,
    (head?.seqNo ?? 0) + 1,
    head?.hash ?? null,
    new Date().toISOString(),
    typeof payload === 'string' ? payload : JSON.stringify(payload),
  )
  await keys.appendSigchainLink(user, body(link))
}

/** The served chain as the crate's `pukAddresses` request (the server's record shape, which it accepts). */
async function addresses() {
  return hubChainCall('pukAddresses', { links: (await keys.getSigchain(user)) as never })
}

/** Open a PUK seed envelope at `deviceId` with the identity's X25519 key, in the crate (`ffi_shape_open`). */
function openAt(deviceId: string, envelope: MockHpkeEnvelope): Uint8Array {
  return shapeOpen('puk-seed', x25519Secret, [deviceId], envelope)
}

async function reset(): Promise<void> {
  await db.delete(pukEnvelopes).where(eq(pukEnvelopes.userPubkey, user))
  await db.delete(sigchainLinks).where(eq(sigchainLinks.userPubkey, user))
  await db.delete(deviceKeyClaims).where(inArray(deviceKeyClaims.key, [user, x25519Pub, kemPub]))
  await db.delete(users).where(eq(users.pubkey, user))
}

let gen1Seed: Uint8Array

beforeAll(async () => {
  await reset()
  await db.insert(users).values({ pubkey: user })
  // The original device initialises the identity (PROTOCOL.md §2.11): genesis,
  // generation-1 envelope to its id, puk_epoch.
  await append(ORIGINAL_ID, userInitPayloadMock(signingSeed, ORIGINAL_ID, x25519Pub, kemPub))
  const created = await createInitialPukMock(x25519Pub, ORIGINAL_ID)
  gen1Seed = created.seed
  await keys.distributePukEnvelopes(user, [{ deviceId: ORIGINAL_ID, generation: 1, envelope: created.envelope }])
  await append(ORIGINAL_ID, { type: 'puk_epoch', generation: 1, signPubkey: created.state.signPubkeyHex, dhPubkey: created.state.dhPubkeyHex })
})

afterAll(reset)

describe('a device restored under a new local id gets its PUK (#4036)', () => {
  it('its address is the id the chain names for its keys, not its local id', async () => {
    const answer = await addresses()
    expect(answer.userPubkey).toBe(user)
    expect(answer.headSeq).toBe(2)
    expect(answer.addresses).toEqual([{ deviceId: ORIGINAL_ID, devicePubkey: user, x25519Pubkey: x25519Pub }])
    // Nothing is stored under the restored local id, and the server refuses to address one to it.
    expect(await keys.getPukEnvelopeForDevice(user, RESTORED_ID)).toBeNull()
    const stray = await createInitialPukMock(x25519Pub, RESTORED_ID)
    const refused = await keys.distributePukEnvelopes(user, [{ deviceId: RESTORED_ID, generation: 1, envelope: stray.envelope }]).catch(e => e)
    expect(refused).toBeInstanceOf(CryptoKeyError)
    expect((refused as CryptoKeyError).status).toBe(400)
  })

  it('the desktop IPC mock resolves the same address as the crate, from either link shape', async () => {
    const served = await keys.getSigchain(user)
    const [crate] = (await addresses()).addresses
    const restoredKeys = { signingPubkeyHex: user, encryptionPubkeyHex: x25519Pub }
    // The server's record shape (what tests/identity-helpers.ts hands it) and the crate's.
    expect(ownPukAddressMock({ links: served }, restoredKeys)).toEqual(crate)
    const crateShape = served.map(l => ({
      id: l.id, seq: l.seqNo, prevHash: l.prevHash || null, entryHash: l.hash, signerDeviceId: l.signerDeviceId,
      signerPubkey: l.signerPubkey, signature: l.signature, timestamp: l.timestamp, payloadJson: JSON.stringify(l.payload),
    }))
    expect(ownPukAddressMock({ links: crateShape }, restoredKeys)).toEqual(crate)
    // Both refuse a device holding another X25519 key than the one the chain names.
    expect(() => ownPukAddressMock({ links: served }, { ...restoredKeys, encryptionPubkeyHex: '00'.repeat(32) })).toThrow('puk_no_address')
  })

  it('opens the stored generation-1 envelope at that address; at its local id it does not', async () => {
    const [own] = (await addresses()).addresses
    const stored = await keys.getPukEnvelopeForDevice(user, own.deviceId)
    expect(stored?.generation).toBe(1)
    const envelope = stored!.envelope as MockHpkeEnvelope
    expect(bytesToHex(openAt(own.deviceId, envelope))).toBe(bytesToHex(gen1Seed))
    expect(() => openAt(RESTORED_ID, envelope)).toThrow()
  })

  it('after a rotation sealed to the chain\'s addresses, opens the new seed and reaches generation 1', async () => {
    // The restored device signs under its new local id; the server authorises signers by key.
    const chain = { links: await keys.getSigchain(user) }
    // The mock resolves the recipients as the crate does; pin that to the crate's answer.
    expect(pukAddressesMock(chain)).toEqual((await addresses()).addresses)
    const restoredKeys = { signingPubkeyHex: user, encryptionPubkeyHex: x25519Pub }
    const rotated = await rotatePukInMock(gen1Seed, 1, chain, restoredKeys)
    expect(rotated.deviceEnvelopes.map(e => e.deviceId)).toEqual([ORIGINAL_ID])
    await keys.distributePukEnvelopes(user, rotated.deviceEnvelopes.map(e => ({ deviceId: e.deviceId, generation: 2, envelope: e.envelope })))
    await append(RESTORED_ID, { type: 'puk_epoch', generation: 2, signPubkey: rotated.state.signPubkeyHex, dhPubkey: rotated.state.dhPubkeyHex })

    const answer = await addresses()
    expect(answer.headSeq).toBe(3)
    const [own] = answer.addresses
    expect(own.deviceId).toBe(ORIGINAL_ID)
    const stored = await keys.getPukEnvelopeForDevice(user, own.deviceId)
    expect(stored?.generation).toBe(2)
    const gen2 = openAt(own.deviceId, stored!.envelope as MockHpkeEnvelope)
    expect(derivePukSubkeysMock(gen2, 2)).toEqual(rotated.state)
    expect(bytesToHex(decryptClkrLinkMock(rotated.clkrChainLinkHex, deriveSecretboxKeyMock(gen2, 2), 2))).toBe(bytesToHex(gen1Seed))
  })
})

/** An in-memory chain (crate link shape) signed by the identity: genesis, then `payloads`. */
function memoryChain(payloads: Array<Record<string, unknown>>): SigchainLink[] {
  const links: SigchainLink[] = []
  for (const payload of [JSON.parse(userInitPayloadMock(signingSeed, ORIGINAL_ID, x25519Pub, kemPub)), ...payloads]) {
    const prev = links.at(-1)
    links.push(createSigchainLinkMock(
      signingSeed, crypto.randomUUID(), ORIGINAL_ID, links.length + 1, prev?.entryHash ?? null,
      '2026-12-24T00:00:00Z', JSON.stringify(payload),
    ) as SigchainLink)
  }
  return links
}

/** A second device's keys and its `device_add` under `deviceId`. */
function secondDevice(deviceId: string) {
  const seed = randomBytes(32)
  const keys = {
    signingPubkeyHex: bytesToHex(ed25519.getPublicKey(seed)),
    encryptionPubkeyHex: bytesToHex(x25519.getPublicKey(randomBytes(32))),
  }
  const kem = bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey)
  const add = {
    type: 'device_add', deviceId, devicePubkey: keys.signingPubkeyHex, deviceEncryptionPubkey: keys.encryptionPubkeyHex,
    encryptionPubkey: kem, format: DEVICE_KEM_FORMAT, pop: signDevicePopMock(seed, user, kem, DEVICE_KEM_FORMAT),
  }
  return { keys, add }
}

describe('a rotation\'s recipients are the chain\'s, in the crate and the desktop IPC mock (#4036)', () => {
  const identity = { signingPubkeyHex: user, encryptionPubkeyHex: x25519Pub }

  it('two active devices under one device id are refused by both', async () => {
    const twin = secondDevice(ORIGINAL_ID)
    const chain = { links: memoryChain([twin.add]) }
    expect(() => hubChainCall('pukAddresses', chain as never)).toThrow('puk_duplicate_device_id')
    expect(() => pukAddressesMock(chain)).toThrow('puk_duplicate_device_id')
    expect(() => ownPukAddressMock(chain, identity)).toThrow('puk_duplicate_device_id')
    expect(() => ownPukAddressMock(chain, twin.keys)).toThrow('puk_duplicate_device_id')
    await expect(rotatePukInMock(gen1Seed, 1, chain, identity)).rejects.toThrow('puk_duplicate_device_id')
  })

  it('a device the chain removed is no recipient, and cannot rotate', async () => {
    const removed = secondDevice('puk-restore-removed')
    const chain = {
      links: memoryChain([
        removed.add,
        { type: 'device_remove', deviceId: 'puk-restore-removed', devicePubkey: removed.keys.signingPubkeyHex },
      ]),
    }
    const crate = hubChainCall('pukAddresses', chain as never).addresses
    expect(crate.map(a => a.deviceId)).toEqual([ORIGINAL_ID])
    expect(pukAddressesMock(chain)).toEqual(crate)
    const rotated = await rotatePukInMock(gen1Seed, 1, chain, identity)
    expect(rotated.deviceEnvelopes.map(e => e.deviceId)).toEqual([ORIGINAL_ID])
    await expect(rotatePukInMock(gen1Seed, 1, chain, removed.keys)).rejects.toThrow('puk_no_address')
  })
})
