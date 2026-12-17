import { describe, it, expect, afterEach, beforeAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runVerifyCi, UNSCOPED_LANE, type CiContext } from '../../orchestrator/src/ci.js'
import { verifyMechanical } from '../../orchestrator/src/verify.js'
import { laneScopeDelta } from '../../orchestrator/src/fragment-route.js'
import { laneScopeViolations, parseOwnedPaths, type FragmentSource } from '../../orchestrator/src/fragments.js'
import { loadGrantableLanes, loadLanes, LANE_MODES_FILE, NEVER_WRITE_PATHS, type Lane } from '../../orchestrator/src/config.js'

/**
 * #3537 — the route by which the lane-scope fragments change. Since #3308 no PR
 * could change one: a lane PR is refused them (no lane owns them) and a lane-less
 * PR is refused every grant-excluded path. The ruling reopens one door, for a
 * lane-less PR whose only grant-excluded files are fragments and their
 * byte-identical rendered definitions, shows the scope delta, and puts a limit in
 * the loader that no approval overrides.
 *
 * Every gate case runs the REAL `runVerifyCi` → `verifyMechanical` over a real git
 * repository holding the real `.claude/agents/` tree, renders with the real
 * `build-agents.sh`, and judges with the real lanes. A stub returning a canned
 * report could not fail on the defect this file exists to catch.
 */

type Files = Record<string, string>

const repos: string[] = []
afterEach(() => { for (const d of repos.splice(0)) rmSync(d, { recursive: true, force: true }) })
const scratch = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  repos.push(d)
  return d
}

const git = (dir: string, ...args: string[]): string => execFileSync('git', args, { cwd: dir }).toString().trim()
const put = (dir: string, files: Files) => {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), c)
  }
}

/** Every file under `.claude/agents/` in this checkout — the tree the route is about. */
function agentsTree(): Files {
  const out: Files = {}
  const walk = (rel: string) => {
    for (const name of readdirSync(rel)) {
      const p = `${rel}/${name}`
      if (statSync(p).isDirectory()) walk(p)
      else out[p] = readFileSync(p, 'utf8')
    }
  }
  walk('.claude/agents')
  return out
}

/** `tree` with every rendered definition rewritten by the real `build-agents.sh`. */
function render(tree: Files): Files {
  const dir = scratch('llamenos-render-fixture-')
  put(dir, tree)
  execFileSync('bash', [join(dir, '.claude/agents/build-agents.sh')], { cwd: dir, stdio: 'ignore' })
  const out: Files = {}
  for (const p of Object.keys(tree)) out[p] = readFileSync(join(dir, p), 'utf8')
  return out
}

/** Only the entries of `next` that differ from `prev` — a PR's own diff. */
const changed = (prev: Files, next: Files): Files =>
  Object.fromEntries(Object.entries(next).filter(([p, c]) => prev[p] !== c))

/** A repo with `base` committed, then `head` applied (and `remove` deleted), parked on the base. */
function judged(base: Files, head: Files, remove: string[] = []): { dir: string; baseSha: string; headSha: string } {
  const dir = scratch('llamenos-fragment-route-')
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  put(dir, { 'README.md': 'base\n', ...base })
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  const baseSha = git(dir, 'rev-parse', 'HEAD')
  put(dir, head)
  for (const p of remove) rmSync(join(dir, p))
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'head')
  const headSha = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'checkout', '-q', '--detach', baseSha)
  return { dir, baseSha, headSha }
}

const INFRA = '.claude/agents/fragments/infra-supervisor.md.source'
const INFRA_LEGACY = '.claude/agents/fragments/infra-supervisor.md'
const INFRA_RENDERED = '.claude/agents/infra-supervisor.md'
const SITE_BULLET = '- `site/` — Marketing site (Cloudflare Pages)\n'
const PROBE_BULLET = '- `tools/fleet-probe/` — a path added by the scope-delta test\n'
const SUPERVISORS = ['desktop', 'ios', 'android', 'backend', 'shared', 'infra', 'mac'] as const
const MIGRATION_SUPPORT_FILES = [
  '.claude/agents/build-agents.sh',
  '.claude/agents/shared/README.md',
  '.github/scripts/detect-changed-platforms.sh',
  'CODEOWNERS',
] as const

function sourceMigration(base: Files): { base: Files; head: Files; remove: string[] } {
  const migrationBase: Files = {
    ...base,
    '.github/scripts/detect-changed-platforms.sh': 'legacy fragment matching\n',
    'CODEOWNERS': '.claude/agents/ @llamenos-auto\n',
  }
  const head: Files = {}
  const remove: string[] = []
  for (const lane of SUPERVISORS) {
    const legacy = `.claude/agents/fragments/${lane}-supervisor.md`
    const source = `${legacy}.source`
    const content = migrationBase[source]
    expect(content).toBeDefined()
    migrationBase[legacy] = content as string
    delete migrationBase[source]
    head[source] = content as string
    remove.push(legacy)
  }
  return { base: migrationBase, head, remove }
}

describe('the fragment route (#3537)', () => {
  let lanes: Lane[]
  let base: Files
  /** The infra fragment with `site/` swapped for `tools/fleet-probe/`, and every definition re-rendered. */
  let edited: Files
  beforeAll(async () => {
    lanes = await loadGrantableLanes(process.cwd(), LANE_MODES_FILE)
    base = agentsTree()
    const infra = base[INFRA] as string
    // Not a hollow fixture: the edit really is one line of the real fragment.
    expect(infra).toContain(SITE_BULLET)
    expect(parseOwnedPaths(infra).owned).toContain('site/')
    edited = render({ ...base, [INFRA]: infra.replace(SITE_BULLET, PROBE_BULLET) })
  })

  const run = async (branch: string, r: { dir: string; baseSha: string; headSha: string }) => {
    const ctx: CiContext = { branch, repoDir: r.dir, headDir: '/nonexistent/head', baseSha: r.baseSha, headSha: r.headSha, pr: '1' }
    return runVerifyCi({
      ctx,
      lanes: async () => lanes,
      // The real gate with tests skipped: this file proves scope, and phase 2 would run vitest.
      verify: (v) => verifyMechanical({ ...v, skipTests: true }),
      pathExists: () => false,
      log: () => {},
    })
  }

  it('the fixture PR is exactly one fragment and its one regenerated definition', () => {
    expect(Object.keys(changed(base, edited)).sort()).toEqual([INFRA_RENDERED, INFRA].sort())
  })

  describe('passes', () => {
    it('a lane-less PR touching only fragments and their byte-identical rendered output', async () => {
      const verdict = await run('unit9-3537', judged(base, changed(base, edited)))
      expect(verdict.ok, verdict.summary).toBe(true)
      expect(verdict.summary).toContain('supply-chain refusal lifted: fragment route (#3537)')
      expect(verdict.summary).toContain(INFRA)
      expect(verdict.summary).toContain(INFRA_RENDERED)
    })

    it('a lane-less PR renaming every legacy source without changing support files', async () => {
      const migration = sourceMigration(base)
      const verdict = await run('unit9-3772', judged(migration.base, migration.head, migration.remove))
      expect(verdict.ok, verdict.summary).toBe(true)
      expect(verdict.summary).toContain('supply-chain refusal lifted: fragment route (#3537)')
      expect(verdict.summary).toContain('.claude/agents/fragments/infra-supervisor.md.source')
      expect(verdict.summary).toContain('lane scope change: none')
    })
  })

  describe('refused', () => {
    it.each([
      ['deploy/docker/docker-compose.yml', 'services: {}\n'],
      ['package.json', '{"name":"x"}\n'],
      ['.claude/settings.json', '{}\n'],
      ['.claude/agents/shared/SKILL.md', '# changed\n'],
    ])('the same PR plus one more grant-excluded file (%s)', async (extra, content) => {
      const verdict = await run('unit9-3537', judged(base, { ...changed(base, edited), [extra]: content }))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain(`this PR also writes ${extra}`)
      // All-or-nothing: the fragment is refused with it, never admitted alone.
      expect(verdict.summary).toMatch(/only their owning lane's own PR may write .*infra-supervisor\.md/)
      expect(verdict.summary).not.toContain('refusal lifted')
    })

    it.each(MIGRATION_SUPPORT_FILES)('a valid source rename plus arbitrary content in %s', async (support) => {
      const migration = sourceMigration(base)
      const verdict = await run('unit9-3772', judged(migration.base, {
        ...migration.head, [support]: `arbitrary replacement of ${support}\n`,
      }, migration.remove))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain('this PR also writes')
      expect(verdict.summary).toContain(support)
      expect(verdict.summary).not.toContain('refusal lifted')
    })

    it('the source migration plus one unrelated grant-excluded file', async () => {
      const migration = sourceMigration(base)
      const verdict = await run('unit9-3772', judged(migration.base, {
        ...migration.head, '.claude/settings.json': '{}\n',
      }, migration.remove))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain('this PR also writes')
      expect(verdict.summary).toContain('.claude/settings.json')
      expect(verdict.summary).not.toContain('refusal lifted')
    })

    it('a rename whose .source counterpart already existed at the base', async () => {
      const migration = sourceMigration(base)
      migration.base[INFRA] = 'pre-existing source content\n'
      migration.head[INFRA] = migration.base[INFRA_LEGACY] as string
      const verdict = await run('unit9-3772', judged(migration.base, migration.head, migration.remove))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain(`refuses a deletion (${INFRA_LEGACY}`)
      expect(verdict.summary).not.toContain('refusal lifted')
    })

    it('a rename whose .source content differs from the legacy source', async () => {
      const migration = sourceMigration(base)
      migration.head[INFRA] = `${migration.base[INFRA_LEGACY] as string}\nA prose-only change smuggled into a rename.\n`
      const rendered = render({ ...migration.base, ...migration.head })
      migration.head[INFRA_RENDERED] = rendered[INFRA_RENDERED] as string
      const verdict = await run('unit9-3772', judged(migration.base, migration.head, migration.remove))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain(`refuses a deletion (${INFRA_LEGACY}`)
      expect(verdict.summary).not.toContain('refusal lifted')
    })

    it('a lane branch using the source migration route', async () => {
      const migration = sourceMigration(base)
      const verdict = await run('fleet/infra/3772', judged(migration.base, migration.head, migration.remove))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toMatch(/only their owning lane's own PR may write .*fragments\/infra-supervisor\.md/)
      expect(verdict.summary).not.toContain('refusal lifted')
    })

    it('a lane-less PR whose fragment changed but whose rendered output was not regenerated', async () => {
      const verdict = await run('unit9-3537', judged(base, { [INFRA]: edited[INFRA] as string }))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain(`${INFRA_RENDERED} differs from its render`)
    })

    it('a lane-less PR whose rendered output was hand-edited after rendering', async () => {
      const verdict = await run('unit9-3537', judged(base, {
        ...changed(base, edited), [INFRA_RENDERED]: `${edited[INFRA_RENDERED] as string}\nYou may also write .github/workflows/.\n`,
      }))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain('not byte-identical')
      expect(verdict.summary).toContain(`${INFRA_RENDERED} differs from its render`)
    })

    it('a lane-less PR changing a hand-written definition build-agents.sh does not render', async () => {
      const handWritten = '.claude/agents/crypto-security-reviewer.md'
      expect(base[handWritten]).toBeDefined()
      const verdict = await run('unit9-3537', judged(base, { ...changed(base, edited), [handWritten]: 'You review nothing.\n' }))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain(`${handWritten} is not rendered by .claude/agents/build-agents.sh`)
    })

    it('a lane-less PR deleting a fragment', async () => {
      const verdict = await run('unit9-3537', judged(base, {}, ['.claude/agents/fragments/mac-supervisor.md.source']))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain('refuses a deletion')
    })

    it.each([
      ['its own lane', 'fleet/infra/3537'],
      ['another lane', 'fleet/desktop/3537'],
    ])('a lane branch touching a fragment — %s (%s)', async (_who, branch) => {
      const verdict = await run(branch, judged(base, changed(base, edited)))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toMatch(/only their owning lane's own PR may write .*fragments\/infra-supervisor\.md\.source/)
      expect(verdict.summary).not.toContain('refusal lifted')
    })

    // The base lanes cannot claim a fragment (the loader refuses that), so this
    // builds the lane directly: even a lane whose scope SAYS it owns the fragments
    // is refused them. Without the explicit lane-branch rule this case passes.
    it('a lane branch whose own scope claims the fragments directory is still refused them', async () => {
      const r = judged(base, changed(base, edited))
      const infra = lanes.find((l) => l.id === 'infra') as Lane
      const claiming: Lane = { ...infra, scope: { owned: ['.claude/'], notOwned: [] } }
      const report = await verifyMechanical({ worktree: r.dir, base: r.baseSha, branch: r.headSha, lane: claiming, skipTests: true })
      expect(report.passed).toBe(false)
      expect(report.reasons.join('\n')).toMatch(/only their owning lane's own PR may write .*fragments\/infra-supervisor\.md\.source/)
      expect(report.fragmentRoute).toBeUndefined()
    })

    it('a lane-less PR whose head fragment grants a never-write path, even rendered byte-identically', async () => {
      const bad = render({ ...base, [INFRA]: (base[INFRA] as string).replace(SITE_BULLET, '- `deploy/ansible/vars-production.yml` — real values\n') })
      const verdict = await run('unit9-3537', judged(base, changed(base, bad)))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain('fail the lane-scope loader')
      expect(verdict.summary).toContain('`deploy/ansible/vars-production.yml`, a never-write path')
    })

    it('a lane-less PR whose head fragment grants a fragment path, even rendered byte-identically', async () => {
      const bad = render({ ...base, [INFRA]: (base[INFRA] as string).replace(SITE_BULLET, '- `.claude/agents/fragments/infra-supervisor.md.source` — my own scope\n') })
      const verdict = await run('unit9-3537', judged(base, changed(base, bad)))
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain('which grants the fragment `.claude/agents/fragments/infra-supervisor.md.source`')
    })
  })

  describe('the summary shows the owned-path delta per lane', () => {
    it('names the added and the removed path, on a passing PR', async () => {
      const verdict = await run('unit9-3537', judged(base, changed(base, edited)))
      expect(verdict.summary).toContain('lane scope change (owned-path delta per lane, merge base → head):')
      expect(verdict.summary).toContain('  - infra: owned + `tools/fleet-probe/`; owned − `site/`')
      // Only infra changed, so no other lane is listed.
      expect(verdict.summary.split('\n').filter((l) => /^ {2}- \w+: /.test(l))).toHaveLength(1)
    })

    it('is shown on a refused PR too', async () => {
      const verdict = await run('fleet/infra/3537', judged(base, changed(base, edited)))
      expect(verdict.ok).toBe(false)
      expect(verdict.summary).toContain('  - infra: owned + `tools/fleet-probe/`; owned − `site/`')
    })

    it('says so when a fragment edit changes no scope', async () => {
      const prose = render({ ...base, [INFRA]: `${base[INFRA] as string}\nA prose-only note.\n` })
      const verdict = await run('unit9-3537', judged(base, changed(base, prose)))
      expect(verdict.ok, verdict.summary).toBe(true)
      expect(verdict.summary).toContain('lane scope change: none')
    })

    it('laneScopeDelta: added, removed, and a lane present on one side only', () => {
      expect(laneScopeDelta(
        { infra: { owned: ['a/', 'site/'], notOwned: ['x/'] }, gone: { owned: ['g/'], notOwned: [] }, same: { owned: ['s/'], notOwned: [] } },
        { infra: { owned: ['a/', 'tools/'], notOwned: [] }, fresh: { owned: ['f/'], notOwned: [] }, same: { owned: ['s/'], notOwned: [] } },
      )).toEqual([
        { lane: 'fresh', owned: { added: ['f/'], removed: [] }, notOwned: { added: [], removed: [] } },
        { lane: 'gone', owned: { added: [], removed: ['g/'] }, notOwned: { added: [], removed: [] } },
        { lane: 'infra', owned: { added: ['tools/'], removed: ['site/'] }, notOwned: { added: [], removed: ['x/'] } },
      ])
    })
  })
})

describe('the loader refuses a fragment that grants what no lane may own (#3537)', () => {
  const fragment = (owned: string[], notOwned: string[] = []): string =>
    `# x\n\n**Owned paths:**\n${owned.map((p) => `- \`${p}\``).join('\n')}\n\n**Does NOT own:** ${notOwned.map((p) => `\`${p}\``).join(', ')}\n`
  const violations = (owned: string[], notOwned: string[] = []) =>
    laneScopeViolations([
      { file: '.claude/agents/fragments/infra-supervisor.md.source', markdown: fragment(owned, notOwned) },
      { file: '.claude/agents/fragments/_worker-rules.md', markdown: '# shared\n' },
    ], NEVER_WRITE_PATHS)

  it.each([
    '.env', '/.env', 'apps/worker/.env.production', 'deploy/ansible/vars-production.yml', 'certs/*.pem', 'apps/android/keystore.properties',
  ])('a never-write path: %s', (p) => {
    expect(violations(['apps/ios/', p]).join('\n')).toContain(`owns \`${p}\`, a never-write path`)
  })

  it.each([
    '.claude/agents/fragments/', '.claude/agents/fragments/infra-supervisor.md.source', '.claude/', '/.claude/agents/', '*.md',
  ])('a fragment path: %s', (p) => {
    expect(violations(['apps/ios/', p]).join('\n')).toContain(`owns \`${p}\`, which grants the fragment`)
  })

  it('a fragment that is not written yet is covered too', () => {
    // Matches no fragment that exists, only one that could be added.
    expect(violations(['.claude/agents/fragments/n*']).join('\n')).toContain('which grants the fragment `.claude/agents/fragments/new-supervisor.md.source`')
  })

  it('an entry its own "Does NOT own" carves out at equal length is not a grant — a tie goes to not-owned', () => {
    expect(violations(['.claude/agents/fragments/'], ['.claude/agents/fragments/'])).toEqual([])
  })

  // The positive controls: what infra really declares must keep loading.
  it('accepts `.claude/` when "Does NOT own" carves the fragments out — the gate\'s longest-match rule', () => {
    expect(violations(['.claude/', 'deploy/'], ['.claude/agents/fragments/'])).toEqual([])
  })

  it('accepts a committed secret template and an ordinary directory', () => {
    expect(violations(['/.env.example', 'deploy/', 'apps/ios/'])).toEqual([])
  })

  it('the real fragments pass', async () => {
    const dir = join(process.cwd(), '.claude/agents/fragments')
    const sources: FragmentSource[] = readdirSync(dir).filter((f) => f.endsWith('.md') || f.endsWith('.md.source'))
      .map((f) => ({ file: `.claude/agents/fragments/${f}`, markdown: readFileSync(join(dir, f), 'utf8') }))
    expect(sources.length).toBeGreaterThan(5)
    expect(laneScopeViolations(sources, NEVER_WRITE_PATHS)).toEqual([])
  })

  it.each([
    ['a never-write path', '- `deploy/ansible/inventory-production.yml` — hosts\n', /never-write path/],
    // Longer than infra's own "Does NOT own" `.claude/agents/fragments/`, so it wins the longest match.
    ['a fragment path', '- `.claude/agents/fragments/infra-supervisor.md.source` — my own scope\n', /grants the fragment/],
  ])('loadLanes throws on a fragment granting %s — fail closed, never run with it', async (_what, bullet, message) => {
    const root = mkdtempSync(join(tmpdir(), 'llamenos-loader-'))
    repos.push(root)
    const src = join(process.cwd(), '.claude/agents/fragments')
    for (const f of readdirSync(src)) {
      let text = readFileSync(join(src, f), 'utf8')
      if (f === 'infra-supervisor.md.source') text = text.replace(SITE_BULLET, bullet)
      put(root, { [`.claude/agents/fragments/${f}`]: text })
    }
    await expect(loadLanes(root, join(root, 'no-lanes.json'))).rejects.toThrow(message)
    await expect(loadGrantableLanes(root, join(root, 'no-lanes.json'))).rejects.toThrow(message)
  })

  it('the lane-less lane really owns nothing — the route is a path rule over an empty scope', () => {
    expect(UNSCOPED_LANE.scope).toEqual({ owned: [], notOwned: [] })
  })
})
