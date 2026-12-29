// @suite: repo
/**
 * Every file knope versions is already in the form knope writes back (#4198).
 *
 *   bun test scripts/release/knope-versioned-files.test.ts
 *
 * `knope prepare-release` does not edit a version line in place in every file. For
 * package.json and tauri.conf.json it parses the file and writes it back with
 * serde_json's `to_string_pretty` (two-space indent, key order kept, NO trailing
 * newline). Any byte that serialisation does not reproduce becomes part of the
 * release commit. #3968 wrote tauri.conf.json's `targets` array on one line and
 * #3997's `bun patch` gave package.json a trailing newline. In both cases
 * `.github/scripts/is-release-bump.sh` then refused the release commit ("changes
 * 2/10 lines, expected exactly one version line"), so release.yml would not tag it.
 * The first sign was a refused release.
 *
 * This suite catches that on the pull request instead. For every entry in knope.toml's
 * `versioned_files` it writes the bump the way knope 0.22.4 does (the model below,
 * taken from knope-versioning's `versioned_file/*.rs` at tag knope/v0.22.4) on a
 * scratch repository, and runs the real is-release-bump.sh on it. Where the pinned
 * knope is installed, the model is also checked byte for byte against knope's own
 * output on this repository's files. CI's repo-tests tier does not install knope, so
 * there that check skips and the model stands alone.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..', '..')
const GATE = '.github/scripts/is-release-bump.sh'
// Without GIT_*: run from a git hook, an inherited GIT_DIR would aim the fixture at this repository.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

type Entry = string | { path: string; regex: string }
interface KnopeToml { package: { versioned_files: Entry[]; changelog: string } }

const KNOPE_TOML_TEXT = readFileSync(join(ROOT, 'knope.toml'), 'utf8')
const KNOPE = Bun.TOML.parse(KNOPE_TOML_TEXT) as unknown as KnopeToml
const ENTRIES = KNOPE.package.versioned_files
const pathOf = (e: Entry): string => (typeof e === 'string' ? e : e.path)
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const current = (JSON.parse(read('package.json')) as { version: string }).version
const [major, minor] = current.split('.').map(Number)
/** A 0.x release with a breaking or feature entry: the bump the next release makes. */
const NEXT = `${major}.${(minor ?? 0) + 1}.0`

/** toml_edit's `*version = value(v)`: the key and its decor stay, the value and its suffix (a trailing comment) are replaced. */
function setTomlVersion(line: string, version: string): string {
  return line.replace(/^(\s*version\s*)=.*$/, `$1= "${version}"`)
}

/** Index of the `version` line in the table whose header is line `from`. */
function versionLineIn(lines: string[], from: number): number {
  for (let i = from + 1; i < lines.length && !/^\s*\[/.test(lines[i] ?? ''); i++) {
    if (/^\s*version\s*=/.test(lines[i] ?? '')) return i
  }
  throw new Error(`no version line in the table at line ${from + 1}`)
}

/** The first Cargo.toml listed names the package knope moves in Cargo.lock. */
function cargoPackageName(): string {
  const cargo = ENTRIES.map(pathOf).find((p) => p.endsWith('Cargo.toml'))
  if (!cargo) throw new Error('knope.toml versions a Cargo.lock but no Cargo.toml')
  return (Bun.TOML.parse(read(cargo)) as { package: { name: string } }).package.name
}

/**
 * What knope 0.22.4 writes for `entry` when it bumps `content` to `version`.
 * A file kind knope versions that is not modelled here fails the suite: teach it, do not skip it.
 */
function knopeWrite(entry: Entry, content: string, version: string): string {
  if (typeof entry !== 'string') {
    // regex_file.rs: replace_all, and inside each match every occurrence of the `version` capture.
    return content.replace(new RegExp(entry.regex, 'g'), (match: string, ...rest: unknown[]) => {
      const groups = rest.at(-1) as Record<string, string | undefined>
      const old = groups['version']
      return old === undefined ? match : match.split(old).join(version)
    })
  }
  const name = entry.split('/').at(-1) ?? entry
  if (name === 'package.json' || name === 'tauri.conf.json') {
    // package_json.rs / tauri_conf_json.rs: Map<String, Value> (preserve_order), insert, to_string_pretty.
    // JSON.stringify(…, null, 2) is to_string_pretty for these files: strings, integers, booleans,
    // arrays and objects with no integer-like keys (JS would hoist those; serde would not).
    const json = JSON.parse(content) as Record<string, unknown>
    json['version'] = version
    return JSON.stringify(json, null, 2)
  }
  if (name === 'Cargo.toml') {
    const lines = content.split('\n')
    const table = lines.findIndex((l) => l.trim() === '[package]')
    if (table < 0) throw new Error(`${entry}: no [package] table`)
    const at = versionLineIn(lines, table)
    lines[at] = setTomlVersion(lines[at] ?? '', version)
    return lines.join('\n')
  }
  if (name === 'Cargo.lock') {
    const lines = content.split('\n')
    const own = cargoPackageName()
    const table = lines.findIndex((l, i) => l.trim() === '[[package]]' && lines[i + 1]?.trim() === `name = "${own}"`)
    if (table < 0) throw new Error(`${entry}: no [[package]] named ${own}`)
    const at = versionLineIn(lines, table)
    lines[at] = setTomlVersion(lines[at] ?? '', version)
    return lines.join('\n')
  }
  throw new Error(`${entry}: this suite does not model how knope writes this file kind; add it to knopeWrite`)
}

function repo(prefix: string) {
  const dir = tmpDir(prefix)
  const run = (cmd: string[]) => {
    const r = Bun.spawnSync(cmd, { cwd: dir, env: ENV, stderr: 'pipe' })
    return { passed: r.exitCode === 0, output: r.stdout.toString() + r.stderr.toString() }
  }
  const git = (...args: string[]): string => {
    const r = run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args])
    if (!r.passed) throw new Error(`git ${args.join(' ')}: ${r.output}`)
    return r.output.trim()
  }
  const put = (path: string, body: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  const commit = (message: string): string => {
    git('add', '--all')
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  mkdirSync(join(dir, '.github/scripts'), { recursive: true })
  copyFileSync(join(ROOT, GATE), join(dir, GATE))
  copyFileSync(join(ROOT, 'knope.toml'), join(dir, 'knope.toml'))
  put(KNOPE.package.changelog, '# Changelog\n')
  git('init', '-q', '-b', 'main')
  return { dir, run, git, put, commit }
}

/** is-release-bump.sh on a base holding `files` and a head holding knope's bump of them. */
function gateVerdict(files: ReadonlyArray<{ entry: Entry; content: string }>) {
  const r = repo('knope-form-')
  for (const { entry, content } of files) r.put(pathOf(entry), content)
  const base = r.commit('chore: base')
  for (const { entry, content } of files) r.put(pathOf(entry), knopeWrite(entry, content, NEXT))
  r.put(KNOPE.package.changelog, `# Changelog\n\n## ${NEXT}\n\n- a change\n`)
  const head = r.commit(`chore: prepare release ${NEXT}`)
  return r.run(['bash', GATE, base, head])
}

const FIX_HINT =
  'A knope-versioned file is not in the form knope writes back, so the next release commit would be refused ' +
  '(#4198). For package.json / tauri.conf.json, rewrite it as JSON.stringify(JSON.parse(text), null, 2) with no trailing newline.'

describe("every knope-versioned file is in the form knope writes back (#4198)", () => {
  test('knope.toml versions at least the files this suite was written against', () => {
    expect(ENTRIES.map(pathOf)).toEqual(expect.arrayContaining(['package.json', 'apps/desktop/tauri.conf.json', 'apps/desktop/Cargo.lock']))
  })

  for (const entry of ENTRIES) {
    test(`${pathOf(entry)}: knope's bump is exactly one version line`, () => {
      const content = read(pathOf(entry))
      const bumped = knopeWrite(entry, content, NEXT)
      expect(bumped).not.toBe(content) // the model found the version it is meant to move
      const verdict = gateVerdict([{ entry, content }])
      expect(verdict.passed, `${FIX_HINT}\n${verdict.output}`).toBe(true)
    })
  }

  test('all of them together: the release commit passes is-release-bump.sh', () => {
    const verdict = gateVerdict(ENTRIES.map((entry) => ({ entry, content: read(pathOf(entry)) })))
    expect(verdict.output).toContain(`release bump: ${ENTRIES.length + 1} file(s)`)
    expect(verdict.passed).toBe(true)
  })

  // The guard has to be able to fail: each of the two drifts that blocked 0.24.0 is refused.
  test("control: tauri.conf.json's targets array on one line, as #3968 wrote it, is refused", () => {
    const entry = 'apps/desktop/tauri.conf.json'
    const content = read(entry).replace(/"targets": \[[^\]]*\]/, (m) => m.replace(/\s*\n\s*/g, ' ').replace('[ ', '[').replace(' ]', ']'))
    expect(content).toContain('"targets": ["deb", "rpm", "appimage", "nsis", "msi", "app", "dmg"]')
    const verdict = gateVerdict([{ entry, content }])
    expect(verdict.passed).toBe(false)
    expect(verdict.output).toContain(`${entry} changes 2/10 lines, expected exactly one version line`)
  })

  test("control: package.json with a trailing newline, as #3997's bun patch left it, is refused", () => {
    const verdict = gateVerdict([{ entry: 'package.json', content: read('package.json').replace(/\n*$/, '\n') }])
    expect(verdict.passed).toBe(false)
    expect(verdict.output).toContain('package.json changes 2/2 lines, expected exactly one version line')
  })
})

// The model above against the real thing: knope's own PrepareRelease on copies of this
// repository's versioned files. Skipped where the pinned knope is not installed.
const KNOPE_PIN = '0.22.4'
const knopeVersion = ((): string | null => {
  try {
    const r = Bun.spawnSync(['knope', '--version'], { env: ENV })
    return r.exitCode === 0 ? r.stdout.toString().trim() : null
  } catch {
    return null
  }
})()

describe.skipIf(knopeVersion !== `knope ${KNOPE_PIN}`)(`knope ${KNOPE_PIN} prepare-release on this repository's versioned files (#4198)`, () => {
  test('writes exactly what the model writes, and its commit passes is-release-bump.sh', () => {
    const r = repo('knope-real-')
    for (const entry of ENTRIES) r.put(pathOf(entry), read(pathOf(entry)))
    // The real versioned_files block verbatim; a workflow that only prepares the release.
    const start = KNOPE_TOML_TEXT.indexOf('versioned_files = [')
    const block = KNOPE_TOML_TEXT.slice(start, KNOPE_TOML_TEXT.indexOf('\n]\n', start) + 3)
    r.put(
      'knope.toml',
      `[package]\n${block}changelog = "${KNOPE.package.changelog}"\n\n[changes]\nignore_conventional_commits = true\n\n` +
        '[[workflows]]\nname = "prepare-release"\n\n[[workflows.steps]]\ntype = "PrepareRelease"\n',
    )
    const base = r.commit('chore: base')
    // A breaking change: on 0.x knope bumps the minor component, the same NEXT the model uses.
    r.put('.changeset/a-change.md', '---\ndefault: major\n---\n\n# a change\n')
    const prepared = r.run(['knope', 'prepare-release'])
    expect(prepared.passed, prepared.output).toBe(true)
    for (const entry of ENTRIES) {
      const written = readFileSync(join(r.dir, pathOf(entry)), 'utf8')
      expect(written, `${pathOf(entry)}: knope's output differs from the model`).toBe(knopeWrite(entry, read(pathOf(entry)), NEXT))
    }
    r.git('commit', '-q', '-m', `chore: prepare release ${NEXT}`)
    const verdict = r.run(['bash', GATE, base, 'HEAD'])
    expect(verdict.passed, `${FIX_HINT}\n${verdict.output}`).toBe(true)
  })
})
