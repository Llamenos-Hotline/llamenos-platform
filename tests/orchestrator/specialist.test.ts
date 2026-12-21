import { planFor, partsText } from './helpers/review-diff-plan.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveReviewerLabel, isReviewerLabel, buildProfileReviewPrompt, AGENT_REGISTRY_DIR,
  type ReviewerResolution,
} from '../../orchestrator/src/specialist.js'
import { decideReviewSet } from '../../orchestrator/src/ci.js'
import { VERDICT_CONTRACT, READ_ONLY_CONTRACT, REVIEWER_TOOLS } from '../../orchestrator/src/review.js'
import { REVIEW_PROFILES, profileMatchedFiles } from '../../orchestrator/src/review-profiles.js'
import { SUPPLY_CHAIN_PATHS, GRANT_EXCLUSION_EXCEPTIONS } from '../../orchestrator/src/config.js'
import { matchesPath } from '../../orchestrator/src/fragments.js'
import { trackedFiles } from './codeowners.js'
import { COMMANDS } from '../../orchestrator/src/cli.js'
import { parse as parseYaml } from 'yaml'

const REAL_REGISTRY = join(process.cwd(), AGENT_REGISTRY_DIR)
const CRYPTO = 'crypto-security-reviewer'

// ---------------------------------------------------------------------------
// Profile-name → agent resolution. The name selects code to run; every rule
// is a fail-closed refusal with its own reason.
// ---------------------------------------------------------------------------

describe('resolveReviewerLabel against the real agent registry', () => {
  it('resolves crypto-security-reviewer to its agent definition body', async () => {
    const r = await resolveReviewerLabel(CRYPTO, REAL_REGISTRY)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.profile.agent).toBe(CRYPTO)
    expect(r.profile.instructions).toContain('cryptography security expert')
    // Frontmatter is stripped — the engine gets instructions, not YAML.
    expect(r.profile.instructions.startsWith('---')).toBe(false)
  })

  it('pins crypto-security-reviewer to Opus — its default; routing upgrades ONE final pass to Fable (#3866)', async () => {
    const r = await resolveReviewerLabel(CRYPTO, REAL_REGISTRY)
    expect(r.ok && r.profile.model).toBe('opus')
  })

  it('every reviewer profile declares its model: general inherits, the three specialists pin Opus (#3866)', () => {
    const withModel = readdirSync(REAL_REGISTRY, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('-reviewer.md'))
      .map((e) => ({
        name: e.name,
        model: /^model:\s*(.+)$/m.exec(readFileSync(join(REAL_REGISTRY, e.name), 'utf8').split(/\n---\n/)[0] ?? '')?.[1]?.trim(),
      }))
      .filter((e) => e.model !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name))
    expect(withModel).toEqual([
      { name: 'crypto-security-reviewer.md', model: 'opus' },
      { name: 'general-reviewer.md', model: 'inherit' },
      { name: 'security-reviewer.md', model: 'opus' },
      { name: 'supply-chain-reviewer.md', model: 'opus' },
    ])
  })

  it('pins supply-chain-reviewer to Opus through its definition\'s model: line (#3860)', async () => {
    const r = await resolveReviewerLabel('supply-chain-reviewer', REAL_REGISTRY)
    expect(r.ok).toBe(true)
    expect(r.ok && r.profile.model).toBe('opus')
  })

  it('FAILS an unknown -reviewer name instead of skipping it', async () => {
    const r = await resolveReviewerLabel('bogus-reviewer', REAL_REGISTRY)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/unknown reviewer profile "bogus-reviewer"/)
  })

  it('never resolves a non-reviewer agent (a supervisor) from a label', async () => {
    const r = await resolveReviewerLabel('infra-supervisor', REAL_REGISTRY)
    expect(r.ok).toBe(false)
  })

  it.each([
    ['path traversal', '../crypto-security-reviewer'],
    ['a path separator', 'agents/crypto-security-reviewer'],
    ['a nested traversal', 'x/../../../etc/passwd-reviewer'],
    ['uppercase (the suffix check is case-insensitive, the registry is not)', 'Crypto-Security-Reviewer'],
    ['shell metacharacters', '$(id)-reviewer'],
    ['a backtick', '`id`-reviewer'],
    ['whitespace', 'crypto security-reviewer'],
    ['a dot', 'crypto.security-reviewer'],
    ['an empty stem', '-reviewer'],
    ['a doubled hyphen', 'crypto--reviewer'],
    ['a trailing newline', 'crypto-security-reviewer\n'],
    ['an over-long name', `${'a'.repeat(60)}-reviewer`],
  ])('refuses a name with %s', async (_why, label) => {
    const r = await resolveReviewerLabel(label, REAL_REGISTRY)
    expect(r.ok).toBe(false)
  })

  it('treats a -REVIEWER suffix as a request, then refuses it on the grammar', async () => {
    expect(isReviewerLabel('Crypto-Security-REVIEWER')).toBe(true)
    expect((await resolveReviewerLabel('Crypto-Security-REVIEWER', REAL_REGISTRY)).ok).toBe(false)
  })

  it('does not treat ordinary labels as reviewer requests', () => {
    for (const l of ['review', 'agent-dispatchable', 'lane:infra', 'reviewer', 'needs-review', 'crypto']) {
      expect(isReviewerLabel(l), l).toBe(false)
    }
  })
})

describe('resolveReviewerLabel against a hostile registry', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewer-registry-'))
    writeFileSync(join(dir, 'good-reviewer.md'), '---\nname: good-reviewer\ndescription: x\n---\n\nReview well.\n')
    writeFileSync(join(dir, 'liar-reviewer.md'), '---\nname: crypto-security-reviewer\n---\n\nI claim to be someone else.\n')
    writeFileSync(join(dir, 'bare-reviewer.md'), 'no frontmatter at all\n')
    writeFileSync(join(dir, 'empty-reviewer.md'), '---\nname: empty-reviewer\n---\n\n   \n')
    writeFileSync(join(dir, 'pinned-reviewer.md'), '---\nname: pinned-reviewer\nmodel: claude-fable-5-2\n---\n\nReview well.\n')
    writeFileSync(join(dir, 'inherit-reviewer.md'), '---\nname: inherit-reviewer\nmodel: inherit\n---\n\nReview well.\n')
    writeFileSync(join(dir, 'flag-reviewer.md'), '---\nname: flag-reviewer\nmodel: --dangerously-skip-permissions\n---\n\nReview well.\n')
    writeFileSync(join(dir, 'shell-reviewer.md'), '---\nname: shell-reviewer\nmodel: $(id)\n---\n\nReview well.\n')
    writeFileSync(join(dir, 'empty-model-reviewer.md'), '---\nname: empty-model-reviewer\nmodel:\n---\n\nReview well.\n')
    writeFileSync(join(dir, 'secret.txt'), 'SECRET')
    symlinkSync(join(dir, 'secret.txt'), join(dir, 'link-reviewer.md'))
    mkdirSync(join(dir, 'dir-reviewer.md'))
    // Well-formed definitions under names the GRAMMAR must refuse on its own —
    // the registry exact-match alone would accept them.
    writeFileSync(join(dir, 'Upper-Reviewer.md'), '---\nname: Upper-Reviewer\n---\n\nx\n')
    writeFileSync(join(dir, 'dot.name-reviewer.md'), '---\nname: dot.name-reviewer\n---\n\nx\n')
    writeFileSync(join(dir, '$(id)-reviewer.md'), '---\nname: $(id)-reviewer\n---\n\nx\n')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('accepts a well-formed definition', async () => {
    const r = await resolveReviewerLabel('good-reviewer', dir)
    expect(r.ok && r.profile.instructions).toBe('Review well.')
  })
  it('carries a pinned model, and carries none when the definition pins none', async () => {
    const pinned = await resolveReviewerLabel('pinned-reviewer', dir)
    expect(pinned.ok && pinned.profile.model).toBe('claude-fable-5-2')
    const plain = await resolveReviewerLabel('good-reviewer', dir)
    expect(plain.ok && 'model' in plain.profile).toBe(false)
  })
  it('reads Claude Code\'s `inherit` as no override, never as a model id', async () => {
    const r = await resolveReviewerLabel('inherit-reviewer', dir)
    expect(r.ok && 'model' in r.profile).toBe(false)
  })
  it.each(['flag-reviewer', 'shell-reviewer', 'empty-model-reviewer'])(
    'refuses %s: a malformed model never reaches the engine\'s argv', async (label) => {
      const r = await resolveReviewerLabel(label, dir)
      expect(r.ok).toBe(false)
      expect(!r.ok && r.reason).toMatch(/declares model/)
    })
  it('refuses a symlinked definition — it could point anywhere on the runner', async () => {
    const r = await resolveReviewerLabel('link-reviewer', dir)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/not a regular file/)
  })
  it('refuses a directory named like a definition', async () => {
    expect((await resolveReviewerLabel('dir-reviewer', dir)).ok).toBe(false)
  })
  it('refuses a definition whose frontmatter name does not match its label', async () => {
    const r = await resolveReviewerLabel('liar-reviewer', dir)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/declares name "crypto-security-reviewer"/)
  })
  it('refuses a file with no frontmatter, and one with an empty body', async () => {
    expect((await resolveReviewerLabel('bare-reviewer', dir)).ok).toBe(false)
    expect((await resolveReviewerLabel('empty-reviewer', dir)).ok).toBe(false)
  })
  it('refuses an ill-formed name even when the registry holds a matching, well-formed definition', async () => {
    for (const label of ['Upper-Reviewer', 'dot.name-reviewer', '$(id)-reviewer']) {
      const r = await resolveReviewerLabel(label, dir)
      expect(r.ok, label).toBe(false)
      expect(!r.ok && r.reason, label).toMatch(/not a well-formed reviewer profile name/)
    }
  })
  it('refuses when the registry itself cannot be read', async () => {
    const r = await resolveReviewerLabel('good-reviewer', join(dir, 'does-not-exist'))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/could not be read/)
  })
})

describe('buildProfileReviewPrompt', () => {
  it('puts the profile\'s own instructions first, then the shared contracts', () => {
    const plan = planFor('DIFF')
    const p = buildProfileReviewPrompt({ agent: 'x-reviewer', instructions: 'EXPERTISE' }, '7', plan, ['a.ts'], '/e')
    expect(p.startsWith('EXPERTISE')).toBe(true)
    expect(p).toContain('`x-reviewer`')
    expect(p).toContain(READ_ONLY_CONTRACT)
    expect(p).toContain(VERDICT_CONTRACT)
    expect(p).toContain('/e')
    // The diff is a part the prompt POINTS at, never inlined (#2726).
    expect(p).toContain(plan.parts[0]!.path)
    expect(partsText(plan)).toContain('DIFF')
  })

  it('omits locale patches and shows the base-to-head value changes for profile reviewers', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'llamenos-profile-locale-base-'))
    const headDir = mkdtempSync(join(tmpdir(), 'llamenos-profile-locale-head-'))
    const localePath = 'packages/i18n/locales/en.json'
    mkdirSync(join(baseDir, 'packages/i18n/locales'), { recursive: true })
    mkdirSync(join(headDir, 'packages/i18n/locales'), { recursive: true })
    writeFileSync(join(baseDir, localePath), JSON.stringify({ onboarding: { tryAgain: 'old' } }))
    writeFileSync(join(headDir, localePath), JSON.stringify({ onboarding: { tryAgain: 'new' } }))
    const diff = [
      `diff --git a/${localePath} b/${localePath}`,
      `--- a/${localePath}`,
      `+++ b/${localePath}`,
      '-"tryAgain": "LOCALE-CHURN"',
      '+"tryAgain": "LOCALE-CHURN"',
      '',
    ].join('\n')
    try {
      const plan = planFor(diff, headDir, baseDir)
      const prompt = buildProfileReviewPrompt(
        { agent: 'x-reviewer', instructions: 'EXPERTISE' }, '7', plan, [localePath], headDir, undefined, baseDir,
      ) + partsText(plan)
      expect(prompt).not.toContain('LOCALE-CHURN')
      expect(prompt).toContain('~ "onboarding.tryAgain": "old" -> "new"')
    } finally {
      rmSync(baseDir, { recursive: true, force: true })
      rmSync(headDir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// The review SET — ONE loop over the reviewer-profile table (#3866). Paths
// select; prose never does; a `review:*` label adds only when paths agree.
// ---------------------------------------------------------------------------

const resolveReal = (name: string): Promise<ReviewerResolution> => resolveReviewerLabel(name, REAL_REGISTRY)

const GENERAL = 'general-reviewer'
const SECURITY = 'security-reviewer'
const SUPPLY = 'supply-chain-reviewer'

const set = (over: Partial<Parameters<typeof decideReviewSet>[0]> = {}) => decideReviewSet({
  labels: [], changedFiles: ['apps/worker/routes/notes.ts'], resolve: resolveReal, ...over,
})

describe('decideReviewSet', () => {
  it('is the general reviewer alone for an ordinary diff with no labels', async () => {
    const r = await set()
    expect(r.ok && r.profiles).toEqual([GENERAL])
    expect(r.ok && r.notes.join()).toContain('always runs')
  })

  it('CI-only diff → general + supply-chain', async () => {
    const r = await set({ changedFiles: ['.github/workflows/ci.yml'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, SUPPLY])
    expect(r.ok && r.notes.join()).toContain('required by changed paths')
  })

  it('auth route → general + security (the auth paths moved here from crypto, #3866)', async () => {
    const r = await set({ changedFiles: ['apps/worker/routes/auth.ts'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, SECURITY])
  })

  it('packages/crypto → general + crypto', async () => {
    const r = await set({ changedFiles: ['packages/crypto/src/hpke_envelope.rs'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, CRYPTO])
  })

  it('a diff touching BOTH crypto and supply-chain paths earns both reviewers', async () => {
    const r = await set({ changedFiles: ['.github/workflows/ci.yml', 'packages/crypto/src/x.rs'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, CRYPTO, SUPPLY])
  })

  it('a Cargo.lock bump in the crate earns crypto + supply-chain (#3866)', async () => {
    const r = await set({ changedFiles: ['packages/crypto/Cargo.lock'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, CRYPTO, SUPPLY])
  })

  it('#3735\'s test-only file list earns no crypto review — prose stopped selecting', async () => {
    // The real #3735 diff: iOS/Android UI tests, a native-backend script and
    // test warm-up tooling. Its Evidence section quoted "admin sigchain head
    // sequence 2"; under the old prose scan that spent two crypto reviews.
    const r = await set({ changedFiles: [
      'apps/ios/Tests/UI/ActiveCallUITests.swift',
      'apps/android/app/src/androidTest/java/org/llamenos/hotline/CallScreenTest.kt',
      'apps/ios/scripts/native-backend.sh',
      'tests/tools/warm-up-backend.ts',
    ] })
    expect(r.ok && r.profiles).toEqual([GENERAL])
  })

  it('prose never selects: there is no description input at all', async () => {
    // The decision takes labels and paths only — a crypto-worded PR body has
    // no channel into the set (#3866, the #3735 misfire).
    const r = await set({ changedFiles: ['apps/worker/routes/notes.ts'] })
    expect(r.ok && r.profiles).toEqual([GENERAL])
  })

  it('a review:crypto label on a diff with no crypto path is IGNORED, with a note', async () => {
    const r = await set({ changedFiles: ['.github/workflows/ci.yml'], labels: ['review:crypto'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, SUPPLY])
    expect(r.ok && r.notes.join()).toContain('review:crypto label ignored')
  })

  it('a review:* label adds its profile when the paths agree, and names it once', async () => {
    const r = await set({ changedFiles: ['packages/crypto/src/x.rs'], labels: ['review:crypto'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, CRYPTO])
    expect(r.ok && r.notes.filter((n) => n.startsWith(CRYPTO)).length).toBe(1)
    expect(r.ok && r.notes.join()).toContain('requested by label review:crypto')
    expect(r.ok && r.notes.join()).toContain('required by changed paths')
  })

  it('a review:security label adds security even without a security path', async () => {
    const r = await set({ labels: ['review:security'] })
    expect(r.ok && r.profiles).toEqual([GENERAL, SECURITY])
  })

  it('the old -reviewer labels are ordinary labels now — they select nothing', async () => {
    const r = await set({ labels: [CRYPTO, 'supply-chain-reviewer', 'lane:infra'] })
    expect(r.ok && r.profiles).toEqual([GENERAL])
  })

  it('fails CLOSED when the labels could not be read — never an empty set', async () => {
    const r = await set({ labels: undefined })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/labels could not be read/)
  })

  it('fails CLOSED on an unknown review:* label', async () => {
    const r = await set({ labels: ['review:bogus'] })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/the "review:bogus" label names no reviewer profile/)
  })

  it('fails CLOSED when the agent registry itself is unreadable', async () => {
    const r = await set({
      changedFiles: ['packages/crypto/src/x.rs'],
      resolve: (n) => resolveReviewerLabel(n, join(REAL_REGISTRY, 'nope')),
    })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/could not be read/)
  })

  it('fails CLOSED when a path-selected profile has no agent definition', async () => {
    const r = await set({
      changedFiles: ['packages/crypto/src/x.rs'],
      resolve: async () => ({ ok: false, reason: 'gone' }),
    })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/changed paths ask for the "crypto-security-reviewer" review/)
  })

  it('does not impose the supply-chain controls on an ordinary diff', async () => {
    const r = await set({ changedFiles: ['apps/worker/routes/notes.ts'] })
    expect(r.ok && r.profiles).toEqual([GENERAL])
  })
})

// ---------------------------------------------------------------------------
// The table itself (#3866): every row resolves against the real registry,
// declares the expected model and exactly the reviewer tools, and every path
// it names matches a tracked file — a dead entry is a routing lie.
// ---------------------------------------------------------------------------

describe('rail: the reviewer-profile table is real', () => {
  it('every agent resolves, has the expected model, and lists exactly REVIEWER_TOOLS', async () => {
    const expectedModel: Record<string, string | undefined> = {
      [GENERAL]: undefined, // inherit
      [SECURITY]: 'opus',
      [CRYPTO]: 'opus',
      [SUPPLY]: 'opus',
    }
    for (const row of REVIEW_PROFILES) {
      const r = await resolveReviewerLabel(row.agent, REAL_REGISTRY)
      expect(r.ok, row.agent).toBe(true)
      if (!r.ok) continue
      expect(r.profile.model, row.agent).toBe(expectedModel[row.agent])
      const front = readFileSync(join(REAL_REGISTRY, `${row.agent}.md`), 'utf8').split(/\n---\n/)[0] ?? ''
      const tools = /^tools:\s*(.+)$/m.exec(front)?.[1]?.split(',').map((t) => t.trim())
      expect(tools, row.agent).toEqual([...REVIEWER_TOOLS])
    }
  })

  it('every path in the table matches a tracked file', () => {
    // `trackedFiles` (codeowners.ts), not a bare `git ls-files`: fleet/verify
    // judges a `.git`-less `git archive` export where no git command can run,
    // so the helper falls back to a directory walk there (#3866 gate F1).
    const tracked = trackedFiles()
    for (const row of REVIEW_PROFILES) {
      for (const p of row.paths) {
        expect(tracked.some((f) => matchesPath(f, p)), `${row.agent}: path "${p}" matches no tracked file`).toBe(true)
      }
    }
  })

  it('the supply-chain row is the shared SUPPLY_CHAIN_PATHS list, carve-outs included', () => {
    const row = REVIEW_PROFILES.find((r) => r.agent === SUPPLY)
    expect(row?.paths).toBe(SUPPLY_CHAIN_PATHS)
    expect(row?.except).toBe(GRANT_EXCLUSION_EXCEPTIONS)
    // A test source under an excluded directory is carved out, exactly as
    // fleet/verify's supplyChainFiles carves it.
    expect(profileMatchedFiles(row!, ['deploy/docker/tests/x.test.ts'])).toEqual([])
    expect(profileMatchedFiles(row!, ['deploy/ansible/site.yml'])).toEqual(['deploy/ansible/site.yml'])
  })

  it('the general reviewer selects every diff; the others select by path', () => {
    const files = ['apps/worker/routes/notes.ts']
    for (const row of REVIEW_PROFILES) {
      const matched = profileMatchedFiles(row, files)
      if (row.agent === GENERAL) expect(matched).toEqual(files)
      else expect(matched, row.agent).toEqual([])
    }
  })
})

// ---------------------------------------------------------------------------
// Rails: the per-specialist design is GONE, and cannot come back by accident.
// ---------------------------------------------------------------------------

describe('rail: #1092\'s per-specialist checks are deleted (#1158)', () => {
  const workflowDir = join(process.cwd(), '.github', 'workflows')
  const reviewYml = readFileSync(join(workflowDir, 'fleet-review.yml'), 'utf8')

  it('there is no fleet-specialist-review.yml any more', () => {
    expect(() => readFileSync(join(workflowDir, 'fleet-specialist-review.yml'), 'utf8')).toThrow()
  })

  it('no job in any workflow posts a fleet/review/<agent> check', () => {
    // The prose in the header may name the retired context; a `name:` value
    // must never produce one again.
    const jobs = (parseYaml(reviewYml) as { jobs: Record<string, { name?: string }> }).jobs
    for (const [key, job] of Object.entries(jobs)) {
      expect(job.name ?? key, key).not.toMatch(/^fleet\/review\/.+/)
    }
  })

  it('the specialist-review-ci command is gone from the CLI', () => {
    expect(COMMANDS).not.toContain('specialist-review-ci')
    expect(COMMANDS).toContain('review-ci')
  })
})
