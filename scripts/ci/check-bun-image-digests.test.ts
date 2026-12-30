// @suite: repo
// scripts/ci/check-bun-image-digests.sh (#3885, #3904) against a stub docker.
//
// The real script is copied into a throwaway git repo so its computed ROOT is
// that repo, and run with a stub `docker` on PATH that answers `pull` and
// `inspect` from a fixture tag→digest table. This tests the literal bytes the
// scheduled workflow runs — pin collection, the exact-version gate, the
// comment/docs exclusions, the stale comparison and the exit-code contract
// (0 current, 1 stale verdict, 2 no verdict) — with no network.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const SCRIPT = join(import.meta.dir, 'check-bun-image-digests.sh')
const REPO = 'oven/bun'
const VERSION = '1.5.0'
const CURRENT = '1'.repeat(64)
const SLIM_CURRENT = '2'.repeat(64)
const STALE = '3'.repeat(64)

// The stub docker: `pull` succeeds; `inspect --format=… <image>` answers the
// registry digest recorded for that tag in $STUB_DIGESTS ("tag digest" lines).
// STUB_PULL_FAIL / STUB_INSPECT_FAIL, when set, make that command fail with the
// given message on stderr — a registry outage, not a staleness signal (#3904).
// STUB_INSPECT_RAW, when set (even to the empty string), makes inspect SUCCEED
// with that exact stdout — malformed output with exit 0, which must also be
// no verdict (#3904 review F1).
const STUB_DOCKER = `#!/usr/bin/env bash
cmd="$1"; shift
case "$cmd" in
  pull)
    if [ -n "\${STUB_PULL_FAIL:-}" ]; then printf '%s\\n' "\$STUB_PULL_FAIL" >&2; exit 1; fi
    exit 0 ;;
  inspect)
    if [ -n "\${STUB_INSPECT_FAIL:-}" ]; then printf '%s\\n' "\$STUB_INSPECT_FAIL" >&2; exit 1; fi
    if [ -n "\${STUB_INSPECT_RAW+x}" ]; then printf '%s\\n' "\$STUB_INSPECT_RAW"; exit 0; fi
    img="\${@: -1}"
    tag="\${img#*:}"
    while read -r t d; do
      if [ "$t" = "$tag" ]; then echo "oven/bun@sha256:$d"; exit 0; fi
    done < "$STUB_DIGESTS"
    echo "no digest for $tag" >&2; exit 1 ;;
  *) exit 1 ;;
esac
`

let dir: string
let repo: string
let stubBin: string
let digestsFile: string

beforeEach(() => {
  dir = tmpDir('bun-digest-check-test-')
  repo = join(dir, 'repo')
  stubBin = join(dir, 'bin')
  digestsFile = join(dir, 'digests')
  mkdirSync(join(repo, 'scripts', 'ci'), { recursive: true })
  mkdirSync(stubBin, { recursive: true })
  copyFileSync(SCRIPT, join(repo, 'scripts', 'ci', 'check-bun-image-digests.sh'))
  writeFileSync(join(stubBin, 'docker'), STUB_DOCKER)
  chmodSync(join(stubBin, 'docker'), 0o755)
  // STUB_MKTEMP_FAIL forces an unexpected mid-script failure: set -e alone
  // would exit with mktemp's own code (1), which the workflow reads as a
  // stale verdict. The ERR trap must turn it into exit 2 (#3904 review F1).
  writeFileSync(
    join(stubBin, 'mktemp'),
    `#!/usr/bin/env bash
if [ -n "\${STUB_MKTEMP_FAIL:-}" ]; then echo 'mktemp: stub forced failure' >&2; exit 1; fi
exec /usr/bin/mktemp "$@"
`,
  )
  chmodSync(join(stubBin, 'mktemp'), 0o755)
  writeFileSync(digestsFile, `${VERSION} ${CURRENT}\n${VERSION}-slim ${SLIM_CURRENT}\n`)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function git(...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', ...args], { cwd: repo, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
}

/** Track the fixture files so `git grep` sees them. */
function commit(): void {
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'fixture')
}

function mise(version: string): void {
  writeFileSync(join(repo, '.mise.toml'), `[tools]\nbun = "${version}"\n`)
}

/** A digest-pinned FROM line, assembled so this file carries no literal pin shape. */
function from(tag: string, digest: string, file = 'Dockerfile'): void {
  writeFileSync(join(repo, file), `FROM ${REPO}:${tag}@sha256:${digest} AS base\n`)
}

function run(extraEnv: Record<string, string> = {}): { status: number | null; output: string; stdout: string } {
  const r = spawnSync('bash', [join(repo, 'scripts', 'ci', 'check-bun-image-digests.sh')], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: `${stubBin}:/usr/bin:/bin`, STUB_DIGESTS: digestsFile, HOME: dir, ...extraEnv },
  })
  return { status: r.status, output: `${r.stdout}\n${r.stderr}`, stdout: r.stdout }
}

describe('check-bun-image-digests.sh (#3885)', () => {
  test('current pins for both tags pass', () => {
    mise(VERSION)
    from(VERSION, CURRENT)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, output } = run()
    expect(status).toBe(0)
    expect(output).toContain('digests current')
  })

  test('a stale digest fails, naming the site and both digests', () => {
    mise(VERSION)
    from(VERSION, STALE)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, output } = run()
    expect(status).toBe(1)
    expect(output).toContain('Dockerfile:1')
    expect(output).toContain(`sha256:${STALE}`)
    expect(output).toContain(`sha256:${CURRENT}`)
    expect(output).toContain('update-image-digests.sh')
  })

  test('only the stale site is reported when one tag is pinned to two digests', () => {
    mise(VERSION)
    from(VERSION, CURRENT, 'Dockerfile.good')
    from(VERSION, STALE, 'Dockerfile.bad')
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, output } = run()
    expect(status).toBe(1)
    expect(output).toContain('Dockerfile.bad:1')
    expect(output).not.toContain('Dockerfile.good')
  })

  test('a floating .mise.toml version fails the exactness gate with no verdict (exit 2)', () => {
    mise('1.5')
    from(VERSION, CURRENT)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, output } = run()
    expect(status).toBe(2)
    expect(output).toContain('exact Bun version')
  })

  test('no digest-pinned reference fails rather than passing vacuously (exit 2)', () => {
    mise(VERSION)
    writeFileSync(join(repo, 'Dockerfile'), `FROM ${REPO}:${VERSION} AS base\n`)
    commit()
    const { status, output } = run()
    expect(status).toBe(2)
    expect(output).toContain('vacuously')
  })

  test('a failing docker pull is a registry error (exit 2), never a stale verdict', () => {
    mise(VERSION)
    from(VERSION, STALE)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, stdout } = run({ STUB_PULL_FAIL: 'Error response from daemon: dial tcp: lookup registry-1.docker.io: no such host' })
    expect(status).toBe(2)
    // The error must land on stdout — the workflow tees stdout into the report.
    expect(stdout).toContain('registry unreachable')
    expect(stdout).toContain('docker pull')
    expect(stdout).toContain('no such host')
    expect(stdout).not.toContain('stale oven/bun image digest(s)')
  })

  test('a failing docker inspect is a registry error (exit 2), never a stale verdict', () => {
    mise(VERSION)
    from(VERSION, STALE)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, stdout } = run({ STUB_INSPECT_FAIL: 'Error response from daemon: registry timeout reading oven/bun manifest' })
    expect(status).toBe(2)
    expect(stdout).toContain('registry unreachable')
    expect(stdout).toContain('docker inspect')
    expect(stdout).toContain('registry timeout')
    expect(stdout).not.toContain('stale oven/bun image digest(s)')
  })

  // Malformed inspect output with exit status 0 is NO verdict (exit 2), never
  // a stale verdict (#3904 review F1): each of these compares unequal to the
  // pin, and without the digest-shape gate files a false "registry now <junk>"
  // issue — the same false-stale outcome #3904 fixes.
  for (const [label, raw] of [
    ['empty string', ''],
    ['docker template placeholder', '<no value>'],
    ['non-hex digest', 'sha256:zzz'],
    ['valid digest followed by junk on the same line', `${REPO}@sha256:${CURRENT} junk`],
    ['valid digest followed by junk on the next line', `${REPO}@sha256:${CURRENT}\ntrailing junk`],
  ] as const) {
    test(`malformed inspect output (${label}) is no verdict (exit 2), never stale`, () => {
      mise(VERSION)
      from(VERSION, STALE)
      from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
      commit()
      const { status, stdout } = run({ STUB_INSPECT_RAW: raw })
      expect(status).toBe(2)
      expect(stdout).toContain('malformed')
      expect(stdout).toContain('no staleness verdict')
      expect(stdout).not.toContain('stale oven/bun image digest(s)')
    })
  }

  test('an unexpected failure (mktemp) is no verdict (exit 2) via the ERR trap, never stale', () => {
    mise(VERSION)
    from(VERSION, STALE)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, stdout } = run({ STUB_MKTEMP_FAIL: '1' })
    expect(status).toBe(2)
    expect(stdout).toContain('no staleness verdict')
    expect(stdout).not.toContain('stale oven/bun image digest(s)')
  })

  test('a stale digest in a comment is prose, not a pin', () => {
    mise(VERSION)
    writeFileSync(join(repo, 'Dockerfile'), `# FROM ${REPO}:${VERSION}@sha256:${STALE} AS base\nFROM ${REPO}:${VERSION}@sha256:${CURRENT} AS base\n`)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    commit()
    const { status, output } = run()
    expect(status).toBe(0)
    expect(output).toContain('digests current')
  })

  test('a stale digest in the generated root CHANGELOG.md is history, exempt (#4216)', () => {
    mise(VERSION)
    from(VERSION, CURRENT)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    writeFileSync(join(repo, 'CHANGELOG.md'), `- pin ${REPO}:${VERSION}@sha256:${STALE} (#1)\n`)
    commit()
    const { status, output } = run()
    expect(status).toBe(0)
    expect(output).toContain('digests current')
  })

  test('a stale digest in a nested CHANGELOG.md is a live pin and fails (#4216)', () => {
    mise(VERSION)
    from(VERSION, CURRENT)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    mkdirSync(join(repo, 'sub'), { recursive: true })
    writeFileSync(join(repo, 'sub', 'CHANGELOG.md'), `FROM ${REPO}:${VERSION}@sha256:${STALE} AS base\n`)
    commit()
    expect(run().status).toBe(1)
  })

  test('a stale digest under docs/ is historical prose, exempt', () => {
    mise(VERSION)
    from(VERSION, CURRENT)
    from(`${VERSION}-slim`, SLIM_CURRENT, 'Dockerfile.slim')
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'old.md'), `FROM ${REPO}:${VERSION}@sha256:${STALE} AS base\n`)
    commit()
    const { status, output } = run()
    expect(status).toBe(0)
    expect(output).toContain('digests current')
  })
})
