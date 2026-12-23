// @suite: repo
// `bun patch` keys a patch to one exact version. A lockfile refresh that resolves any
// other version installs it UNPATCHED and says nothing, so every patched package must
// be locked at exactly the patched version, in every tree that patches it (#3996).
//
// The domutils patch restores the `isTag` export that domutils 4 removed.
// cheerio-select and css-select 5 still call `DomUtils.isTag`, and neither has a
// release that does not; without the patch every cheerio selector below throws.
//
// domutils reaches no release artifact (#3998): it is locked only for root devDependencies
// (webdriverio) and the site's build tool (astro), the server image installs --production
// without the site, and the desktop bundle imports none of it. The SBOM lists it from
// bun.lock as a dev component, so the patch is not recorded there.
import { describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const TREES = ['.', 'scripts/release/sbom']

interface Manifest {
  readonly patchedDependencies?: Record<string, string>
}
interface PackageMeta {
  readonly dependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
}
interface Lockfile {
  readonly patchedDependencies?: Record<string, string>
  readonly packages: Record<string, readonly [string, string, PackageMeta?, ...unknown[]]>
}

const readText = (tree: string, file: string): string => readFileSync(join(ROOT, tree, file), 'utf8')

describe.each(TREES)('patched dependencies in %s', (tree) => {
  const manifest = JSON.parse(readText(tree, 'package.json')) as Manifest
  const lock = Bun.JSONC.parse(readText(tree, 'bun.lock')) as Lockfile
  const patches = Object.entries(manifest.patchedDependencies ?? {})

  test('the manifest and the lockfile list the same patches', () => {
    expect(patches.length).toBeGreaterThan(0)
    expect(lock.patchedDependencies).toEqual(manifest.patchedDependencies)
  })

  test.each(patches)('every locked copy is the version %s patches', (spec, patchFile) => {
    const name = spec.slice(0, spec.lastIndexOf('@'))
    const locked = Object.values(lock.packages)
      .map(([resolved]) => resolved)
      .filter((resolved) => resolved.slice(0, resolved.lastIndexOf('@')) === name)
    expect(new Set(locked)).toEqual(new Set([spec]))
    expect(readText(tree, patchFile)).toContain('diff --git')
  })

  // The override and the patch exist only because cheerio, cheerio-select, css-select
  // and htmlparser2 still ask for domutils 3 (#3997). When a lockfile refresh moves every
  // one of them to a release that accepts domutils 4, this fails: delete the `domutils`
  // override, the patch, `patchedDependencies` and this file's patched-isTag checks.
  test('a locked package still asks for domutils below 4, or the override and patch are obsolete (#3998)', () => {
    const [name, version] = ['domutils', '4.1.2']
    const ranges = Object.values(lock.packages).flatMap(([, , meta]) =>
      [meta?.dependencies?.[name], meta?.optionalDependencies?.[name]].filter((r): r is string => r !== undefined),
    )
    expect(ranges.length).toBeGreaterThan(0)
    expect(ranges.some((range) => !Bun.semver.satisfies(version, range))).toBe(true)
  })
})

test('both trees patch domutils identically', () => {
  const [root, sbom] = TREES.map((tree) => {
    const { patchedDependencies = {} } = JSON.parse(readText(tree, 'package.json')) as Manifest
    return readText(tree, patchedDependencies['domutils@4.1.2'] ?? '')
  })
  expect(sbom).toBe(root)
})

describe('cheerio selects through the patched domutils', () => {
  // The copy webdriverio resolves, not whatever happens to be hoisted.
  const webdriverio = dirname(Bun.resolveSync('webdriverio', ROOT))
  const cjs = createRequire(join(webdriverio, 'noop.js'))
  const builds: [string, () => Promise<typeof import('cheerio')>][] = [
    ['ESM', () => import(Bun.resolveSync('cheerio', webdriverio))],
    ['CommonJS', async () => cjs('cheerio')],
  ]

  test.each(builds)('%s build', async (_name, importCheerio) => {
    const { load } = await importCheerio()
    const $ = load('<div><ul><li class="a">1</li><li>2</li></ul><p>x</p></div>')
    expect($('li:first').text()).toBe('1')
    expect($('ul').find('li.a').text()).toBe('1')
    expect($('div:has(li)').length).toBe(1)
    expect($('li').not('.a').text()).toBe('2')
    expect($('ul').next().text()).toBe('x')
  })
})

describe('htmlparser2 parses with domhandler 5 and queries through the patched domutils 4 (domhandler 6)', () => {
  const webdriverio = dirname(Bun.resolveSync('webdriverio', ROOT))
  const cheerioDir = dirname(Bun.resolveSync('cheerio', webdriverio))
  const cjs = createRequire(join(cheerioDir, 'noop.js'))
  type Htmlparser2 = typeof import('htmlparser2')
  const builds: [string, () => Promise<Htmlparser2>][] = [
    ['ESM', () => import(Bun.resolveSync('htmlparser2', cheerioDir))],
    ['CommonJS', async () => cjs('htmlparser2')],
  ]
  const RSS =
    '<rss><channel><title>Feed</title><link>https://example.test/</link>' +
    '<item><title>One</title><link>https://example.test/1</link></item>' +
    '<item><title>Two</title><link>https://example.test/2</link></item></channel></rss>'

  test.each(builds)('%s build', async (_name, importHtmlparser2) => {
    const { DomUtils, parseDocument, parseFeed } = await importHtmlparser2()
    const doc = parseDocument('<div id="x"><p class="a">hi <b>there</b></p><!--c--><script>1</script></div>')
    const div = DomUtils.getElementById('x', doc.children)
    if (!div) throw new Error('getElementById found nothing')

    // The patched export itself, on nodes domhandler 5 built. The patch adds a runtime
    // export, not a declaration, hence the cast.
    const { isTag } = DomUtils as unknown as { isTag(node: unknown): boolean }
    const p = DomUtils.getElementsByTagName('p', doc)[0]
    expect(isTag(div)).toBe(true)
    expect(isTag(DomUtils.getElementsByTagName('script', doc)[0])).toBe(true)
    expect(isTag(doc)).toBe(false)
    expect(isTag(p.children[0])).toBe(false)

    expect(DomUtils.getElementsByTagName('b', doc).map(DomUtils.textContent)).toEqual(['there'])
    expect(DomUtils.findOne((el) => DomUtils.hasAttrib(el, 'class'), doc.children)?.name).toBe('p')
    expect(DomUtils.getOuterHTML(div)).toContain('<b>there</b>')
    expect(DomUtils.getInnerHTML(div)).toStartWith('<p class="a">')
    expect(DomUtils.getAttributeValue(p, 'class')).toBe('a')

    // Mutation across the version boundary: the node is domhandler 5's, the walker domutils 4's.
    const b = DomUtils.getElementsByTagName('b', doc)[0]
    DomUtils.removeElement(b)
    expect(DomUtils.getOuterHTML(div)).not.toContain('<b>')
    DomUtils.appendChild(div, b)
    expect(DomUtils.getOuterHTML(div)).toContain('<b>there</b>')

    const feed = parseFeed(RSS)
    expect(feed?.type).toBe('rss')
    expect(feed?.title).toBe('Feed')
    expect(feed?.items.map((item) => item.title)).toEqual(['One', 'Two'])
    expect(DomUtils.getFeed(parseDocument(RSS).children)?.items).toHaveLength(2)
  })
})

describe('the bun cache key follows the patches, not only bun.lock (#3998)', () => {
  const actionYaml = Bun.YAML.parse(readText('.', '.github/actions/bun-install/action.yml')) as {
    runs: { steps: { id?: string; run?: string }[] }
  }
  const keyStep = actionYaml.runs.steps.find((step) => step.id === 'key')?.run ?? ''
  const patchFiles = Object.values((JSON.parse(readText('.', 'package.json')) as Manifest).patchedDependencies ?? {})

  // Runs the action's own key step against a scratch tree and returns the key it writes.
  const keyFor = (tree: string): string => {
    const out = join(tree, 'github-output')
    writeFileSync(out, '')
    const run = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', keyStep], {
      cwd: tree,
      env: { ...process.env, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', GITHUB_OUTPUT: out },
    })
    expect(run.exitCode).toBe(0)
    return readFileSync(out, 'utf8').trim()
  }

  test('the patches live where the key step hashes them', () => {
    expect(patchFiles.length).toBeGreaterThan(0)
    for (const file of patchFiles) expect(file).toStartWith('scripts/ci/patches/')
  })

  test('editing a patch moves the key; touching nothing does not', () => {
    const tree = mkdtempSync(join(tmpdir(), 'cache-key-'))
    try {
      writeFileSync(join(tree, 'bun.lock'), readText('.', 'bun.lock'))
      mkdirSync(join(tree, 'scripts/ci/patches'), { recursive: true })
      cpSync(join(ROOT, 'scripts/ci/patches'), join(tree, 'scripts/ci/patches'), { recursive: true })

      const before = keyFor(tree)
      expect(keyFor(tree)).toBe(before)

      const patch = join(tree, patchFiles[0])
      writeFileSync(patch, `${readFileSync(patch, 'utf8')}// edited\n`)
      const patched = keyFor(tree)
      expect(patched).not.toBe(before)

      writeFileSync(join(tree, 'bun.lock'), `${readText('.', 'bun.lock')}\n`)
      expect(keyFor(tree)).not.toBe(patched)
    } finally {
      rmSync(tree, { recursive: true, force: true })
    }
  })

  test('a patch-only push to main re-warms the cache', () => {
    const warm = Bun.YAML.parse(readText('.', '.github/workflows/bun-cache-warm.yml')) as {
      on: { push: { paths: string[] } }
    }
    const globs = warm.on.push.paths.map((path) => new Bun.Glob(path))
    for (const file of patchFiles) expect(globs.some((glob) => glob.match(file))).toBe(true)
  })
})
