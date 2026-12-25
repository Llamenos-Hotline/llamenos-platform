/**
 * Identity initialisation resumes a chain that stopped part-way (#3051).
 *
 * The `puk_epoch` link binds the PUK's public keys into the user's chain; a
 * genesis-only chain leaves the generation-1 envelope with nothing to verify
 * it against. So a chain holding genesis but no `puk_epoch` is an unfinished
 * initialisation, and the signed-in start (`ensureDeviceIdentity`) must finish
 * it — not verify it as if it were done.
 *
 * The server is an in-memory chain that refuses an append off its head, as the
 * real route does. Links are signed and verified by tests/mocks/sigchain-mock.ts,
 * which is pinned byte-for-byte to packages/crypto
 * (apps/worker/__tests__/unit/sigchain-mock-parity.test.ts), so the chain these
 * tests assert on is one the Rust verifier accepts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import type {
  AppendSigchainLinkBody,
  DistributePukEnvelopesBody,
  SigchainLinkRecord,
  SigchainPukEpochPayload,
} from '@protocol/schemas'
import {
  checkPukEnvelopeMock,
  createInitialPukMock,
  createSigchainLinkMock,
  DEVICE_KEM_FORMAT,
  owedPukEnvelopeMock,
  ownPukAddressMock,
  pukAddressesMock,
  rotatePukInMock,
  sigchainAppendBodyMock,
  signDevicePopMock,
  userInitPayloadMock,
  verifySigchainMock,
  type MockPukState,
} from '../../../tests/mocks/sigchain-mock'
import type { DeviceKeyState, PukCreateResult, StoredVerifiedSigchainHead, VerifiedSigchainHead } from './platform'
import { ApiError, NetworkError } from './api/client'

interface Device {
  signingSeed: Uint8Array
  encryptionSeed: Uint8Array
  keys: DeviceKeyState
}

function newDevice(deviceId: string): Device {
  const signingSeed = randomBytes(32)
  const encryptionSeed = randomBytes(32)
  return {
    signingSeed,
    encryptionSeed,
    keys: {
      deviceId,
      signingPubkeyHex: bytesToHex(ed25519.getPublicKey(signingSeed)),
      encryptionPubkeyHex: bytesToHex(x25519.getPublicKey(encryptionSeed)),
      kemPubkeyHex: bytesToHex(ml_kem768_x25519.keygen(randomBytes(32)).publicKey),
    },
  }
}

/** The server: one user's chain, refusing an append that is not off its head. */
const server = {
  links: [] as SigchainLinkRecord[],
  envelopes: [] as DistributePukEnvelopesBody['envelopes'],
  /**
   * How many more appends it keeps; null keeps every one. Past it an append is
   * answered as stored and not kept — a server that accepts a re-submission and loses it.
   */
  keep: null as number | null,
}
/** This device: its unlocked keys, the head it recorded, the PUK states Rust created. */
const local = {
  device: null as Device | null,
  head: null as StoredVerifiedSigchainHead | null,
  puks: [] as MockPukState[],
}

vi.mock('./api/identity', () => ({
  getSigchain: vi.fn(async () => ({ links: [...server.links] })),
  appendSigchainLink: vi.fn(async (userPubkey: string, body: AppendSigchainLinkBody) => {
    const keeps = server.keep === null || server.keep > 0
    if (server.keep !== null) server.keep--
    const head = server.links.at(-1)
    if (keeps && body.seqNo !== (head ? head.seqNo + 1 : 1)) throw new ApiError(409, 'sequence mismatch')
    if (keeps && (body.prevHash ?? null) !== (head?.hash ?? null)) throw new ApiError(409, 'prevHash mismatch')
    const record: SigchainLinkRecord = {
      ...body,
      id: crypto.randomUUID(),
      userPubkey,
      prevHash: body.prevHash ?? null,
      createdAt: new Date().toISOString(),
    }
    if (keeps) server.links.push(record)
    return record
  }),
  distributePukEnvelopes: vi.fn(async (body: DistributePukEnvelopesBody) => {
    // The route upserts on (user, device, generation).
    for (const e of body.envelopes) {
      server.envelopes = server.envelopes.filter(x => x.deviceId !== e.deviceId || x.generation !== e.generation)
      server.envelopes.push(e)
    }
    return { distributed: body.envelopes.length }
  }),
  getPukEnvelope: vi.fn(async (deviceId: string) => {
    const stored = server.envelopes.filter(e => e.deviceId === deviceId).at(-1)
    if (!stored) throw new ApiError(404, 'no envelope')
    return { id: 'env', userPubkey: server.links[0]?.userPubkey ?? '', ...stored, createdAt: new Date().toISOString() }
  }),
}))

vi.mock('./platform', async importOriginal => {
  const unlocked = (): Device => {
    if (!local.device) throw new Error('locked')
    return local.device
  }
  return {
    ...(await importOriginal<typeof import('./platform')>()),
    getDevicePubkeys: vi.fn(async () => local.device?.keys ?? null),
    getVerifiedSigchainHead: vi.fn(async () => local.head),
    setVerifiedSigchainHead: vi.fn(async (head: VerifiedSigchainHead) => { local.head = head }),
    userInitPayloadFromState: vi.fn(async () => {
      const d = unlocked()
      return userInitPayloadMock(d.signingSeed, d.keys.deviceId, d.keys.encryptionPubkeyHex, d.keys.kemPubkeyHex)
    }),
    // As the crate does (`hub_chain::own_puk_address_in`): the envelope is sealed
    // and addressed to the id the verified chain names for this device's keys,
    // never its local id (#4036).
    pukCreateFromState: vi.fn(async (chain: unknown): Promise<PukCreateResult> => {
      const d = unlocked()
      const own = ownPukAddressMock(chain, d.keys)
      const { state, envelope } = await createInitialPukMock(own.x25519Pubkey, own.deviceId)
      local.puks.push(state)
      return { pukState: state, envelope, deviceId: own.deviceId }
    }),
    // As the crate does (`hub_chain::owed_puk_envelope_in` / `check_puk_envelope_in`,
    // #4086): statelessly, from the chain, the served envelope and the device key.
    pukOwedEnvelopeFromState: vi.fn(async (chain: unknown) => owedPukEnvelopeMock(chain, unlocked().keys)),
    pukCheckEnvelopeFromState: vi.fn(async (chain: unknown, served: Parameters<typeof checkPukEnvelopeMock>[3]) => {
      const d = unlocked()
      return checkPukEnvelopeMock(bytesToHex(d.encryptionSeed), chain, d.keys, served)
    }),
    sigchainCreateLinkFromState: vi.fn(async (id: string, seq: number, prevHash: string | null, timestamp: string, payloadJson: string) => {
      const d = unlocked()
      return createSigchainLinkMock(d.signingSeed, id, d.keys.deviceId, seq, prevHash, timestamp, payloadJson)
    }),
    // The flow under test calls the crate through `hubChainCall`: `verifySigchain`
    // (these chains carry no recovery link, so the pinned mock verifier answers
    // it) and `sigchainAppendBody` for each re-submitted link (the pinned mock
    // of `sigchain::append_body`, parity-checked against the crate in
    // apps/worker/__tests__/integration-bun/hub-chain-vectors.test.ts).
    hubChainCall: vi.fn(async (op: string, req: { links?: Parameters<typeof verifySigchainMock>[0]; link?: Parameters<typeof sigchainAppendBodyMock>[0] }) => {
      if (op === 'verifySigchain' && req.links) return verifySigchainMock(req.links)
      if (op === 'sigchainAppendBody' && req.link) return { body: sigchainAppendBodyMock(req.link) }
      throw new Error(`unexpected hub-chain op ${op}`)
    }),
  }
})

const { appendDeviceRemoval, driveDeviceIdentity, ensureDeviceIdentity, heldOwnUserChain, identitySetupState, IDENTITY_RETRY_BASE_MS, initializeUserIdentity, NotIdentityDeviceError, PukEnvelopeMismatchError, lostOwnLinks, pukChainRequest, replayLostUserLinks, toCryptoSigchainLink } = await import('./user-identity')
const { distributePukEnvelopes, appendSigchainLink, getPukEnvelope, getSigchain } = await import('./api/identity')
const { pukCreateFromState, sigchainCreateLinkFromState, userInitPayloadFromState } = await import('./platform')

/** Stop an initialisation after its genesis: the PUK envelope POST fails. */
async function strandAfterGenesis(user: string): Promise<void> {
  vi.mocked(distributePukEnvelopes).mockRejectedValueOnce(new ApiError(503, 'unavailable'))
  await expect(initializeUserIdentity(user)).rejects.toThrow('503')
  expect(server.links.map(l => l.linkType)).toEqual(['genesis'])
}

/**
 * The chain the server now holds is complete: it verifies, its seq 2 is a
 * `puk_epoch` for generation 1 naming the PUK whose seed this device sealed,
 * and that seed's envelope is stored for this device.
 */
function expectCompleteChain(device: Device): void {
  expect(server.links.map(l => l.linkType)).toEqual(['genesis', 'puk_epoch'])
  const verified = verifySigchainMock(server.links.map(toCryptoSigchainLink))
  expect(verified.userPubkey).toBe(device.keys.signingPubkeyHex)
  expect(verified.headSeq).toBe(2)

  const epoch = server.links[1].payload as SigchainPukEpochPayload
  const puk = local.puks.at(-1)
  expect(puk).toBeDefined()
  expect(epoch).toEqual({ type: 'puk_epoch', generation: 1, signPubkey: puk?.signPubkeyHex, dhPubkey: puk?.dhPubkeyHex })
  expect(server.envelopes.map(e => [e.deviceId, e.generation])).toEqual([[device.keys.deviceId, 1]])
  expect(local.head).toEqual({ userPubkey: device.keys.signingPubkeyHex, seq: 2, hash: server.links[1].hash, links: server.links.map(toCryptoSigchainLink) })
}

beforeEach(() => {
  server.links = []
  server.envelopes = []
  server.keep = null
  local.device = null
  local.head = null
  local.puks = []
})

describe('ensureDeviceIdentity resumes a genesis-only chain (#3051)', () => {
  it('appends the puk_epoch an initialisation stopped before', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await strandAfterGenesis(device.keys.signingPubkeyHex)

    await ensureDeviceIdentity(device.keys.signingPubkeyHex)

    expectCompleteChain(device)
  })

  it('resumes after the envelope was stored but the puk_epoch append was refused', async () => {
    const device = newDevice('device-identity')
    local.device = device
    vi.mocked(appendSigchainLink).mockImplementationOnce(vi.mocked(appendSigchainLink).getMockImplementation()!)
      .mockRejectedValueOnce(new ApiError(503, 'unavailable'))
    await expect(initializeUserIdentity(device.keys.signingPubkeyHex)).rejects.toThrow('503')
    expect(server.links.map(l => l.linkType)).toEqual(['genesis'])
    expect(server.envelopes).toHaveLength(1)

    await ensureDeviceIdentity(device.keys.signingPubkeyHex)

    expectCompleteChain(device)
  })

  it('resumes a genesis-only chain this device already recorded as its verified head', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await strandAfterGenesis(device.keys.signingPubkeyHex)
    // A build that took the stranded chain as initialised verified it and kept its head.
    local.head = { userPubkey: device.keys.signingPubkeyHex, seq: 1, hash: server.links[0].hash, links: [toCryptoSigchainLink(server.links[0])] }

    await ensureDeviceIdentity(device.keys.signingPubkeyHex)

    expectCompleteChain(device)
  })

  it('a chain emptied between the guard and the initialisation gets this device\'s own genesis back, never a second one (#3729)', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await strandAfterGenesis(device.keys.signingPubkeyHex)
    const genesis = server.links[0]
    local.head = { userPubkey: device.keys.signingPubkeyHex, seq: 1, hash: genesis.hash, links: [toCryptoSigchainLink(genesis)] }
    // The first read serves the chain this device verified; the read the
    // initialisation acts on serves it empty, inviting a second genesis.
    vi.mocked(getSigchain)
      .mockResolvedValueOnce({ links: [genesis], integrityBreak: null })
      .mockImplementationOnce(async () => { server.links = []; return { links: [], integrityBreak: null } })

    await ensureDeviceIdentity(device.keys.signingPubkeyHex)

    // The empty chain is a strict prefix of the held one: the same genesis,
    // byte for byte, went back first, and the initialisation resumed on it.
    expect(server.links[0]).toMatchObject({ seqNo: 1, hash: genesis.hash, signature: genesis.signature, timestamp: genesis.timestamp })
    expectCompleteChain(device)
  })

  it('a server behind this device on its own chain — a restore that lost a link — gets the lost links back before anything is signed (#3729)', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    const verified = [...server.links]
    // The server is restored to a backup taken after the genesis only.
    server.links = verified.slice(0, 1)
    vi.mocked(appendSigchainLink).mockClear()

    await ensureDeviceIdentity(device.keys.signingPubkeyHex)

    // Exactly the lost link, re-submitted as this device verified it: nothing newly signed.
    expect(vi.mocked(appendSigchainLink)).toHaveBeenCalledTimes(1)
    expect(server.links.map(l => [l.seqNo, l.hash, l.signature, l.timestamp])).toEqual(verified.map(l => [l.seqNo, l.hash, l.signature, l.timestamp]))
    expectCompleteChain(device)
  })

  it('a served chain that is shorter AND different is a rollback, not a restore: refused, and nothing is re-submitted', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    const forged = { ...server.links[0], hash: 'f'.repeat(64) }
    server.links = [forged]
    vi.mocked(appendSigchainLink).mockClear()

    await expect(ensureDeviceIdentity(device.keys.signingPubkeyHex)).rejects.toThrow('does not extend the head this device verified')

    expect(vi.mocked(appendSigchainLink)).not.toHaveBeenCalled()
    expect(server.links).toEqual([forged])
  })

  it('a served genesis that does not verify is not extended, and no PUK is created for it', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await strandAfterGenesis(device.keys.signingPubkeyHex)
    // The server now serves a genesis naming another X-Wing key: its hash no longer matches.
    const forged = { ...server.links[0], payload: { ...(server.links[0].payload as object), encryptionPubkey: newDevice('x').keys.kemPubkeyHex } }
    server.links = [forged]
    const puksBefore = local.puks.length

    await expect(ensureDeviceIdentity(device.keys.signingPubkeyHex)).rejects.toThrow('signature verification failed')

    expect(server.links).toEqual([forged])
    expect(server.envelopes).toEqual([])
    expect(local.puks).toHaveLength(puksBefore)
  })

  it('a device that did not create the chain reports it and appends nothing', async () => {
    const identity = newDevice('device-identity')
    local.device = identity
    await strandAfterGenesis(identity.keys.signingPubkeyHex)
    const genesis = server.links[0]

    local.device = newDevice('device-other')
    await expect(ensureDeviceIdentity(identity.keys.signingPubkeyHex)).rejects.toThrow(
      'Identity initialisation must run on the device that created the user',
    )

    expect(server.links).toEqual([genesis])
    expect(server.envelopes).toEqual([])
  })
})

/**
 * #4036: a same-identity restore loads the backed-up keys under a NEW local
 * device id (the backup carries none; key-manager `restoreFromBackup` mints
 * one). The user's chain still names the original id, and the server
 * authorises PUK envelopes, and the envelope's AAD binds, only that id.
 */
describe('a device restored under a new local id (#4036)', () => {
  /** The same keys as `device`, under the new local id a restore mints. */
  function restored(device: Device): Device {
    return { signingSeed: device.signingSeed, encryptionSeed: device.encryptionSeed, keys: { ...device.keys, deviceId: 'device-restored' } }
  }

  it('resumes its genesis-only chain, and its PUK is sealed and stored at the id the chain names', async () => {
    const original = newDevice('device-identity')
    local.device = original
    await strandAfterGenesis(original.keys.signingPubkeyHex)

    local.device = restored(original)
    await ensureDeviceIdentity(original.keys.signingPubkeyHex)

    // expectCompleteChain asserts the envelope is at the ORIGINAL id, the one
    // the chain names — never 'device-restored'.
    expectCompleteChain(original)
    // The puk_epoch is signed by the same keys; the server authorises signers by key.
    expect(server.links[1].signerPubkey).toBe(original.keys.signingPubkeyHex)
  })

  it('over a chain that already holds its puk_epoch, creates no PUK and signs nothing: the stored envelope is its own', async () => {
    const original = newDevice('device-identity')
    local.device = original
    await initializeUserIdentity(original.keys.signingPubkeyHex)
    const chain = [...server.links]
    vi.mocked(pukCreateFromState).mockClear()
    vi.mocked(sigchainCreateLinkFromState).mockClear()

    local.device = restored(original)
    await ensureDeviceIdentity(original.keys.signingPubkeyHex)

    expect(server.links).toEqual(chain)
    expect(vi.mocked(pukCreateFromState)).not.toHaveBeenCalled()
    expect(vi.mocked(sigchainCreateLinkFromState)).not.toHaveBeenCalled()
    expect(server.envelopes.map(e => e.deviceId)).toEqual(['device-identity'])
    // The address a PUK open resolves from this chain for the restored device's
    // keys is the one that envelope is stored at.
    expect(ownPukAddressMock(await pukChainRequest(original.keys.signingPubkeyHex, chain), restored(original).keys).deviceId).toBe('device-identity')
  })
})

/** `owner` signs a `device_add` for `added` under `deviceId`, appended off the server's head. */
async function appendDeviceAdd(owner: Device, added: Device, deviceId: string): Promise<void> {
  const head = server.links.at(-1)!
  const payload = {
    type: 'device_add', deviceId, devicePubkey: added.keys.signingPubkeyHex,
    deviceEncryptionPubkey: added.keys.encryptionPubkeyHex, encryptionPubkey: added.keys.kemPubkeyHex,
    format: DEVICE_KEM_FORMAT,
    pop: signDevicePopMock(added.signingSeed, owner.keys.signingPubkeyHex, added.keys.kemPubkeyHex, DEVICE_KEM_FORMAT),
  }
  const timestamp = new Date().toISOString()
  const link = createSigchainLinkMock(owner.signingSeed, crypto.randomUUID(), owner.keys.deviceId, head.seqNo + 1, head.hash, timestamp, JSON.stringify(payload))
  await appendSigchainLink(owner.keys.signingPubkeyHex, {
    seqNo: link.seq, linkType: 'device_add', payload, signature: link.signature, prevHash: head.hash,
    hash: link.entryHash, signerDeviceId: link.signerDeviceId, signerPubkey: link.signerPubkey, timestamp,
  } as AppendSigchainLinkBody)
}

/**
 * #4042: every PUK operation takes the head this device persisted, and the
 * crate (here its pinned mirror, parity-checked against the crate in
 * apps/worker/__tests__/integration-bun/puk-restore.test.ts) refuses a served
 * chain that is not that head or a strict extension of it.
 */
describe('every PUK operation is bound to the head this device holds (#4042)', () => {
  it('the generation-1 PUK is created against the head this device just verified', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)

    const [chain] = vi.mocked(pukCreateFromState).mock.calls.at(-1)!
    const genesis = server.links[0]
    expect(chain.heldHead).toEqual({ userPubkey: device.keys.signingPubkeyHex, seq: 1, hash: genesis.hash })
    expect(chain.links).toEqual([toCryptoSigchainLink(genesis)])
  })

  it('a chain cut short before a device_remove is refused for pukAddresses and rotate', async () => {
    const device = newDevice('device-identity')
    local.device = device
    const user = device.keys.signingPubkeyHex
    await initializeUserIdentity(user)
    const removed = newDevice('device-removed')
    await appendDeviceAdd(device, removed, 'device-removed')
    await appendDeviceRemoval(user, { deviceId: 'device-removed', devicePubkey: removed.keys.signingPubkeyHex })
    const full = [...server.links]
    expect(local.head?.seq).toBe(full.length)
    const cut = full.slice(0, -1)
    // On its own the cut chain verifies, with the removed device active.
    expect(verifySigchainMock(cut.map(toCryptoSigchainLink)).activeDevicePubkeys).toContain(removed.keys.signingPubkeyHex)

    const served = await pukChainRequest(user, cut)
    expect(() => pukAddressesMock(served)).toThrow('puk_head_not_extended')
    await expect(rotatePukInMock(randomBytes(32), 1, served, device.keys)).rejects.toThrow('puk_head_not_extended')

    // The chain this device holds rotates to its own devices, never the removed one.
    const rotated = await rotatePukInMock(randomBytes(32), 1, await pukChainRequest(user, full), device.keys)
    expect(rotated.deviceEnvelopes.map(e => e.deviceId)).toEqual(['device-identity'])
  })

  it('with no head held for the user, no PUK request is built', async () => {
    const device = newDevice('device-identity')
    local.device = device
    local.head = null
    await expect(pukChainRequest(device.keys.signingPubkeyHex, [])).rejects.toThrow('No verified sigchain head')
  })
})

describe('a head recorded before #3729 holds no links', () => {
  /** The head as a build before #3729 wrote it: `{userPubkey, seq, hash}`, no links. */
  function recordHeadWithoutLinks(device: Device): void {
    const head = server.links.at(-1)
    if (!head) throw new Error('no chain to record')
    local.head = { userPubkey: device.keys.signingPubkeyHex, seq: head.seqNo, hash: head.hash }
  }

  it('holds no own chain and proves nothing lost, and the next verification records the links', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    recordHeadWithoutLinks(device)

    expect(await heldOwnUserChain()).toEqual([])
    expect(await lostOwnLinks(device.keys.signingPubkeyHex, server.links.slice(0, 1))).toEqual([])

    await ensureDeviceIdentity(device.keys.signingPubkeyHex)

    expectCompleteChain(device)
    expect(await heldOwnUserChain()).toEqual([server.links.map(toCryptoSigchainLink)])
  })

  it('a server behind it is refused as a rollback, never answered with a TypeError, and nothing is re-submitted', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    recordHeadWithoutLinks(device)
    server.links = server.links.slice(0, 1)
    vi.mocked(appendSigchainLink).mockClear()

    await expect(ensureDeviceIdentity(device.keys.signingPubkeyHex)).rejects.toThrow('does not extend the head this device verified')

    expect(vi.mocked(appendSigchainLink)).not.toHaveBeenCalled()
  })
})

/** The fields a link is signed and chained over, as sent or as stored. */
function signedFields(l: AppendSigchainLinkBody | SigchainLinkRecord): unknown[] {
  return [l.seqNo, l.linkType, l.payload, l.signature, l.prevHash ?? null, l.hash, l.signerDeviceId, l.signerPubkey, l.timestamp]
}

describe('a server that accepts the re-submission but does not keep it is still behind: refused (#3051, #3729)', () => {
  /**
   * The server loses the whole chain, then answers the re-submission as stored while
   * keeping only `kept` of the links. The rollback guard runs on the RE-FETCHED chain,
   * which is still behind the head this device verified: identity setup is refused,
   * the head is unchanged, and nothing new is signed — no genesis, no puk_epoch, no PUK.
   */
  async function expectRefusedAfterLostResubmission(kept: number, run: (user: string) => Promise<unknown>): Promise<void> {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    const verified = [...server.links]
    const head = local.head
    server.links = []
    server.keep = kept
    vi.mocked(appendSigchainLink).mockClear()
    vi.mocked(sigchainCreateLinkFromState).mockClear()
    vi.mocked(userInitPayloadFromState).mockClear()
    vi.mocked(pukCreateFromState).mockClear()

    await expect(run(device.keys.signingPubkeyHex)).rejects.toThrow('does not extend the head this device verified')

    // Only this device's own verified links went out, once each, byte for byte.
    expect(vi.mocked(appendSigchainLink).mock.calls.map(([, body]) => signedFields(body))).toEqual(verified.map(signedFields))
    expect(vi.mocked(sigchainCreateLinkFromState)).not.toHaveBeenCalled()
    expect(vi.mocked(userInitPayloadFromState)).not.toHaveBeenCalled()
    expect(vi.mocked(pukCreateFromState)).not.toHaveBeenCalled()
    expect(local.head).toEqual(head)
    expect(server.links.map(signedFields)).toEqual(verified.slice(0, kept).map(signedFields))
  }

  it('keeps nothing: ensureDeviceIdentity is refused', async () => {
    await expectRefusedAfterLostResubmission(0, ensureDeviceIdentity)
  })

  it('keeps nothing: initializeUserIdentity is refused and signs no second genesis', async () => {
    await expectRefusedAfterLostResubmission(0, initializeUserIdentity)
  })

  it('keeps the genesis only: the genesis-only chain behind the head is refused, never resumed with a new puk_epoch', async () => {
    await expectRefusedAfterLostResubmission(1, ensureDeviceIdentity)
  })
})

describe('initializeUserIdentity keeps the rollback guard (#3051)', () => {
  it('never signs a genesis over an empty chain when this device verified a head: its own links go back instead (#3729)', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    expectCompleteChain(device)
    const verified = [...server.links]
    // The server loses the chain; the device kept its head and links (a
    // re-import of the same identity keeps them, platform.ts persistAndUnlockDeviceKeys).
    server.links = []
    const puksBefore = local.puks.length

    await initializeUserIdentity(device.keys.signingPubkeyHex)

    expect(server.links.map(l => [l.hash, l.signature])).toEqual(verified.map(l => [l.hash, l.signature]))
    // No PUK was created, and no new link signed.
    expect(local.puks).toHaveLength(puksBefore)
    expectCompleteChain(device)
  })
})

describe('another member\'s user-chain links a restore lost (#3729)', () => {
  /** A user chain of two links on the server, as another member's device left it, and this device's verified copy. */
  async function othersChain() {
    const other = newDevice('other-member')
    local.device = other
    await initializeUserIdentity(other.keys.signingPubkeyHex)
    local.device = null
    local.head = null
    return { user: other.keys.signingPubkeyHex, held: server.links.map(toCryptoSigchainLink), verified: [...server.links] }
  }

  it('replays exactly the lost links up to the pinned head, each marked a replay, byte for byte', async () => {
    const { user, held, verified } = await othersChain()
    server.links = verified.slice(0, 1)
    vi.mocked(appendSigchainLink).mockClear()
    expect(await replayLostUserLinks(user, held, 2)).toBe(1)
    expect(vi.mocked(appendSigchainLink).mock.calls.map(([u, body]) => [u, body.seqNo, body.replay])).toEqual([[user, 2, true]])
    expect(server.links.map(l => [l.seqNo, l.hash, l.signature])).toEqual(verified.map(l => [l.seqNo, l.hash, l.signature]))
  })

  it('replays nothing past the pinned head, nothing when the server is not behind, and nothing over a chain that differs', async () => {
    const { user, held, verified } = await othersChain()
    server.links = verified.slice(0, 1)
    vi.mocked(appendSigchainLink).mockClear()
    expect(await replayLostUserLinks(user, held, 1)).toBe(0)
    server.links = [...verified]
    expect(await replayLostUserLinks(user, held, 2)).toBe(0)
    server.links = [{ ...verified[0]!, hash: 'f'.repeat(64) }]
    expect(await replayLostUserLinks(user, held, 2)).toBe(0)
    expect(vi.mocked(appendSigchainLink)).not.toHaveBeenCalled()
  })

  it('a held link that does not carry its own signature is refused by the crate, and nothing is appended (F4)', async () => {
    const { user, held, verified } = await othersChain()
    server.links = verified.slice(0, 1)
    vi.mocked(appendSigchainLink).mockClear()
    const tampered = [held[0]!, { ...held[1]!, signature: held[0]!.signature }]
    await expect(replayLostUserLinks(user, tampered, 2)).rejects.toThrow('does not carry its own hash and signature')
    expect(vi.mocked(appendSigchainLink)).not.toHaveBeenCalled()
  })

  it('a user the restored server does not name yet (403) is left to the hub append', async () => {
    const { user, held } = await othersChain()
    vi.mocked(getSigchain).mockRejectedValueOnce(new ApiError(403, 'Forbidden'))
    vi.mocked(appendSigchainLink).mockClear()
    expect(await replayLostUserLinks(user, held, 2)).toBe(0)
    expect(vi.mocked(appendSigchainLink)).not.toHaveBeenCalled()
  })
})

describe('identity setup never stops at genesis (#4083)', () => {
  it('finishes a setup whose envelope POST went unanswered, from the server\'s head: one genesis, one complete chain', async () => {
    const device = newDevice('device-identity')
    local.device = device
    const user = device.keys.signingPubkeyHex
    // The network drops under the PUK envelope POST, as in the 3-of-64 stall:
    // the request is never answered (a NetworkError — no longer an offline queue entry).
    vi.mocked(distributePukEnvelopes).mockRejectedValueOnce(new NetworkError('Failed to fetch'))
    const errors: unknown[] = []
    const initsBefore = vi.mocked(userInitPayloadFromState).mock.calls.length
    const appendsBefore = vi.mocked(appendSigchainLink).mock.calls.length

    const stop = driveDeviceIdentity(user, err => errors.push(err))
    try {
      await vi.waitFor(() => expect(identitySetupState(user)).toBe('unfinished'))
      expect(server.links.map(l => l.linkType)).toEqual(['genesis'])
      await vi.waitFor(() => expect(identitySetupState(user)).toBe('complete'), { timeout: IDENTITY_RETRY_BASE_MS * 3 })
    } finally {
      stop()
    }

    expectCompleteChain(device)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(NetworkError)
    // The retry resumed the chain the server held: no second genesis was built or signed.
    expect(vi.mocked(userInitPayloadFromState).mock.calls.length - initsBefore).toBe(1)
    expect(vi.mocked(appendSigchainLink).mock.calls.slice(appendsBefore).filter(([, body]) => body.linkType === 'genesis')).toHaveLength(1)
  })

  it('names the sealed seed by the key its claim names, so the server can tell a stray envelope from it', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    const epoch = server.links[1].payload as SigchainPukEpochPayload
    expect(server.envelopes.map(e => e.dhPubkey)).toEqual([epoch.dhPubkey])
  })

  it('reports a served envelope that does not open to the claimed keys on every verification, until the server serves one that does', async () => {
    const device = newDevice('device-identity')
    local.device = device
    const user = device.keys.signingPubkeyHex
    // A server that answers with another attempt's envelope under the claim:
    // sealed to this device at its address, so it opens, but to another seed.
    const stray = await createInitialPukMock(device.keys.encryptionPubkeyHex, device.keys.deviceId)
    const strayAnswer = async (deviceId: string) => ({
      id: 'env', userPubkey: user, deviceId, generation: 1, envelope: stray.envelope, createdAt: new Date().toISOString(),
    })
    vi.mocked(getPukEnvelope).mockImplementationOnce(strayAnswer).mockImplementationOnce(strayAnswer)

    await expect(ensureDeviceIdentity(user)).rejects.toBeInstanceOf(PukEnvelopeMismatchError)
    expect(server.links.map(l => l.linkType)).toEqual(['genesis', 'puk_epoch'])
    // The chain now holds a puk_epoch, so a retry only verifies it, and the check runs again and still fails.
    await expect(ensureDeviceIdentity(user)).rejects.toBeInstanceOf(PukEnvelopeMismatchError)
    expect(identitySetupState(user)).not.toBe('complete')
    // Once the sealed envelope is what the server answers, the check passes and the setup is complete.
    await ensureDeviceIdentity(user)
    expect(identitySetupState(user)).toBe('complete')
    expectCompleteChain(device)
  })

  it('takes an answer naming another user as a mismatch', async () => {
    const device = newDevice('device-identity')
    local.device = device
    const user = device.keys.signingPubkeyHex
    vi.mocked(getPukEnvelope).mockImplementationOnce(async deviceId => {
      const stored = server.envelopes.find(e => e.deviceId === deviceId)!
      return { id: 'env', userPubkey: 'ff'.repeat(32), ...stored, createdAt: new Date().toISOString() }
    })
    await expect(initializeUserIdentity(user)).rejects.toBeInstanceOf(PukEnvelopeMismatchError)
  })

  it('records a finished chain as complete on every start', async () => {
    const device = newDevice('device-identity')
    local.device = device
    await initializeUserIdentity(device.keys.signingPubkeyHex)
    await ensureDeviceIdentity(device.keys.signingPubkeyHex)
    expect(identitySetupState(device.keys.signingPubkeyHex)).toBe('complete')
  })

  it('tells a device that did not create the user how to recover, and does not retry what it cannot finish', async () => {
    const creator = newDevice('device-creator')
    local.device = creator
    const user = creator.keys.signingPubkeyHex
    await strandAfterGenesis(user)

    local.device = newDevice('device-other')
    const errors: unknown[] = []
    const stop = driveDeviceIdentity(user, err => errors.push(err))
    try {
      await vi.waitFor(() => expect(identitySetupState(user)).toBe('unfinishable'))
      await new Promise(resolve => setTimeout(resolve, IDENTITY_RETRY_BASE_MS + 500))
    } finally {
      stop()
    }
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(NotIdentityDeviceError)
    expect(server.links.map(l => l.linkType)).toEqual(['genesis'])
  })
})

/**
 * #4086: the device's check of its served PUK envelope holds nothing between
 * runs. Rust opens the envelope with the device key and matches it to the
 * chain's claim, so a fresh process, and a device that never sealed it, run
 * the same check as the device that did.
 */
describe('the PUK envelope check is stateless (#4086)', () => {
  /** A second envelope for `device` at its address and generation 1: it opens, to another seed. */
  async function swapStoredEnvelope(device: Device): Promise<void> {
    const stray = await createInitialPukMock(device.keys.encryptionPubkeyHex, device.keys.deviceId)
    server.envelopes = server.envelopes.map(e => ({ ...e, envelope: stray.envelope }))
  }

  it('a restart between the claim and the check still checks: a swapped envelope is reported by the new process', async () => {
    const device = newDevice('device-identity')
    local.device = device
    const user = device.keys.signingPubkeyHex
    // The claim lands, but its response is lost: this attempt never reaches its check.
    const append = vi.mocked(appendSigchainLink).getMockImplementation()!
    vi.mocked(appendSigchainLink).mockImplementationOnce(append).mockImplementationOnce(async (...args) => {
      await append(...args)
      throw new NetworkError('Failed to fetch')
    })
    await expect(initializeUserIdentity(user)).rejects.toBeInstanceOf(NetworkError)
    expect(server.links.map(l => l.linkType)).toEqual(['genesis', 'puk_epoch'])
    await swapStoredEnvelope(device)

    // The restart: a new process, holding nothing from the attempt that sealed.
    vi.resetModules()
    const restarted = await import('./user-identity')
    await expect(restarted.ensureDeviceIdentity(user)).rejects.toBeInstanceOf(restarted.PukEnvelopeMismatchError)
    expect(restarted.identitySetupState(user)).toBeUndefined()
  })

  it('a device restored from a backup checks the envelope it did not seal, and a swapped one is reported to it', async () => {
    const original = newDevice('device-identity')
    local.device = original
    const user = original.keys.signingPubkeyHex
    await initializeUserIdentity(user)
    const restored: Device = { ...original, keys: { ...original.keys, deviceId: 'device-restored' } }
    local.device = restored

    // The genuine envelope, at the id the chain names, passes for the restored device.
    vi.mocked(getPukEnvelope).mockClear()
    await ensureDeviceIdentity(user)
    expect(vi.mocked(getPukEnvelope).mock.calls).toEqual([['device-identity']])
    expect(identitySetupState(user)).toBe('complete')

    await swapStoredEnvelope(original)
    const err = await ensureDeviceIdentity(user).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PukEnvelopeMismatchError)
    expect((err as InstanceType<typeof PukEnvelopeMismatchError>).detail).toMatch(/not the ones the chain claims/)

    // Nothing served at all (404), under a claim sealed to this device, is a mismatch too.
    server.envelopes = []
    await expect(ensureDeviceIdentity(user)).rejects.toThrow(/no PUK envelope is served/)
  })

  it('a device removal is not held up by a swapped envelope: the revocation goes on, and the next verification reports it', async () => {
    const owner = newDevice('device-identity')
    local.device = owner
    const user = owner.keys.signingPubkeyHex
    await initializeUserIdentity(user)
    const lost = newDevice('device-lost')
    await appendDeviceAdd(owner, lost, 'device-lost')
    await swapStoredEnvelope(owner)

    await appendDeviceRemoval(user, { deviceId: 'device-lost', devicePubkey: lost.keys.signingPubkeyHex })
    expect(server.links.map(l => l.linkType)).toEqual(['genesis', 'puk_epoch', 'device_add', 'device_remove'])
    await expect(ensureDeviceIdentity(user)).rejects.toBeInstanceOf(PukEnvelopeMismatchError)
  })

  it('a server that loses the claim after answering it gets it back from the head this device recorded, and the envelope is checked against it', async () => {
    const device = newDevice('device-identity')
    local.device = device
    const user = device.keys.signingPubkeyHex
    // The server takes the claim, answers it, and serves the chain without it.
    const append = vi.mocked(appendSigchainLink).getMockImplementation()!
    vi.mocked(appendSigchainLink).mockImplementationOnce(append).mockImplementationOnce(async (...args) => {
      const record = await append(...args)
      server.links = server.links.filter(l => l.linkType !== 'puk_epoch')
      return record
    })
    vi.mocked(getPukEnvelope).mockClear()
    await initializeUserIdentity(user)
    // Recorded as the held head, the claim is a lost link (#3729), re-submitted
    // byte for byte — not a genesis-only chain verified as if nothing were owed.
    expectCompleteChain(device)
    expect(vi.mocked(getPukEnvelope)).toHaveBeenCalledTimes(1)
    expect(identitySetupState(user)).toBe('complete')
  })

  it('a device linked after the claim is owed no envelope: it verifies without fetching one', async () => {
    const owner = newDevice('device-identity')
    local.device = owner
    const user = owner.keys.signingPubkeyHex
    await initializeUserIdentity(user)
    const linked = newDevice('device-linked')
    await appendDeviceAdd(owner, linked, 'device-linked')

    local.device = linked
    vi.mocked(getPukEnvelope).mockClear()
    await ensureDeviceIdentity(user)
    expect(vi.mocked(getPukEnvelope)).not.toHaveBeenCalled()
    expect(identitySetupState(user)).toBe('complete')
  })
})
