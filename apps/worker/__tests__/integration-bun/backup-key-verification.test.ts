/**
 * The disaster recovery drill's key check (#2176): do these secrets open this database?
 *
 * MUST run under `bun test`, NOT vitest (vitest replaces the crate's server seal with a stand-in):
 *   bun test apps/worker/__tests__/integration-bun/backup-key-verification.test.ts
 *
 * Runs the real verifier over a freshly migrated database of its own, holding one value in every
 * place the server seals to itself, written with the code the app writes it with. The
 * playbook around it is exercised by deploy/ansible/scripts/verify-dr-drill.sh.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import postgres from 'postgres'
import { serverSeal, type ServerSealPurpose } from '@llamenos/crypto/ffi'
import { LABEL_FIREHOSE_AGENT_SEAL } from '@shared/crypto-labels'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@shared/encoding'
import { deriveKey, encrypt } from '../../../../signal-notifier/src/crypto'
import notifierLabels from '../../../../signal-notifier/src/crypto-labels.json'
import { migrate as migrateNotifier } from '../../../../signal-notifier/src/db/migrate'
import { closeDatabase, databaseOptionsFromEnv, openDatabase, type Database } from '../../db'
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
} from '../../db/schema'
import { generateAgentKeypair } from '../../lib/agent-identity'
import {
  banKeyFingerprint,
  sealAuditKeyForServer,
  sealBlastSubscriber,
  sealCallerNumber,
  sealConversationContact,
  sealDeviceName,
  sealInviteContact,
  sealPushToken,
  sealUserName,
  sealUserPhone,
  serverSecretFingerprint,
} from '../../lib/crypto'
import { parseBackupSecrets, verifyBackupKeys, type BackupSecrets } from '../../services/backup-key-verification'
import { sealMessagingConfig } from '../../services/messaging-secrets'
import { a2pSidSeal } from '../../services/provider-setup/a2p-registration'
import { encryptCredentials, providerCredentialSeal } from '../../services/provider-setup/crypto'
import { BAN_KEY_CHECK_ID } from '../../services/records'
import { recordServerSecrets } from '../../services/server-secret-checks'
import { requireDatabaseUrl } from '../helpers/database-url'

const REPO_ROOT = join(import.meta.dirname, '../../../..')
const DATABASE_URL = requireDatabaseUrl()
const DB_NAME = `backup_keys_${randomBytes(6).toString('hex')}`
const url = new URL(DATABASE_URL)
url.pathname = `/${DB_NAME}`
const OWN_URL = url.toString()

const secret = () => randomBytes(32).toString('hex')
const SECRETS = {
  HMAC_SECRET: secret(),
  SERVER_SECRET: secret(),
  SERVER_KEK: secret(),
  BAN_HASH_KEY: secret(),
  MESSAGING_HASH_KEY: secret(),
}
const REQUIRED = Object.keys(SECRETS) as (keyof typeof SECRETS)[]
const FIREHOSE_KEY = secret()
const NOTIFIER_SECRET = secret()
const HUB = 'hub-1'
const PUBKEY = 'ab'.repeat(32)

/** Every place SERVER_KEK seals a database value; the wrong KEK must be caught in each. */
const KEK_COLUMNS = [
  'a2p_registrations.brand_sid',
  'a2p_registrations.campaign_sid',
  'active_calls.caller_number_sealed',
  'contact_identifiers.encrypted_identifier',
  'devices.device_name_sealed',
  'devices.push_token_sealed',
  'devices.voip_token_sealed',
  'hub_storage_credentials.encrypted_secret_key',
  'invite_codes.contact_sealed',
  'provider_configs.credentials',
  'signal_message_queue.encrypted_body',
  'signal_message_queue.recipient_identifier_ciphertext',
  'signal_registrations.phone_number',
  'subscribers.encrypted_identifier',
  'system_settings.messaging_config (sealedSecrets)',
  'users.name_sealed',
  'users.phone_sealed',
]

let db: Database

async function onServer(statement: string): Promise<void> {
  const admin = postgres(DATABASE_URL, { max: 1 })
  try {
    await admin.unsafe(statement)
  } finally {
    await admin.end()
  }
}

/** The sealed columns are the subject here, not the hubs and conversations they hang from. */
async function dropForeignKeys(): Promise<void> {
  await db.execute(sql`
    DO $$ DECLARE fk record; BEGIN
      FOR fk IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
                WHERE contype = 'f' AND connamespace = 'public'::regnamespace LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', fk.tbl, fk.conname);
      END LOOP;
    END $$`)
}

async function seed(): Promise<void> {
  const kek = SECRETS.SERVER_KEK
  const seal = (purpose: ServerSealPurpose, recordId: string, text: string) =>
    bytesToHex(serverSeal(purpose, recordId, hexToBytes(kek), utf8ToBytes(text)))

  await db.transaction(async (tx) => {
    await tx.insert(users).values({
      pubkey: PUBKEY,
      nameSealed: sealUserName('Maria', PUBKEY, kek),
      phoneSealed: sealUserPhone('+12125550101', PUBKEY, kek),
    })
    await tx.insert(auditUserKeys).values({
      userPubkey: PUBKEY,
      encryptedKey: sealAuditKeyForServer(randomBytes(32), PUBKEY, hexToBytes(SECRETS.SERVER_SECRET)),
    })
    await tx.insert(devices).values({
      id: 'device-1',
      pubkey: PUBKEY,
      platform: 'ios',
      pushTokenSealed: sealPushToken('push', 'device-1', kek),
      voipTokenSealed: sealPushToken('voip', 'device-1', kek),
      deviceNameSealed: sealDeviceName('Phone', 'device-1', kek),
    })
    await tx.insert(inviteCodes).values({
      code: 'code-1',
      contactSealed: sealInviteContact({ name: 'Juan', phone: '+12125550102' }, 'code-1', kek),
      expiresAt: new Date(),
    })
    await tx.insert(activeCalls).values({ callId: 'call-1', callerNumberSealed: sealCallerNumber('+12125550103', 'call-1', kek) })
    await tx.insert(contactIdentifiers).values({
      conversationId: 'conversation-1',
      encryptedIdentifier: sealConversationContact('+12125550104', 'conversation-1', kek),
    })
    await tx.insert(subscribers).values({
      id: 'subscriber-1',
      hubId: HUB,
      identifierHash: 'hash',
      encryptedIdentifier: sealBlastSubscriber('+12125550105', 'subscriber-1', kek),
    })
    await tx.insert(signalMessageQueue).values({
      id: 'queued-1',
      hubId: HUB,
      conversationId: 'conversation-1',
      recipientIdentifierHash: 'hash',
      recipientIdentifierCiphertext: seal('signal-queue-recipient', 'queued-1', '+12125550106'),
      encryptedBody: seal('signal-queue-body', 'queued-1', 'hello'),
    })
    await tx.insert(hubStorageCredentials).values({
      hubId: HUB,
      accessKeyId: 'id',
      encryptedSecretKey: seal('storage-credential', HUB, 'key'),
      policyName: 'policy',
      userName: 'user',
    })
    await tx.insert(providerConfigs).values([
      { id: 'platform', hubId: null, providerType: 'twilio', credentials: encryptCredentials({ sid: 'a' }, providerCredentialSeal(null), kek) },
      { id: 'hub', hubId: HUB, providerType: 'twilio', credentials: encryptCredentials({ sid: 'b' }, providerCredentialSeal(HUB), kek) },
      // A mock provider's credentials are stored open: they must not be counted as unreadable.
      { id: 'mock', hubId: 'hub-2', providerType: 'twilio', credentials: '{"mock":true}' },
    ])
    await tx.insert(signalRegistrations).values({
      id: 'registration-1',
      hubId: HUB,
      method: 'sms',
      phoneNumber: encryptCredentials({ phone: '+12125550107' }, { purpose: 'provider-registration', recordId: 'registration-1' }, kek),
    })
    await tx.insert(a2pRegistrations).values({
      id: 'a2p-1',
      hubId: HUB,
      providerType: 'twilio',
      brandSid: encryptCredentials({ sid: 'brand' }, a2pSidSeal(HUB, 'brand'), kek),
      campaignSid: encryptCredentials({ sid: 'campaign' }, a2pSidSeal(HUB, 'campaign'), kek),
    })
    const messagingConfig = sealMessagingConfig({ sms: { enabled: true }, telegram: { botToken: 'token' } }, kek)
    expect(messagingConfig).toHaveProperty('sealedSecrets')
    await tx.insert(systemSettings).values({ id: 1, messagingConfig }).onConflictDoUpdate({ target: systemSettings.id, set: { messagingConfig } })
  })
  await recordServerSecrets(db, SECRETS)
  await db.insert(banKeyCheck).values({ id: BAN_KEY_CHECK_ID, fingerprint: banKeyFingerprint(SECRETS.BAN_HASH_KEY) })
}

beforeAll(async () => {
  await onServer(`CREATE DATABASE ${DB_NAME}`)
  const migrated = spawnSync('bun', ['--no-env-file', 'scripts/run-migrations.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: OWN_URL },
    encoding: 'utf-8',
    timeout: 120_000,
  })
  if (migrated.status !== 0) throw new Error(`migrations failed:\n${migrated.stdout}\n${migrated.stderr}`)
  db = openDatabase(OWN_URL, databaseOptionsFromEnv())
  await dropForeignKeys()
  await seed()
}, 180_000)

afterAll(async () => {
  await closeDatabase(db)
  await onServer(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
})

/** The secrets the drill would call wrong. An unproven one is not: it fails the drill as itself. */
async function failures(secrets: BackupSecrets): Promise<Record<string, string>> {
  const verdicts = await verifyBackupKeys(db, secrets)
  expect(verdicts.filter(({ outcome }) => outcome === 'unproven')).toEqual([])
  return Object.fromEntries(verdicts.filter(({ outcome }) => outcome === 'mismatch').map(({ secret: name, detail }) => [name, detail]))
}

function runScript(secrets: Record<string, string>, databaseUrl = OWN_URL) {
  const result = spawnSync('bun', ['--no-env-file', 'scripts/verify-backup-keys.ts'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl, LLAMENOS_CRYPTO_LIB: process.env.LLAMENOS_CRYPTO_LIB },
    input: Object.entries(secrets).map(([name, value]) => `${name}=${value}\n`).join(''),
    encoding: 'utf-8',
    timeout: 60_000,
  })
  return { status: result.status, output: result.stdout + result.stderr }
}

describe('the secrets every deployment has', () => {
  it('pass when they are the ones the data was made under, and every sealed value was opened', async () => {
    const verdicts = await verifyBackupKeys(db, SECRETS)
    expect(verdicts.filter(({ outcome }) => outcome !== 'match')).toEqual([])
    const detail = (name: string) => verdicts.find((verdict) => verdict.secret === name)?.detail
    // One value per column, and a second provider config.
    expect(detail('SERVER_KEK')).toBe(`matches the recorded fingerprint, opens ${KEK_COLUMNS.length + 1} sealed value(s)`)
    expect(detail('SERVER_SECRET')).toBe('matches the recorded fingerprint, opens 1 sealed value(s)')
  })

  it.each(REQUIRED)('a wrong %s fails, and only that one', async (name) => {
    expect(Object.keys(await failures({ ...SECRETS, [name]: secret() }))).toEqual([name])
  })

  it.each(REQUIRED)('a backup without %s fails', async (name) => {
    expect(await failures({ ...SECRETS, [name]: undefined })).toEqual({ [name]: 'is not in the backup' })
  })

  it.each(REQUIRED)('a truncated %s fails', async (name) => {
    const cut = SECRETS[name].slice(0, 62)
    expect(await failures({ ...SECRETS, [name]: cut })).toEqual({ [name]: 'is not 64 lowercase hex characters in the backup' })
  })

  it('two secrets swapped for each other both fail', async () => {
    const swapped = { ...SECRETS, SERVER_KEK: SECRETS.SERVER_SECRET, SERVER_SECRET: SECRETS.SERVER_KEK }
    expect(Object.keys(await failures(swapped)).sort()).toEqual(['SERVER_KEK', 'SERVER_SECRET'])
  })

  it('a wrong SERVER_KEK is caught in every column it seals', async () => {
    const { SERVER_KEK: detail } = await failures({ ...SECRETS, SERVER_KEK: secret() })
    const columns = [...detail.matchAll(/does not open (\d+) of \1 in ([^;]+)/g)].map((match) => match[2])
    expect(columns.sort()).toEqual(KEK_COLUMNS)
  })

  it('one value the right SERVER_KEK does not open fails, whatever the fingerprint says', async () => {
    const [user] = await db.select({ phoneSealed: users.phoneSealed }).from(users).where(eq(users.pubkey, PUBKEY))
    await db.update(users).set({ phoneSealed: sealUserPhone('+12125550101', PUBKEY, secret()) }).where(eq(users.pubkey, PUBKEY))
    try {
      expect(await failures(SECRETS)).toEqual({ SERVER_KEK: 'does not open 1 of 1 in users.phone_sealed' })
    } finally {
      await db.update(users).set({ phoneSealed: user.phoneSealed }).where(eq(users.pubkey, PUBKEY))
    }
  })

  it('a database that recorded no fingerprint proves nothing, and calls no secret wrong', async () => {
    const recorded = await db.delete(serverSecretChecks).where(eq(serverSecretChecks.secret, 'HMAC_SECRET')).returning()
    const [ban] = await db.delete(banKeyCheck).returning()
    try {
      const verdicts = await verifyBackupKeys(db, SECRETS)
      const detail = 'the database recorded no fingerprint to check it against'
      expect(verdicts.filter(({ outcome }) => outcome !== 'match')).toEqual([
        { secret: 'HMAC_SECRET', outcome: 'unproven', detail },
        { secret: 'BAN_HASH_KEY', outcome: 'unproven', detail },
      ])
      const { status, output } = runScript(SECRETS)
      expect(output).toContain(`UNPROVEN HMAC_SECRET: ${detail}`)
      expect(output).not.toContain('FAIL')
      expect(status).toBe(2)
    } finally {
      await db.insert(serverSecretChecks).values(recorded)
      await db.insert(banKeyCheck).values(ban)
    }
  })
})

describe('the secrets of optional features', () => {
  afterEach(async () => {
    await db.delete(firehoseConnections)
    await db.execute(sql`DROP SCHEMA IF EXISTS signal_notifier CASCADE`)
  })

  async function addFirehose(): Promise<void> {
    const { pubkey, sealedAgentKey } = generateAgentKeypair('agent-1', FIREHOSE_KEY, LABEL_FIREHOSE_AGENT_SEAL)
    await db.insert(firehoseConnections).values({ id: 'agent-1', hubId: HUB, reportTypeId: 'type', agentPubkey: pubkey, sealedAgentKey })
  }

  async function addContact(hash: string, atRestSecret: string): Promise<void> {
    const notifier = postgres(OWN_URL, { max: 1, connection: { search_path: 'signal_notifier' }, onnotice: () => {} })
    try {
      await notifier`CREATE SCHEMA IF NOT EXISTS signal_notifier`
      await migrateNotifier(notifier)
    } finally {
      await notifier.end()
    }
    const ciphertext = encrypt('+12125550108', deriveKey(atRestSecret, notifierLabels.LABEL_SIGNAL_NOTIFIER_STORE_KEY), hash)
    await db.execute(sql`INSERT INTO signal_notifier.signal_contacts (identifier_hash, ciphertext, type, created_at) VALUES (${hash}, ${ciphertext}, 'phone', 1)`)
  }

  it('are not needed while nothing is sealed under them', async () => {
    expect(await failures(SECRETS)).toEqual({})
  })

  it('FIREHOSE_AGENT_SEAL_KEY must open every agent key once there is one', async () => {
    await addFirehose()
    expect(await failures({ ...SECRETS, FIREHOSE_AGENT_SEAL_KEY: FIREHOSE_KEY })).toEqual({})
    expect(await failures(SECRETS)).toEqual({
      FIREHOSE_AGENT_SEAL_KEY: 'is not in the backup, and 1 agent key(s) are sealed under it',
    })
    expect(await failures({ ...SECRETS, FIREHOSE_AGENT_SEAL_KEY: secret() })).toEqual({
      FIREHOSE_AGENT_SEAL_KEY: 'does not open 1 of 1 in firehose_connections.encrypted_agent_nsec',
    })
  })

  it('SIGNAL_NOTIFIER_AT_REST_SECRET must open every notifier contact, with the previous one during a rotation', async () => {
    const previous = secret()
    await addContact('hash-1', NOTIFIER_SECRET)
    await addContact('hash-2', previous)
    const both = { ...SECRETS, SIGNAL_NOTIFIER_AT_REST_SECRET: NOTIFIER_SECRET, SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS: previous }
    expect(await failures(both)).toEqual({})
    expect(await failures({ ...SECRETS, SIGNAL_NOTIFIER_AT_REST_SECRET: NOTIFIER_SECRET })).toEqual({
      SIGNAL_NOTIFIER_AT_REST_SECRET: 'does not open 1 of 2 in signal_notifier.signal_contacts.ciphertext',
    })
    expect(await failures(SECRETS)).toEqual({
      SIGNAL_NOTIFIER_AT_REST_SECRET: 'is not in the backup, and 2 contact(s) are sealed under it',
    })
  })
})

describe('recordServerSecrets', () => {
  const NONE = { unacknowledged: [], acknowledged: [], restored: [] }
  const UNACKNOWLEDGED = 'the server has run with a changed value that nobody has acknowledged'
  const HASH_ONLY: ('HMAC_SECRET' | 'MESSAGING_HASH_KEY')[] = ['HMAC_SECRET', 'MESSAGING_HASH_KEY']

  afterEach(async () => {
    await db.delete(serverSecretChecks)
    await recordServerSecrets(db, SECRETS)
  })

  it.each(HASH_ONLY)('a regenerated %s fails the drill at every boot until it is acknowledged', async (name) => {
    const regenerated = { ...SECRETS, [name]: secret() }
    const fingerprint = serverSecretFingerprint(name, regenerated[name])
    // The boots a lost key gets before anyone notices, and the backup taken after them.
    for (let boot = 0; boot < 3; boot++) {
      expect(await recordServerSecrets(db, regenerated)).toEqual({ ...NONE, unacknowledged: [{ secret: name, fingerprint }] })
      expect(await failures(regenerated)).toEqual({ [name]: `is not the secret the data was made under; ${UNACKNOWLEDGED}` })
    }
    // vars.yml can still hold the original while the server runs with another.
    expect(await failures(SECRETS)).toEqual({ [name]: UNACKNOWLEDGED })

    expect(await recordServerSecrets(db, regenerated, [fingerprint])).toEqual({ ...NONE, acknowledged: [name] })
    expect(await failures(regenerated)).toEqual({})
    expect(await failures(SECRETS)).toEqual({ [name]: 'is not the secret the data was made under' })
    // The acknowledgement left in place says nothing about the next change.
    const next = { ...regenerated, [name]: secret() }
    expect((await recordServerSecrets(db, next, [fingerprint])).unacknowledged.map((change) => change.secret)).toEqual([name])
  })

  it('an acknowledgement of one secret does not cover another that changed with it', async () => {
    const regenerated = { ...SECRETS, HMAC_SECRET: secret(), MESSAGING_HASH_KEY: secret() }
    const { acknowledged, unacknowledged } = await recordServerSecrets(db, regenerated, [
      serverSecretFingerprint('HMAC_SECRET', regenerated.HMAC_SECRET),
    ])
    expect(acknowledged).toEqual(['HMAC_SECRET'])
    expect(unacknowledged.map((change) => change.secret)).toEqual(['MESSAGING_HASH_KEY'])
    expect(Object.keys(await failures(regenerated))).toEqual(['MESSAGING_HASH_KEY'])
  })

  it('putting the original back clears the change, and says so once', async () => {
    await recordServerSecrets(db, { ...SECRETS, HMAC_SECRET: secret() })
    expect(await recordServerSecrets(db, SECRETS)).toEqual({ ...NONE, restored: ['HMAC_SECRET'] })
    expect(await recordServerSecrets(db, SECRETS)).toEqual(NONE)
    expect(await failures(SECRETS)).toEqual({})
  })

  it('two pods booting an empty record with different values do not overwrite each other', async () => {
    await db.delete(serverSecretChecks)
    const other = { ...SECRETS, HMAC_SECRET: secret() }
    const reported = await Promise.all([recordServerSecrets(db, SECRETS), recordServerSecrets(db, other)])
    expect(reported.flatMap(({ unacknowledged }) => unacknowledged.map((change) => change.secret))).toEqual(['HMAC_SECRET'])
  })

  it('stores nothing a secret can be read from', async () => {
    const rows = JSON.stringify(await db.select().from(serverSecretChecks))
    for (const value of Object.values(SECRETS)) expect(rows).not.toContain(value)
  })
})

describe('parseBackupSecrets', () => {
  it('takes only the secrets it checks out of the env files', () => {
    const parsed = parseBackupSecrets('# comment\nHMAC_SECRET=aa\nPG_PASSWORD=hunter2\nSERVER_KEK="bb"\nSERVER_SECRET=\n')
    expect(parsed).toEqual({ HMAC_SECRET: 'aa', SERVER_KEK: 'bb' })
  })

  it('refuses one secret with two values, without showing either', () => {
    expect(parseBackupSecrets('HMAC_SECRET=aa\nHMAC_SECRET=aa')).toEqual({ HMAC_SECRET: 'aa' })
    expect(() => parseBackupSecrets('HMAC_SECRET=aa\nHMAC_SECRET=cc')).toThrow(/^the backup holds two different values of HMAC_SECRET$/)
  })
})

describe('scripts/verify-backup-keys.ts', () => {
  it('exits 0 on matching secrets, 1 on a mismatch, and prints no secret either way', () => {
    const wrong = secret()
    const good = runScript(SECRETS)
    const bad = runScript({ ...SECRETS, SERVER_KEK: wrong })
    expect(good.output).toContain('OK SERVER_KEK:')
    expect(good.status).toBe(0)
    expect(bad.output).toContain('FAIL SERVER_KEK:')
    expect(bad.status).toBe(1)
    for (const value of [...Object.values(SECRETS), wrong]) {
      expect(good.output).not.toContain(value)
      expect(bad.output).not.toContain(value)
    }
  })

  it('exits 2 when it cannot read the database: that is not a pass', () => {
    const { status, output } = runScript(SECRETS, OWN_URL.replace(DB_NAME, 'no_such_database'))
    expect(output).toContain('NOT RUN: ')
    expect(output).not.toContain('FAIL')
    expect(status).toBe(2)
  })
})
