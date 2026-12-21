import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { decideReviewSet } from '../../orchestrator/src/ci.js'
import { resolveReviewerLabel, AGENT_REGISTRY_DIR } from '../../orchestrator/src/specialist.js'
import { CRYPTO_SECURITY_REVIEWER_AGENT, SECURITY_REVIEWER_AGENT, GENERAL_REVIEWER_AGENT, REVIEW_PROFILES, profileMatchedFiles } from '../../orchestrator/src/review-profiles.js'
import { HIGH_IMPACT_PATHS } from '../../orchestrator/src/impact.js'
import { matchesPath } from '../../orchestrator/src/fragments.js'
import { namedCodeownersMatcher, trackedFiles, trackedFilesUnder } from './codeowners.js'

const REAL_REGISTRY = join(process.cwd(), AGENT_REGISTRY_DIR)
const cryptoRow = REVIEW_PROFILES.find((r) => r.agent === CRYPTO_SECURITY_REVIEWER_AGENT)!
const securityRow = REVIEW_PROFILES.find((r) => r.agent === SECURITY_REVIEWER_AGENT)!

const set = (changedFiles: string[], labels: string[] = []) => decideReviewSet({
  labels, changedFiles, resolve: (n) => resolveReviewerLabel(n, REAL_REGISTRY),
})

// #3866 — the crypto profile is selected by PATHS through the one table, and
// the auth/session/WebAuthn paths moved to the security profile. Prose has no
// channel into the decision at all (the description keyword scan is deleted).
describe('crypto routing through the reviewer-profile table', () => {
  it('selects the crypto reviewer for packages/crypto/', async () => {
    const r = await set(['packages/crypto/src/hpke_envelope.rs'])
    expect(r.ok && r.profiles).toEqual([GENERAL_REVIEWER_AGENT, CRYPTO_SECURITY_REVIEWER_AGENT])
  })
  it('selects the crypto reviewer for protocol schemas and the label files', async () => {
    expect(profileMatchedFiles(cryptoRow, ['packages/protocol/schemas/note.ts'])).toEqual(['packages/protocol/schemas/note.ts'])
    expect(profileMatchedFiles(cryptoRow, ['packages/protocol/crypto-labels.json'])).toEqual(['packages/protocol/crypto-labels.json'])
    expect(profileMatchedFiles(cryptoRow, ['packages/shared/crypto-labels.ts'])).toEqual(['packages/shared/crypto-labels.ts'])
  })
  it('selects the crypto reviewer for sigchain and key/identity code', async () => {
    expect(profileMatchedFiles(cryptoRow, ['apps/worker/routes/sigchain.ts'])).toEqual(['apps/worker/routes/sigchain.ts'])
    expect(profileMatchedFiles(cryptoRow, ['apps/worker/lib/server-identity.ts'])).toEqual(['apps/worker/lib/server-identity.ts'])
  })
  it('ADDS the hub-key, hub-chain, PUK, provisioning, reader and recipient files (#3866)', async () => {
    for (const f of [
      'apps/worker/routes/puk.ts',
      'apps/worker/routes/hub-chain.ts',
      'apps/worker/routes/provisioning.ts',
      'apps/worker/lib/hub-key.ts',
      'apps/worker/lib/readers.ts',
      'apps/worker/lib/device-recipients.ts',
      'apps/worker/lib/envelope-recipients.ts',
      'src/client/lib/hub-key-manager.ts',
      'src/client/lib/hub-chain.ts',
      'src/client/lib/record-recipients.ts',
      'src/client/lib/user-identity.ts',
    ]) {
      expect(profileMatchedFiles(cryptoRow, [f]), f).toEqual([f])
    }
  })
  it('selects crypto for every file the #3866 gate named (F3) — patterns, not a hand-picked list', () => {
    // The gate review (head 090badb66) listed files the old literal CRYPTO_PATHS
    // missed and prose no longer caught. Each must select crypto through the
    // directory/basename patterns, and so must a same-family sibling added
    // tomorrow (the last block) — the point of the pattern form.
    for (const f of [
      // shared + protocol label/shape/AAD/format files
      'packages/shared/envelope-aad.ts',
      'packages/shared/crypto-shapes.ts',
      'packages/protocol/crypto-format.ts',
      'packages/protocol/crypto-formats.json',
      // worker services, schema and lib
      'apps/worker/services/hub-keys.ts',
      'apps/worker/services/hub-chain.ts',
      'apps/worker/services/identity.ts',
      'apps/worker/db/schema/hub-chain.ts',
      'apps/worker/db/schema/puk-envelopes.ts',
      'apps/worker/db/schema/role-envelopes.ts',
      'apps/worker/lib/revoked-signing-keys.ts',
      'apps/worker/lib/envelope-revocation-worker.ts',
      // iOS services
      'apps/ios/Sources/Services/KeychainService.swift',
      'apps/ios/Sources/Services/DeviceIdentityService.swift',
      'apps/ios/Sources/Services/WakePayloadDecryptor.swift',
      'apps/ios/Sources/Services/HubAdminReaders.swift',
      'apps/ios/Sources/Services/ShiftFieldReaders.swift',
      // Android + client
      'apps/android/app/src/main/java/org/llamenos/hotline/ui/notes/NoteEnvelopes.kt',
      'src/client/lib/api/hub-chain.ts',
    ]) {
      expect(profileMatchedFiles(cryptoRow, [f]), f).toEqual([f])
    }
    // Siblings the patterns must also catch without a table edit.
    for (const f of [
      'packages/shared/envelope-aad-v2.ts',
      'apps/worker/db/schema/device-envelopes.ts',
      'apps/ios/Sources/Services/MessageReaders.swift',
      'apps/worker/lib/hub-key-rotation.ts',
      'src/client/lib/api/hub-chain-v2.ts',
    ]) {
      expect(profileMatchedFiles(cryptoRow, [f]), `sibling ${f}`).toEqual([f])
    }
  })
  it('narrows the key-boundary mocks (F7): crypto mocks select, ban/case-record mocks do not', () => {
    for (const f of [
      'tests/mocks/tauri-core.ts',
      'tests/mocks/tauri-store.ts',
      'tests/mocks/vault-storage.ts',
      'tests/mocks/pin-lockout.ts',
      'tests/mocks/hpke-mock.ts',
      'tests/mocks/shamir-mock.ts',
      'tests/mocks/sigchain-mock.ts',
      'tests/mocks/hub-chain-mock.ts',
      'tests/mocks/hub-chain-bridge.ts',
      'tests/mocks/provisioning-mock.ts',
    ]) {
      expect(profileMatchedFiles(cryptoRow, [f]), f).toEqual([f])
    }
    // A mock-only PR on these no longer selects crypto, so it cannot spend a
    // Fable slot (the waste F7 named).
    for (const f of [
      'tests/mocks/ban-digest-mock.ts',
      'tests/mocks/ban-reason-mock.ts',
      'tests/mocks/case-record-mock.ts',
      'tests/mocks/tauri-process.ts',
      'tests/mocks/tauri-path.ts',
      'tests/mocks/tauri-updater.ts',
    ]) {
      expect(profileMatchedFiles(cryptoRow, [f]), f).toEqual([])
    }
  })
  it('moves auth/session/WebAuthn paths to SECURITY, not crypto', async () => {
    for (const f of [
      'apps/worker/lib/auth.ts',
      'apps/worker/lib/session-renewal.ts',
      'apps/worker/lib/webauthn.ts',
      'apps/worker/routes/auth.ts',
      'apps/worker/routes/sessions.ts',
      'apps/worker/middleware/permission-guard.ts',
      'src/client/lib/auth.tsx',
    ]) {
      expect(profileMatchedFiles(securityRow, [f]), f).toEqual([f])
      expect(profileMatchedFiles(cryptoRow, [f]), f).toEqual([])
    }
    const r = await set(['apps/worker/lib/auth.ts'])
    expect(r.ok && r.profiles).toEqual([GENERAL_REVIEWER_AGENT, SECURITY_REVIEWER_AGENT])
  })
  it('does not select the crypto reviewer for an unrelated diff', async () => {
    const r = await set(['apps/worker/routes/notes.ts'])
    expect(r.ok && r.profiles).toEqual([GENERAL_REVIEWER_AGENT])
  })
  it('a review:crypto label never spends the crypto reviewer without a crypto path', async () => {
    const r = await set(['apps/worker/routes/notes.ts'], ['review:crypto'])
    expect(r.ok && r.profiles).toEqual([GENERAL_REVIEWER_AGENT])
    expect(r.ok && r.notes.join()).toContain('review:crypto label ignored')
  })
})

// `mayAutoMerge` is gone. CODEOWNERS is now the only thing that stops a
// crypto diff merging without a human, so this is no longer a belt-and-braces
// assertion — it is THE assertion, against the real tree, with the same
// gitignore semantics GitHub applies. It covers the HIGH-IMPACT paths the
// crypto and security profiles select (the set the retired CRYPTO_REVIEW_PATHS
// derived from); the wider table additions are pinned as tracked-file paths
// in specialist.test.ts, and their CODEOWNERS ownership is the owning lane's
// to add.
describe('crypto paths are owned in CODEOWNERS, not only gated in code', () => {
  it('owns every tracked high-impact file the crypto and security profiles select', () => {
    const files = trackedFiles()
    const owner = namedCodeownersMatcher()
    for (const row of [cryptoRow, securityRow]) {
      const sensitive = HIGH_IMPACT_PATHS.filter((p) => row.paths.some((cp) => matchesPath(p, cp)))
      expect(sensitive.length, `${row.agent} selects no high-impact path`).toBeGreaterThan(0)
      for (const p of sensitive) {
        const under = trackedFilesUnder(p, files)
        expect(under.length, `${row.agent} path "${p}" matches no tracked file`).toBeGreaterThan(0)
        for (const f of under) expect(owner.owns(f), `${f} has no CODEOWNERS owner`).toBe(true)
      }
    }
  })
})
