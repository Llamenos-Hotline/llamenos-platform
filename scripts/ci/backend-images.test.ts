// @suite: repo
// scripts/ci/backend-images.sh (#3797) against a stub `docker`.
//
// The stub keeps a tiny image store on disk (ref -> source-SHA label) and a
// call log, so each case asserts what the script DID: which refs it built, pushed,
// pulled, loaded and refused, and that a consumer never issued a build at all.
// The real `zstd` is used, so the artifact round trip is real.
import { afterEach, beforeEach, describe, expect, test, afterAll } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const SCRIPT = join(import.meta.dir, 'backend-images.sh')
const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)
const OWNER = 'llamenos-hotline'
const SERVICES = ['app', 'sip-bridge', 'signal-notifier', 'asterisk']
const PACKAGES: Record<string, string> = {
  app: 'backend',
  'sip-bridge': 'sip-bridge',
  'signal-notifier': 'signal-notifier',
  asterisk: 'asterisk',
}
const digestOf = (n: number): string => `sha256:${String(n).repeat(64)}`

const STUB_DOCKER = `#!/usr/bin/env bash
set -euo pipefail
echo "docker $*" >> "$STUB_STATE/calls.log"
key() { printf '%s' "$1" | tr '/:@' '___'; }
mkdir -p "$STUB_STATE/img" "$STUB_STATE/remote"
case "$1" in
  buildx)
    label=""; tags=(); push=0; load=0; meta=""
    shift 2
    while [ $# -gt 0 ]; do
      case "$1" in
        --label) case "$2" in io.llamenos.ci.source-sha=*) label="\${2#*=}" ;; esac; shift 2 ;;
        --tag) tags+=("$2"); shift 2 ;;
        --push) push=1; shift ;;
        --load) load=1; shift ;;
        --metadata-file) meta="$2"; shift 2 ;;
        --file|--target|--cache-from|--cache-to) shift 2 ;;
        --provenance=*|--sbom=*) shift ;;
        *) shift ;;
      esac
    done
    [ -z "\${STUB_BUILD_LABEL:-}" ] || label="$STUB_BUILD_LABEL"
    for t in "\${tags[@]}"; do
      if [ "$load" = 1 ]; then printf '%s' "$label" > "$STUB_STATE/img/$(key "$t")"; fi
      if [ "$push" = 1 ]; then
        n=$(( $(ls "$STUB_STATE/remote" | wc -l) + 1 ))
        d="sha256:$(printf '%064d' "$n" | tr '0' "$n")"
        printf '%s' "$label" > "$STUB_STATE/remote/$(key "\${t%:*}@$d")"
        if [ -z "\${STUB_NO_DIGEST:-}" ] && [ -n "$meta" ]; then printf '{"containerimage.digest":"%s"}' "$d" > "$meta"; fi
        [ -z "\${STUB_NO_DIGEST:-}" ] || [ -z "$meta" ] || printf '{}' > "$meta"
      fi
    done ;;
  image)
    ref="\${@: -1}"
    f="$STUB_STATE/img/$(key "$ref")"
    [ -f "$f" ] || exit 1
    if [ "$2" = inspect ] && [ "$3" = --format ]; then cat "$f"; fi ;;
  save) shift; for r in "$@"; do printf '%s %s\\n' "$r" "$(cat "$STUB_STATE/img/$(key "$r")")"; done ;;
  load) while read -r r l; do printf '%s' "$l" > "$STUB_STATE/img/$(key "$r")"; done ;;
  pull) ref="\${@: -1}"; f="$STUB_STATE/remote/$(key "$ref")"; [ -f "$f" ] || { echo "pull access denied: $ref" >&2; exit 1; }
        printf '%s' "$ref" > "$STUB_STATE/last-pull" ;;
  tag) src="$STUB_STATE/remote/$(key "$2")"; [ -f "$src" ] || src="$STUB_STATE/img/$(key "$2")"
       cp "$src" "$STUB_STATE/img/$(key "$3")" ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
`

let dir: string
let state: string
let out: string
let work: string

beforeEach(() => {
  dir = tmpDir('backend-images-')
  state = join(dir, 'state')
  out = join(dir, 'out')
  work = join(dir, 'work')
  mkdirSync(join(dir, 'bin'), { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(work, { recursive: true })
  writeFileSync(join(dir, 'bin', 'docker'), STUB_DOCKER)
  chmodSync(join(dir, 'bin', 'docker'), 0o755)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(args: string[], env: Record<string, string> = {}, cwd = work) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      STUB_STATE: state,
      CI_SOURCE_SHA: SHA,
      CI_IMAGE_OWNER: OWNER,
      CI_SOURCE_REPO: 'Llamenos-Hotline/llamenos-platform',
      ...env,
    },
  })
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout }
}
const calls = (): string[] => (existsSync(join(state, 'calls.log')) ? readFileSync(join(state, 'calls.log'), 'utf8').split('\n').filter(Boolean) : [])
const builds = (): string[] => calls().filter((c) => c.startsWith('docker buildx build'))
const manifest = () => JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as { mode: string; sha: string; images: Record<string, string> }

describe('one build per image', () => {
  test('artifact mode builds each of the four images exactly once, locally, with no registry reference at all', () => {
    const r = run(['build', '--mode', 'artifact', '--out', out])
    expect(r.status, r.out).toBe(0)
    expect(builds()).toHaveLength(SERVICES.length)
    for (const b of builds()) {
      expect(b).toContain('--load')
      expect(b).not.toContain('--push')
      // A fork PR holds no registry credential, so nothing may reach for the registry.
      expect(b).not.toContain('ghcr.io')
      expect(b).not.toContain('--cache-from')
      expect(b).toContain(`--label io.llamenos.ci.source-sha=${SHA}`)
    }
    expect(manifest()).toEqual({ mode: 'artifact', sha: SHA, images: {} })
    expect(existsSync(join(out, 'backend-images.tar.zst'))).toBe(true)
  })

  test('registry mode pushes each image to its own CI package, never the release package, and reports digests', () => {
    const r = run(['build', '--mode', 'registry', '--out', out])
    expect(r.status, r.out).toBe(0)
    expect(builds()).toHaveLength(SERVICES.length)
    const m = manifest()
    expect(m.mode).toBe('registry')
    expect(Object.keys(m.images).sort()).toEqual([...SERVICES].sort())
    for (const svc of SERVICES) {
      expect(m.images[svc]).toMatch(new RegExp(`^ghcr\\.io/${OWNER}/llamenos-ci-${PACKAGES[svc]}@sha256:[0-9]{64}$`))
    }
    for (const b of builds()) {
      expect(b).not.toMatch(/ghcr\.io\/[^ ]*llamenos-platform/)
      expect(b).not.toContain('--load')
      expect(b).toMatch(new RegExp(`--tag ghcr\\.io/${OWNER}/llamenos-ci-[a-z-]+:sha-${SHA}`))
      expect(b).toContain(`--cache-from type=registry,ref=ghcr.io/${OWNER}/llamenos-ci-cache:`)
    }
  })

  test('the layer cache is written only when the image job asks for it', () => {
    run(['build', '--mode', 'registry', '--out', out])
    expect(builds().filter((b) => b.includes('--cache-to'))).toHaveLength(0)
    rmSync(join(state, 'calls.log'))
    const r = run(['build', '--mode', 'registry', '--cache-write', '--out', out])
    expect(r.status, r.out).toBe(0)
    expect(builds().filter((b) => b.includes('--cache-to type=registry,ref=ghcr.io/llamenos-hotline/llamenos-ci-cache:'))).toHaveLength(SERVICES.length)
  })

  test('--cache-write is refused outside registry mode (a fork build has nothing to write to)', () => {
    const r = run(['build', '--mode', 'artifact', '--cache-write', '--out', out])
    expect(r.status).toBe(2)
    expect(builds()).toHaveLength(0)
  })

  test('a push that reports no digest fails the image job instead of publishing a manifest without one', () => {
    const r = run(['build', '--mode', 'registry', '--out', out], { STUB_NO_DIGEST: '1' })
    expect(r.status).toBe(2)
    expect(r.out).toContain('no image digest')
  })
})

describe('artifact identity', () => {
  test('what one run saves, another job of the same run loads and verifies', () => {
    expect(run(['build', '--mode', 'artifact', '--out', out]).status).toBe(0)
    rmSync(join(state, 'img'), { recursive: true }) // a fresh runner has no images
    rmSync(join(state, 'calls.log'))
    const r = run(['load', join(out, 'backend-images.tar.zst')])
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('backend images verified')
    // A consumer never builds.
    expect(calls().filter((c) => c.startsWith('docker buildx') || c.startsWith('docker build'))).toEqual([])
  })

  test('a missing artifact fails closed, as an infrastructure outcome, and does not build', () => {
    const r = run(['load', join(out, 'backend-images.tar.zst')])
    expect(r.status).toBe(2)
    expect(r.out).toContain('artifact is missing')
    expect(calls().filter((c) => c.includes('build'))).toEqual([])
  })

  test('an archive from another commit is refused: its images carry another commit in their name', () => {
    expect(run(['build', '--mode', 'artifact', '--out', out], { CI_SOURCE_SHA: OTHER_SHA }).status).toBe(0)
    rmSync(join(state, 'img'), { recursive: true })
    const r = run(['load', join(out, 'backend-images.tar.zst')])
    expect(r.status).toBe(2)
    expect(r.out).toContain('is not present')
  })

  test('an image whose source-SHA label is another commit is refused even under this commit\'s name', () => {
    // The image job itself refuses to save what it built from another commit...
    const built = run(['build', '--mode', 'artifact', '--out', out], { STUB_BUILD_LABEL: OTHER_SHA })
    expect(built.status).toBe(2)
    expect(built.out).toContain(`built from '${OTHER_SHA}'`)
    // ...and so does a consumer holding such an image under this commit's name.
    const consumer = run(['verify'])
    expect(consumer.status).toBe(2)
    expect(consumer.out).toContain(`built from '${OTHER_SHA}'`)
  })

  test('verify refuses a checkout that is not the commit the images were built from', () => {
    expect(run(['build', '--mode', 'artifact', '--out', out]).status).toBe(0)
    spawnSync('git', ['init', '-q'], { cwd: work })
    spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: work })
    const r = run(['verify'])
    expect(r.status).toBe(2)
    expect(r.out).toContain("this job's checkout is")
  })

  test('verify passes when HEAD is the commit the images were built from', () => {
    spawnSync('git', ['init', '-q'], { cwd: work })
    spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: work })
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).stdout.trim()
    expect(run(['build', '--mode', 'artifact', '--out', out], { CI_SOURCE_SHA: head }).status).toBe(0)
    expect(run(['verify'], { CI_SOURCE_SHA: head }).status).toBe(0)
  })

  test('every command refuses a source SHA that is not a full commit', () => {
    for (const bad of ['', 'main', 'abc123', 'A'.repeat(40)]) {
      expect(run(['verify'], { CI_SOURCE_SHA: bad }).status, `sha '${bad}'`).toBe(2)
    }
  })
})

describe('digest identity (registry mode)', () => {
  function published() {
    expect(run(['build', '--mode', 'registry', '--out', out]).status).toBe(0)
    rmSync(join(state, 'calls.log'))
    return JSON.stringify(manifest())
  }

  test('a consumer pulls exactly the digests the image job output, retags them locally and never builds', () => {
    const m = published()
    const r = run(['pull', m])
    expect(r.status, r.out).toBe(0)
    const pulls = calls().filter((c) => c.startsWith('docker pull'))
    expect(pulls).toHaveLength(SERVICES.length)
    for (const svc of SERVICES) {
      expect(pulls.join('\n')).toContain(JSON.parse(m).images[svc])
    }
    expect(calls().filter((c) => c.startsWith('docker buildx') || c.startsWith('docker build'))).toEqual([])
  })

  test('a tag-only reference is refused before anything is pulled', () => {
    const m = JSON.parse(published()) as { images: Record<string, string> }
    m.images.app = `ghcr.io/${OWNER}/llamenos-ci-backend:sha-${SHA}`
    const r = run(['pull', JSON.stringify(m)])
    expect(r.status).toBe(2)
    expect(r.out).toContain('by digest')
    expect(calls().filter((c) => c.startsWith('docker pull'))).toEqual([])
  })

  test('a reference in the release package is refused, even pinned by digest', () => {
    const m = JSON.parse(published()) as { images: Record<string, string> }
    m.images.app = `ghcr.io/${OWNER}/llamenos-platform@${digestOf(1)}`
    const r = run(['pull', JSON.stringify(m)])
    expect(r.status).toBe(2)
    expect(r.out).toContain("not in this repository's CI package")
  })

  test("another owner's CI package is refused", () => {
    const m = JSON.parse(published()) as { images: Record<string, string> }
    m.images.app = `ghcr.io/someone-else/llamenos-ci-backend@${digestOf(1)}`
    expect(run(['pull', JSON.stringify(m)]).status).toBe(2)
  })

  test('a malformed digest is refused', () => {
    const m = JSON.parse(published()) as { images: Record<string, string> }
    m.images.app = `ghcr.io/${OWNER}/llamenos-ci-backend@sha256:abc`
    expect(run(['pull', JSON.stringify(m)]).status).toBe(2)
  })

  test('a manifest missing a service fails closed', () => {
    const m = JSON.parse(published()) as { images: Record<string, string> }
    delete m.images.asterisk
    const r = run(['pull', JSON.stringify(m)])
    expect(r.status).toBe(2)
    expect(r.out).toContain('no image for asterisk')
  })

  test('an image that cannot be pulled fails the job rather than building it', () => {
    const m = JSON.parse(published()) as { images: Record<string, string> }
    m.images.app = `ghcr.io/${OWNER}/llamenos-ci-backend@${digestOf(9)}`
    const r = run(['pull', JSON.stringify(m)])
    expect(r.status).toBe(2)
    expect(calls().filter((c) => c.startsWith('docker buildx') || c.startsWith('docker build'))).toEqual([])
  })

  test('a digest whose image is labelled with another commit is refused after the pull', () => {
    expect(run(['build', '--mode', 'registry', '--out', out], { STUB_BUILD_LABEL: OTHER_SHA }).status).toBe(0)
    const r = run(['pull', JSON.stringify(manifest())])
    expect(r.status).toBe(2)
    expect(r.out).toContain(`built from '${OTHER_SHA}'`)
  })
})

test('names lists the four locally built services', () => {
  expect(run(['names']).stdout.trim().split('\n')).toEqual(SERVICES)
})
