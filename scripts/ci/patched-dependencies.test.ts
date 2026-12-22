// @suite: repo
// `bun patch` keys a patch to one exact version. A lockfile refresh that resolves any
// other version installs it UNPATCHED and says nothing, so every patched package must
// be locked at exactly the patched version, in every tree that patches it (#3996).
//
// The domutils patch restores the `isTag` export that domutils 4 removed.
// cheerio-select and css-select 5 still call `DomUtils.isTag`, and neither has a
// release that does not; without the patch every cheerio selector below throws.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const TREES = ['.', 'scripts/release/sbom']

interface Manifest {
  readonly patchedDependencies?: Record<string, string>
}
interface Lockfile {
  readonly patchedDependencies?: Record<string, string>
  readonly packages: Record<string, readonly [string, ...unknown[]]>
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
