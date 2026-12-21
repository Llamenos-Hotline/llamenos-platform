// @suite: repo
/**
 * One Bun version everywhere (#3865).
 *
 * The repo used to run three Buns at once: CI pinned 1.3.5, the shipped images
 * 1.4.5, and local development moved to whatever was newest — so tests ran on a
 * different Bun from the one that ships, and a local `bun install` could rewrite
 * the lockfile away from CI's. This rail makes the single version a checked
 * invariant instead of a convention:
 *
 *   * .mise.toml is the source of truth for the version — an exact x.y.z,
 *     never a range or alias (#3885);
 *   * every `BUN_VERSION:` env and every literal `bun-version:` input in
 *     .github/workflows/ and .github/actions/ must equal it (an
 *     `${{ env.BUN_VERSION }}` reference is fine — the env it names is checked);
 *   * every `oven-sh/setup-bun` step must set an explicit `bun-version` — no
 *     bare step (installs latest) and no `bun-version-file` indirection;
 *   * every `FROM oven/bun:` base in every tracked Dockerfile must be that
 *     version (or its -slim variant), pinned by a sha256 digest, and all
 *     references to the same tag must agree on ONE digest. `--platform=…`
 *     flags, a `docker.io/(library/)?` registry prefix and `ARG`-indirected
 *     bases (`ARG X=oven/bun:…` + `FROM ${X}`) are parsed too, and ANY tracked
 *     `oven/bun:` text in a shape the parser does not recognise fails the
 *     guard rather than passing silently (docs/ holds historical prose and
 *     is exempt; comment lines are prose, not pins);
 *   * Dockerfile.ci-base's `ARG BUN_VERSION` (the bun.sh installer pin), the
 *     telephony wire scripts' BUN_IMAGE and scripts/update-image-digests.sh's
 *     oven/bun tags must agree too.
 *
 * The text-lockfile migration (#3883) renamed the root lockfile to bun.lock;
 * its lockfile-shape rail is scripts/ci/text-lockfile.test.ts. This guard
 * judges version pins only.
 *
 * A version bump is ONE PR moving every pin together; this test fails on any
 * pin left behind. Dependabot is told to ignore oven/bun (.github/dependabot.yml)
 * because a docker bump only touches Dockerfiles and would fail this guard:
 * bump .mise.toml and every pin in one PR, then refresh the image digests with
 * `scripts/update-image-digests.sh` and paste them into every site it names.
 * That ignore also drops same-tag digest refreshes, so a scheduled check
 * (scripts/ci/check-bun-image-digests.sh, run by bun-image-digest-check.yml)
 * reports when the registry rebuilds a pinned tag (#3885).
 * It reads only the repo — no network, no registry lookups.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'

const ROOT = join(import.meta.dir, '..', '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

/** The version .mise.toml pins — every other pin must equal it. */
function miseBunVersion(): string {
  const m = /^bun\s*=\s*"([^"]+)"/m.exec(read('.mise.toml'))
  expect(m, '.mise.toml must pin bun = "<version>"').not.toBeNull()
  const version = (m as RegExpExecArray)[1]
  // #3885: a floating pin ("1.5", "latest", a range) moved through every site
  // together satisfies every equality below while CI and the shipped images
  // drift apart. The source of truth must be an exact x.y.z.
  expect(version, '.mise.toml must pin an EXACT Bun version (x.y.z) — no ranges or aliases (#3885)').toMatch(/^\d+\.\d+\.\d+$/)
  return version
}

function yamlFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const p = `${rel}/${e.name}`
      if (e.isDirectory()) walk(p)
      else if (/\.(yml|yaml)$/.test(e.name)) out.push(p)
    }
  }
  if (existsSync(join(ROOT, dir))) walk(dir)
  return out.sort()
}

/** Every tracked Dockerfile, so a new one joins the guard without editing a list. */
function trackedDockerfiles(): string[] {
  const r = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
  expect(r.status, 'git ls-files must succeed').toBe(0)
  return r.stdout.split('\n').filter((f) => /(^|\/)Dockerfile(\.[^/]+)?$/.test(f)).sort()
}

/** `bun-version:` / `BUN_VERSION:` values in a workflow or action document. */
function bunVersionPins(text: string): { kind: string; value: string; line: number }[] {
  const out: { kind: string; value: string; line: number }[] = []
  text.split('\n').forEach((line, i) => {
    const env = /^\s*BUN_VERSION:\s*(.+?)\s*(#.*)?$/.exec(line)
    if (env) out.push({ kind: 'BUN_VERSION', value: unquote(env[1]), line: i + 1 })
    const input = /^\s*bun-version:\s*(.+?)\s*(#.*)?$/.exec(line)
    if (input) out.push({ kind: 'bun-version', value: unquote(input[1]), line: i + 1 })
  })
  return out
}

function unquote(raw: string): string {
  const q = /^["']([^"']*)["']/.exec(raw)
  return q ? q[1] : raw.trim()
}

interface ImageRef { file: string; line: number; tag: string; digest: string | null }

/** The non-Dockerfile files that carry oven/bun pins the guard parses. */
const OTHER_PIN_FILES = [
  'deploy/docker/tests/telephony/run-asterisk-wire.sh',
  'deploy/docker/tests/telephony/run-freeswitch-wire.sh',
  'scripts/update-image-digests.sh',
]

/**
 * Line shapes the parser accounts for. A line carrying `oven/bun:` in any
 * other shape is reported as unaccounted and fails the guard — a new way of
 * naming the base image must not slip past the pin check (#3870 review F1).
 */
const FROM_SHAPE = /^FROM\s+(?:--platform=\S+\s+)?(?:docker\.io\/(?:library\/)?)?oven\/bun:/
const ARG_SHAPE = /^\s*ARG\s+[A-Za-z_]\w*=["']?(?:docker\.io\/(?:library\/)?)?oven\/bun:/
const BUN_IMAGE_SHAPE = /\bBUN_IMAGE=["'](?:docker\.io\/(?:library\/)?)?oven\/bun:/
const LISTED_SHAPE = /^\s*["'](?:docker\.io\/(?:library\/)?)?oven\/bun:[^"']+["'],?\s*$/
const OVEN_REF = /(?:docker\.io\/(?:library\/)?)?oven\/bun:([^\s"'@]+)(?:@sha256:([0-9a-f]{64}))?/g

/** True for comment prose (shell/Dockerfile/YAML `#` lines), which is not a pin. */
const isComment = (line: string): boolean => /^\s*#/.test(line)

/**
 * oven/bun references in FROM lines (with --platform / registry prefix),
 * ARG-default bases, BUN_IMAGE assignments and the digest-refresh script's
 * tag list — plus every `oven/bun:` line none of those shapes accounts for.
 */
function imageRefs(file: string, text: string): { refs: ImageRef[]; unaccounted: string[] } {
  const refs: ImageRef[] = []
  const unaccounted: string[] = []
  text.split('\n').forEach((line, i) => {
    if (!line.includes('oven/bun:') || isComment(line)) return
    const known = FROM_SHAPE.test(line) || ARG_SHAPE.test(line) || BUN_IMAGE_SHAPE.test(line) || LISTED_SHAPE.test(line)
    const matches = known ? [...line.matchAll(OVEN_REF)] : []
    if (matches.length === 0) {
      unaccounted.push(`${file}:${i + 1}: ${line.trim()}`)
      return
    }
    for (const m of matches) refs.push({ file, line: i + 1, tag: m[1], digest: m[2] ?? null })
  })
  return { refs, unaccounted }
}

describe('one Bun version everywhere (#3865)', () => {
  const expected = miseBunVersion()

  it('every workflow and composite action pins that version', () => {
    const files = [...yamlFiles('.github/workflows'), ...yamlFiles('.github/actions')]
    expect(files.length, 'the guard must find workflows to judge').toBeGreaterThan(10)
    const wrong: string[] = []
    let pins = 0
    for (const file of files) {
      for (const pin of bunVersionPins(read(file))) {
        pins++
        if (pin.value === '${{ env.BUN_VERSION }}') continue
        if (pin.value !== expected) wrong.push(`${file}:${pin.line}: ${pin.kind} = ${pin.value} (expected ${expected})`)
      }
    }
    expect(pins, 'no bun-version/BUN_VERSION pin found — the guard would pass vacuously').toBeGreaterThan(20)
    expect(wrong, 'Bun pins disagreeing with .mise.toml — bump every pin in one PR').toEqual([])
  })

  it('every oven/bun image is the pinned version, digest-pinned, one digest per tag', () => {
    const dockerfiles = trackedDockerfiles()
    expect(dockerfiles.length, 'no tracked Dockerfiles found').toBeGreaterThan(3)
    const refs: ImageRef[] = []
    const unaccounted: string[] = []
    for (const file of [...dockerfiles, ...OTHER_PIN_FILES]) {
      const r = imageRefs(file, read(file))
      refs.push(...r.refs)
      unaccounted.push(...r.unaccounted)
    }
    expect(unaccounted, 'oven/bun lines in a shape the parser does not account for — extend imageRefs').toEqual([])
    expect(refs.length, 'no oven/bun references found — the guard would pass vacuously').toBeGreaterThan(5)

    const allowed = new Set([expected, `${expected}-slim`])
    const wrongTag = refs.filter((r) => !allowed.has(r.tag)).map((r) => `${r.file}:${r.line}: oven/bun:${r.tag} (expected ${expected} or ${expected}-slim)`)
    expect(wrongTag, 'oven/bun tags disagreeing with .mise.toml').toEqual([])

    // The digest-refresh script lists tags to look up, not pinned references.
    const pinned = refs.filter((r) => r.file !== 'scripts/update-image-digests.sh')
    const unpinned = pinned.filter((r) => r.digest === null).map((r) => `${r.file}:${r.line}: oven/bun:${r.tag} has no @sha256 digest pin`)
    expect(unpinned, 'every shipped oven/bun reference must be digest-pinned').toEqual([])

    const byTag = new Map<string, Set<string>>()
    for (const r of pinned) {
      const digests = byTag.get(r.tag) ?? new Set<string>()
      digests.add(r.digest as string)
      byTag.set(r.tag, digests)
    }
    const split = [...byTag.entries()].filter(([, digests]) => digests.size > 1).map(([tag, digests]) => `oven/bun:${tag} pinned to ${digests.size} different digests`)
    expect(split, 'one tag must mean one digest everywhere').toEqual([])
  })

  it('no tracked oven/bun reference outside the parsed files escapes the guard', () => {
    const r = spawnSync('git', ['grep', '-I', '-l', '-F', 'oven/bun:'], { cwd: ROOT, encoding: 'utf8' })
    expect(r.status === 0 || r.status === 1, 'git grep must succeed').toBe(true)
    const parsed = new Set([...trackedDockerfiles(), ...OTHER_PIN_FILES])
    const unaccounted: string[] = []
    for (const file of r.stdout.split('\n').filter(Boolean)) {
      if (parsed.has(file)) continue // judged by the image test above
      if (file.startsWith('docs/')) continue // historical planning prose, not pins
      if (file === 'scripts/ci/bun-version-pins.test.ts') continue // the guard itself
      read(file).split('\n').forEach((line, i) => {
        if (line.includes('oven/bun:') && !isComment(line)) unaccounted.push(`${file}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(unaccounted, 'oven/bun references the guard does not parse — extend imageRefs (or move prose to docs/)').toEqual([])
  })

  it('every oven-sh/setup-bun step pins bun-version explicitly', () => {
    interface UsesStep { name?: string; uses?: string; with?: Record<string, unknown> }
    const files = [...yamlFiles('.github/workflows'), ...yamlFiles('.github/actions')]
    const wrong: string[] = []
    let steps = 0
    for (const file of files) {
      const doc = Bun.YAML.parse(read(file)) as { jobs?: Record<string, { steps?: UsesStep[] }>; runs?: { steps?: UsesStep[] } }
      const all = [...Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []), ...(doc.runs?.steps ?? [])]
      for (const s of all) {
        if (!s.uses?.startsWith('oven-sh/setup-bun@')) continue
        steps++
        const w = s.with ?? {}
        if (w['bun-version-file'] !== undefined) wrong.push(`${file}: step "${s.name}" uses bun-version-file — pin bun-version explicitly`)
        if (typeof w['bun-version'] !== 'string' || w['bun-version'].trim() === '')
          wrong.push(`${file}: step "${s.name}" has no explicit bun-version (a bare setup-bun installs latest)`)
      }
    }
    expect(steps, 'no setup-bun steps found — the guard would pass vacuously').toBeGreaterThan(10)
    expect(wrong, 'setup-bun steps without an explicit bun-version pin').toEqual([])
  })

  it("Dockerfile.ci-base's installer ARG matches the pin", () => {
    const m = /^ARG\s+BUN_VERSION=(\S+)/m.exec(read('deploy/docker/Dockerfile.ci-base'))
    expect(m, 'Dockerfile.ci-base must carry ARG BUN_VERSION').not.toBeNull()
    expect((m as RegExpExecArray)[1]).toBe(expected)
  })
})
