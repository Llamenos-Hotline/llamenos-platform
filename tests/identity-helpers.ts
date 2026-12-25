/**
 * Test-side identity initialisation — sigchain genesis + first PUK — through
 * the real authenticated API, exactly as src/client/lib/user-identity.ts does
 * it (docs/protocol/PROTOCOL.md §2.11 "Identity initialisation").
 *
 * Link hashing/signing and PUK derivation come from tests/mocks/sigchain-mock.ts,
 * whose output is pinned byte-for-byte against packages/crypto
 * (apps/worker/__tests__/unit/sigchain-mock-parity.test.ts), so a chain built
 * here is one the Rust `verify_sigchain` accepts.
 *
 * Pure of Playwright fixtures: callers pass an APIRequestContext.
 */
import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { LABEL_DEVICE_ENCRYPTION_SEED } from '@shared/crypto-labels'
import {
  SIGCHAIN_GENESIS_SEQ,
  sigchainGenesisPayloadSchema,
  sigchainPukEpochPayloadSchema,
  type AppendSigchainLinkBody,
  type SigchainLinkRecord,
  type SigchainLinkType,
  type SigchainResponse,
} from '@protocol/schemas/sigchain'
import type { KeyEnvelope } from '@protocol/schemas/common'
import { apiGet, apiPost } from './api-helpers'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import {
  DEVICE_KEM_FORMAT,
  createInitialPukMock,
  createSigchainLinkMock,
  derivePukSubkeysMock,
  signDevicePopMock,
  userInitPayloadMock,
  verifySigchainMock,
  type MockPukState,
  type MockSigchainLink,
} from './mocks/sigchain-mock'
import { shapeSealMock } from './mocks/hpke-mock'

/** One device of a test user: signing key = the user's identity key for the first device. */
export interface TestDevice {
  deviceId: string
  /** Ed25519 signing seed, hex. */
  signingSeedHex: string
  signingPubkeyHex: string
  /** X25519 encryption seed — HKDF(signingSeed, LABEL_DEVICE_ENCRYPTION_SEED), as device_import_and_load derives it. */
  encryptionSeed: Uint8Array
  encryptionPubkeyHex: string
  /**
   * X-Wing seed (crypto_format 2, #2496). The apps draw it at random; a test
   * device derives it from the signing seed ({@link testKemSeed}) so a step in
   * any worker process can rebuild the device's format-2 keyring from the seed
   * alone and open the grants addressed to it.
   */
  kemSeed: Uint8Array
  kemPubkeyHex: string
}

/**
 * A test device's X-Wing seed, a function of its signing seed. Test fixture
 * key generation only — not a protocol derivation, so no crypto label.
 */
export function testKemSeed(signingSeedHex: string): Uint8Array {
  return sha256(utf8ToBytes(`llamenos-test-device-kem-seed:${signingSeedHex}`))
}

/** A device whose keys derive from `signingSeedHex` the way the desktop client imports a seed. */
export function testDevice(signingSeedHex: string, deviceId?: string): TestDevice {
  const signingPubkeyHex = bytesToHex(ed25519.getPublicKey(hexToBytes(signingSeedHex)))
  const encryptionSeed = hkdf(
    sha256,
    hexToBytes(signingSeedHex),
    new Uint8Array(0),
    utf8ToBytes(LABEL_DEVICE_ENCRYPTION_SEED),
    32,
  )
  const kemSeed = testKemSeed(signingSeedHex)
  return {
    deviceId: deviceId ?? `test-device-${signingPubkeyHex.slice(0, 12)}`,
    signingSeedHex,
    signingPubkeyHex,
    encryptionSeed,
    encryptionPubkeyHex: bytesToHex(x25519.getPublicKey(encryptionSeed)),
    kemSeed,
    kemPubkeyHex: bytesToHex(ml_kem768_x25519.keygen(kemSeed).publicKey),
  }
}

/** A fresh device with random keys (e.g. a second device being authorised). */
export function randomTestDevice(deviceId: string): TestDevice {
  return testDevice(bytesToHex(randomBytes(32)), deviceId)
}

/**
 * Sign `payload` as the link after `head` with `signer`'s key. The signer's
 * key must be the user's identity key — every generic link is verified
 * against it server-side.
 */
export function buildSigchainLink(
  signer: TestDevice,
  head: Pick<SigchainLinkRecord, 'seqNo' | 'hash'> | null,
  linkType: SigchainLinkType,
  payload: Record<string, unknown>,
  timestamp = new Date().toISOString(),
): AppendSigchainLinkBody {
  const seqNo = head ? head.seqNo + 1 : SIGCHAIN_GENESIS_SEQ
  const link = createSigchainLinkMock(
    hexToBytes(signer.signingSeedHex),
    crypto.randomUUID(),
    signer.deviceId,
    seqNo,
    head?.hash ?? null,
    timestamp,
    JSON.stringify(payload),
  )
  return {
    seqNo,
    linkType,
    payload,
    signature: link.signature,
    prevHash: head?.hash ?? null,
    hash: link.entryHash,
    signerDeviceId: link.signerDeviceId,
    signerPubkey: link.signerPubkey,
    timestamp,
  }
}

/**
 * `device`'s genesis `user_init`, as the crate builds it (`sigchain::user_init_payload`):
 * its Ed25519, X25519 and X-Wing keys, `format: 2` and its possession signature.
 */
export function genesisPayload(device: TestDevice): Record<string, unknown> {
  return JSON.parse(userInitPayloadMock(
    hexToBytes(device.signingSeedHex), device.deviceId, device.encryptionPubkeyHex, device.kemPubkeyHex,
  )) as Record<string, unknown>
}

/**
 * A v2 `device_add` for `device` in `userPubkey`'s chain: its X-Wing key and its
 * possession signature, made by the NEW device (spec 2026-11-25 §6, #2496).
 */
export function deviceAddPayload(device: TestDevice, userPubkey: string): Record<string, unknown> {
  return {
    type: 'device_add',
    deviceId: device.deviceId,
    devicePubkey: device.signingPubkeyHex,
    deviceEncryptionPubkey: device.encryptionPubkeyHex,
    encryptionPubkey: device.kemPubkeyHex,
    format: DEVICE_KEM_FORMAT,
    pop: signDevicePopMock(hexToBytes(device.signingSeedHex), userPubkey, device.kemPubkeyHex, DEVICE_KEM_FORMAT),
  }
}


/** Server sigchain record → packages/crypto `SigchainLink` (mirrors toCryptoSigchainLink in user-identity.ts). */
export function toMockSigchainLink(record: SigchainLinkRecord): MockSigchainLink {
  return {
    id: record.id,
    seq: record.seqNo,
    prevHash: record.prevHash === '' ? null : record.prevHash,
    entryHash: record.hash,
    signerDeviceId: record.signerDeviceId,
    signerPubkey: record.signerPubkey,
    signature: record.signature,
    timestamp: record.timestamp,
    payloadJson: JSON.stringify(record.payload),
  }
}

/** A PUK seed envelope sealed to `device`, as `puk::create_initial_puk` / `rotate_puk` seal it. */
export async function sealPukSeed(seed: Uint8Array, device: TestDevice): Promise<KeyEnvelope> {
  return shapeSealMock('puk-seed', device.encryptionPubkeyHex, [device.deviceId], seed)
}

/** One `POST /puk/envelopes` item. */
export interface PukEnvelopeItem {
  deviceId: string
  generation: number
  /** The generation's PUK DH key `seed` derives: the seed the envelope seals, which the server holds it to (#4083). */
  dhPubkey: string
  envelope: KeyEnvelope
}

/** `seed` sealed to `device` as a `POST /puk/envelopes` item for `generation`, naming the PUK key the seed derives. */
export async function pukEnvelopeItem(seed: Uint8Array, generation: number, device: TestDevice): Promise<PukEnvelopeItem> {
  return {
    deviceId: device.deviceId,
    generation,
    dhPubkey: derivePukSubkeysMock(seed, generation).dhPubkeyHex,
    envelope: await sealPukSeed(seed, device),
  }
}

export async function getSigchainViaApi(
  request: APIRequestContext,
  userPubkey: string,
  seedHex: string,
): Promise<SigchainLinkRecord[]> {
  const res = await apiGet<SigchainResponse>(request, `/users/${userPubkey}/sigchain`, seedHex)
  if (res.status !== 200) throw new Error(`GET sigchain failed: ${res.status}`)
  return res.data.links
}

export interface InitializedIdentity {
  device: TestDevice
  links: SigchainLinkRecord[]
  puk: MockPukState
  pukSeed: Uint8Array
}

/**
 * Identity initialisation for a user whose identity key is `device`'s signing
 * key: genesis (seq 1) → PUK gen 1 envelope → puk_epoch (seq 2). Same order
 * as the client: the envelope is stored before the chain claims the PUK.
 */
export async function initializeIdentityViaApi(
  request: APIRequestContext,
  userPubkey: string,
  device: TestDevice,
): Promise<InitializedIdentity> {
  if (device.signingPubkeyHex !== userPubkey) {
    throw new Error('identity initialisation must be signed by the user\'s identity key')
  }
  const post = async (body: AppendSigchainLinkBody): Promise<SigchainLinkRecord> => {
    const res = await apiPost<SigchainLinkRecord>(request, `/users/${userPubkey}/sigchain`, body, device.signingSeedHex)
    if (res.status !== 201) throw new Error(`append ${body.linkType} failed: ${res.status} ${JSON.stringify(res.data)}`)
    return res.data
  }

  const genesis = await post(buildSigchainLink(device, null, 'genesis', genesisPayload(device)))

  const { state, seed, envelope } = await createInitialPukMock(device.encryptionPubkeyHex, device.deviceId)
  const envRes = await apiPost(request, '/puk/envelopes', {
    envelopes: [{ deviceId: device.deviceId, generation: state.generation, dhPubkey: state.dhPubkeyHex, envelope }],
  }, device.signingSeedHex)
  if (envRes.status !== 201) throw new Error(`PUK envelope failed: ${envRes.status} ${JSON.stringify(envRes.data)}`)

  const epoch = await post(buildSigchainLink(device, genesis, 'puk_epoch', {
    type: 'puk_epoch',
    generation: state.generation,
    signPubkey: state.signPubkeyHex,
    dhPubkey: state.dhPubkeyHex,
  }))

  return { device, links: [genesis, epoch], puk: state, pukSeed: seed }
}

// ── Desktop E2E: read the identity the in-browser client created ─────────

export interface PageIdentity {
  pubkey: string
  deviceId: string
  /** The X-Wing key this device's CryptoState holds. */
  kemPubkeyHex: string
  links: SigchainLinkRecord[]
  /** Latest PUK envelope addressed to this device, or null if none. */
  pukEnvelope: { generation: number; envelope: KeyEnvelope } | null
  /** Whether this device's CryptoState opened that envelope (label + AAD bound to its deviceId). */
  pukEnvelopeOpens: boolean
}

/**
 * Read, as the logged-in desktop client itself, the sigchain and PUK envelope
 * its onboarding produced. Requests are signed in-page by the client's own
 * CryptoState (window.__TEST_PLATFORM), and the envelope is opened by that
 * CryptoState — nothing here holds the device's private keys.
 */
export async function readIdentityFromPage(page: Page): Promise<PageIdentity> {
  await page.waitForFunction(() => !!window.__TEST_PLATFORM, undefined, { timeout: 30_000 })
  return page.evaluate(async () => {
    const platform = window.__TEST_PLATFORM
    if (!platform) throw new Error('__TEST_PLATFORM not available')
    const device = await platform.getDevicePubkeys()
    if (!device) throw new Error('device keys are not unlocked')

    const authedGet = async (path: string) => {
      // No nonce argument: the CryptoState generates and signs its own, and returns it inside the token JSON.
      const token = await platform.createAuthToken(Date.now(), 'GET', `/api${path}`)
      return fetch(`/api${path}`, { headers: { Authorization: `Bearer ${token}` } })
    }

    const chainRes = await authedGet(`/users/${device.signingPubkeyHex}/sigchain`)
    if (!chainRes.ok) throw new Error(`GET sigchain: ${chainRes.status}`)
    const { links } = await chainRes.json()

    const envRes = await authedGet(`/puk/envelopes/${encodeURIComponent(device.deviceId)}`)
    let pukEnvelope = null
    let pukEnvelopeOpens = false
    if (envRes.ok) {
      const body = await envRes.json()
      pukEnvelope = { generation: body.generation, envelope: body.envelope }
      // Every PUK operation is bound to the head this device holds (#4042):
      // the client recorded it when it verified its chain.
      const held = await platform.getVerifiedSigchainHead()
      if (!held) throw new Error('the client holds no verified sigchain head')
      const heldHead = { userPubkey: held.userPubkey, seq: held.seq, hash: held.hash }
      try {
        // The puk-seed shape binds the id the chain names for this device; Rust
        // (the mock here) verifies the chain and reads it from there (#4036).
        await platform.pukUnwrapSeedFromState(body.envelope, { links, heldHead })
        pukEnvelopeOpens = true
      } catch {
        pukEnvelopeOpens = false
      }
    }
    return {
      pubkey: device.signingPubkeyHex,
      deviceId: device.deviceId,
      kemPubkeyHex: device.kemPubkeyHex,
      links,
      pukEnvelope,
      pukEnvelopeOpens,
    }
  })
}

/**
 * Assert the desktop client in `page` initialised its user's identity
 * (PROTOCOL.md §2.11): the stored chain is exactly genesis + puk_epoch, it
 * verifies under the packages/crypto `verify_sigchain` rules, it authorises
 * this device and only this device, the genesis names this device's keys —
 * the X-Wing key this device holds included — and this device's CryptoState
 * opens its generation-1 PUK envelope.
 */
export async function expectInitialisedIdentity(page: Page): Promise<PageIdentity> {
  const identity = await readIdentityFromPage(page)

  expect(identity.links.map(l => `${l.seqNo}:${l.linkType}`)).toEqual(['1:genesis', '2:puk_epoch'])
  const verified = verifySigchainMock(identity.links.map(toMockSigchainLink))
  expect(verified.activeDevicePubkeys).toEqual([identity.pubkey])
  expect(verified.headHash).toBe(identity.links[1].hash)

  // The genesis names this device's X-Wing key — the one it holds (spec
  // 2026-11-25 §5 as revised; #2496). No later link replaces it.
  const genesis = sigchainGenesisPayloadSchema.parse(identity.links[0].payload)
  expect(genesis.deviceId).toBe(identity.deviceId)
  expect(genesis.devicePubkey).toBe(identity.pubkey)
  expect(genesis.encryptionPubkey).toBe(identity.kemPubkeyHex)
  expect(verified.activeDeviceKeys).toEqual([{ devicePubkey: identity.pubkey, encryptionPubkey: identity.kemPubkeyHex, format: 2 }])
  const epoch = sigchainPukEpochPayloadSchema.parse(identity.links[1].payload)
  expect(epoch.generation).toBe(1)

  expect(identity.pukEnvelope?.generation).toBe(1)
  expect(identity.pukEnvelopeOpens).toBe(true)
  return identity
}
