/**
 * Conversation thread keys on desktop (#2961; wire spec §2.7).
 *
 * Every message of a conversation is the `message` tier of its own document,
 * sealed to the thread's current key generation (or, while that generation is
 * stale, straight to the thread's reader groups — the server does this for
 * what it writes). The generation secrets live in the Rust keyring with the
 * epoch secrets; the webview sees only public records and plaintext.
 *
 * The thread's readers are a rule, not a list anyone chooses
 * (`threadReadersFor`): the channel's responders and `admins` while the
 * conversation waits, the assignee's own user group and `admins` once it is
 * claimed or transferred. Whichever client next touches a thread whose current
 * generation no longer matches that rule — generation 1 (server-minted, which
 * no client seals to), a claim, a transfer, a rotation of a reader group —
 * mints the next generation to the rule's groups at their current epochs. The
 * server refuses any other reader set, and a racing mint loses with a 409 and
 * adopts the winner's.
 *
 * A generation's signature covers its record, not its headers: who its secret
 * was sealed to is metadata the server serves. So a client SEALS only to a
 * fresh generation it minted itself this session — the one reader set it
 * chose — and otherwise mints its own. Judging freshness by served headers
 * alone would let a server present an old generation, whose secret a removed
 * member still holds, as sealed to today's epochs.
 */
import {
  carrierTransmits,
  generationDocRef,
  messageDocRef,
  threadReadersFor,
  type SealedHeader,
  type SealedTier,
  type ThreadGeneration,
  type ThreadGenerationRecord,
} from '@protocol/schemas/sealed'
import type { HubChainState } from '@protocol/schemas/hub-chain'
import { getThreadGenerations, postThreadGeneration } from './api'
import { ApiError, getApiErrorCode } from './api/client'
import { HubSealingStoppedError, isServerBehindRefusal, loadHubChain } from './hub-chain'
import { noteHeaderKey, openTier, sealFormat2 } from './group-keys'
import { isRekeyingRefusal } from './rekeying'
import { getPublicKeyHex, isUnlocked, KeyLockedError, onLock } from './key-manager'
import { v2Call } from './platform'
import { bytesToUtf8, utf8ToBytes } from '@shared/encoding'

/** The conversation facts the reader rule reads. */
export interface ThreadConversation {
  id: string
  channelType: string
  assignedTo?: string | null
}

/**
 * Per `hub:thread`, the last generation this device minted and the server
 * stored, this session: the record AND the headers this device produced, so
 * its readers are known without trusting anything served.
 */
const mintedHere = new Map<string, ThreadGeneration>()
onLock(() => mintedHere.clear())
const threadKey = (hubId: string, thread: string) => `${hubId}:${thread}`

/**
 * Per `hub:thread`, this device's thread-key work, one run at a time. Two runs
 * over one thread would race each other's mint; and a run begun for the readers
 * the thread had (a waiting thread's responders) must land before this device
 * changes those readers — {@link threadKeySettled}, which a claim awaits — or
 * the server rightly refuses it as a reader set the rule no longer names.
 */
const threadWork = new Map<string, Promise<void>>()

function onThread<T>(hubId: string, thread: string, run: () => Promise<T>): Promise<T> {
  const key = threadKey(hubId, thread)
  const next = (threadWork.get(key) ?? Promise.resolve()).then(run)
  const tail = next.then(() => undefined, () => undefined)
  threadWork.set(key, tail)
  void tail.then(() => { if (threadWork.get(key) === tail) threadWork.delete(key) })
  return next
}

/** Resolves once this device has no thread-key work in flight on the thread (whatever its outcome). */
export async function threadKeySettled(hubId: string, thread: string): Promise<void> {
  await threadWork.get(threadKey(hubId, thread))
}

/** A message as the server serves it: its format, its blob and its headers. */
export interface StoredThreadMessage {
  id: string
  cryptoFormat: number
  encryptedContent: string
  headers: SealedHeader[]
}

/** A generation this device could not adopt, by the crate's closed code — shown, never skipped silently (#2961 A2). */
export interface ThreadKeyAlert {
  gen: number
  code: string
  message: string
}

function signer(): string {
  if (!isUnlocked()) throw new KeyLockedError()
  const pubkey = getPublicKeyHex()
  if (!pubkey) throw new KeyLockedError()
  return pubkey
}

function codeOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return /^([a-z_]+):/.exec(message)?.[1] ?? 'invalid_input'
}

async function verifiedState(hubId: string): Promise<HubChainState> {
  const status = await loadHubChain(hubId)
  // Nothing is sealed to the groups of a hub whose chain is not verified. A
  // `behind` one is told apart by the reply path ({@link isServerBehindRefusal}).
  if (status.kind !== 'verified') throw new HubSealingStoppedError(hubId, status)
  return status.verified.state
}

/**
 * Whether `generation` is sealed to `conv`'s readers now: signed (generation 1
 * is the server's, and clients seal nothing to it), its SIGNED reader set
 * (`record.readers`, #4035) exactly the rule's groups, and its thread-key tier
 * sealed to each of them at its current epoch. The reader set is compared from
 * the signed record, never from the headers alone — the crate refuses, on
 * adoption, any header outside it. Whether its signer is still current — an
 * active device, a hub permission, and a member of one of the signed groups —
 * is the crate's to say ({@link servesReaders}).
 */
export function generationIsFresh(generation: ThreadGeneration, conv: ThreadConversation, state: HubChainState): boolean {
  if (generation.record.signer === null) return false
  const want = threadReadersFor(conv.channelType, conv.assignedTo).map(ref =>
    state.groups.find(g => g.kind === ref.kind && g.subject === ref.subject))
  if (want.some(g => g === undefined)) return false
  const signed = generation.record.readers ?? []
  const wantIds = [...new Set(want.map(g => g!.group))].sort()
  if (signed.length !== wantIds.length || signed.some((g, i) => g !== wantIds[i])) return false
  const headers = generation.sealed.headers
  return headers.length === want.length && want.every(g => headers.some(h => h.hk === 1 && h.rid === g!.group && h.epoch === g!.epoch))
}

/**
 * Whether `generation` serves `conv`'s readers now: {@link generationIsFresh},
 * and its signer may still have something new sealed to it — the signing
 * device is active, the signer holds a hub permission and is a member of one
 * of the signed reader groups (the crate's `threadSignerCurrent`, the rule the
 * server's freshness check shares, #3247, #4035).
 * A generation whose signer left is stale, so this device mints the next.
 */
async function servesReaders(hubId: string, generation: ThreadGeneration, conv: ThreadConversation, state: HubChainState): Promise<boolean> {
  if (!generationIsFresh(generation, conv, state)) return false
  const { current } = await v2Call(signer(), 'threadSignerCurrent', { hub: hubId, record: generation.record })
  return current
}

/**
 * Adopt every generation of the thread this device's groups open, and return
 * the refusals. A generation sealed to groups this device is not in (the
 * responders' generation, for an admin who is not one; an earlier assignee's)
 * is not a refusal: the crate's `no_held_epoch` is simply "not yours".
 */
export async function adoptThread(hubId: string, conversationId: string): Promise<{ generations: ThreadGeneration[]; alerts: ThreadKeyAlert[] }> {
  const me = signer()
  const { generations } = await getThreadGenerations(hubId, conversationId)
  const alerts: ThreadKeyAlert[] = []
  for (const generation of generations) {
    const doc = generationDocRef(hubId, conversationId, generation.record.gen)
    try {
      await v2Call(me, 'adoptThread', { hub: hubId, generation })
      noteHeaderKey(doc, 'thread-key', null)
    } catch (err) {
      const code = codeOf(err)
      if (code === 'no_held_epoch') continue
      if (code === 'header_key_mismatch') noteHeaderKey(doc, 'thread-key', err)
      alerts.push({ gen: generation.record.gen, code, message: err instanceof Error ? err.message : String(err) })
    }
  }
  if (alerts.length > 0) {
    console.error(`[thread-keys] conversation ${conversationId}: ${alerts.length} generation(s) refused`, alerts.map(a => `${a.gen}:${a.code}`))
  }
  return { generations, alerts }
}

/**
 * The thread's current generation, minting the next one first when the
 * current one is stale (rule 3; a claim, transfer or rotation) — or, with
 * `mine`, when this device did not mint it this session (see the module
 * comment: only a reader set this device chose is one it may seal to). The
 * keyring holds the new secret as soon as the crate mints it. A lost race
 * re-reads and adopts the winner's generation.
 */
export function freshGeneration(hubId: string, conv: ThreadConversation, mine = false): Promise<ThreadGenerationRecord> {
  return onThread(hubId, conv.id, () => freshGenerationNow(hubId, conv, mine))
}

async function freshGenerationNow(hubId: string, conv: ThreadConversation, mine: boolean): Promise<ThreadGenerationRecord> {
  const me = signer()
  for (let attempt = 1; attempt <= 3; attempt++) {
    const state = await verifiedState(hubId)
    const { generations } = await adoptThread(hubId, conv.id)
    const current = generations.at(-1)
    if (mine) {
      // Seal to the generation this device minted — its own record and headers —
      // while it is still the thread's latest (same generation, same key) and
      // still sealed to the rule's groups at their current epochs.
      const own = mintedHere.get(threadKey(hubId, conv.id))
      if (own && current && own.record.gen === current.record.gen && own.record.pk === current.record.pk && await servesReaders(hubId, own, conv, state)) {
        return own.record
      }
    } else if (current && await servesReaders(hubId, current, conv, state)) {
      return current.record
    }
    const next = await v2Call(me, 'mintThread', {
      hub: hubId,
      thread: conv.id,
      gen: (current?.record.gen ?? 0) + 1,
      readers: threadReadersFor(conv.channelType, conv.assignedTo),
    })
    try {
      await postThreadGeneration(hubId, conv.id, { generation: next })
      mintedHere.set(threadKey(hubId, conv.id), next)
      return next.record
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && getApiErrorCode(err) === 'thread_generation_conflict') continue
      throw err
    }
  }
  throw new Error(`conversation ${conv.id}: the thread's generation kept moving; try again`)
}

/** Seal a message this user writes as the `message` tier of `messageId`, to the thread's fresh generation. */
export async function sealThreadMessage(hubId: string, conv: ThreadConversation, messageId: string, text: string) {
  const generation = await freshGeneration(hubId, conv, true)
  return sealFormat2({ doc: messageDocRef(hubId, conv.id, messageId), tier: 'message', threads: [generation] }, utf8ToBytes(text))
}

/**
 * Seal a reply this user writes ({@link sealThreadMessage}), or `null` when
 * the server is to seal it: on a channel a carrier transmits, while a reader
 * group awaits a removal rotation this device's keyring refuses to mint or
 * seal for it (`rotation_pending`), or while the hub's server is BEHIND this
 * device after a restore from a backup and sealing waits for the lost links
 * (#3729). The carrier sees that reply in clear, so
 * refusing it would buy no confidentiality and cost the caller their reply
 * (#3247): it goes out with only the plaintext the carrier transmits, and the
 * server seals it to the current epoch as it seals the caller's inbound
 * message. On a thread no carrier transmits the refusal stands.
 */
export async function sealReply(hubId: string, conv: ThreadConversation, messageId: string, text: string): Promise<SealedTier | null> {
  try {
    return await sealThreadMessage(hubId, conv, messageId, text)
  } catch (err) {
    if (carrierTransmits(conv.channelType) && (isRekeyingRefusal(err) || isServerBehindRefusal(err))) return null
    throw err
  }
}

/** Open a message of `conversationId` with whichever generation or epoch secret this device holds. */
export async function openThreadMessage(hubId: string, conversationId: string, message: StoredThreadMessage): Promise<string> {
  const plaintext = await openTier(messageDocRef(hubId, conversationId, message.id), 'message', {
    format: message.cryptoFormat,
    blob: message.encryptedContent,
    headers: message.headers,
  })
  return bytesToUtf8(plaintext)
}
