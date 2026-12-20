import { planFor, partsText } from './helpers/review-diff-plan.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveReviewerLabel, isReviewerLabel, buildProfileReviewPrompt, AGENT_REGISTRY_DIR,
  type ReviewerResolution,
} from '../../orchestrator/src/specialist.js'
import {
  decideReviewSet, reviewIsRequested, REVIEW_REQUEST_LOGIN, RELEASE_REVIEW_REQUEST_LOGIN,
} from '../../orchestrator/src/ci.js'
import { claimDigest, VERDICT_CONTRACT, READ_ONLY_CONTRACT } from '../../orchestrator/src/review.js'
import { cacheArtifactName, reviewSetTag } from '../../orchestrator/src/review-cache.js'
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

  it('never routes a tooling/CI PR to the crypto reviewer — by label, path or prose (#3860)', async () => {
    // The label asks for crypto explicitly…
    const byLabel = await set({ changedFiles: ['.github/workflows/ci.yml'], labels: [CRYPTO] })
    expect(byLabel.ok).toBe(true)
    expect(byLabel.ok && byLabel.profiles).toEqual(['supply-chain-reviewer'])
    // …and crypto prose in the description does not pull it in either.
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
// Who asked. The trigger gate — never a job-level `if:` (#848).
// ---------------------------------------------------------------------------

describe('reviewIsRequested', () => {
  const ev = (over: Partial<Parameters<typeof reviewIsRequested>[0]> = {}) => reviewIsRequested({
    eventName: 'pull_request', requestedReviewer: REVIEW_REQUEST_LOGIN, branch: 'fleet/infra/1', ...over,
  })

  it('accepts a review requested from llamenos-auto', () => {
    expect(ev()).toBe(true)
  })
  it('accepts it case-insensitively, as GitHub logins are', () => {
    expect(ev({ requestedReviewer: 'Llamenos-Auto' })).toBe(true)
  })
  it('accepts rhonda-rodododo ONLY on the release PR', () => {
    expect(ev({ requestedReviewer: RELEASE_REVIEW_REQUEST_LOGIN, branch: 'release' })).toBe(true)
    expect(ev({ requestedReviewer: RELEASE_REVIEW_REQUEST_LOGIN, branch: 'fleet/infra/1' })).toBe(false)
  })
  it('refuses a review requested from anybody else', () => {
    expect(ev({ requestedReviewer: 'some-colleague' })).toBe(false)
  })
  it('refuses a TEAM request, which carries no requested_reviewer at all', () => {
    expect(ev({ requestedReviewer: undefined })).toBe(false)
    expect(ev({ requestedReviewer: '' })).toBe(false)
  })
  it('accepts a manual workflow_dispatch, which has no reviewer of its own', () => {
    expect(ev({ eventName: 'workflow_dispatch', requestedReviewer: undefined })).toBe(true)
  })
  it('refuses every other event name — a push can never be a review request', () => {
    for (const name of ['push', 'merge_group', 'schedule', '']) {
      expect(ev({ eventName: name }), name).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// Cache namespacing — a general-reviewer PASS must never stand in for a set
// that also included a profile that never ran.
// ---------------------------------------------------------------------------

describe('reviewSetTag / cacheArtifactName namespacing', () => {
  // A head tree — the cache key since #2014.
  const h = 'f3655875dd861eb24ebf01708a07f4caa0995b43'
  // …and the claim it was judged against, part of the key since #2336.
  const c = claimDigest({ title: 'fix: a change', body: 'Changes one thing.' })
  it('gives the general reviewer\'s own name no set prefix at all', () => {
    expect(reviewSetTag([])).toBeUndefined()
    expect(cacheArtifactName('42', h, c, reviewSetTag([]))).toBe(`fleet-review-pass-pr42-tree-${h}-claim-${c.slice(0, 32)}`)
  })
  it('gives a set with a profile a different name from the general reviewer\'s', () => {
    expect(cacheArtifactName('42', h, c, reviewSetTag([CRYPTO]))).not.toBe(cacheArtifactName('42', h, c))
  })
  it('gives different sets different names, and the same set one name regardless of order', () => {
    expect(reviewSetTag([CRYPTO, 'a-reviewer'])).toBe(reviewSetTag(['a-reviewer', CRYPTO]))
    expect(reviewSetTag([CRYPTO])).not.toBe(reviewSetTag([CRYPTO, 'a-reviewer']))
  })
  it('produces a name inside the safe subset (no separators, no escaping needed)', () => {
    const name = cacheArtifactName('42', h, c, reviewSetTag([CRYPTO, 'a-reviewer']))
    expect(name).toMatch(/^[A-Za-z0-9-]+$/)
  })

  // #1158: the VERDICT is in the name too, so a PASS lookup can never find a
  // FAIL record or the reverse.
  it('encodes the verdict', () => {
    expect(cacheArtifactName('42', h, c)).toBe(`fleet-review-pass-pr42-tree-${h}-claim-${c.slice(0, 32)}`)
    expect(cacheArtifactName('42', h, c, undefined, 'PASS')).toBe(cacheArtifactName('42', h, c))
    expect(cacheArtifactName('42', h, c, undefined, 'FAIL')).toBe(`fleet-review-fail-pr42-tree-${h}-claim-${c.slice(0, 32)}`)
    expect(cacheArtifactName('42', h, c, undefined, 'FAIL')).not.toBe(cacheArtifactName('42', h, c, undefined, 'PASS'))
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
    expect(COMMANDS).toContain('review-gate')
  })

  it('fleet-review.yml never triggers on a label; its pull_request types are exactly the republish-only actions', () => {
    const on = (parseYaml(reviewYml) as { on: Record<string, unknown> }).on
    // What this rail is for: #1158 retired `labeled` as the trigger, and
    // `labeled` must never come back (see feedback: labels are nouns, not
    // verbs). Asserting the WHOLE types list, rather than just the absence
    // of `labeled`, is what makes that stick — a new type cannot be added
    // here without a deliberate edit to this line.
    //
    // #1284 added exactly one: `synchronize`, so the required `fleet/review`
    // context REAPPEARS on a head that moved. It can only republish what the
    // PR already earned for this exact diff, or go red; it can never start a
    // review, structurally (`republishOnly`, ci.ts). The rails that pin that
    // half live in tests/orchestrator/guards.test.ts — this one only pins
    // the trigger list itself.
    //
    // #2806 added `opened` and `reopened`, republish-only on the same terms
    // (`REVIEW_REPUBLISH_ACTIONS`), so a PR no CODEOWNERS entry requests a
    // review on still gets a `fleet/review` check run.
    //
    // #2815 moved `review_requested` out of this file's own types into
    // fleet-review-re-evaluate.yml, which calls it: a run of THIS workflow on
    // a review request was a newer suite that shadowed the head's carrier.
    expect(on['pull_request']).toEqual({ types: ['opened', 'synchronize'] })
    const caller = parseYaml(readFileSync(join(workflowDir, 'fleet-review-re-evaluate.yml'), 'utf8')) as { on: Record<string, unknown> }
    expect(caller.on).toEqual({ pull_request: { types: ['review_requested'] } })
    for (const forbiddenType of ['labeled', 'unlabeled', 'edited', 'ready_for_review']) {
      expect((on['pull_request'] as { types: string[] }).types, forbiddenType).not.toContain(forbiddenType)
    }
    for (const forbidden of ['push', 'pull_request_target', 'schedule']) {
      expect(on[forbidden], forbidden).toBeUndefined()
    }
    // #1187: `merge_group` is required, not forbidden — `fleet/review` is a
    // required status context and one that cannot report on the queue's
    // synthetic commit stalls every entry at AWAITING_CHECKS forever. It
    // spends no model call there; see fleet-review-merge-group.test.ts.
    expect(on['merge_group']).toEqual({ types: ['checks_requested'] })
  })

  it('the publishing job is separate, GitHub-hosted, and with the carrier refresh the ONLY writers', () => {
    const jobs = (parseYaml(reviewYml) as { jobs: Record<string, { 'runs-on': unknown; permissions?: Record<string, string>; needs?: unknown }> }).jobs
    expect(Object.keys(jobs)).toEqual(['fleet-review', 'publish-reviews', 'infra-rerun', 'refresh-carrier'])
    // #2813: the carrier refresh re-runs the head's one `fleet/review`
    // carrier after a review request. GitHub-hosted, after the review, and
    // its only write is `actions` — it runs no repository code.
    const refresh = jobs['refresh-carrier']
    expect(refresh?.['runs-on']).toBe('ubuntu-latest')
    expect(refresh?.needs).toEqual(['fleet-review'])
    expect(refresh?.permissions).toEqual({ actions: 'write', checks: 'read' })
    // #3868 F5: the infrastructure re-run is its own GitHub-hosted job with
    // actions:write, AFTER publish-reviews completes (the run is then
    // completed). publish-reviews itself stays actions:read.
    const rerun = jobs['infra-rerun']
    expect(rerun?.['runs-on']).toBe('ubuntu-latest')
    expect(rerun?.needs).toEqual(['fleet-review', 'publish-reviews'])
    expect(rerun?.permissions).toEqual({ actions: 'write', 'pull-requests': 'read' })
    // The job that runs a model next to the review key stays read-only.
    // `checks: read` (#1187) is the merge-queue arm's only new grant: it
    // reads the `fleet/review` check run already recorded on the queued PR's
    // head. Still no `: write` anywhere — pinned separately in guards.test.ts.
    expect(jobs['fleet-review']?.permissions).toEqual({ contents: 'read', 'pull-requests': 'read', actions: 'read', checks: 'read' })
    const publish = jobs['publish-reviews']
    expect(publish?.['runs-on']).toBe('ubuntu-latest')
    expect(publish?.needs).toEqual(['fleet-review'])
    expect(publish?.permissions).toEqual({ 'pull-requests': 'write', actions: 'read' })
  })

  // A FAIL is the case whose reasoning the PR most needs, so publishing
  // must not be conditioned on the review having passed.
  it('publishes on a FAIL as well as a PASS — a red check whose reason is only in a log is not reviewable', () => {
    const jobs = (parseYaml(reviewYml) as { jobs: Record<string, { if?: string }> }).jobs
    const cond = jobs['publish-reviews']?.if ?? ''
    expect(cond).toContain("needs.fleet-review.result == 'success'")
    expect(cond).toContain("needs.fleet-review.result == 'failure'")
  })

  it('posts the findings as PR COMMENTS, never as a GitHub review the fleet could have counted', () => {
    expect(reviewYml).toContain('gh pr comment')
    expect(reviewYml).not.toContain('gh pr review')
  })

  it('clears labels only AFTER posting, and only on a PASS that judged the diff (#3861)', () => {
    const publish = reviewYml.slice(reviewYml.indexOf('  publish-reviews:'))
    const postIdx = publish.indexOf('gh pr comment')
    const clearIdx = publish.indexOf('issues/$PR/labels/$label')
    expect(postIdx, 'no comment step').toBeGreaterThan(-1)
    expect(clearIdx, 'no label-clearing step').toBeGreaterThan(-1)
    expect(postIdx, 'labels must not be cleared before the reviews are posted').toBeLessThan(clearIdx)
    // #3861: the job result is always success, so the OUTCOME TOKEN is what
    // says whether the reviews passed — only a judged PASS clears labels.
    expect(publish).toContain('PASS:reviewed|PASS:cached) ;;')
    expect(publish).toContain('no labels to clear (outcome=${OUTCOME_TOKEN:-none})')
  })

  it('the label-clearing job re-checks the label grammar before acting on it', () => {
    expect(reviewYml).toContain('^[a-z0-9]+(-[a-z0-9]+)*-reviewer$')
  })

  it('no label value is ever interpolated into a shell script — env only', () => {
    const body = reviewYml.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n')
    for (const m of body.matchAll(/\$\{\{[^}]*\}\}/g)) {
      const expr = m[0]
      if (!expr.includes('label') && !expr.includes('requested_reviewer')) continue
      // Every such expression must appear on an `env:`/`outputs:` assignment
      // line, never inside a `run:` body.
      const line = body.slice(0, m.index).split('\n').pop() ?? ''
      expect(line, expr).toMatch(/^\s+[A-Za-z_][A-Za-z0-9_]*:\s*$|^\s+[A-Za-z_][A-Za-z0-9_-]*:\s/)
    }
  })
})
