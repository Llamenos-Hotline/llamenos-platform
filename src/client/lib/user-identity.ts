/**
 * User identity initialisation — the sigchain genesis link and the first PUK.
 *
 * Runs once, on the device that creates the user (invite onboarding or admin
 * bootstrap), after the user exists server-side and BEFORE the device's
 * session is committed (loginAfterKeyLoaded), so the app never enters its
 * logged-in state for a user without an identity. It produces the state
 * every later key-management feature assumes exists
 * (docs/protocol/PROTOCOL.md §2.11 "Identity initialisation"):
 *
 *   1. seq 1 `genesis` link (payload `user_init`, built in Rust) naming this
 *      device's Ed25519, X25519 and X-Wing keys with the possession signature
 *      over the X-Wing key, signed by this device (spec
 *      2026-11-25-v2-device-linking-and-recovery §5 as revised 2026-11-26). No
 *      `device_add` can name the first device, so this is where its X-Wing key
 *      enters the chain; the key is fixed for the device's life.
 *   2. PUK generation 1: seed created in Rust CryptoState (it never enters
 *      JavaScript, #4041) and bound to the head this device holds (#4042), HPKE-sealed to this
 *      device (LABEL_PUK_WRAP_TO_DEVICE, AAD `<label>:<deviceId>`, where
 *      `deviceId` is the id the chain names for this device's keys — not its
 *      local id after a restore, #4036), stored at POST /api/puk/envelopes. The envelope is stored BEFORE the chain claims
 *      the PUK, so a chain never names a PUK whose seed was lost.
 *   3. seq 2 `puk_epoch` link binding the PUK's public keys into the chain.
 *   4. The chain as the server now stores it is re-verified with
 *      packages/crypto `verify_sigchain`, so any client/server disagreement on
 *      the canonical form fails onboarding instead of shipping a chain no
 *      device can verify — and the verified chain must name the X-Wing key
 *      this device holds. The PUK envelope the server serves this device must
 *      open, with its key, to the keys the chain's `puk_epoch` claims (Rust's
 *      stateless check, run on every verification, #4086).
 *
 * Every step is keyed off the server's current chain, so a retry after a
 * partial failure — onboarding's own, or `ensureDeviceIdentity` on a later
 * start — resumes where the previous attempt stopped. A chain is initialised
 * only once it holds a `puk_epoch`; before the PUK is claimed over a served
 * genesis, that prefix is verified to authorise this device under its X-Wing
 * key, so nothing is signed over a chain this device cannot vouch for.
 */
import {
  SIGCHAIN_GENESIS_SEQ,
  sigchainGenesisPayloadSchema,
  type SigchainDeviceRemovePayload,
  type SigchainGenesisPayload,
  type SigchainLinkRecord,
  type SigchainLinkType,
  type SigchainPukEpochPayload,
} from '@protocol/schemas'
import type { AppendSigchainLinkBody, PukEnvelopeResponse } from '@protocol/schemas'
import type { PukChainRequest } from '@protocol/schemas/hub-chain'
import { appendSigchainLink, distributePukEnvelopes, getPukEnvelope, getSigchain } from './api/identity'
import { ApiError, isDeferredRequest } from './api/client'
import {
  getDevicePubkeys,
  getVerifiedSigchainHead,
  setVerifiedSigchainHead,
  pukCheckEnvelopeFromState,
  pukCreateFromState,
  pukOwedEnvelopeFromState,
  sigchainCreateLinkFromState,
  hubChainCall,
  userInitPayloadFromState,
  type DeviceKeyState,
  type SigchainLink,
  type SigchainVerifiedState,
} from './platform'

/**
 * Every identity step runs one at a time, in call order. Onboarding's
 * `initializeUserIdentity` and the signed-in start's `ensureDeviceIdentity`
 * can overlap; each step is keyed off the server's current chain, so run in
 * turn the second finds the first's links and does nothing — run together both
 * would sign a link at the same seq and one would be refused.
 */
let identityQueue: Promise<unknown> = Promise.resolve()
function serialised<T>(step: () => Promise<T>): Promise<T> {
  const attempt = () => retryOnChainConflict(step)
  const run = identityQueue.then(attempt, attempt)
  identityQueue = run.catch(() => undefined)
  return run
}

/**
 * Where this device's identity setup stands for a user, after the last attempt
 * to finish or check it (#4083):
 *
 * - `complete` — the chain holds a `puk_epoch`;
 * - `unfinished` — the chain holds none, and the last attempt to finish it on
 *   this device failed: it is retried, and the user is offered a retry;
 * - `unfinishable` — the chain holds none and this is not the device that
 *   created the user, so nothing here can finish it: the user is told how to
 *   recover.
 *
 * No entry means no verdict yet (nothing has run, or the chain could not be
 * read). A failure verifying a finished chain is not a setup state: it is
 * reported where it is found, never offered as a retry.
 */
export type IdentitySetupState = 'complete' | 'unfinished' | 'unfinishable'

let setupState: { userPubkey: string; state: IdentitySetupState } | null = null
const setupListeners = new Set<(userPubkey: string, state: IdentitySetupState) => void>()

function recordSetupState(userPubkey: string, state: IdentitySetupState): void {
  setupState = { userPubkey, state }
  for (const listener of setupListeners) listener(userPubkey, state)
}

/** The identity setup state last recorded for `userPubkey`, if any. */
export function identitySetupState(userPubkey: string): IdentitySetupState | undefined {
  return setupState?.userPubkey === userPubkey ? setupState.state : undefined
}

/** Be told each time an identity setup state is recorded. Returns the unsubscribe. */
export function onIdentitySetupState(listener: (userPubkey: string, state: IdentitySetupState) => void): () => void {
  setupListeners.add(listener)
  return () => { setupListeners.delete(listener) }
}

/**
 * A user's chain holds no `puk_epoch` and this device did not create the user:
 * only the device whose keys the user's key is can sign its genesis and PUK.
 */
export class NotIdentityDeviceError extends Error {
  constructor() {
    super('Identity initialisation must run on the device that created the user')
    this.name = 'NotIdentityDeviceError'
  }
}

/**
 * The server refuses an append whose seq or prevHash is not its current head
 * with a 409: another writer of this user's chain (this device in another
 * window, or another device) appended first. Every step re-reads the chain, so
 * running it again from the new head either finds its work already done or
 * appends after it. A bounded number of times: a chain that keeps moving under
 * us is reported, not chased.
 */
async function retryOnChainConflict<T>(step: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await step()
    } catch (err) {
      const conflict = err instanceof ApiError && err.status === 409 && /sequence mismatch|prevHash mismatch/.test(err.body)
      if (!conflict || i >= attempts) throw err
    }
  }
}

/** Map a server sigchain record to the packages/crypto `SigchainLink` shape. */
export function toCryptoSigchainLink(record: SigchainLinkRecord): SigchainLink {
  return {
    id: record.id,
    seq: record.seqNo,
    prevHash: record.prevHash === '' ? null : record.prevHash, // '' is the legacy alias for the genesis null
    entryHash: record.hash,
    signerDeviceId: record.signerDeviceId,
    signerPubkey: record.signerPubkey,
    signature: record.signature,
    timestamp: record.timestamp,
    payloadJson: JSON.stringify(record.payload),
  }
}

/** Sign `payload` as the next link after `head` and append it to the user's chain. */
async function appendSignedLink(
  userPubkey: string,
  linkType: SigchainLinkType,
  payload: SigchainGenesisPayload | SigchainPukEpochPayload | SigchainDeviceRemovePayload,
  head: SigchainLinkRecord | null,
): Promise<SigchainLinkRecord> {
  const seqNo = head ? head.seqNo + 1 : SIGCHAIN_GENESIS_SEQ
  const timestamp = new Date().toISOString()
  const signed = await sigchainCreateLinkFromState(
    crypto.randomUUID(),
    seqNo,
    head?.hash ?? null,
    timestamp,
    JSON.stringify(payload),
  )
  return appendSigchainLink(userPubkey, {
    seqNo,
    linkType,
    payload,
    signature: signed.signature,
    prevHash: head?.hash ?? null,
    hash: signed.entryHash,
    signerDeviceId: signed.signerDeviceId,
    signerPubkey: signed.signerPubkey,
    timestamp,
  })
}

/**
 * Create the user's sigchain genesis link and first PUK from the unlocked
 * device keys. Idempotent: a user whose chain already holds a genesis and a
 * PUK epoch only gets the verification step.
 *
 * @returns the verified chain state (active device pubkeys, head).
 */
export function initializeUserIdentity(userPubkey: string): Promise<SigchainVerifiedState> {
  return serialised(() => initializeUserIdentityNow(userPubkey))
}

async function initializeUserIdentityNow(userPubkey: string): Promise<SigchainVerifiedState> {
  const device = await getDevicePubkeys()
  if (!device) throw new Error('Device keys are not unlocked')
  if (device.signingPubkeyHex !== userPubkey) throw new NotIdentityDeviceError()

  // Guard the chain this step signs over, not an earlier read of it: a server
  // that rolls the chain back between reads must not get a second genesis.
  let links = await servedOwnChain(userPubkey)

  if (links.length === 0) {
    const genesis = sigchainGenesisPayloadSchema.parse(JSON.parse(await userInitPayloadFromState()))
    links = [await appendSignedLink(userPubkey, 'genesis', genesis, null)]
  }

  if (!holdsPukEpoch(links)) {
    // The PUK is claimed by a link signed over the served head, so the served
    // prefix is verified first: it must be a chain that authorises this device
    // under the X-Wing key it holds, or nothing is created and nothing signed.
    // The genesis is this device's by its KEYS (the user's key is this device's
    // signing key, checked above), never by its local device id: a device
    // restored from a backup holds the same keys under a new local id (#4036).
    const verified = await verifyAuthorisesDevice(userPubkey, links, device)
    assertNamesHeldKemKey(verified, device)
    // The PUK is bound to the head this device holds (#4042): the chain just
    // verified is recorded first (it extends any head held, checked above), and
    // Rust refuses to create over a served chain that does not extend it.
    await recordVerifiedHead(verified, links.map(toCryptoSigchainLink))
    // Rust seals the seed to the address the chain names for this device's keys
    // and says which it is: the envelope is stored there, the id the server
    // authorises and the envelope's AAD binds. The seed stays in Rust (#4041).
    const { pukState, envelope, deviceId } = await pukCreateFromState(await pukChainRequest(userPubkey, links))
    // The envelope names the seed it seals by the key the claim below names
    // (#4083): the server supersedes an abandoned attempt's envelope with it,
    // and refuses the claim while a stray one is stored.
    await distributePukEnvelopes({
      envelopes: [{ deviceId, generation: pukState.generation, envelope, dhPubkey: pukState.dhPubkeyHex }],
    })
    const epoch: SigchainPukEpochPayload = {
      type: 'puk_epoch',
      generation: pukState.generation,
      signPubkey: pukState.signPubkeyHex,
      dhPubkey: pukState.dhPubkeyHex,
    }
    links = [...links, await appendSignedLink(userPubkey, 'puk_epoch', epoch, links[links.length - 1])]
    // The claim is recorded as the held head, so a server that later serves the
    // chain without it is refused as a rollback, never verified as unfinished.
    await recordVerifiedHead(await verifyAuthorisesDevice(userPubkey, links, device), links.map(toCryptoSigchainLink))
  }

  // Verification checks the envelope the server now serves against the claim.

  return verifyDeviceIdentityNow(userPubkey)
}

/**
 * The PUK envelope the server serves this device does not open, with this
 * device's key, to the keys its chain's current `puk_epoch` claims (#4086), or
 * none is served though the claim was sealed to this device. Rust decides it
 * (`puk_envelope_mismatch`); `detail` is its account of the difference.
 */
export class PukEnvelopeMismatchError extends Error {
  constructor(readonly deviceId: string, readonly generation: number, readonly detail: string) {
    super(`The PUK envelope served for device ${deviceId} at generation ${generation} does not open to the keys the chain claims: ${detail}`)
    this.name = 'PukEnvelopeMismatchError'
  }
}

/** The PUK envelope the server stores for `deviceId`, or null when it stores none (404). */
async function servedPukEnvelope(deviceId: string): Promise<PukEnvelopeResponse | null> {
  try {
    return await getPukEnvelope(deviceId)
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null
    throw err
  }
}

/**
 * This device's own check of the PUK envelope it is served, against `links`
 * (its user's chain, just verified and recorded as the held head): Rust says
 * which envelope the chain's current claim owes this device, and checks the
 * one served opens with the device key to the claimed keys (#4086). It holds
 * nothing between runs, so it runs on every verification — after a restart
 * between the claim and the check, and on a device restored from a backup,
 * exactly as on the device that sealed it. The seed stays in Rust (#4041).
 */
async function checkServedPukEnvelope(userPubkey: string, links: SigchainLinkRecord[]): Promise<void> {
  const chain = await pukChainRequest(userPubkey, links)
  const owed = await pukOwedEnvelopeFromState(chain)
  if (!owed) return
  const served = await servedPukEnvelope(owed.deviceId)
  try {
    await pukCheckEnvelopeFromState(chain, served)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!message.startsWith('puk_envelope_mismatch')) throw err
    const mismatch = new PukEnvelopeMismatchError(owed.deviceId, owed.generation, message)
    console.error(`[user-identity] ${mismatch.message}`)
    throw mismatch
  }
}

/**
 * A chain is initialised once it holds a `puk_epoch`: that link binds the PUK's
 * public keys into the chain, so a device can tell a swapped PUK envelope from
 * the real one. A genesis-only chain is an initialisation that stopped part-way
 * (the envelope POST or the epoch append failed) and is resumed, never taken as
 * finished.
 */
function holdsPukEpoch(links: SigchainLinkRecord[]): boolean {
  // The signed payload's type, never the record's unsigned `linkType`.
  return links.some(link => (link.payload as { type?: unknown }).type === 'puk_epoch')
}

/**
 * Verify the user's chain as the server stores it, and that it authorises this
 * device under the X-Wing key this device holds. The key is never redrawn and
 * never republished: a chain naming another key for this device (a device
 * restored from a backup without its X-Wing seed, or a clone of another
 * device's identity) is reported, not repaired — re-keying a device is
 * removing it and linking it again (spec L6).
 *
 * @returns the verified chain state.
 */
async function verifyDeviceIdentityNow(
  userPubkey: string,
  { checkEnvelope = true }: { checkEnvelope?: boolean } = {},
): Promise<SigchainVerifiedState> {
  const device = await getDevicePubkeys()
  if (!device) throw new Error('Device keys are not unlocked')

  const links = await servedOwnChain(userPubkey)
  const verified = await verifyAuthorisesDevice(userPubkey, links, device)
  await recordVerifiedHead(verified, links.map(toCryptoSigchainLink))
  assertNamesHeldKemKey(verified, device)
  if (!checkEnvelope) return verified
  // Rust reads the claim from the signed payloads and owes nothing before one,
  // so the check runs on every verification, whatever the records say.
  await checkServedPukEnvelope(userPubkey, links)
  if (holdsPukEpoch(links)) recordSetupState(userPubkey, 'complete')
  return verified
}

/** `links` verified by packages/crypto as `userPubkey`'s chain, with `device` among its active devices. */
async function verifyAuthorisesDevice(
  userPubkey: string,
  links: SigchainLinkRecord[],
  device: DeviceKeyState,
): Promise<SigchainVerifiedState> {
  // The crate's verifier (`hub_chain::call` verifySigchain) — the same one the
  // hub chain's signer checks use, so a recovery link is decided by its
  // approvals and never accepted on trust (#2963).
  const verified = await hubChainCall('verifySigchain', { links: links.map(toCryptoSigchainLink) })
  if (verified.userPubkey !== userPubkey || !verified.activeDevicePubkeys.includes(device.signingPubkeyHex)) {
    throw new Error('Verified sigchain does not authorise this device')
  }
  return verified
}

function assertNamesHeldKemKey(verified: SigchainVerifiedState, device: DeviceKeyState): void {
  const named = verified.activeDeviceKeys.find(k => k.devicePubkey === device.signingPubkeyHex)
  if (named?.encryptionPubkey !== device.kemPubkeyHex) {
    throw new Error('The verified sigchain names a different X-Wing key for this device than the one it holds')
  }
}

/**
 * Refuse a served chain that does not extend the head this device last
 * verified for `userPubkey`: an empty, shorter or forked chain is a rollback,
 * and re-initialising it would sign a second genesis (#2496).
 */
export async function assertExtendsVerifiedHead(userPubkey: string, links: SigchainLinkRecord[]): Promise<void> {
  const known = await getVerifiedSigchainHead()
  if (!known) return
  // Fail closed: another user's head is not "no head" (sign-out clears it).
  if (known.userPubkey !== userPubkey) throw new Error('The sigchain head this device recorded is another user\'s')
  const at = links[known.seq - 1]
  if (!at || at.hash !== known.hash) {
    throw new Error('The server\'s sigchain does not extend the head this device verified')
  }
}

/**
 * Record `verified` — the state of `links`, just verified in the crate — as the
 * head this device holds, with the links themselves (#3729): what a later
 * restore is proved behind from, and re-submitted from.
 */
export async function recordVerifiedHead(verified: SigchainVerifiedState, links: SigchainLink[]): Promise<void> {
  // Monotonic: two verifications racing (identity start, hub founding) never
  // move the recorded head backwards for the same user.
  const known = await getVerifiedSigchainHead()
  if (known && known.userPubkey === verified.userPubkey && known.seq > verified.headSeq) return
  if (links.length !== verified.headSeq || links.at(-1)?.entryHash !== verified.headHash) {
    throw new Error('The links recorded with a verified sigchain head must end at that head')
  }
  await setVerifiedSigchainHead({ userPubkey: verified.userPubkey, seq: verified.headSeq, hash: verified.headHash, links })
}

/**
 * The chain request every PUK operation takes (create, open, rotate,
 * `pukAddresses`): `links`, `userPubkey`'s chain as served, and the head this
 * device persisted for it. Rust refuses a served chain that is not that head
 * or a strict extension of it (`puk_head_not_extended`, #4042), so a chain cut
 * short before a `device_remove` never re-admits the removed device. With no
 * head held for `userPubkey` there is nothing to bind to, and no PUK
 * operation runs: verify the chain first ({@link recordVerifiedHead}).
 */
export async function pukChainRequest(userPubkey: string, links: SigchainLinkRecord[]): Promise<PukChainRequest> {
  const held = await getVerifiedSigchainHead()
  if (!held || held.userPubkey !== userPubkey) {
    throw new Error('No verified sigchain head is held for this user: a PUK operation needs one')
  }
  return {
    links: links.map(toCryptoSigchainLink),
    heldHead: { userPubkey: held.userPubkey, seq: held.seq, hash: held.hash },
  }
}

/**
 * This device's own user chain as it last verified it ({@link recordVerifiedHead}),
 * as the one-element list of user chains the crate takes, or none.
 */
export async function heldOwnUserChain(): Promise<SigchainLink[][]> {
  const own = await getVerifiedSigchainHead()
  // A head recorded before #3729 holds no links: none are held, and the next
  // verification of this user's chain records them.
  return own?.links && own.links.length > 0 ? [own.links] : []
}

/**
 * The links of this device's own user chain the server lost (#3729): its
 * chain is a STRICT prefix of the one this device last verified — a server
 * restored from a backup is behind, not rolled back. Empty when the served
 * chain is not behind: it reaches the held head, or it is something else
 * entirely (a rewrite), which {@link assertExtendsVerifiedHead} refuses.
 */
export async function lostOwnLinks(userPubkey: string, served: SigchainLinkRecord[]): Promise<SigchainLink[]> {
  const known = await getVerifiedSigchainHead()
  if (!known || known.userPubkey !== userPubkey) return []
  // A head recorded before #3729 holds no links, so nothing is proved lost.
  const held = known.links ?? []
  // The held links are evidence only if they are the chain the head was verified at.
  if (held.length !== known.seq || held.at(-1)?.entryHash !== known.hash) return []
  if (served.length >= held.length) return []
  if (served.some((link, i) => link.seqNo !== held[i].seq || link.hash !== held[i].entryHash)) return []
  return held.slice(served.length)
}

/**
 * The append body that re-submits a link this device verified, byte for byte.
 * The crate builds it (`sigchainAppendBody`), as on Android and iOS, and
 * refuses a held link that does not carry its own hash and signature.
 */
async function resubmission(link: SigchainLink): Promise<AppendSigchainLinkBody> {
  return (await hubChainCall('sigchainAppendBody', { link })).body
}

/**
 * Re-submit, in order, the links of this user's own chain the server lost
 * (#3729, {@link lostOwnLinks}). They go in before any hub link that pins
 * them. Each is a link this device verified, and the server re-checks every
 * one exactly as it checks a new link. Returns the chain the server stores after.
 */
async function resubmitOwnLinks(userPubkey: string, served: SigchainLinkRecord[]): Promise<SigchainLinkRecord[]> {
  const lost = await lostOwnLinks(userPubkey, served)
  if (lost.length === 0) return served
  for (const link of lost) await appendSigchainLink(userPubkey, await resubmission(link))
  return (await getSigchain(userPubkey)).links
}

/**
 * This user's chain as the server stores it, once it extends the head this
 * device verified: a server behind this device — its chain a strict prefix of
 * the held one, after a restore — is given the lost links back first; any
 * other chain that does not extend the head is refused as a rollback.
 */
export async function servedOwnChain(userPubkey: string): Promise<SigchainLinkRecord[]> {
  const links = await resubmitOwnLinks(userPubkey, (await getSigchain(userPubkey)).links)
  await assertExtendsVerifiedHead(userPubkey, links)
  return links
}

/**
 * Re-submit this user's lost links, if the server is behind on them, from
 * inside the identity queue — the step a hub's restore runs before it
 * re-submits the hub links that pin them. Resolves with how many were lost.
 */
export function resubmitLostOwnLinks(): Promise<number> {
  return serialised(async () => {
    const known = await getVerifiedSigchainHead()
    if (!known) return 0
    const { links } = await getSigchain(known.userPubkey)
    const lost = await lostOwnLinks(known.userPubkey, links)
    if (lost.length > 0) await resubmitOwnLinks(known.userPubkey, links)
    return lost.length
  })
}

/**
 * Replay, for ANOTHER user, the links of their chain a server restored from a
 * backup lost (#3729), up to `upTo` — the head a hub link about to be
 * re-submitted pins. `held` is that user's chain as this device verified it
 * (beside the held hub chain). Only a served chain that is a strict prefix of
 * the held one is behind; anything else is left for the hub append to judge.
 * The server takes another user's link only as a replay (`replay: true`) from
 * a member of a hub whose chain names them, and verifies it exactly as a new
 * link — so the hub does not stall for good when that user's own device is
 * gone. Answers how many links were replayed.
 */
export async function replayLostUserLinks(user: string, held: SigchainLink[], upTo: number): Promise<number> {
  const want = held.slice(0, upTo)
  let served: SigchainLinkRecord[]
  try {
    served = (await getSigchain(user)).links
  } catch (err) {
    // Not named by the server's chain yet (the hub link naming them is still
    // to be replayed): the hub append below decides.
    if (err instanceof ApiError && err.status === 403) return 0
    throw err
  }
  if (served.length >= want.length) return 0
  if (served.some((link, i) => link.seqNo !== want[i].seq || link.hash.toLowerCase() !== want[i].entryHash.toLowerCase())) return 0
  const lost = want.slice(served.length)
  for (const link of lost) await appendSigchainLink(user, { ...(await resubmission(link)), replay: true })
  return lost.length
}

/** Append an idempotent, signed device removal from an unlocked surviving device. */
export function appendDeviceRemoval(userPubkey: string, target: { deviceId: string; devicePubkey: string }): Promise<SigchainVerifiedState> {
  return serialised(async () => {
    const device = await getDevicePubkeys()
    if (!device) throw new Error('Device keys are not unlocked')
    const links = await servedOwnChain(userPubkey)
    await verifyAuthorisesDevice(userPubkey, links, device)
    const alreadyRemoved = links.some(link => {
      const payload = link.payload as { type?: unknown; devicePubkey?: unknown }
      return payload.type === 'device_remove' && payload.devicePubkey === target.devicePubkey
    })
    if (!alreadyRemoved) {
      const payload: SigchainDeviceRemovePayload = { type: 'device_remove', ...target }
      await appendSignedLink(userPubkey, 'device_remove', payload, links.at(-1) ?? null)
    }
    // A removal is never held up by the PUK envelope check: the server's answer
    // to it must not stop the revocation that follows. The next verification
    // checks the envelope.
    return verifyDeviceIdentityNow(userPubkey, { checkEnvelope: false })
  })
}

/**
 * Bring a signed-in device's identity up to date, on every start: the user's
 * genesis and first PUK if this is the user's identity device and its chain
 * holds no `puk_epoch` yet — an empty chain (a user created before identity
 * initialisation existed) or a genesis-only one (an initialisation that stopped
 * part-way), resumed from where it stopped — then verification that the chain
 * authorises this device under the X-Wing key it holds. A device that is not
 * the user's identity device and finds the chain uninitialised cannot finish it;
 * it reports that rather than skipping.
 */
export function ensureDeviceIdentity(userPubkey: string): Promise<SigchainVerifiedState> {
  return serialised(async () => {
    const links = await servedOwnChain(userPubkey)
    if (holdsPukEpoch(links)) return verifyDeviceIdentityNow(userPubkey)
    // A chain with no `puk_epoch` is a setup that never finished — this
    // device's own, stopped part-way on an earlier start, or another device's.
    // It is finished here, from the server's head, or the user is told (#4083).
    try {
      return await initializeUserIdentityNow(userPubkey)
    } catch (err) {
      recordSetupState(userPubkey, err instanceof NotIdentityDeviceError ? 'unfinishable' : 'unfinished')
      throw err
    }
  })
}

/** The first retry of an unfinished identity setup waits this long; each later one this much longer, up to the cap. */
export const IDENTITY_RETRY_BASE_MS = 2_000
const IDENTITY_RETRY_MAX_MS = 30_000
/** Retries of a setup failing on something other than an unanswered request, before only the user's retry is left. */
const IDENTITY_RETRY_ANSWERED_LIMIT = 5

/**
 * Run {@link ensureDeviceIdentity} for a signed-in, unlocked device, and keep
 * running it while setup is unfinished (#4083): a request the server never
 * answered is retried for as long as the session lasts, and any other failure
 * of an unfinished setup a few times, with a growing pause. A finished chain
 * that fails verification, or a setup only another device can finish, is
 * reported and not retried. Returns the cancel, which stops further attempts.
 */
export function driveDeviceIdentity(userPubkey: string, onError: (err: unknown) => void): () => void {
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let answeredFailures = 0
  const attempt = (n: number) => {
    ensureDeviceIdentity(userPubkey).then(
      () => undefined,
      (err: unknown) => {
        if (cancelled) return
        onError(err)
        const deferred = isDeferredRequest(err)
        if (!deferred && identitySetupState(userPubkey) !== 'unfinished') return
        if (!deferred && ++answeredFailures > IDENTITY_RETRY_ANSWERED_LIMIT) return
        timer = setTimeout(() => attempt(n + 1), Math.min(IDENTITY_RETRY_BASE_MS * (n + 1), IDENTITY_RETRY_MAX_MS))
      },
    )
  }
  attempt(0)
  return () => {
    cancelled = true
    if (timer) clearTimeout(timer)
  }
}
