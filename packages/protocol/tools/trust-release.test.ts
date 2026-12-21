// @suite: repo
/**
 * The release boundary, run where a release is produced (#3069).
 *
 * Publishing is local — CI never ships — so the sign-off that used to be asked
 * of every PR is asked here instead: the release PR and the release tag. If
 * the trust snapshot at the release candidate differs from the last release's
 * and no recorded sign-off names its digest, this test is red, the release PR
 * cannot merge, and no GitHub Release is cut from it. On every other run it
 * proves only that the check is wired (the verdict logic itself is covered in
 * trust-snapshot.test.ts).
 *
 * Where the check RUNS is what makes it worth anything (#3189): from the candidate's own tree it is the
 * candidate judging itself, so the release scripts and CI run it from the last release's tree
 * (`scripts/release/trust-check.sh`). The last describe block here proves that with a deliberately weakened
 * candidate, in both modes the ledger can be in.
 *
 * Needs tags: a shallow checkout cannot find the previous release, and says so
 * instead of guessing (`previousReleaseTag`). So nothing here that is not the
 * release run itself depends on the ambient checkout's history — CI checks out
 * shallow with no tags. The tag lookup is proven in repositories this file
 * builds, with exactly the tags each assertion is about.
 */
import { describe, expect, test } from 'bun:test'
import { isReleaseCandidate, previousReleaseTag, runReleaseCheck } from './trust-snapshot-cli'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  RELEASE_CONTROL_FILES, TRUST_INPUT_PREFIXES, TrustExtractionError, controlDelta, fsReader, extractTrustSnapshot, gitReader, readLedger,
  snapshotDigest, SIGNOFF_LEDGER_PATH,
} from './trust-snapshot'

const REAL = resolve(import.meta.dir, '..', '..', '..')

/** A git runner bound to one directory, with an identity so commits work on any host. */
function gitIn(dir: string): (...a: string[]) => string {
  return (...a: string[]): string => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
}

const WRAPPER = 'scripts/release/trust-check.sh'

/** A fresh repository holding the real tree's trust inputs, at package version `version`. With `ledger` it also
 *  holds the real release-control files (the tool that judges a release) and that ledger — a repository whose
 *  baseline release carries a working check. */
function repoWithTrustInputs(version: string, ledger?: unknown): { dir: string; run: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'trust-release-'))
  const files = fsReader(REAL).list(TRUST_INPUT_PREFIXES)
  if (ledger !== undefined) files.push(...RELEASE_CONTROL_FILES.filter((f) => f !== SIGNOFF_LEDGER_PATH), WRAPPER)
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    cpSync(join(REAL, f), join(dir, f))
  }
  if (ledger !== undefined) {
    mkdirSync(dirname(join(dir, SIGNOFF_LEDGER_PATH)), { recursive: true })
    writeFileSync(join(dir, SIGNOFF_LEDGER_PATH), JSON.stringify(ledger))
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }))
  const run = gitIn(dir)
  run('init', '-q', '-b', 'main')
  run('add', '-A')
  run('commit', '-q', '-m', 'initial')
  return { dir, run }
}

describe('the release candidate check', () => {
  test('recognises the release PR and a release tag push — and nothing else', () => {
    expect(isReleaseCandidate({ GITHUB_HEAD_REF: 'release' })).toBe(true)
    expect(isReleaseCandidate({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.22.0' })).toBe(true)
    expect(isReleaseCandidate({ GITHUB_HEAD_REF: 'fleet/shared/3069' })).toBe(false)
    expect(isReleaseCandidate({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'nightly' })).toBe(false)
    expect(isReleaseCandidate({})).toBe(false)
  })

  test('the previous release is a whole release tag, never a per-platform one', () => {
    const { dir, run } = repoWithTrustInputs('1.1.0')
    run('tag', 'v1.0.0')
    writeFileSync(join(dir, 'later.txt'), 'later\n')
    run('add', '-A')
    run('commit', '-q', '-m', 'later')
    // Newer than v1.0.0, on a later commit, and the first thing `--sort=-v:refname` lists — but per-platform.
    run('tag', 'v1.0.5-android')
    run('tag', 'v1.0.5-ios')
    // The candidate is a commit after them, so "not the candidate's own commit" cannot be what excludes them.
    writeFileSync(join(dir, 'candidate.txt'), 'candidate\n')
    run('add', '-A')
    run('commit', '-q', '-m', 'candidate')
    expect(previousReleaseTag('HEAD', dir)).toBe('v1.0.0')
  })

  test('a shallow clone with no release tags is refused by name, never answered with "no previous release"', () => {
    const { dir, run } = repoWithTrustInputs('1.1.0')
    run('tag', 'v1.0.0')
    writeFileSync(join(dir, 'later.txt'), 'later\n')
    run('add', '-A')
    run('commit', '-q', '-m', 'later')
    const shallow = mkdtempSync(join(tmpdir(), 'trust-release-shallow-'))
    gitIn(tmpdir())('clone', '-q', '--depth', '1', '--no-tags', pathToFileURL(dir).href, shallow)
    expect(gitIn(shallow)('rev-parse', '--is-shallow-repository')).toBe('true')
    expect(() => previousReleaseTag('HEAD', shallow)).toThrow(TrustExtractionError)
    expect(() => previousReleaseTag('HEAD', shallow)).toThrow(/shallow clone with no release tags.*fetch --unshallow --tags/)
    // …and the release check, which is what an operator actually runs, surfaces the same refusal.
    expect(() => runReleaseCheck({ root: shallow, candidate: 'HEAD' })).toThrow(/shallow clone with no release tags/)
  })

  test('a full clone with no release tags at all is a first release, not an error', () => {
    const { dir } = repoWithTrustInputs('0.1.0')
    expect(previousReleaseTag('HEAD', dir)).toBeUndefined()
  })

  const candidate = isReleaseCandidate(process.env)
  test.skipIf(!candidate)('THIS run produces a release: judged by the last release\'s own check, which passes or records', () => {
    // Through the wrapper, not `runReleaseCheck()`: that would be this checkout's own CLI judging this checkout.
    const r = spawnSync('bash', [join(REAL, WRAPPER), '--candidate', 'HEAD'], { cwd: REAL, encoding: 'utf8' })
    const out = `${r.stdout}\n${r.stderr}`
    expect(out, 'no previous release found — fetch tags').not.toMatch(/against \(no previous release\)/)
    expect(out, 'the check printed no verdict, so it evaluated nothing').toMatch(/^trust release check against v/m)
    expect(r.status, out).toBe(0)
  }, 600_000)

  test.skipIf(candidate)('a non-release run still evaluates the check end to end on this checkout', () => {
    // Not a gate here (a PR may legitimately move the snapshot); it proves the
    // extractor over the working tree, the git-object reader and the ledger all
    // run on this checkout. The baseline is named explicitly — HEAD exists on
    // any clone, shallow or not — because the tag lookup is proven above, in
    // repositories that carry the tags it is about.
    const { against, verdict } = runReleaseCheck({ against: 'HEAD' })
    expect(against).toBe('HEAD')
    expect(verdict.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(typeof verdict.ok).toBe('boolean')
  })
})

// ---------------------------------------------------------------------------
// End to end, in a repo of its own: the whole boundary, with a real tag and a real ledger.
// ---------------------------------------------------------------------------

describe('the release boundary, end to end in a throwaway repo', () => {
  const real = REAL
  // The tree is the NEXT release (1.1.0); v1.0.0 is the one before it.
  // The baseline release enforces, as every release after M3 will.
  const { dir, run } = repoWithTrustInputs('1.1.0', { enforcement: 'enforce', signoffs: [] })
  run('tag', 'v1.0.0')
  run('tag', 'v1.0.0-android') // a per-platform tag must not be mistaken for the previous release

  const manifest = join(dir, 'apps/android/app/src/main/AndroidManifest.xml')
  const commit = (msg: string): void => {
    run('add', '-A')
    run('commit', '-q', '-m', msg)
  }

  test('no trust change between releases: no sign-off asked for', () => {
    writeFileSync(join(dir, 'apps/ios/Sources/Unrelated.swift'), 'import Foundation\nstruct Unrelated {}\n')
    commit('ordinary work')
    const { against, verdict } = runReleaseCheck({ root: dir, candidate: 'HEAD' })
    expect(against).toBe('v1.0.0')
    expect(verdict.ok).toBe(true)
    expect(verdict.changed).toBe(false)
  })

  // Every test below runs at most ONE end-to-end release check (two full snapshot extractions plus the git
  // reads). One check is ~1.1s on an idle runner and ~1.9s on a busy one, so three in a single test overran
  // bun's 5s per-test budget on loaded runners and ejected merge-queue entries (#3274). The sign-offs are
  // therefore one test each, in order, on the one repository; none of them asserts less than before.

  /** The digest the refusal below names: the one an operator is told to sign. */
  let named = ''

  test('cleartext re-enabled between releases: the release is refused, naming the digest to sign', () => {
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('<application', '<application android:usesCleartextTraffic="true"'))
    commit('re-enable cleartext')
    const { verdict } = runReleaseCheck({ root: dir, candidate: 'HEAD' })
    expect(verdict.ok).toBe(false)
    expect(verdict.diff.join('\n')).toMatch(/usesCleartextTraffic/)
    expect(verdict.reason).toContain(verdict.digest)
    named = verdict.digest
  })

  test('the digest the refusal names is the candidate tree\'s own trust snapshot, extracted independently', () => {
    expect(named, 'the refusal above did not run, so there is no digest to sign').toMatch(/^[0-9a-f]{64}$/)
    expect(named).toBe(snapshotDigest(extractTrustSnapshot(fsReader(dir))))
  })

  const signOff = (msg: string, digest: string, signedBy: string): void => {
    writeFileSync(join(dir, SIGNOFF_LEDGER_PATH), JSON.stringify({ enforcement: 'enforce', signoffs: [{ digest, signedBy, signedAt: '2026-11-26T00:00:00Z' }] }))
    commit(msg)
  }

  test('a sign-off recorded in the candidate tree for ANOTHER digest does not let it ship', () => {
    signOff('sign-off for something else', '0'.repeat(64), 'rhonda-rodododo')
    expect(runReleaseCheck({ root: dir, candidate: 'HEAD' }).verdict.ok).toBe(false)
  })

  test('a sign-off for THAT digest by someone who is not an approver does not let it ship', () => {
    signOff('sign-off by the fleet', named, 'llamenos-auto')
    expect(runReleaseCheck({ root: dir, candidate: 'HEAD' }).verdict.ok).toBe(false)
  })

  test('a sign-off recorded in the candidate tree for THAT digest, by an approver, lets it ship', () => {
    signOff('sign-off by the operator', named, 'rhonda-rodododo')
    const { verdict } = runReleaseCheck({ root: dir, candidate: 'HEAD' })
    expect(verdict.ok).toBe(true)
    expect(verdict.changed).toBe(true)
    expect(verdict.digest).toBe(named)
  })

  test('a forged HIGHER tag is never the baseline: only versions strictly below the candidate count', () => {
    run('tag', 'v9.9.9') // cut by someone with tag access, on the weakened tree, to make the weakening look like the status quo
    expect(previousReleaseTag('HEAD', dir)).toBe('v1.0.0')
  })

  test('the local publish scripts call the check before they sign or upload', () => {
    for (const f of ['scripts/release/sign-artifacts.sh', 'scripts/release/promote-release.sh']) {
      const text = readFileSync(join(real, f), 'utf8')
      // …through the wrapper that runs the LAST RELEASE'S tool, never the candidate's own CLI (#3189).
      const call = text.indexOf('trust-check.sh" --candidate "v${VERSION}"')
      expect(call, `${f} does not run the trust release check from the baseline's tree`).toBeGreaterThan(0)
      expect(text, `${f} runs the candidate's own CLI to judge the candidate`).not.toContain('trust-snapshot-cli.ts')
      // …and it must come before the first step that makes an artifact leave the machine.
      expect(call).toBeLessThan(text.indexOf(f.includes('sign') ? 'echo "=== Signing artifacts' : 'echo "=== Promoting'))
    }
  })
})

// ---------------------------------------------------------------------------
// The check is judged by the BASELINE's tree, in both modes (#3189).
// ---------------------------------------------------------------------------

const REAL_NODE_MODULES = join(REAL, 'node_modules')
const signedAt = '2026-11-29T00:00:00Z'

/** The wrapper, run from the throwaway repo's own copy, with the real dependencies linked into the baseline export. */
function wrapper(dir: string, ...args: string[]): { status: number | null; out: string } {
  return wrapperFrom({ cwd: dir }, dir, ...args)
}

/** The wrapper run from `cwd` (the caller's directory, which need not be the repository), with `tmp` as its
 *  TMPDIR so a test can see whether the baseline export it makes there is removed. */
function wrapperFrom(where: { cwd: string; tmp?: string }, dir: string, ...args: string[]): { status: number | null; out: string } {
  const r = spawnSync('bash', [join(dir, WRAPPER), ...args], {
    cwd: where.cwd, encoding: 'utf8',
    env: { ...process.env, TRUST_CHECK_NODE_MODULES: REAL_NODE_MODULES, ...(where.tmp === undefined ? {} : { TMPDIR: where.tmp }) },
  })
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}

/** The baseline exports the wrapper left behind in `tmp`: none, once it has exited. */
const leftoverExports = (tmp: string): string[] => readdirSync(tmp).filter((n) => n.startsWith('trust-baseline-'))

const TOOL = 'packages/protocol/tools/trust-snapshot.ts'

/** The extractor with its release verdict gutted: every release is ok, and nothing is ever missing. */
function weakenVerdict(dir: string): void {
  const path = join(dir, TOOL)
  const text = readFileSync(path, 'utf8')
  const weak = text
    .replace("const recordedOnly = mode === 'record' && missing.length > 0", 'const recordedOnly = false')
    .replace("const ok = missing.length === 0 || mode === 'record'", 'const ok = true')
  if (weak === text) throw new Error('the weakening no longer applies — update this test with the code it weakens')
  writeFileSync(path, weak)
}

function weakenedCandidate(ledger: unknown): { dir: string; run: (...a: string[]) => string } {
  const repo = repoWithTrustInputs('1.1.0', ledger)
  repo.run('tag', 'v1.0.0')
  weakenVerdict(repo.dir)
  repo.run('add', '-A')
  repo.run('commit', '-q', '-m', 'weaken the verdict')
  return repo
}

describe('the baseline judges the candidate: a weakened extractor cannot pass its own check', () => {
  test('record mode: the weakening is reported with both digests, the record carries them, and the check exits 0', () => {
    const { dir } = weakenedCandidate({ enforcement: 'record', signoffs: [] })
    const record = join(dir, 'record.json')
    const r = wrapper(dir, '--candidate', 'HEAD', '--record', record)
    const delta = controlDelta(gitReader(dir, 'v1.0.0'), gitReader(dir, 'HEAD'))
    expect(delta.changed).toBe(true)
    expect(r.status, r.out).toBe(0)
    expect(r.out).toMatch(/trust release check against v1\.0\.0: RECORDED/)
    expect(r.out).toContain(`anchors-sha256:${delta.digest}`)
    expect(r.out).toContain(`~ ${TOOL}`)
    expect(r.out).toMatch(/trust snapshot digest: [0-9a-f]{64} \(unchanged\)/)
    // Judged by the baseline's tree, not bootstrapped.
    expect(r.out).toMatch(/with the check from v1\.0\.0's tree/)
    expect(r.out).not.toMatch(/bootstrap/)
    const rec = JSON.parse(readFileSync(record, 'utf8')) as {
      mode: string; outcome: string; judgedBy: string; releaseControl: { anchorsSha256: string; changed: boolean; files: string[] }
      trustSnapshot: { digest: string }; missing: string[]
    }
    expect(rec.mode).toBe('record')
    expect(rec.outcome).toBe('recorded')
    expect(rec.judgedBy).toBe('the baseline release tree')
    expect(rec.releaseControl).toMatchObject({ changed: true, anchorsSha256: delta.digest })
    expect(rec.releaseControl.files.join('\n')).toContain(TOOL)
    expect(rec.trustSnapshot.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(rec.missing.join('\n')).toContain(delta.digest)
  }, 120_000)

  test('a RELATIVE --record is written where the caller ran the check, not into the baseline export it deletes', () => {
    // release.yml passes `--record trust-release-record.json`, relative, from the workspace. The wrapper runs the
    // baseline's CLI from inside a temporary export of the baseline's tree and deletes that export on exit, so a
    // record path left relative lands in the export and is lost — and in record mode the check still exits 0.
    const { dir } = weakenedCandidate({ enforcement: 'record', signoffs: [] })
    const work = mkdtempSync(join(tmpdir(), 'trust-release-caller-'))
    const tmp = mkdtempSync(join(tmpdir(), 'trust-release-tmp-'))
    mkdirSync(join(work, 'out'))
    const r = wrapperFrom({ cwd: work, tmp }, dir, '--candidate', 'HEAD', '--record', 'out/record.json')
    expect(r.status, r.out).toBe(0)
    expect(r.out).toMatch(/with the check from v1\.0\.0's tree/)
    const recordPath = join(work, 'out', 'record.json')
    expect(existsSync(recordPath), `no record at ${recordPath}:\n${r.out}`).toBe(true)
    const rec = JSON.parse(readFileSync(recordPath, 'utf8')) as { judgedBy: string; outcome: string; releaseControl: { changed: boolean } }
    expect(rec.judgedBy).toBe('the baseline release tree')
    expect(rec.outcome).toBe('recorded')
    expect(rec.releaseControl.changed).toBe(true)
    // Not resolved against the repository either: the caller's directory is the only right place.
    expect(existsSync(join(dir, 'out', 'record.json'))).toBe(false)
    // …and the export is gone once the baseline has answered.
    expect(leftoverExports(tmp)).toEqual([])
  }, 120_000)

  test('sign-artifacts.sh given a RELATIVE work dir and key signs the release record it asked the check to write', () => {
    // The operator's form: `sign-artifacts.sh llamenos-release-v1.1.0 release.key` from the directory holding both.
    const { dir, run } = repoWithTrustInputs('1.1.0', { enforcement: 'record', signoffs: [] })
    for (const f of ['scripts/release/sign-artifacts.sh', 'apps/desktop/tauri.conf.json']) {
      mkdirSync(dirname(join(dir, f)), { recursive: true })
      cpSync(join(REAL, f), join(dir, f))
    }
    run('add', '-A')
    run('commit', '-qm', 'the signing script')
    run('tag', 'v1.0.0')
    writeFileSync(join(dir, 'apps/ios/Sources/Unrelated.swift'), 'import Foundation\nstruct Unrelated {}\n')
    run('add', '-A')
    run('commit', '-qm', 'ordinary work')
    run('tag', 'v1.1.0')

    // A stand-in minisign that refuses a key, pubkey or message path that does not exist, so a path resolved
    // against the wrong directory fails here instead of passing.
    const bin = mkdtempSync(join(tmpdir(), 'trust-release-bin-'))
    writeFileSync(join(bin, 'minisign'), [
      '#!/usr/bin/env bash',
      'mode=""; msg=""',
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    -S|-V) mode="$1"; shift ;;',
      '    -s|-p) [ -f "$2" ] || { echo "minisign: no such file: $2" >&2; exit 1; }; shift 2 ;;',
      '    -m) msg="$2"; shift 2 ;;',
      '    -t) shift 2 ;;',
      '    *) shift ;;',
      '  esac',
      'done',
      '[ -f "$msg" ] || { echo "minisign: no such file: $msg" >&2; exit 1; }',
      '[ "$mode" = -S ] && echo signed > "$msg.minisig"',
      'exit 0',
      '',
    ].join('\n'))
    chmodSync(join(bin, 'minisign'), 0o755)

    const work = mkdtempSync(join(tmpdir(), 'trust-release-caller-'))
    const tmp = mkdtempSync(join(tmpdir(), 'trust-release-tmp-'))
    const releaseDir = join(work, 'llamenos-release-v1.1.0')
    mkdirSync(releaseDir)
    writeFileSync(join(releaseDir, 'CHECKSUMS.txt'), 'deadbeef  llamenos.AppImage\n')
    writeFileSync(join(work, 'release.key'), 'not a real key\n')

    const r = spawnSync('bash', [join(dir, 'scripts/release/sign-artifacts.sh'), 'llamenos-release-v1.1.0', 'release.key'], {
      cwd: work, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, TRUST_CHECK_NODE_MODULES: REAL_NODE_MODULES },
    })
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(0)
    expect(out).toMatch(/with the check from v1\.0\.0's tree/)
    const rec = JSON.parse(readFileSync(join(releaseDir, 'trust-release-record.json'), 'utf8')) as { judgedBy: string; candidate: string }
    expect(rec.judgedBy).toBe('the baseline release tree')
    expect(rec.candidate).toBe('v1.1.0')
    // The record is signed with the artifacts — the point of writing it there.
    expect(existsSync(join(releaseDir, 'trust-release-record.json.minisig')), out).toBe(true)
    expect(existsSync(join(releaseDir, 'CHECKSUMS.txt.minisig')), out).toBe(true)
    expect(out).toContain('VERIFIED: trust-release-record.json')
    expect(leftoverExports(tmp)).toEqual([])
  }, 180_000)

  test('enforce mode: the same candidate is refused until the ledger names the control-file digest — and the refusal is the BASELINE\'s', () => {
    const { dir, run } = weakenedCandidate({ enforcement: 'enforce', signoffs: [] })
    // The candidate's own code, run as the candidate, says all is well: that is the whole problem.
    const own = spawnSync('bun', [join(dir, 'packages/protocol/tools/trust-snapshot-cli.ts'), 'release-check', '--root', dir, '--candidate', 'HEAD', '--against', 'v1.0.0'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: REAL_NODE_MODULES },
    })
    expect(own.status, `${own.stdout}${own.stderr}`).toBe(0)

    const refused = wrapper(dir, '--candidate', 'HEAD')
    expect(refused.status, refused.out).toBe(1)
    expect(refused.out).toMatch(/trust release check against v1\.0\.0: REFUSED/)
    const delta = controlDelta(gitReader(dir, 'v1.0.0'), gitReader(dir, 'HEAD'))
    expect(refused.out).toContain(`no sign-off names anchors-sha256:${delta.digest}`)

    // A sign-off for something else, or by the fleet, does not clear it…
    const ledger = join(dir, SIGNOFF_LEDGER_PATH)
    const doc = (e: unknown[]) => JSON.stringify({ enforcement: 'enforce', signoffs: e })
    writeFileSync(ledger, doc([{ anchorsSha256: '0'.repeat(64), signedBy: 'rhonda-rodododo', signedAt }]))
    run('commit', '-aqm', 'sign-off for another digest')
    expect(wrapper(dir, '--candidate', 'HEAD').status).toBe(1)
    writeFileSync(ledger, doc([{ anchorsSha256: delta.digest, signedBy: 'llamenos-auto', signedAt }]))
    run('commit', '-aqm', 'sign-off by the fleet')
    expect(wrapper(dir, '--candidate', 'HEAD').status).toBe(1)

    // …one by the approver naming the digest does. Appending it changed no release-control digest.
    writeFileSync(ledger, doc([{ anchorsSha256: delta.digest, signedBy: 'rhonda-rodododo', signedAt }]))
    run('commit', '-aqm', 'sign-off by the operator')
    expect(controlDelta(gitReader(dir, 'v1.0.0'), gitReader(dir, 'HEAD')).digest).toBe(delta.digest)
    const ok = wrapper(dir, '--candidate', 'HEAD')
    expect(ok.status, ok.out).toBe(0)
    expect(ok.out).toMatch(/trust release check against v1\.0\.0: OK/)
    expect(ok.out).toContain('is signed off by rhonda-rodododo')
  }, 180_000)

  test('`trust:signoff` records the control-file sign-off the check asks for, and refuses a digest that names neither thing', () => {
    const { dir, run } = weakenedCandidate({ enforcement: 'enforce', signoffs: [] })
    const cli = join(dir, 'packages/protocol/tools/trust-snapshot-cli.ts')
    const sign = (...args: string[]) => spawnSync('bun', [cli, 'signoff', ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: REAL_NODE_MODULES, TRUST_SIGNOFF_AS: 'rhonda-rodododo' },
    })
    const delta = controlDelta(gitReader(dir, 'v1.0.0'), fsReader(dir))
    const wrong = sign('0'.repeat(64), '--from', 'v1.0.0')
    expect(wrong.status).toBe(1)
    expect(wrong.stderr).toMatch(/refusing: the digest must name THIS tree's snapshot .* or the release-control change since v1\.0\.0 \(anchors-sha256:/)
    const fleet = spawnSync('bun', [cli, 'signoff', delta.digest, '--from', 'v1.0.0'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: REAL_NODE_MODULES, TRUST_SIGNOFF_AS: 'llamenos-auto' },
    })
    expect(fleet.status).toBe(1)
    expect(fleet.stderr).toMatch(/signing is a human act/)
    const done = sign(delta.digest, '--from', 'v1.0.0')
    expect(done.status, done.stderr).toBe(0)
    const ledger = readLedger(JSON.parse(readFileSync(join(dir, SIGNOFF_LEDGER_PATH), 'utf8')))
    expect(ledger.enforcement).toBe('enforce')
    expect(ledger.signoffs).toMatchObject([{ anchorsSha256: delta.digest, signedBy: 'rhonda-rodododo' }])
    run('commit', '-aqm', 'record the sign-off')
    // …and what it wrote is what clears the release: appending it changed no release-control digest.
    const r = wrapper(dir, '--candidate', 'HEAD')
    expect(r.status, r.out).toBe(0)
  }, 180_000)

  test('flipping `enforce` back to `record` in the candidate is refused by an enforcing baseline', () => {
    const { dir, run } = repoWithTrustInputs('1.1.0', { enforcement: 'enforce', signoffs: [] })
    run('tag', 'v1.0.0')
    writeFileSync(join(dir, SIGNOFF_LEDGER_PATH), JSON.stringify({ enforcement: 'record', signoffs: [] }))
    run('commit', '-aqm', 'record mode')
    // The candidate alone sees a ledger that asks for nothing…
    expect(runReleaseCheck({ root: dir, candidate: 'HEAD', against: 'v1.0.0' }).verdict.mode).toBe('enforce')
    // …and the baseline holds the line: the ledger is a control file, so the flip needs its own sign-off.
    const r = wrapper(dir, '--candidate', 'HEAD')
    expect(r.status, r.out).toBe(1)
    expect(r.out).toMatch(/REFUSED/)
    expect(r.out).toContain(`~ ${SIGNOFF_LEDGER_PATH}`)
  }, 120_000)

  test('a baseline that predates the baseline-run check is bootstrapped: recorded by the candidate, never enforced', () => {
    // v1.0.0 carries no trust CLI at all, as every release before this mechanism.
    const { dir, run } = repoWithTrustInputs('1.1.0')
    run('tag', 'v1.0.0')
    cpSync(join(REAL, WRAPPER), join(dir, WRAPPER), { recursive: true })
    for (const f of RELEASE_CONTROL_FILES.filter((x) => x !== SIGNOFF_LEDGER_PATH)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true })
      cpSync(join(REAL, f), join(dir, f))
    }
    mkdirSync(dirname(join(dir, SIGNOFF_LEDGER_PATH)), { recursive: true })
    writeFileSync(join(dir, SIGNOFF_LEDGER_PATH), JSON.stringify({ enforcement: 'record', signoffs: [] }))
    run('add', '-A')
    run('commit', '-qm', 'the mechanism lands')
    // The wrapper finds no CLI in v1.0.0's export. The candidate's own CLI needs its dependencies, so give it them.
    symlinkSync(REAL_NODE_MODULES, join(dir, 'node_modules'))
    // Run from somewhere that is not the repository, with a relative record: bootstrapping runs the CLI from the
    // repository root, and the record must still land where the caller asked. The export the wrapper made of
    // v1.0.0 before finding no CLI in it is removed too.
    const work = mkdtempSync(join(tmpdir(), 'trust-release-caller-'))
    const tmp = mkdtempSync(join(tmpdir(), 'trust-release-tmp-'))
    const r = wrapperFrom({ cwd: work, tmp }, dir, '--candidate', 'HEAD', '--record', 'record.json')
    expect(r.status, r.out).toBe(0)
    expect(r.out).toMatch(/bootstrap/)
    expect(r.out).toMatch(/RECORDED|OK/)
    const rec = JSON.parse(readFileSync(join(work, 'record.json'), 'utf8')) as { judgedBy: string }
    expect(rec.judgedBy).toMatch(/^the candidate/)
    expect(existsSync(join(dir, 'record.json'))).toBe(false)
    expect(leftoverExports(tmp)).toEqual([])
    // Enforcement the candidate performs on itself is no enforcement: bootstrap refuses to enforce.
    writeFileSync(join(dir, SIGNOFF_LEDGER_PATH), JSON.stringify({ enforcement: 'enforce', signoffs: [] }))
    run('commit', '-aqm', 'enforce too early')
    const refused = wrapper(dir, '--candidate', 'HEAD')
    expect(refused.status, refused.out).toBe(1)
    expect(refused.out).toMatch(/cut a release in record mode first/)
  }, 180_000)

  test('the first enforcing release needs an attestation of the baseline: a sign-off over the control change from a reviewed point', () => {
    const { dir, run } = repoWithTrustInputs('1.1.0', { enforcement: 'record', signoffs: [] })
    const reviewed = run('rev-parse', 'HEAD')
    // A control file changes in record mode, unreviewed, and a release is cut.
    writeFileSync(join(dir, TOOL), `${readFileSync(join(dir, TOOL), 'utf8')}\n// changed in record mode, never read by a human\n`)
    run('commit', '-aqm', 'unreviewed control change')
    run('tag', 'v1.0.0')
    const attested = controlDelta(gitReader(dir, reviewed), gitReader(dir, 'v1.0.0')).digest
    const ledger = join(dir, SIGNOFF_LEDGER_PATH)
    const write = (extra: Record<string, unknown>, signoffs: unknown[]) => writeFileSync(ledger, JSON.stringify({ enforcement: 'enforce', ...extra, signoffs }))
    const entry = (d: string) => ({ anchorsSha256: d, signedBy: 'rhonda-rodododo', signedAt })

    // `enforce` with no named baseline: refused.
    write({}, [])
    run('commit', '-aqm', 'enforce, no baseline')
    expect(wrapper(dir, '--candidate', 'HEAD').out).toMatch(/names no "enforcementBaseline"/)

    // …a named baseline with no sign-off over reviewed→baseline: refused, naming the digest to sign.
    write({ enforcementBaseline: { tag: 'v1.0.0', reviewed } }, [])
    run('commit', '-aqm', 'enforce, unsigned baseline')
    const unsigned = wrapper(dir, '--candidate', 'HEAD')
    expect(unsigned.status, unsigned.out).toBe(1)
    expect(unsigned.out).toContain(`anchors-sha256:${attested}`)

    // …signed for it AND for the ledger change itself (record → enforce is a release-control change): cleared.
    const first = controlDelta(gitReader(dir, 'v1.0.0'), gitReader(dir, 'HEAD')).digest
    write({ enforcementBaseline: { tag: 'v1.0.0', reviewed } }, [entry(attested), entry(first)])
    run('commit', '-aqm', 'attested')
    const ok = wrapper(dir, '--candidate', 'HEAD')
    expect(ok.status, ok.out).toBe(0)
    expect(ok.out).toContain('is attested by rhonda-rodododo')
  }, 180_000)
})

describe('the ledger parser', () => {
  test('rejects any enforcement value but record and enforce, and unknown keys; absent means record', () => {
    expect(readLedger({ signoffs: [] }).enforcement).toBe('record')
    expect(readLedger({ enforcement: 'enforce', signoffs: [] }).enforcement).toBe('enforce')
    for (const bad of ['off', 'Enforce', '', true, null, 1]) {
      expect(() => readLedger({ enforcement: bad, signoffs: [] }), `accepted ${JSON.stringify(bad)}`).toThrow(/"enforcement" must be "record" or "enforce"/)
    }
    expect(() => readLedger({ signoffs: [], mode: 'enforce' })).toThrow(/unknown key/)
    expect(() => readLedger({ enforcement: 'enforce', enforcementBaseline: { tag: 'v1.0.0' }, signoffs: [] })).toThrow(/enforcementBaseline/)
  })
})
