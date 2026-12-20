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
 *   * .mise.toml is the source of truth for the version;
 *   * every `BUN_VERSION:` env and every literal `bun-version:` input in
 *     .github/workflows/ and .github/actions/ must equal it (an
 *     `${{ env.BUN_VERSION }}` reference is fine — the env it names is checked);
 *   * every `FROM oven/bun:` base in every tracked Dockerfile must be that
 *     version (or its -slim variant), pinned by a sha256 digest, and all
 *     references to the same tag must agree on ONE digest;
 *   * Dockerfile.ci-base's `ARG BUN_VERSION` (the bun.sh installer pin), the
 *     telephony wire scripts' BUN_IMAGE and scripts/update-image-digests.sh's
 *     oven/bun tags must agree too;
 *   * the root lockfile is the text bun.lock — no binary bun.lockb may come
 *     back (newer Bun defaults to text; a stray lockb is the drift vector).
 *
 * A version bump is ONE PR moving every pin together; this test fails on any
 * pin left behind. It reads only the repo — no network, no registry lookups.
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
  return (m as RegExpExecArray)[1]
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

/** oven/bun references in FROM lines, BUN_IMAGE assignments and the digest-refresh script's tag list. */
function imageRefs(file: string, text: string): ImageRef[] {
  const out: ImageRef[] = []
  text.split('\n').forEach((line, i) => {
    const from = /^FROM\s+(oven\/bun:\S+)/.exec(line)
    const image = /BUN_IMAGE="(oven\/bun:[^"]+)"/.exec(line)
    const listed = /^\s*"(oven\/bun:[^"]+)"/.exec(line)
    for (const m of [from, image, listed]) {
      if (!m) continue
      const ref = /^oven\/bun:([^@\s]+)(?:@sha256:([0-9a-f]{64}))?/.exec(m[1])
      expect(ref, `${file}:${i + 1}: unparseable oven/bun reference ${m[1]}`).not.toBeNull()
      const r = ref as RegExpExecArray
      out.push({ file, line: i + 1, tag: r[1], digest: r[2] ?? null })
    }
  })
  return out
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
    for (const file of dockerfiles) refs.push(...imageRefs(file, read(file)))
    for (const file of ['deploy/docker/tests/telephony/run-asterisk-wire.sh', 'deploy/docker/tests/telephony/run-freeswitch-wire.sh']) {
      refs.push(...imageRefs(file, read(file)))
    }
    refs.push(...imageRefs('scripts/update-image-digests.sh', read('scripts/update-image-digests.sh')))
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

  it("Dockerfile.ci-base's installer ARG matches the pin", () => {
    const m = /^ARG\s+BUN_VERSION=(\S+)/m.exec(read('deploy/docker/Dockerfile.ci-base'))
    expect(m, 'Dockerfile.ci-base must carry ARG BUN_VERSION').not.toBeNull()
    expect((m as RegExpExecArray)[1]).toBe(expected)
  })

  it('the root lockfile is the text bun.lock, with no binary bun.lockb beside it', () => {
    expect(existsSync(join(ROOT, 'bun.lock')), 'root bun.lock must exist').toBe(true)
    expect(existsSync(join(ROOT, 'bun.lockb')), 'bun.lockb is retired (#3865) — the text bun.lock is the only root lockfile').toBe(false)
  })
})
