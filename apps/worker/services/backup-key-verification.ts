import { and, eq, isNotNull, ne, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { serverOpen, type ServerSealPurpose } from '@llamenos/crypto/ffi'
import { hexToBytes } from '@shared/encoding'
import { LABEL_FIREHOSE_AGENT_SEAL } from '@shared/crypto-labels'
import { decrypt, deriveKey } from '../../../signal-notifier/src/crypto'
import notifierLabels from '../../../signal-notifier/src/crypto-labels.json'
import type { Database } from '../db'
import {
  a2pRegistrations,
  activeCalls,
  auditUserKeys,
  banKeyCheck,
  contactIdentifiers,
  devices,
  firehoseConnections,
  hubStorageCredentials,
  inviteCodes,
  providerConfigs,
  serverSecretChecks,
  signalMessageQueue,
  signalRegistrations,
  subscribers,
  systemSettings,
  users,
} from '../db/schema'
import { unsealAgentKey } from '../lib/agent-identity'
import { banKeyFingerprint, SEALED_IDENTIFIER_PREFIX, serverSecretFingerprint } from '../lib/crypto'
import { MESSAGING_SECRETS_SEAL, SEALED_SECRETS_KEY } from './messaging-secrets'
import { a2pSidSeal } from './provider-setup/a2p-registration'
import { providerCredentialSeal } from './provider-setup/crypto'
import { BAN_KEY_CHECK_ID } from './records'

/**
 * Does a backup of the server's secrets open a backup of its data (#2176)?
 *
 * Read-only, against a restored database, for the disaster recovery drill
 * (`scripts/verify-backup-keys.ts`, `deploy/ansible/playbooks/dr-test.yml`). Two kinds of proof:
 *
 *  - every secret is compared with the fingerprint the database recorded. For a key that only
 *    hashes there is no other evidence: no stored hash can be recomputed. A change the operator
 *    has not acknowledged fails too, whichever of the two values the backup holds;
 *  - every value sealed to the server in the DATABASE is opened, and the plaintext dropped. Call
 *    recordings are in the object store and are not opened: nothing here speaks for them.
 *
 * A verdict names secrets, columns and counts, never a value, a record id or an error's text.
 */

/** Secrets every deployment has, so a backup without one of them cannot restore it. */
const REQUIRED = ['HMAC_SECRET', 'SERVER_SECRET', 'SERVER_KEK', 'BAN_HASH_KEY', 'MESSAGING_HASH_KEY'] as const
/** Secrets of optional features: needed only when the database holds something sealed under them. */
const OPTIONAL = ['FIREHOSE_AGENT_SEAL_KEY', 'SIGNAL_NOTIFIER_AT_REST_SECRET'] as const
/** The notifier's outgoing secret while a rotation is under way; it opens what is not re-sealed yet. */
const NOTIFIER_PREVIOUS = 'SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS'

type VerifiedSecret = (typeof REQUIRED)[number] | (typeof OPTIONAL)[number]

/** Every name the verifier reads; whatever else a config backup holds is ignored. */
export const BACKUP_SECRET_NAMES: readonly string[] = [...REQUIRED, ...OPTIONAL, NOTIFIER_PREVIOUS]

export type BackupSecrets = Readonly<Partial<Record<string, string>>>

export interface KeyVerdict {
  secret: VerifiedSecret
  /** `unproven`: nothing contradicts the secret, and nothing in the database could confirm it. */
  outcome: 'match' | 'mismatch' | 'unproven'
  detail: string
}

interface SealedValue {
  recordId: string
  sealed: string
}

/** One column (or JSON member) of sealed values, and how to read it. */
interface SealedColumn {
  name: string
  read: (db: Database) => Promise<SealedValue[]>
}

/** The non-empty values of one sealed column, with the id each is bound to. */
function column(name: string, recordId: AnyPgColumn, sealed: AnyPgColumn, toRecordId = (id: string) => id): SealedColumn {
  return {
    name,
    read: async (db) => {
      const rows = await db
        .select({ recordId: sql<string>`${recordId}`, sealed: sql<string>`${sealed}` })
        .from(recordId.table)
        .where(and(isNotNull(sealed), ne(sealed, '')))
      return rows.map((row) => ({ recordId: toRecordId(row.recordId), sealed: row.sealed }))
    },
  }
}

const withoutPrefix = (value: SealedValue): SealedValue => ({
  ...value,
  sealed: value.sealed.startsWith(SEALED_IDENTIFIER_PREFIX) ? value.sealed.slice(SEALED_IDENTIFIER_PREFIX.length) : value.sealed,
})

function prefixed(source: SealedColumn): SealedColumn {
  return { ...source, read: async (db) => (await source.read(db)).map(withoutPrefix) }
}

/**
 * Where the database keeps each kind of server-sealed value. A `Record` over the crate's closed
 * list of purposes, so a new purpose does not compile until it is placed here.
 */
const SEALED_COLUMNS: Record<ServerSealPurpose, SealedColumn[]> = {
  'caller-number': [column('active_calls.caller_number_sealed', activeCalls.callId, activeCalls.callerNumberSealed)],
  'user-phone': [column('users.phone_sealed', users.pubkey, users.phoneSealed)],
  'user-name': [column('users.name_sealed', users.pubkey, users.nameSealed)],
  'device-push-token': [
    column('devices.push_token_sealed', devices.id, devices.pushTokenSealed),
    column('devices.voip_token_sealed', devices.id, devices.voipTokenSealed),
  ],
  'device-name': [column('devices.device_name_sealed', devices.id, devices.deviceNameSealed)],
  'invite-contact': [column('invite_codes.contact_sealed', inviteCodes.code, inviteCodes.contactSealed)],
  // In the object store, not the database: NOT checked.
  'call-recording': [],
  'audit-user-key': [column('audit_user_keys.encrypted_key', auditUserKeys.userPubkey, auditUserKeys.encryptedKey)],
  'conversation-contact': [
    prefixed(column('contact_identifiers.encrypted_identifier', contactIdentifiers.conversationId, contactIdentifiers.encryptedIdentifier)),
  ],
  'blast-subscriber': [prefixed(column('subscribers.encrypted_identifier', subscribers.id, subscribers.encryptedIdentifier))],
  'signal-queue-recipient': [
    column('signal_message_queue.recipient_identifier_ciphertext', signalMessageQueue.id, signalMessageQueue.recipientIdentifierCiphertext),
  ],
  'signal-queue-body': [column('signal_message_queue.encrypted_body', signalMessageQueue.id, signalMessageQueue.encryptedBody)],
  'storage-credential': [
    column('hub_storage_credentials.encrypted_secret_key', hubStorageCredentials.hubId, hubStorageCredentials.encryptedSecretKey),
  ],
  'provider-credential': [
    {
      name: 'provider_configs.credentials',
      read: async (db) => {
        const rows = await db
          .select({ hubId: providerConfigs.hubId, credentials: providerConfigs.credentials })
          .from(providerConfigs)
        // A mock provider's credentials are plain JSON: nothing is sealed.
        return rows.flatMap(({ hubId, credentials }) =>
          credentials && !credentials.startsWith('{')
            ? [{ recordId: providerCredentialSeal(hubId).recordId, sealed: credentials }]
            : [],
        )
      },
    },
  ],
  'messaging-secrets': [
    {
      name: `system_settings.messaging_config (${SEALED_SECRETS_KEY})`,
      read: async (db) => {
        const rows = await db.select({ config: systemSettings.messagingConfig }).from(systemSettings)
        return rows.flatMap(({ config }) => {
          const sealed = (config as Record<string, unknown> | null)?.[SEALED_SECRETS_KEY]
          return typeof sealed === 'string' && sealed ? [{ recordId: MESSAGING_SECRETS_SEAL.recordId, sealed }] : []
        })
      },
    },
  ],
  'provider-registration': [
    column('signal_registrations.phone_number', signalRegistrations.id, signalRegistrations.phoneNumber),
    column('a2p_registrations.brand_sid', a2pRegistrations.hubId, a2pRegistrations.brandSid, (hub) => a2pSidSeal(hub, 'brand').recordId),
    column('a2p_registrations.campaign_sid', a2pRegistrations.hubId, a2pRegistrations.campaignSid, (hub) => a2pSidSeal(hub, 'campaign').recordId),
  ],
}

/** The one purpose sealed under SERVER_SECRET; every other one is under SERVER_KEK. */
const SERVER_SECRET_PURPOSE: ServerSealPurpose = 'audit-user-key'

const HEX_KEY = /^[0-9a-f]{64}$/

/** What is wrong with one secret, whether anything could confirm it, and how many values it opened. */
interface Findings {
  problems: string[]
  unproven?: string
  opened: number
}

/** Try `open` on every value of one column; only the counts leave this function. */
function openAll(name: string, values: SealedValue[], open: (value: SealedValue) => void, findings: Findings): void {
  let failed = 0
  for (const value of values) {
    try {
      open(value)
    } catch {
      failed++
    }
  }
  findings.opened += values.length - failed
  if (failed > 0) findings.problems.push(`does not open ${failed} of ${values.length} in ${name}`)
}

async function openServerSeals(db: Database, underServerSecret: boolean, secret: string, findings: Findings): Promise<void> {
  const key = hexToBytes(secret)
  for (const [purpose, columns] of Object.entries(SEALED_COLUMNS) as [ServerSealPurpose, SealedColumn[]][]) {
    if ((purpose === SERVER_SECRET_PURPOSE) !== underServerSecret) continue
    for (const { name, read } of columns) {
      openAll(name, await read(db), ({ recordId, sealed }) => serverOpen(purpose, recordId, key, hexToBytes(sealed)).fill(0), findings)
    }
  }
  key.fill(0)
}

async function verifyRequired(db: Database, name: (typeof REQUIRED)[number], secret: string): Promise<Findings> {
  const findings: Findings = { problems: [], opened: 0 }
  const [recorded] =
    name === 'BAN_HASH_KEY'
      ? // A replaced ban key stops the boot, so it is never served with unacknowledged.
        await db
          .select({ fingerprint: banKeyCheck.fingerprint, unacknowledged: sql<null>`NULL` })
          .from(banKeyCheck)
          .where(eq(banKeyCheck.id, BAN_KEY_CHECK_ID))
      : await db
          .select({ fingerprint: serverSecretChecks.fingerprint, unacknowledged: serverSecretChecks.unacknowledgedFingerprint })
          .from(serverSecretChecks)
          .where(eq(serverSecretChecks.secret, name))
  const actual = name === 'BAN_HASH_KEY' ? banKeyFingerprint(secret) : serverSecretFingerprint(name, secret)
  if (!recorded) findings.unproven = 'the database recorded no fingerprint to check it against'
  else {
    if (recorded.fingerprint !== actual) findings.problems.push('is not the secret the data was made under')
    if (recorded.unacknowledged !== null) {
      findings.problems.push('the server has run with a changed value that nobody has acknowledged')
    }
  }

  if (name === 'SERVER_KEK' || name === 'SERVER_SECRET') {
    await openServerSeals(db, name === 'SERVER_SECRET', secret, findings)
  }
  return findings
}

/** The Signal notifier keeps its own schema in the same database, so its contacts are in the same dump. */
async function notifierContacts(db: Database): Promise<SealedValue[]> {
  const [found] = await db.execute<{ present: boolean }>(
    sql`SELECT to_regclass('signal_notifier.signal_contacts') IS NOT NULL AS present`,
  )
  if (!found?.present) return []
  const rows = await db.execute<{ identifier_hash: string; ciphertext: string }>(
    sql`SELECT identifier_hash, ciphertext FROM signal_notifier.signal_contacts`,
  )
  return rows.map((row): SealedValue => ({ recordId: String(row.identifier_hash), sealed: String(row.ciphertext) }))
}

async function verifyOptional(db: Database, name: (typeof OPTIONAL)[number], secrets: BackupSecrets): Promise<Findings> {
  const findings: Findings = { problems: [], opened: 0 }
  const secret = secrets[name]
  if (name === 'FIREHOSE_AGENT_SEAL_KEY') {
    const values = await column('', firehoseConnections.id, firehoseConnections.sealedAgentKey).read(db)
    if (values.length > 0 && !secret) findings.problems.push(`is not in the backup, and ${values.length} agent key(s) are sealed under it`)
    else if (secret) {
      openAll('firehose_connections.encrypted_agent_nsec', values, ({ recordId, sealed }) => {
        unsealAgentKey(recordId, sealed, secret, LABEL_FIREHOSE_AGENT_SEAL)
      }, findings)
    }
    return findings
  }
  const values = await notifierContacts(db)
  if (values.length > 0 && !secret) findings.problems.push(`is not in the backup, and ${values.length} contact(s) are sealed under it`)
  else if (secret) {
    const keys = [secret, secrets[NOTIFIER_PREVIOUS]]
      .filter((value): value is string => Boolean(value))
      .map((value) => deriveKey(value, notifierLabels.LABEL_SIGNAL_NOTIFIER_STORE_KEY))
    openAll('signal_notifier.signal_contacts.ciphertext', values, ({ recordId, sealed }) => {
      if (keys.every((key) => decrypt(sealed, key, recordId) === null)) throw new Error('unreadable')
    }, findings)
  }
  return findings
}

/** One verdict per secret the data depends on. Throws only when the database cannot be read. */
export async function verifyBackupKeys(db: Database, secrets: BackupSecrets): Promise<KeyVerdict[]> {
  const verdict = (secret: VerifiedSecret, { problems, unproven, opened }: Findings, passed: string): KeyVerdict => {
    if (problems.length > 0) return { secret, outcome: 'mismatch', detail: problems.join('; ') }
    if (unproven) return { secret, outcome: 'unproven', detail: unproven }
    return { secret, outcome: 'match', detail: opened > 0 ? `${passed}, opens ${opened} sealed value(s)` : passed }
  }
  const verdicts: KeyVerdict[] = []
  for (const name of REQUIRED) {
    const secret = secrets[name]
    if (!secret || !HEX_KEY.test(secret)) {
      const problem = secret ? 'is not 64 lowercase hex characters in the backup' : 'is not in the backup'
      verdicts.push(verdict(name, { problems: [problem], opened: 0 }, ''))
      continue
    }
    verdicts.push(verdict(name, await verifyRequired(db, name, secret), 'matches the recorded fingerprint'))
  }
  for (const name of OPTIONAL) {
    const findings = await verifyOptional(db, name, secrets)
    verdicts.push(verdict(name, findings, findings.opened > 0 ? 'present' : 'nothing in the database depends on it'))
  }
  return verdicts
}

/**
 * Read `NAME=value` lines (the drill's stdin: the config backup's env files and the vault's file-only
 * keys). Names the verifier does not check are dropped unread. One secret with two different
 * values is refused: which one a restore would use is not knowable from here.
 */
export function parseBackupSecrets(input: string): BackupSecrets {
  const secrets: Partial<Record<string, string>> = {}
  for (const line of input.split('\n')) {
    const at = line.indexOf('=')
    const name = line.slice(0, Math.max(at, 0)).trim()
    if (!BACKUP_SECRET_NAMES.includes(name)) continue
    const value = line.slice(at + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
    if (!value) continue
    if (secrets[name] !== undefined && secrets[name] !== value) {
      throw new Error(`the backup holds two different values of ${name}`)
    }
    secrets[name] = value
  }
  return secrets
}
