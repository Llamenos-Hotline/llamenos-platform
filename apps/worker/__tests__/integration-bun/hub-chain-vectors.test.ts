/**
 * The server's PRODUCTION reader of the hub-chain and recovery vectors (#2963;
 * wire spec §6.1 "the server: a bun:ffi test"): every case in
 * packages/crypto/tests/fixtures/v2/hub-chain.json and recovery.json opens or
 * fails through `hubChainCall` — the same `ffi_hub_chain` the append route
 * validates with — and each negative fails with its named code, never merely
 * with an error.
 *
 * Also pins tests/mocks/hub-chain-mock.ts (the test-side signer that founds
 * hubs over the API from Node, where `bun:ffi` cannot load) byte-for-byte
 * against the crate: every link the vectors carry that is inside the profile
 * hashes to its `entryHash` under the mock, and the mock's signing message
 * equals the crate's `signingMessage` op. No field is excluded.
 *
 * Needs no database: MUST run under `bun test` (bun:ffi).
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bytesToHex } from '@noble/hashes/utils.js'
import { CryptoError, hubChainCall, type HubChainInput, type SigchainLink } from '@llamenos/crypto/ffi'
import type { HubChainLink, HubChainVerified, HubInviteIntent, SignedHubInvite } from '@protocol/schemas/hub-chain'
import { bundlePermsHashMock, hubInviteSigningMessageMock, hubLinkSigningMessageMock, inviteCodeHashMock, signHubInviteMock } from '../../../../tests/mocks/hub-chain-mock'
import { sigchainAppendBodyMock } from '../../../../tests/mocks/sigchain-mock'

const FIXTURES = join(import.meta.dir, '../../../../packages/crypto/tests/fixtures/v2')
const load = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'))

interface HubCase<E> { name: string; prefix: number; append: HubChainLink[]; anchor?: { seq: number; hash: string }; expect: E }
type Positive = HubCase<Pick<HubChainVerified, 'head' | 'stateHash' | 'state' | 'alerts'>>
type Negative = HubCase<string>

const hub = load('hub-chain.json') as { chain: HubChainLink[]; userChains: SigchainLink[][]; positives: Positive[]; negatives: Negative[] }
const recovery = load('recovery.json') as {
  userChains: SigchainLink[][]
  hubChains: HubChainLink[][]
  positives: { name: string; chain: SigchainLink[]; hubAnchors: { hub: string; head: { seq: number; hash: string } }[]; expect: { activeDevicePubkeys: string[] } }[]
  negatives: { name: string; chain: SigchainLink[]; hubAnchors: { hub: string; head: { seq: number; hash: string } }[]; expect: string }[]
}

function input(c: HubCase<unknown>): HubChainInput {
  return {
    links: [...hub.chain.slice(0, c.prefix), ...c.append],
    userChains: hub.userChains,
    ...(c.anchor ? { anchor: c.anchor } : {}),
  }
}

function codeOf(f: () => unknown): string {
  try {
    f()
    return 'ok'
  } catch (e) {
    if (e instanceof CryptoError) return e.reason ?? `unparsed: ${e.message}`
    throw e
  }
}

describe('hub-chain.json through ffi_hub_chain', () => {
  it('opens every positive with its head, state, stateHash and alerts', () => {
    expect(hub.positives.length).toBe(31)
    for (const p of hub.positives) {
      const v = hubChainCall('verify', input(p))
      const want = p.expect
      expect({ name: p.name, head: v.head, stateHash: v.stateHash, state: v.state, alerts: v.alerts })
        .toEqual({ name: p.name, head: want.head, stateHash: want.stateHash, state: want.state, alerts: want.alerts })
    }
  })

  it('refuses every negative with its named code', () => {
    expect(hub.negatives.length).toBe(48)
    for (const n of hub.negatives) {
      expect({ name: n.name, code: codeOf(() => hubChainCall('verify', input(n))) }).toEqual({ name: n.name, code: n.expect })
    }
  })
})

describe('recovery.json through ffi_hub_chain verifySigchain', () => {
  it('accepts threshold approvals and refuses each negative by code', () => {
    for (const p of recovery.positives) {
      const st = hubChainCall('verifySigchain', {
        links: p.chain, userChains: recovery.userChains, hubChains: recovery.hubChains, hubAnchors: p.hubAnchors,
      })
      expect(st.activeDevicePubkeys).toEqual(p.expect.activeDevicePubkeys)
    }
    expect(recovery.negatives.length).toBe(8)
    for (const n of recovery.negatives) {
      const code = codeOf(() => hubChainCall('verifySigchain', {
        links: n.chain, userChains: recovery.userChains, hubChains: recovery.hubChains, hubAnchors: n.hubAnchors,
      }))
      expect({ name: n.name, code }).toEqual({ name: n.name, code: n.expect })
    }
  })
})

describe('tests/mocks/hub-chain-mock.ts parity with the crate', () => {
  const IN_PROFILE_REFUSALS = new Set(['unsorted-set', 'out-of-profile-string'])
  // Negatives whose link was edited AFTER signing on purpose: their stored
  // entryHash is stale by design, so only crate-vs-mock agreement is checked.
  const TAMPERED_AFTER_SIGNING = new Set(['chain_entry_hash', 'chain_prev_hash'])
  const negLinks = hub.negatives.filter(n => !IN_PROFILE_REFUSALS.has(n.name))
  const stale = new Set(negLinks.filter(n => TAMPERED_AFTER_SIGNING.has(n.expect)).flatMap(n => n.append))
  const links = [...hub.chain, ...negLinks.flatMap(n => n.append)].filter(l => l.sig.length === 128)

  it('hashes every in-profile vector link to its entryHash, and signs the crate\'s exact message', () => {
    expect(links.length).toBeGreaterThan(25)
    for (const l of links) {
      const { entryHash, sig: _sig, signerDevice, ...unsigned } = l
      const mock = hubLinkSigningMessageMock(unsigned, signerDevice)
      const crate = hubChainCall('signingMessage', { unsigned, signerDevice })
      expect(mock.entryHash).toBe(crate.entryHash)
      expect(bytesToHex(mock.message)).toBe(crate.message)
      if (!stale.has(l)) expect(mock.entryHash).toBe(entryHash)
    }
  })

  it('builds the crate\'s re-submission body for every vector user-chain link, and refuses what it refuses (sigchainAppendBody)', () => {
    const userLinks = hub.userChains.flat()
    // Genesis links and a device_add and device_remove: every payload type a replay carries in practice.
    expect(userLinks.length).toBeGreaterThanOrEqual(5)
    for (const link of userLinks) {
      expect(sigchainAppendBodyMock(link)).toEqual(hubChainCall('sigchainAppendBody', { link }).body)
    }
    const tampered = { ...userLinks[1]!, signature: userLinks[0]!.signature }
    expect(() => hubChainCall('sigchainAppendBody', { link: tampered })).toThrow(/own hash and signature/)
    expect(() => sigchainAppendBodyMock(tampered)).toThrow(/own hash and signature/)
  })

  it('computes the crate\'s bundle permission hash', () => {
    for (const perms of [[], ['calls:answer'], ['calls:read-history', 'hubs:manage-members', 'notes:read-all']]) {
      expect(bundlePermsHashMock(perms)).toBe(hubChainCall('permsHash', { permissions: perms }).permsHash)
    }
  })
})

/** hub-invite.json (#3142): every signed invite record opens, or fails with its named code, through `verifyInvite`. */
describe('hub-invite.json through ffi_hub_chain', () => {
  interface InviteCase { name: string; invite: SignedHubInvite; code: string | null }
  const f = load('hub-invite.json') as {
    signingSeed: string
    chain: HubChainLink[]
    userChains: SigchainLink[][]
    positives: Array<InviteCase & { intent: HubInviteIntent; inviterDevice: string; messageHex: string; expect: { inviter: string; bundles: string[]; inviteCodeHash: string } }>
    negatives: Array<InviteCase & { expect: string }>
  }
  const verify = (c: InviteCase) =>
    hubChainCall('verifyInvite', { invite: c.invite, links: f.chain, userChains: f.userChains, ...(c.code ? { code: c.code } : {}) })

  it('opens every positive with its inviter, bundles and code hash', () => {
    expect(f.positives.length).toBe(2)
    for (const p of f.positives) {
      const v = verify(p)
      expect(v.inviter, p.name).toBe(p.expect.inviter)
      expect(v.bundles, p.name).toEqual(p.expect.bundles)
      expect(v.inviteCodeHash, p.name).toBe(p.expect.inviteCodeHash)
    }
  })

  it('refuses every negative with its named code', () => {
    expect(f.negatives.length).toBe(7)
    for (const n of f.negatives) expect(codeOf(() => verify(n)), n.name).toBe(n.expect)
  })

  it('pins the test-side invite signer (tests/mocks/hub-chain-mock.ts) to the crate, byte for byte', () => {
    for (const p of f.positives) {
      expect(bytesToHex(hubInviteSigningMessageMock(p.intent, p.inviterDevice)), p.name).toBe(p.messageHex)
      expect(hubChainCall('inviteMessage', { intent: p.intent, inviterDevice: p.inviterDevice }).message, p.name).toBe(p.messageHex)
      expect(inviteCodeHashMock(p.intent.code), p.name).toBe(p.expect.inviteCodeHash)
      expect(hubChainCall('inviteCodeHash', { code: p.intent.code }).inviteCodeHash, p.name).toBe(p.expect.inviteCodeHash)
      // Ed25519 is deterministic: the mock reproduces the crate's whole record, signature included.
      expect(signHubInviteMock(p.intent, f.signingSeed), p.name).toEqual(p.invite)
    }
  })
})
