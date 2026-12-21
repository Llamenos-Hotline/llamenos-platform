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
