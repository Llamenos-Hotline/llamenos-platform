// @suite: repo
/**
 * Tests for the docs-sweep inventory. Every rule runs on synthetic text, a fake
 * Git port and temp-dir fixtures; the one test of the real git adapter builds
 * its own throwaway repository inside the test, never at module scope.
 */
import { afterEach, describe, expect, test, afterAll } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIG, type SweepConfig } from './config'
import {
  areaSlices,
  buildInventory,
  buildRouteIndex,
  buildSiteIndex,
  buildTreeIndex,
  checkLinks,
  checkRefs,
  classifyDocs,
  driftReport,
  EMPTY_TREE,
  type CheckContext,
  type Git,
  loadState,
  localeReport,
  nextDeepDive,
  recordSweep,
  resolveSiteUrl,
  routeExists,
  sliceHasWork,
  spawnGit,
  type SweepState,
} from './inventory'
import { anchorsOf, extractLinks, extractRefs, normalizeRoute, slugify } from './markdown'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const TOP = new Set(['docs', 'scripts', 'deploy', '.github', 'apps', 'site'])

const CFG: SweepConfig = {
  areas: [
    { id: 'deploy', title: 'Deploy', researcherModel: 'sonnet', include: ['docs/deploy/**', 'site/src/content/docs/en/deploy/**'] },
    { id: 'site', title: 'Site', researcherModel: 'sonnet', include: ['site/src/content/docs/en/**', 'site/src/content/guides/en/**'] },
    { id: 'security', title: 'Security', researcherModel: 'opus', include: ['docs/security/**', 'README.md'] },
  ],
  exclude: ['docs/epics/**', 'docs/security/*_AUDIT_*'],
  extraDocs: [],
  drift: [
    { id: 'routes', code: ['apps/worker/routes/**'], docs: ['docs/api/**'] },
    { id: 'deploy', code: ['deploy/**'], docs: ['docs/deploy/**'] },
  ],
  site: {
    contentRoot: 'site/src/content',
    pagesRoot: 'site/src/pages',
    publicRoot: 'site/public',
    defaultLocale: 'en',
    translatedCollections: ['docs', 'guides'],
    collections: [
      { urlPrefix: '/docs/guides/', collection: 'guides', localized: true },
      { urlPrefix: '/docs/', collection: 'docs', localized: true },
    ],
  },
  routeSources: ['apps/worker/**/*.ts'],
  apiPrefix: '/api',
  repoUrlPattern: /^https:\/\/github\.com\/[^/]+\/llamenos-platform\/(?:blob|tree)\/main\/([^?#]+)(#.*)?$/,
  ambientEnv: ['HOME'],
  defaultSinceDays: 30,
}

const temps: string[] = []
afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true })
})

/** A temp directory holding `files`; returns its path. */
function fixture(files: Record<string, string>): string {
  const root = tmpDir('docs-sweep-')
  temps.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

function treeOf(root: string, list: string[]) {
  return buildTreeIndex(root, list, CFG)
}

function context(files: Record<string, string>): CheckContext {
  const root = fixture(files)
  const list = Object.keys(files)
  return {
    root,
    tree: buildTreeIndex(root, list, CFG),
    site: buildSiteIndex(list, CFG),
    config: CFG,
    readDoc: (p) => files[p] ?? '',
  }
}

describe('extractRefs', () => {
  const refs = (text: string) => extractRefs(text, TOP).map((r) => `${r.kind}:${r.ref}@${r.line}`)

  test('paths come from inline code and fenced blocks, rooted at a top-level entry', () => {
    const text = 'Run `scripts/setup.sh` then edit `config/x.yml`.\n```bash\nbash deploy/run.sh --env=docs/a.md\n```\n'
    expect(refs(text)).toEqual(['path:scripts/setup.sh@1', 'path:deploy/run.sh@3', 'path:docs/a.md@3'])
  })

  test('prose, placeholders, line suffixes and assignment values are not paths', () => {
    expect(refs('See scripts/setup.sh in prose.\n`docs/<area>/x.md` `scripts/x.ts:12` `TURN_IP=docs/private`')).toEqual([
      'path:scripts/x.ts@2',
      'env:TURN_IP@2',
    ])
  })

  test('a token ending in a dot names a family of files and becomes a glob', () => {
    expect(refs('Paths: `.github/labels.`')).toEqual(['path:.github/labels.*@1'])
  })

  test('bun run scripts, families, and file runs', () => {
    const text = '```\nbun run build:site\nbun run ios:*\nbun run scripts/x.ts\n```\n`bun run test:`'
    expect(refs(text)).toEqual(['command:build:site@2', 'command:ios:*@3', 'path:scripts/x.ts@4', 'command:test:*@6'])
  })

  test('env vars: inline spans, expansions and assignments in code; computed shell locals are skipped', () => {
    const text = 'Set `HUB_DOMAIN`.\n```bash\nexport API_TOKEN=abc\necho $DB_URL ${OTHER_ONE}\nNEW_KEY=$(openssl rand -hex 32)\necho $NEW_KEY\n```\n'
    expect(refs(text)).toEqual(['env:HUB_DOMAIN@1', 'env:API_TOKEN@3', 'env:DB_URL@4', 'env:OTHER_ONE@4'])
  })

  test('config keys: snake_case inline spans and YAML keys in yaml fences', () => {
    const text = 'Set `llamenos_domain`.\n```yaml\nhub_timezone: UTC\nplain: 1\n```\n```\nnot_yaml: 1\n```\n'
    expect(refs(text)).toEqual(['config:llamenos_domain@1', 'config:hub_timezone@3'])
  })

  test('API routes anywhere, but not inside link targets', () => {
    expect(refs('Call `GET /api/hubs/:hubId/notes`.\n[x](/api/ignored)')).toEqual(['route:/api/hubs/:hubId/notes@1'])
  })

  test('front matter is not scanned and keeps line numbers', () => {
    expect(refs('---\ntitle: `scripts/a.sh`\n---\n`scripts/b.sh`')).toEqual(['path:scripts/b.sh@4'])
  })
})

describe('links and anchors', () => {
  test('extractLinks reads inline, reference and HTML links, never code', () => {
    const text = '[a](x.md#top) ![i](img.png "t")\n[ref]: ../y.md\n<a href="z.md">z</a>\n`[no](code.md)`\n```\n[no](fence.md)\n```\n'
    expect(extractLinks(text).map((l) => `${l.target}@${l.line}`)).toEqual(['x.md#top@1', 'img.png@1', '../y.md@2', 'z.md@3'])
  })

  test('hostile heading markup yields inert slugs', () => {
    for (const payload of ['<scr<script>ipt>alert(1)', '<<script', '<a <b <c>', '<img src=x onerror=alert(1)>hi', '<script']) {
      expect(slugify(payload)).toMatch(/^[\p{L}\p{M}\p{N}\p{Pc}-]*$/u)
    }
    expect(slugify('<scr<script>ipt>alert(1)')).toBe('iptalert1')
    expect(slugify('<img src=x onerror=alert(1)>hi')).toBe('hi')
    expect(slugify('x <script')).toBe('x')
  })

  test('slugs follow GitHub: punctuation dropped, repeats numbered, explicit ids kept', () => {
    expect(slugify('5. Serving desktop updates (from this box)')).toBe('5-serving-desktop-updates-from-this-box')
    expect(slugify('`code` and [link](x.md)')).toBe('code-and-link')
    expect(slugify('<code>foo</code> bar')).toBe('foo-bar')
    expect([...anchorsOf('# Setup\n## Setup\n### Custom {#mine}\n<a id="raw"></a>')]).toEqual(['setup', 'setup-1', 'mine', 'raw'])
  })

  test('normalizeRoute collapses every parameter spelling', () => {
    expect(normalizeRoute('/api/hubs/{hubId}/notes/<id>/')).toBe('/api/hubs/:/notes/:')
    expect(normalizeRoute('/api/calls/:callId?x=1')).toBe('/api/calls/:')
  })
})

describe('classifyDocs', () => {
  test('every supervisor fragment source remains in the agent-instructions sweep', () => {
    const files = spawnGit(join(import.meta.dir, '..', '..')).lsFiles()
    const sources = files.filter((path) => /^\.claude\/agents\/fragments\/[^/]+-supervisor\.md\.source$/.test(path))
    expect(sources.length).toBeGreaterThan(0)
    expect(classifyDocs(sources, CONFIG).areas['store-components-agents']).toEqual(sources)
  })

  test('first matching area wins, history is excluded, translations skipped, the rest unmapped', () => {
    const files = [
      'site/src/content/docs/en/deploy/docker.md',
      'site/src/content/docs/en/index.md',
      'site/src/content/docs/es/index.md',
      'docs/security/THREAT_MODEL.md',
      'docs/security/IOS_CLIENT_AUDIT_2026.md',
      'docs/epics/epic-1.md',
      'docs/NEW_THING.md',
      'apps/worker/app.ts',
    ]
    expect(classifyDocs(files, CFG)).toEqual({
      areas: {
        deploy: ['site/src/content/docs/en/deploy/docker.md'],
        site: ['site/src/content/docs/en/index.md'],
        security: ['docs/security/THREAT_MODEL.md'],
      },
      unmapped: ['docs/NEW_THING.md'],
    })
  })
})

describe('routes', () => {
  const index = buildRouteIndex(
    new Map([
      ['app.ts', "app.route('/api', api)\napi.route('/', authed)\nauthed.route('/hubs/:hubId', hubScoped)\nhubScoped.route('/notes', notes)\napi.route('/health', health)"],
      ['notes.ts', "notes.get('/', h)\nnotes.patch('/:id', h)\nc.get('services')"],
      ['health.ts', "health.get('/', h)\ncreateRoute({ method: 'get', path: '/ready' })"],
    ]),
  )

  test('a route spelled by a chain of mounts and a handler exists', () => {
    expect(routeExists('/api/hubs/:hubId/notes', '/api', index)).toBe(true)
    expect(routeExists('/api/hubs/{hubId}/notes/abc', '/api', index)).toBe(true)
    expect(routeExists('/api/health/ready', '/api', index)).toBe(true)
    expect(routeExists('/api/hubs/:hubId/...', '/api', index)).toBe(true)
  })

  test('a prefix or handler that is gone does not', () => {
    expect(routeExists('/api/notes', '/api', index)).toBe(false)
    expect(routeExists('/api/hubs/:hubId/notes/:id/replies', '/api', index)).toBe(false)
  })
})

describe('checkRefs', () => {
  test('reports only references the tree lacks', () => {
    const doc = [
      '`scripts/setup.sh` `scripts/gone.sh` `docs/deploy/local.md`',
      '`bun run build` `bun run vanished` `bun run ios:*`',
      '`HUB_DOMAIN` `GONE_VAR` `HOME` `llamenos_domain` `gone_key`',
      'GET /api/health and GET /api/removed',
    ].join('\n')
    const ctx = context({
      'docs/deploy/guide.md': doc,
      'docs/deploy/local.md': '',
      'scripts/setup.sh': 'echo $HUB_DOMAIN',
      'package.json': JSON.stringify({ scripts: { build: 'x', 'ios:build': 'y' } }),
      'deploy/vars.yml': 'llamenos_domain: x',
      'apps/worker/app.ts': "api.route('/health', h)\nh.get('/', f)",
    })
    expect(checkRefs('docs/deploy/guide.md', doc, ctx).map((r) => `${r.kind}:${r.ref}@${r.line}`)).toEqual([
      'path:scripts/gone.sh@1',
      'command:vanished@2',
      'env:GONE_VAR@3',
      'config:gone_key@3',
      'route:/api/removed@4',
    ])
  })

  test('a path relative to the doc directory counts, and Markdown is never the code corpus', () => {
    const doc = '`deploy/roles/a.yml` `GHOST_VAR`'
    const ctx = context({ 'site/README.md': doc + '\nGHOST_VAR', 'site/deploy/roles/a.yml': '' })
    expect(checkRefs('site/README.md', doc, ctx).map((r) => r.ref)).toEqual(['GHOST_VAR'])
  })
})

describe('checkLinks', () => {
  test('repo links: missing files and anchors; external links ignored; own-repo URLs checked', () => {
    const doc = [
      '[ok](../security/T.md#trust) [bad](../security/T.md#nope) [gone](missing.md)',
      '[self](#intro) [x](https://example.org/a) [gh](https://github.com/org/llamenos-platform/blob/main/docs/gone.md)',
      '# Intro',
    ].join('\n')
    const ctx = context({ 'docs/deploy/a.md': doc, 'docs/security/T.md': '## Trust\n' })
    expect(checkLinks('docs/deploy/a.md', doc, ctx).map((l) => `${l.reason}:${l.target}`)).toEqual([
      'missing-anchor:../security/T.md#nope',
      'missing-file:missing.md',
      'missing-file:https://github.com/org/llamenos-platform/blob/main/docs/gone.md',
    ])
  })

  test('site content links resolve as site URLs, with locale prefixes and static pages', () => {
    const files = {
      'site/src/content/docs/en/index.md': '',
      'site/src/content/docs/es/index.md': '',
      'site/src/content/docs/en/deploy/docker.md': '## Scaling\n',
      'site/src/content/guides/en/voicemail.md': '',
      'site/src/pages/download.astro': '',
      'site/src/pages/[lang]/download.astro': '',
      'site/src/pages/docs/deploy/[...slug].astro': '',
      'site/public/screens/a.png': '',
    }
    const ctx = context(files)
    expect(resolveSiteUrl('/download', ctx.tree, ctx.site, CFG)).toBe(true)
    expect(resolveSiteUrl('/es/download', ctx.tree, ctx.site, CFG)).toBe(true)
    expect(resolveSiteUrl('/en/download', ctx.tree, ctx.site, CFG)).toBeNull()
    expect(resolveSiteUrl('/screens/a.png', ctx.tree, ctx.site, CFG)).toBe(true)
    expect(resolveSiteUrl('/docs/guides/voicemail', ctx.tree, ctx.site, CFG)).toBe('site/src/content/guides/en/voicemail.md')
    expect(resolveSiteUrl('/es/docs/deploy/docker/', ctx.tree, ctx.site, CFG)).toBe('site/src/content/docs/en/deploy/docker.md')
    const doc = '[a](/docs/deploy/docker#scaling) [b](/docs/en/deploy/docker) [c](/docs/deploy/docker#nope) [d](/guides/en/voicemail)'
    expect(checkLinks('site/src/content/docs/en/index.md', doc, ctx).map((l) => `${l.reason}:${l.target}`)).toEqual([
      'missing-site-route:/docs/en/deploy/docker',
      'missing-anchor:/docs/deploy/docker#nope',
      'missing-site-route:/guides/en/voicemail',
    ])
  })
})

describe('localeReport', () => {
  test('missing, untranslated-everywhere, and stale-by-last-change pages', () => {
    const files = [
      'site/src/content/docs/en/a.md',
      'site/src/content/docs/en/b.md',
      'site/src/content/docs/en/c.md',
      'site/src/content/docs/es/a.md',
      'site/src/content/docs/fr/a.md',
      'site/src/content/docs/fr/b.md',
    ]
    const day = 86400
    const times = new Map([
      ['site/src/content/docs/en/a.md', 10 * day],
      ['site/src/content/docs/es/a.md', 7 * day],
      ['site/src/content/docs/fr/a.md', 11 * day],
      ['site/src/content/docs/en/b.md', day],
      ['site/src/content/docs/fr/b.md', day],
    ])
    const [docs, guides] = localeReport(files, times, CFG)
    expect(docs).toEqual({
      collection: 'docs',
      englishPages: 3,
      locales: ['es', 'fr'],
      untranslated: ['site/src/content/docs/en/c.md'],
      missing: { 'site/src/content/docs/en/b.md': ['es'] },
      stale: { 'site/src/content/docs/en/a.md': [{ locale: 'es', behindDays: 3 }] },
    })
    expect(guides.englishPages).toBe(0)
  })
})

describe('driftReport', () => {
  test('code changed with no mapped doc change is a candidate; a doc change clears it', () => {
    const subjects = (paths: readonly string[]) => [`abc123 touched ${paths.length}`]
    expect(driftReport(['apps/worker/routes/notes.ts', 'apps/worker/routes/README.md', 'deploy/a.yml', 'docs/deploy/x.md'], CFG, subjects)).toEqual([
      { id: 'routes', docs: ['docs/api/**'], changedCode: ['apps/worker/routes/notes.ts'], changedCodeCount: 1, commits: ['abc123 touched 1'] },
    ])
  })
})

describe('state and rotation', () => {
  test('a missing state file is an empty state; rotation starts at the first area and wraps', () => {
    const empty = loadState(join(fixture({}), 'none.json'))
    expect(empty).toEqual({ version: 1, lastSweep: null, history: [] })
    expect(nextDeepDive(empty, CFG)).toBe('deploy')
    const one = recordSweep(empty, { commit: 'c1', at: 't1', deepDive: 'security' })
    expect(nextDeepDive(one, CFG)).toBe('deploy')
    expect(nextDeepDive(recordSweep(one, { commit: 'c2', at: 't2', deepDive: 'deploy' }), CFG)).toBe('site')
  })

  test('history is capped and an unknown version is refused', () => {
    let s: SweepState = { version: 1, lastSweep: null, history: [] }
    for (let i = 0; i < 5; i++) s = recordSweep(s, { commit: `c${i}`, at: 't', deepDive: 'site' }, 3)
    expect(s.history.map((h) => h.commit)).toEqual(['c2', 'c3', 'c4'])
    const bad = fixture({ 'state.json': '{"version":2}' })
    expect(() => loadState(join(bad, 'state.json'))).toThrow('unknown state version')
  })
})

describe('buildInventory', () => {
  const files: Record<string, string> = {
    'docs/deploy/guide.md': '`scripts/gone.sh` `scripts/generated/out.ts`\n[x](missing.md)',
    'docs/api/routes.md': 'nothing',
    'apps/worker/routes/notes.ts': "x.get('/', f)",
    'scripts/keep.sh': '',
  }

  function fakeGit(over: Partial<Git> = {}): Git & { revBeforeCalls: string[] } {
    const revBeforeCalls: string[] = []
    return {
      revBeforeCalls,
      lsFiles: () => Object.keys(files),
      head: () => 'HEAD1',
      revBefore: (iso) => {
        revBeforeCalls.push(iso)
        return 'OLD1'
      },
      isAncestor: (c) => c === 'STATE1',
      diffNames: () => ['apps/worker/routes/notes.ts'],
      commitCount: () => 4,
      subjects: () => ['abc fix notes'],
      lastChangeTimes: () => new Map(),
      ignored: (paths) => new Set(paths.filter((p) => p.includes('generated'))),
      ...over,
    }
  }

  test('first run diffs from the window; ignored (generated) paths are not stale', () => {
    const root = fixture(files)
    const git = fakeGit()
    const inv = buildInventory({ root, git, state: { version: 1, lastSweep: null, history: [] }, config: CFG, now: new Date('2026-12-01T00:00:00Z') })
    expect(git.revBeforeCalls).toEqual(['2026-11-01T00:00:00.000Z'])
    expect(inv.base).toEqual({ commit: 'OLD1', source: 'window', sinceDays: 30, commits: 4 })
    expect(inv.deepDive).toBe('deploy')
    expect(inv.areas.deploy.staleRefs.map((r) => r.ref)).toEqual(['scripts/gone.sh'])
    expect(inv.areas.deploy.brokenLinks.map((l) => l.target)).toEqual(['missing.md'])
    expect(inv.drift.map((d) => d.id)).toEqual(['routes'])
    expect(inv.unmapped).toEqual(['docs/api/routes.md'])
    expect(inv.summary.brokenLinks).toBe(1)
  })

  test('slices: the deep dive carries every doc, other areas only their candidates and changed docs', () => {
    const inv = buildInventory({ root: fixture(files), git: fakeGit(), state: { version: 1, lastSweep: null, history: [] }, config: CFG })
    const slices = areaSlices(inv)
    const deploy = slices.find((s) => s.area === 'deploy')
    const security = slices.find((s) => s.area === 'security')
    expect(deploy?.deepDive).toBe(true)
    expect(deploy?.docs).toEqual(['docs/deploy/guide.md'])
    expect(deploy && sliceHasWork(deploy)).toBe(true)
    expect(security && sliceHasWork(security)).toBe(false)
    expect(slices.find((s) => s.area === 'site')?.locales).toEqual(inv.locales)
  })

  test('a recorded sweep that is an ancestor is the base, and rotation moves on', () => {
    const inv = buildInventory({
      root: fixture(files),
      git: fakeGit(),
      state: { version: 1, lastSweep: { commit: 'STATE1', at: 't', deepDive: 'deploy' }, history: [] },
      config: CFG,
    })
    expect(inv.base.source).toBe('state')
    expect(inv.base.commit).toBe('STATE1')
    expect(inv.deepDive).toBe('site')
  })

  test('a recorded sweep no longer on HEAD falls back to the window; no history at all uses the empty tree', () => {
    const inv = buildInventory({
      root: fixture(files),
      git: fakeGit({ revBefore: () => null }),
      state: { version: 1, lastSweep: { commit: 'REBASED', at: 't', deepDive: 'deploy' }, history: [] },
      config: CFG,
    })
    expect(inv.base.source).toBe('window')
    expect(inv.base.commit).toBe(EMPTY_TREE)
  })
})

describe('spawnGit', () => {
  test('reads last-change times, history windows, diffs and ignores from a real repository', () => {
    const root = fixture({ '.gitignore': 'gen/\n', 'site/a.md': 'one', 'site/b.md': 'one', 'code.ts': 'x' })
    const git = (args: string[], date?: string) => {
      const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      })
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    }
    git(['init', '-q', '-b', 'main'])
    git(['add', '.'])
    git(['commit', '-qm', 'first'], '2026-01-01T00:00:00Z')
    writeFileSync(join(root, 'site/a.md'), 'two')
    writeFileSync(join(root, 'code.ts'), 'y')
    git(['commit', '-qam', 'second'], '2026-02-01T00:00:00Z')

    const g = spawnGit(root)
    const first = g.revBefore('2026-01-15T00:00:00Z')
    expect(first).not.toBeNull()
    expect(g.diffNames(first as string, g.head()).sort()).toEqual(['code.ts', 'site/a.md'])
    expect(g.commitCount(first as string, g.head())).toBe(1)
    expect(g.commitCount(EMPTY_TREE, g.head())).toBe(2)
    expect(g.subjects(first as string, g.head(), ['code.ts'], 5).map((s) => s.split(' ')[1])).toEqual(['second'])
    expect(g.isAncestor(first as string, g.head())).toBe(true)
    const times = g.lastChangeTimes('site')
    expect(times.get('site/a.md')).toBe(Date.parse('2026-02-01T00:00:00Z') / 1000)
    expect(times.get('site/b.md')).toBe(Date.parse('2026-01-01T00:00:00Z') / 1000)
    expect([...g.ignored(['gen/x.ts', 'src/y.ts'])]).toEqual(['gen/x.ts'])
    expect(g.lsFiles().sort()).toEqual(['.gitignore', 'code.ts', 'site/a.md', 'site/b.md'])
  })
})

describe('buildTreeIndex file reads', () => {
  test('a tracked file missing or turned into a directory is skipped, not fatal', () => {
    const root = fixture({ 'a.ts': 'const present_id = 1', 'dir/keep.ts': 'x' })
    const tree = treeOf(root, ['a.ts', 'gone.ts', 'dir'])
    expect(tree.identifiers.has('present_id')).toBe(true)
    expect(tree.identifiers.has('gone')).toBe(false)
  })
})
