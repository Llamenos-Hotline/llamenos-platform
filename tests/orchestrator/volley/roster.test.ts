import { readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  loadRoster, loadEngineStatus, ENGINE_STATUS_FILE, selectExperts, globMatches, isAutomatedProvenance, LOW_TIER_EXPERT, CRYPTO_EXPERT, SECURITY_EXPERT, GATE_APP_ENV_PREFIX,
  type Expert, type PrFacts,
} from '../../../orchestrator/src/volley/roster.js'
import { CRYPTO_REVIEW_PATHS } from '../../../orchestrator/src/review.js'
import { APP_ID_ENV, APP_INSTALLATION_ENV, APP_KEY_PATH_ENV, REVIEW_APP_KEY_FILE } from '../../../orchestrator/src/github-app.js'
import type { PrCommitIdentity } from '../../../orchestrator/src/ci.js'
import { VOLLEY_DIR } from '../../../orchestrator/src/paths.js'

const ROSTER_PATH = join(__dirname, '../../../orchestrator/volley/roster.json')
const rosterJson = (): unknown => JSON.parse(readFileSync(ROSTER_PATH, 'utf8'))
const roster: Expert[] = loadRoster(rosterJson())

const HEAD = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0'
const humanCommit: PrCommitIdentity = { sha: HEAD, authorLogin: 'llamenos-auto', committerLogin: 'llamenos-auto', verified: true }
const botCommit: PrCommitIdentity = { sha: HEAD, authorLogin: 'dependabot[bot]', committerLogin: 'web-flow', verified: true }

const pr = (over: Partial<PrFacts> = {}): PrFacts => ({
  author: 'llamenos-auto',
  labels: [],
  body: '',
  files: [{ path: 'apps/worker/routes/calls.ts', changes: 40 }],
  isRelease: false,
  commits: [humanCommit],
  headSha: HEAD,
  ...over,
})

describe('roster.json', () => {
  it('loads the four §9 experts', () => {
    expect(roster.map((e) => e.name)).toEqual(['security', 'crypto', 'engineering', 'simplicity'])
  })

  it('keeps the §9 initial engines', () => {
    const engine = Object.fromEntries(roster.map((e) => [e.name, e.engine]))
    // Only claude is verified (engines.json) and runnable by the harness, so every expert runs on it,
    // with no fallback to refuse; Task 15's bench picks engines later.
    expect(engine).toEqual({ security: 'claude', crypto: 'claude', engineering: 'claude', simplicity: 'claude' })
    expect(roster.filter((e) => e.fallback !== undefined)).toEqual([])
    expect(roster.find((e) => e.name === 'crypto')?.model).toBe('opus')
  })

  it('names each expert\'s model (bench rulings) and gives engineering the room its large PRs took', () => {
    expect(Object.fromEntries(roster.map((e) => [e.name, e.model]))).toEqual({ security: 'sonnet', crypto: 'opus', engineering: 'sonnet', simplicity: 'sonnet' })
    expect(Object.fromEntries(roster.map((e) => [e.name, e.turnCap.review]))).toEqual({ security: 40, crypto: 40, engineering: 30, simplicity: 20 })
  })

  // The crypto expert's globs are a literal copy of today's auto-trigger
  // (`CRYPTO_REVIEW_PATHS`, review.ts). A path added there and not here would
  // silently drop the crypto review the old gate gave it.
  it.each(CRYPTO_REVIEW_PATHS)('crypto covers today\'s crypto-review path %s', (p) => {
    const file = p.endsWith('/') ? `${p}x.ts` : p
    expect(selectExperts(pr({ files: [{ path: file, changes: 1 }] }), roster).experts).toContain('crypto')
  })
})

describe('selectExperts', () => {
  it('a docs-only PR is low-tier, engineering only', () => {
    const s = selectExperts(pr({ files: [{ path: 'docs/RUNBOOK.md', changes: 900 }, { path: 'apps/ios/README.md', changes: 3 }] }), roster)
    expect(s.exemption).toBe('low-tier')
    expect(s.experts).toEqual([LOW_TIER_EXPERT])
    expect(s.reasons['low-tier']).toMatch(/Tier 0/)
  })

  it('a Tier 1 PR (.editorconfig) is low-tier too, as today', () => {
    const s = selectExperts(pr({ files: [{ path: '.editorconfig', changes: 2 }] }), roster)
    expect(s.exemption).toBe('low-tier')
    expect(s.experts).toEqual(['engineering'])
  })

  it('a spec under docs/superpowers/specs is Tier 2, never low-tier', () => {
    const s = selectExperts(pr({ files: [{ path: 'docs/superpowers/specs/x.md', changes: 5 }] }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toEqual(['security', 'engineering'])
  })

  it('a label outranks the tier: a labelled docs PR is not exempt', () => {
    const s = selectExperts(pr({ labels: ['review:simplicity'], files: [{ path: 'docs/a.md', changes: 5 }] }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toEqual(['engineering', 'simplicity'])
  })

  it('a Dependabot PR whose every commit is the bot\'s gets no LLM review', () => {
    const s = selectExperts(pr({
      author: 'dependabot[bot]', commits: [botCommit],
      files: [{ path: 'bun.lock', changes: 200 }, { path: 'package.json', changes: 2 }],
    }), roster)
    expect(s).toMatchObject({ experts: [], exemption: 'bot-authored' })
  })

  it('a Dependabot PR carrying a human commit gets the ordinary selection', () => {
    const s = selectExperts(pr({
      author: 'dependabot[bot]', commits: [{ ...humanCommit, sha: 'f'.repeat(7) + '1'.repeat(33) }, botCommit],
      files: [{ path: 'bun.lock', changes: 200 }],
    }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toContain('security')
  })

  it('a Dependabot PR whose commits could not be read is not exempt (fail closed)', () => {
    const s = selectExperts(pr({ author: 'dependabot[bot]', commits: undefined, files: [{ path: 'bun.lock', changes: 2 }] }), roster)
    expect(s.exemption).toBeUndefined()
  })

  it('a knope release PR passes with no review', () => {
    const s = selectExperts(pr({
      isRelease: true,
      files: [{ path: 'CHANGELOG.md', changes: 30 }, { path: 'packages/crypto/Cargo.toml', changes: 2 }],
    }), roster)
    expect(s).toMatchObject({ experts: [], exemption: 'release-pr' })
  })

  it('a labelled release PR gets the ordinary selection, as today', () => {
    const s = selectExperts(pr({ isRelease: true, labels: ['review:crypto'], files: [{ path: 'package.json', changes: 2 }] }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toContain('crypto')
  })

  it('a crypto crate change gets crypto and security', () => {
    const s = selectExperts(pr({ files: [{ path: 'packages/crypto/src/lib.rs', changes: 12 }] }), roster)
    expect(s.experts).toEqual(expect.arrayContaining(['crypto', 'security', 'engineering']))
    expect(s.reasons.crypto).toMatch(/packages\/crypto\/src\/lib\.rs/)
  })

  it('a 40-line code PR leaves out simplicity', () => {
    const s = selectExperts(pr({ files: [{ path: 'apps/worker/routes/calls.ts', changes: 40 }] }), roster)
    expect(s.experts).toEqual(['security', 'engineering'])
  })

  it('a 400-line code PR includes simplicity', () => {
    const s = selectExperts(pr({ files: [{ path: 'apps/worker/routes/calls.ts', changes: 400 }] }), roster)
    expect(s.experts).toEqual(['security', 'engineering', 'simplicity'])
    expect(s.reasons.simplicity).toMatch(/400/)
  })

  it('docs lines do not count toward simplicity\'s threshold', () => {
    const s = selectExperts(pr({ files: [{ path: 'src/a.ts', changes: 40 }, { path: 'docs/b.md', changes: 900 }] }), roster)
    expect(s.experts).not.toContain('simplicity')
  })

  it('a generated Drizzle snapshot does not count toward simplicity\'s threshold', () => {
    const s = selectExperts(pr({ files: [
      { path: 'drizzle/migrations/0042_x.sql', changes: 10 },
      { path: 'drizzle/migrations/meta/0042_snapshot.json', changes: 9000 },
    ] }), roster)
    expect(s.experts).not.toContain('simplicity')
  })

  it('label review:simplicity forces it in regardless of size', () => {
    const s = selectExperts(pr({ labels: ['review:simplicity'], files: [{ path: 'src/a.ts', changes: 3 }] }), roster)
    expect(s.experts).toContain('simplicity')
    expect(s.reasons.simplicity).toMatch(/label/)
  })

  // Tier 2 files that are `.md` or under `docs/`: a hand-copied docs
  // exclusion dropped them; `tierForFile` keeps them reviewable.
  it.each([
    'orchestrator/reviewer-readonly.agent.md',
    'docs/security/trust-signoffs.json',
    'orchestrator/systemd/llamenos-fleet-watchdog-brief.md',
  ])('Tier 2 file %s selects security', (path) => {
    const s = selectExperts(pr({ files: [{ path, changes: 1 }] }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toContain('security')
  })

  it('a 400-line Tier 2 markdown change under orchestrator/ selects simplicity', () => {
    const s = selectExperts(pr({ files: [{ path: 'orchestrator/systemd/llamenos-fleet-watchdog-brief.md', changes: 400 }] }), roster)
    expect(s.experts).toContain('simplicity')
  })

  it('a manifest change selects security through alwaysGlobs', () => {
    const s = selectExperts(pr({ files: [{ path: 'apps/desktop/Cargo.toml', changes: 1 }] }), roster)
    expect(s.experts).toContain('security')
    expect(s.reasons.security).toMatch(/always/)
  })

  it('an unknown review: label is reported and the rest of the selection stands', () => {
    const s = selectExperts(pr({ labels: ['review:crypt', 'review:simplicity'] }), roster)
    expect(s.reasons['review:crypt']).toBe('unknown expert label')
    expect(s.experts).toEqual(['security', 'engineering', 'simplicity'])
  })

  it('an unknown review: label summons nobody, so an exemption still applies and still reports it', () => {
    const s = selectExperts(pr({ labels: ['review:crypt'], files: [{ path: 'docs/a.md', changes: 1 }] }), roster)
    expect(s.exemption).toBe('low-tier')
    expect(s.experts).toEqual(['engineering'])
    expect(s.reasons['review:crypt']).toBe('unknown expert label')
  })

  it('a PR body that describes a crypto change selects crypto with no crypto paths', () => {
    const s = selectExperts(pr({ body: 'Switch the envelope to HPKE with a new domain separation label' }), roster)
    expect(s.experts).toEqual(['security', 'crypto', 'engineering'])
    expect(s.reasons.crypto).toMatch(/description/)
  })

  it('a crypto description outranks the tier, as a content-derived profile does today', () => {
    const s = selectExperts(pr({ body: 'Docs for the X25519 key agreement', files: [{ path: 'docs/crypto.md', changes: 10 }] }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toEqual(['crypto', 'engineering'])
  })

  it('ordinary prose does not select crypto', () => {
    expect(selectExperts(pr({ body: 'Fix the session timeout in the crypto lane\'s auth page' }), roster).experts).not.toContain('crypto')
  })

  it('crypto content does not lift the release exemption', () => {
    expect(selectExperts(pr({ isRelease: true, body: 'hpke' }), roster).exemption).toBe('release-pr')
  })

  it('a Dependabot bump under packages/crypto gets crypto and security review', () => {
    const s = selectExperts(pr({
      author: 'dependabot[bot]', commits: [botCommit], files: [{ path: 'packages/crypto/Cargo.lock', changes: 40 }],
    }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toEqual(expect.arrayContaining(['crypto', 'security']))
  })

  it('a Dependabot PR whose body trips the crypto description gets crypto and security', () => {
    const s = selectExperts(pr({ author: 'dependabot[bot]', commits: [botCommit], body: 'Bumps ed25519-dalek', files: [{ path: 'Cargo.lock', changes: 4 }] }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toEqual(expect.arrayContaining(['crypto', 'security']))
  })

  it('a bot PR pulled out by crypto content gets security even where its globs would not select it', () => {
    const s = selectExperts(pr({ author: 'dependabot[bot]', commits: [botCommit], body: 'hpke', files: [{ path: 'docs/x.md', changes: 1 }] }), roster)
    expect(s.experts).toContain('security')
    expect(s.reasons.security).toMatch(/bot PR/)
  })

  it.each([
    '.claude/skills/x/SKILL.md',
    'CLAUDE.md',
    'packages/crypto/CLAUDE.md',
    'docs/superpowers/specs/2026-12-02-x.md',
    'orchestrator/volley/experts/security/prompt.md',
    'orchestrator/volley/roster.json',
  ])('a PR changing only %s selects security, never low-tier', (path) => {
    const s = selectExperts(pr({ files: [{ path, changes: 1 }] }), roster)
    expect(s.exemption).toBeUndefined()
    expect(s.experts).toContain('security')
    expect(s.reasons.security).toMatch(/agent instructions or reviewer config/)
  })

  it('labels that are not review:<expert> are ignored', () => {
    expect(selectExperts(pr({ labels: ['lane:infra', 'crypto-security-reviewer'] }), roster).experts).toEqual(['security', 'engineering'])
  })
})

describe('isAutomatedProvenance', () => {
  it('names the release PR', () => {
    expect(isAutomatedProvenance(pr({ isRelease: true }))).toBe('release-pr')
  })
  it('names an all-bot Dependabot PR, case-insensitively', () => {
    expect(isAutomatedProvenance(pr({ author: ' Dependabot[bot] ', commits: [botCommit] }))).toBe('bot-authored')
  })
  it('does not trust a dependabot/ branch convention, only the author', () => {
    expect(isAutomatedProvenance(pr({ commits: [botCommit] }))).toBeUndefined()
  })
})

describe('globMatches', () => {
  it.each([
    ['packages/crypto/src/lib.rs', 'packages/crypto/**', true],
    ['packages/crypto', 'packages/crypto/**', false],
    ['package.json', '**/package.json', true],
    ['apps/a/package.json', '**/package.json', true],
    ['bun.lock', '**/*.lock', true],
    ['.github/workflows/ci.yml', '.github/**', true],
    ['.github/workflows/ci.yml', '**', true],
    ['a/b.md', '**/*.md', true],
    ['docs/b.ts', 'docs/**', true],
    ['src/a.ts', 'src/*.ts', true],
    ['src/x/a.ts', 'src/*.ts', false],
    ['src/a+b.ts', 'src/a+b.ts', true],
    ['srcXa.ts', 'src.a.ts', false],
    ['.github/dependabot.yml', '**/*.yml', true],
    ['apps/.env', '**', true],
    ['a/.hidden/b.ts', 'a/*/b.ts', true],
    ['.editorconfig', '*', true],
    ['docs/.vale.ini', 'docs/**', true],
    ['a/b/c', 'a/?/c', true],
    ['a/bb/c', 'a/?/c', false],
    ['packages/crypto/x', '**/crypto/**', true],
    ['crypto/x', '**/crypto/**', true],
    ['xcrypto/x', '**/crypto/**', false],
  ])('%s against %s is %s', (path, glob, want) => {
    expect(globMatches(path, glob)).toBe(want)
  })
})

describe('loadRoster', () => {
  const valid = (): Record<string, unknown> => {
    const json = rosterJson() as { experts: Record<string, unknown>[] }
    const first = json.experts[0]
    if (first === undefined) throw new Error('roster.json has no experts')
    return { ...first }
  }
  const withExperts = (...experts: Record<string, unknown>[]) => {
    const json = rosterJson() as { experts: Record<string, unknown>[]; allowUnverifiedEngines?: string[] }
    return { allowUnverifiedEngines: json.allowUnverifiedEngines, experts: [...json.experts.slice(1), ...experts] }
  }

  it('roster.json names only verified engines, with no override', () => {
    const json = rosterJson() as { experts: Record<string, unknown>[]; allowUnverifiedEngines?: string[] }
    expect(json.allowUnverifiedEngines).toBeUndefined()
    expect(JSON.parse(readFileSync(ENGINE_STATUS_FILE, 'utf8'))).toEqual({
      claude: { verified: true }, kimi: { verified: false }, codex: { verified: false }, opencode: { verified: false },
    })
    const withCodex = { ...json, experts: json.experts.map((e) => (e['name'] === 'engineering' ? { ...e, engine: 'codex' } : e)) }
    expect(() => loadRoster(withCodex)).toThrow(/expert engineering: its engine codex is unverified/)
  })

  it('refuses an unverified engine as engine or fallback unless the roster lists it', () => {
    const allVerified = loadEngineStatus({ claude: { verified: true }, kimi: { verified: true }, codex: { verified: true }, opencode: { verified: true } })
    const kimiUnverified = { ...allVerified, kimi: { verified: false } }
    const base = rosterJson() as { experts: Record<string, unknown>[] }
    const json = { ...base, experts: base.experts.map((e) => (e['name'] === 'simplicity' ? { ...e, engine: 'kimi' } : e['name'] === 'engineering' ? { ...e, fallback: 'kimi' } : e)) }
    expect(() => loadRoster(json, process.env, allVerified)).not.toThrow()
    expect(() => loadRoster(json, process.env, kimiUnverified)).toThrow(/simplicity: its engine kimi is unverified/)
    expect(() => loadRoster(json, process.env, kimiUnverified)).toThrow(/engineering: its fallback kimi is unverified/)
    expect(() => loadRoster({ ...json, allowUnverifiedEngines: ['kimi'] }, process.env, kimiUnverified)).not.toThrow()
    expect(() => loadEngineStatus({ claude: { verified: true } })).toThrow()
  })

  it('rejects an expert without skills', () => {
    const { skills: _skills, ...noSkills } = valid()
    expect(() => loadRoster(withExperts(noSkills))).toThrow(/skills/)
  })
  it('rejects an expert with empty skills', () => {
    expect(() => loadRoster(withExperts({ ...valid(), skills: [] }))).toThrow(/skills/)
  })
  it('rejects an unknown engine', () => {
    expect(() => loadRoster(withExperts({ ...valid(), engine: 'gpt-5' }))).toThrow(/engine/)
  })
  it('rejects an unknown fallback engine', () => {
    expect(() => loadRoster(withExperts({ ...valid(), fallback: 'gemini' }))).toThrow(/fallback/)
  })
  it('rejects duplicate expert names', () => {
    expect(() => loadRoster(withExperts(valid(), valid()))).toThrow(/duplicate/)
  })
  it('rejects a roster without the low-tier expert', () => {
    const json = rosterJson() as { experts: { name: string }[] }
    expect(() => loadRoster({ experts: json.experts.filter((e) => e.name !== LOW_TIER_EXPERT) })).toThrow(LOW_TIER_EXPERT)
  })
  it.each([CRYPTO_EXPERT, SECURITY_EXPERT])('rejects a roster without %s, which selection names in code', (name) => {
    const json = rosterJson() as { experts: { name: string }[] }
    expect(() => loadRoster({ experts: json.experts.filter((e) => e.name !== name) })).toThrow(name)
  })
  it('rejects an expert named like an exemption', () => {
    expect(() => loadRoster(withExperts({ ...valid(), name: 'low-tier' }))).toThrow(/exemption/)
  })
  it('rejects a ** that is not a whole path segment', () => {
    expect(() => loadRoster(withExperts({ ...valid(), globs: ['src/**.ts'] }))).toThrow(/\*\*/)
  })
  it.each(['docs/', '/src/**', 'a//b', ''])('rejects the glob %j (empty segment)', (g) => {
    expect(() => loadRoster(withExperts({ ...valid(), globs: [g] }))).toThrow()
  })
  it('rejects an empty glob list', () => {
    expect(() => loadRoster(withExperts({ ...valid(), globs: [] }))).toThrow(/globs/)
  })
  it('rejects a minTier outside 0..2', () => {
    expect(() => loadRoster(withExperts({ ...valid(), minTier: 3 }))).toThrow(/minTier/)
  })
  it('rejects unknown keys, so a misspelt field is not silently ignored', () => {
    expect(() => loadRoster(withExperts({ ...valid(), minChangedLine: 5 }))).toThrow()
  })
})

describe('loadRoster: expert Apps are never the gate App, and never shared', () => {
  const withExpert = (i: number, over: Partial<Record<'appIdEnv' | 'keyFile', string>>): unknown => {
    const json = rosterJson() as { experts: Record<string, unknown>[] }
    json.experts[i] = { ...json.experts[i], ...over }
    return json
  }

  it('pins the gate App names to github-app.ts', () => {
    expect(APP_ID_ENV.startsWith(GATE_APP_ENV_PREFIX)).toBe(true)
    expect(APP_KEY_PATH_ENV.startsWith(GATE_APP_ENV_PREFIX)).toBe(true)
    expect(APP_INSTALLATION_ENV.startsWith(GATE_APP_ENV_PREFIX)).toBe(true)
    // The gate key is never under VOLLEY_DIR, where every expert key must live.
    expect(REVIEW_APP_KEY_FILE.startsWith(VOLLEY_DIR + sep)).toBe(false)
  })

  it.each<[string, unknown, RegExp]>([
    ['the gate App id variable', withExpert(0, { appIdEnv: 'FLEET_REVIEW_APP_ID' }), /gate App's variable/],
    ['the gate App key', withExpert(0, { keyFile: '~/.llamenos-fleet/review-app.pem' }), /gate App's key/],
    ['a key outside the volley key dir', withExpert(0, { keyFile: '/tmp/security.pem' }), /must live under/],
    ['another expert\'s App id variable', withExpert(1, { appIdEnv: 'VOLLEY_SECURITY_APP_ID' }), /share an App id variable/],
    ['another expert\'s key file', withExpert(1, { keyFile: '~/.llamenos-fleet/volley/security.pem' }), /share a key file/],
  ])('refuses %s', (_why, json, msg) => {
    expect(() => loadRoster(json)).toThrow(msg)
  })

  it.each<[string, Record<string, string>, RegExp]>([
    ['two variables holding one App id', { VOLLEY_SECURITY_APP_ID: '11', VOLLEY_CRYPTO_APP_ID: '11' }, /App id is security's too/],
    ['an expert holding the gate App\'s id', { VOLLEY_CRYPTO_APP_ID: '99', FLEET_REVIEW_APP_ID: '99' }, /holds the gate App's id/],
    ['an expert key at the overridden gate key path', { FLEET_REVIEW_APP_KEY_PATH: '~/.llamenos-fleet/volley/crypto.pem'.replace('~', process.env['FLEET_HOME'] ?? '') }, /gate App's key/],
  ])('refuses, resolved against the environment, %s', (_why, env, msg) => {
    expect(() => loadRoster(rosterJson(), env)).toThrow(msg)
  })

  it('accepts distinct resolved Apps', () => {
    expect(() => loadRoster(rosterJson(), { VOLLEY_SECURITY_APP_ID: '11', VOLLEY_CRYPTO_APP_ID: '12' })).not.toThrow()
  })
})
