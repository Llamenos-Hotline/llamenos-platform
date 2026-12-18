// @suite: repo
/**
 * Runner for `bun run test:repo` — the repo-level bun test tier (#2730).
 *
 * It used to be one `bun test <path> <path> ...` line in package.json, so every
 * PR that added a repo test appended to that same line and conflicted with every
 * other such PR — a semantically empty conflict, resolved by hand, costing a
 * merge-queue group build each time.
 *
 * Nothing is enumerated in a shared file any more. A test joins the tier by
 * carrying this marker as a line comment in its first {@link HEAD_LINES} lines:
 *
 *     // @suite: repo
 *
 * so adding a test touches only the new file. DIRECTORY_ROOTS holds the few
 * directories whose every test belongs to the tier; a new test inside one needs
 * no marker. That list changes when a directory is added, not when a test is.
 *
 *   bun scripts/test-repo.ts [bun test flags...]
 *
 * The file list is printed before bun runs, and an empty list exits non-zero:
 * `bun test` exits 0 when its path arguments match nothing, which would turn a
 * discovery bug into a green job that measured nothing.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** Directories whose every `*.test.ts` is part of the tier (trailing slash: bun filters by path substring). */
export const DIRECTORY_ROOTS: readonly string[] = [
  'packages/shared/__tests__/',
  'packages/test-specs/tools/',
  'tests/eslint/',
]

export const MARKER = /^\s*\/\/\s*@suite:\s*repo\s*$/
export const HEAD_LINES = 30

/** Trees never worth walking: dependencies, VCS state and platform build output. */
const SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', 'target', 'dist', 'build', '.gradle', 'Pods', 'DerivedData',
  '.codegraph', '.claude', 'generated', 'test-results', 'playwright-report',
])

export function hasMarker(source: string): boolean {
  return source.split('\n', HEAD_LINES).some((line) => MARKER.test(line))
}

/** Every `*.test.ts` under `root` (POSIX-style relative paths, sorted) carrying the marker. */
export function discoverMarked(root: string): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name))
      } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        const path = join(dir, entry.name)
        if (hasMarker(readFileSync(path, 'utf8'))) found.push(relative(root, path).split(sep).join('/'))
      }
    }
  }
  walk(root)
  return found.sort()
}

/**
 * The CI-tooling slice of the tier: the self-tests of the CI helper scripts, which read only the
 * workflows, scripts and manifests `CI_TOOLING_RE` in `.github/scripts/detect-changed-platforms.sh`
 * names. ci.yml runs it only when one of those changed (#3800); a path under here is the whole rule.
 */
export const CI_TOOLING_ROOTS: readonly string[] = ['scripts/ci/']

/** `all` is the local default; CI asks for `rest` only when the detector says no CI-tooling input changed. */
export type Tier = 'all' | 'ci-tooling' | 'rest'
export const TIERS: readonly Tier[] = ['all', 'ci-tooling', 'rest']

const isCiTooling = (path: string): boolean => CI_TOOLING_ROOTS.some((dir) => path.startsWith(dir))

/** The bun test path arguments for the tier: directory roots, then marked files not already under one. */
export function repoTestPaths(root: string, tier: Tier = 'all'): string[] {
  const marked = discoverMarked(root).filter((file) => !DIRECTORY_ROOTS.some((dir) => file.startsWith(dir)))
  const all = [...DIRECTORY_ROOTS, ...marked]
  if (tier === 'ci-tooling') return all.filter(isCiTooling)
  if (tier === 'rest') return all.filter((path) => !isCiTooling(path))
  return all
}

/** `--tier=<name>`, removed from the argument list so the rest is passed to bun unchanged. */
export function parseTier(args: readonly string[]): { tier: Tier; rest: string[] } {
  let tier: Tier = 'all'
  const rest: string[] = []
  for (const arg of args) {
    if (!arg.startsWith('--tier=')) {
      rest.push(arg)
      continue
    }
    const value = arg.slice('--tier='.length)
    if (!(TIERS as readonly string[]).includes(value)) {
      throw new Error(`test:repo: unknown --tier=${value} (expected ${TIERS.join(', ')})`)
    }
    tier = value as Tier
  }
  return { tier, rest }
}

if (import.meta.main) {
  const root = join(import.meta.dir, '..')
  const { tier, rest } = parseTier(process.argv.slice(2))
  const paths = repoTestPaths(root, tier)
  // A tier that selected no marked file would pass having measured nothing: `bun test` exits 0 when
  // its path arguments match nothing. `rest` and `all` always carry the directory roots, so count files.
  const files = paths.filter((p) => !DIRECTORY_ROOTS.includes(p))
  if (files.length === 0) {
    console.error(`test:repo: tier "${tier}" discovered no \`// @suite: repo\` test files — discovery is broken, refusing to run an empty tier.`)
    process.exit(1)
  }
  console.log(`test:repo (tier ${tier}): ${paths.length} path(s):\n${paths.map((p) => `  ${p}`).join('\n')}`)
  const proc = Bun.spawn(['bun', 'test', ...rest, ...paths], {
    cwd: root,
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  process.exit(await proc.exited)
}
