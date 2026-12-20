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
import { VERDICT_CONTRACT, READ_ONLY_CONTRACT } from '../../orchestrator/src/review.js'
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

  it('pins crypto-security-reviewer to Fable through its definition\'s model: line', async () => {
    const r = await resolveReviewerLabel(CRYPTO, REAL_REGISTRY)
    expect(r.ok && r.profile.model).toBe('claude-fable-5-2')
  })

  it('pins exactly the two scarce-model reviewers: crypto to Fable, supply-chain to Opus (#3860)', () => {
    const pinned = readdirSync(REAL_REGISTRY, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .filter((e) => /^model:/m.test(readFileSync(join(REAL_REGISTRY, e.name), 'utf8').split(/\n---\n/)[0] ?? ''))
      .map((e) => e.name)
      .sort()
    expect(pinned).toEqual([`${CRYPTO}.md`, 'supply-chain-reviewer.md'])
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
// The review SET — labels AND the PR itself (#1158).
// ---------------------------------------------------------------------------

const resolveReal = (name: string): Promise<ReviewerResolution> => resolveReviewerLabel(name, REAL_REGISTRY)

const set = (over: Partial<Parameters<typeof decideReviewSet>[0]> = {}) => decideReviewSet({
  labels: [], changedFiles: ['apps/worker/routes/notes.ts'], description: '', resolve: resolveReal, ...over,
})

describe('decideReviewSet', () => {
  it('is the general reviewer alone for an ordinary diff with no labels', async () => {
    const r = await set()
    expect(r.ok && r.profiles).toEqual([])
    expect(r.ok && r.fromLabels).toEqual([])
  })

  it('adds a profile a LABEL names', async () => {
    const r = await set({ labels: [CRYPTO, 'lane:infra'] })
    expect(r.ok && r.profiles).toEqual([CRYPTO])
    expect(r.ok && r.fromLabels).toEqual([CRYPTO])
    expect(r.ok && r.reasons.join()).toContain('requested by label')
  })

  it('adds the crypto reviewer from the PR\'s own CHANGED PATHS with no label at all', async () => {
    const r = await set({ changedFiles: ['packages/crypto/src/hpke_envelope.rs'] })
    expect(r.ok && r.profiles).toEqual([CRYPTO])
    expect(r.ok && r.fromLabels).toEqual([])
    expect(r.ok && r.reasons.join()).toContain('required by the PR\'s own content')
  })

  it('adds the crypto reviewer from the PR\'s own DESCRIPTION with no label and no crypto path', async () => {
    const r = await set({ description: 'Rotate the HPKE envelope label for notes' })
    expect(r.ok && r.profiles).toEqual([CRYPTO])
    expect(r.ok && r.fromLabels).toEqual([])
  })

  it('does not invent a review from ordinary prose', async () => {
    const r = await set({ description: 'fix(ci): retry the flaky upload step; the session was reused' })
    expect(r.ok && r.profiles).toEqual([])
  })

  it('names a profile once when BOTH the label and the content ask for it, and still clears the label', async () => {
    const r = await set({ labels: [CRYPTO], changedFiles: ['packages/crypto/src/x.rs'] })
    expect(r.ok && r.profiles).toEqual([CRYPTO])
    expect(r.ok && r.fromLabels).toEqual([CRYPTO])
    expect(r.ok && r.reasons[0]).toContain('requested by label; required by the PR\'s own content')
  })

  it('fails CLOSED when the labels could not be read — never an empty set', async () => {
    const r = await set({ labels: undefined })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/labels could not be read/)
  })

  it('fails CLOSED on an unknown -reviewer label', async () => {
    const r = await set({ labels: ['bogus-reviewer'] })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/the "bogus-reviewer" label asks for a review that cannot be run/)
  })

  it('fails CLOSED on a malformed -reviewer label rather than ignoring it', async () => {
    for (const bad of ['../x-reviewer', 'Crypto-Security-REVIEWER', '$(id)-reviewer']) {
      const r = await set({ labels: [bad] })
      expect(r.ok, bad).toBe(false)
    }
  })

  it('fails CLOSED when the agent registry itself is unreadable', async () => {
    const r = await set({
      labels: [CRYPTO],
      resolve: (n) => resolveReviewerLabel(n, join(REAL_REGISTRY, 'nope')),
    })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/could not be read/)
  })

  it('fails CLOSED when a CONTENT-derived profile has no agent definition', async () => {
    const r = await set({
      changedFiles: ['packages/crypto/src/x.rs'],
      resolve: async () => ({ ok: false, reason: 'gone' }),
    })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toMatch(/this PR's own content asks for the "crypto-security-reviewer" review/)
  })

  it('requires the SUPPLY-CHAIN reviewer on a supply-chain diff, with no label and no human hand-off (#3860)', async () => {
    const r = await set({ changedFiles: ['.github/workflows/ci.yml'] })
    expect(r.ok).toBe(true)
    expect(r.ok && r.profiles).toEqual(['supply-chain-reviewer'])
    expect(r.ok && r.askedFor).toEqual([])
    expect(r.ok && r.reasons.join()).toContain('required by the supply-chain diff')
  })

  it('does not route a tooling/CI PR to the crypto reviewer by prose (#3860), but honours an explicit label (#3868 F2)', async () => {
    // An explicit human label asks for crypto: it is honoured next to the
    // supply-chain reviewer, never silently dropped.
    const byLabel = await set({ changedFiles: ['.github/workflows/ci.yml'], labels: [CRYPTO] })
    expect(byLabel.ok).toBe(true)
    expect(byLabel.ok && byLabel.profiles).toEqual([CRYPTO, 'supply-chain-reviewer'])
    expect(byLabel.ok && byLabel.askedFor).toEqual([CRYPTO])
    // Crypto prose in the description does not pull it in.
    const byProse = await set({
      changedFiles: ['.github/workflows/ci.yml'],
      description: 'fix: rotate the HPKE key wrap in the release workflow',
    })
    expect(byProse.ok).toBe(true)
    expect(byProse.ok && byProse.profiles).toEqual(['supply-chain-reviewer'])
  })

  it('a diff touching BOTH crypto and supply-chain paths earns both reviewers', async () => {
    const r = await set({ changedFiles: ['.github/workflows/ci.yml', 'packages/crypto/src/x.rs'] })
    expect(r.ok).toBe(true)
    expect(r.ok && r.profiles).toEqual([CRYPTO, 'supply-chain-reviewer'])
  })

  it('counts a supply-chain reviewer a label also named as asked for', async () => {
    const r = await set({ changedFiles: ['.github/workflows/ci.yml'], labels: ['supply-chain-reviewer'] })
    expect(r.ok && r.askedFor).toEqual(['supply-chain-reviewer'])
  })

  it('does not impose the supply-chain controls on an ordinary diff', async () => {
    const r = await set({ changedFiles: ['apps/worker/routes/notes.ts'] })
    expect(r.ok).toBe(true)
    expect(r.ok && r.profiles).toEqual([])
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
