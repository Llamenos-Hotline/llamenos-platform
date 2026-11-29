#!/usr/bin/env bun
/**
 * Trust snapshot CLI (#3069).
 *
 *   bun run trust:snapshot             rewrite packages/protocol/trust.snapshot.json from the tree
 *   bun run trust:check                fail if the committed snapshot is not what the tree extracts to
 *   bun run trust:diff <base> [head]   what changed between two git revisions (head defaults to the working tree)
 *   bun run trust:release-check        the release verdict, run FROM THE LAST RELEASE'S TREE (scripts/release/trust-check.sh):
 *                                      `record` mode (the ledger's default, until M3) prints what changed and
 *                                      exits 0; `enforce` mode refuses unless a recorded sign-off names the digests
 *   bun run trust:control-diff [<against> [<head>]]
 *                                      the release-control files that changed, and the digest a sign-off names
 *   bun run trust:signoff <digest>     record YOUR sign-off for a digest (a human act; never run by an agent)
 *   trust-snapshot-cli compare --root <repo> <base> <head>
 *                                      for the fleet gate: reads the changed-file list (a JSON array) on
 *                                      stdin and prints, as JSON, the `TrustSnapshotChange` from the merge
 *                                      base of <base> and <head> to <head> — `null` when no changed file is
 *                                      one the extractor reads
 *
 * `release-check` options:
 *   `--candidate <git-ref>`  the tree the artifact is built from (default: the working tree) — the local
 *                            release scripts pass the release tag, so what is checked is what was built;
 *   `--against <git-ref>`    the last release (default: the latest `v*` tag reachable from the candidate
 *                            whose commit is not the candidate itself);
 *   `--root <repo>`          the repository holding both revisions (default: the repo this file is in). The
 *                            baseline run points it at the real repository from an EXPORT of the baseline's
 *                            tree, so the candidate's objects are read as data and none of its code runs;
 *   `--record <file>`        write the release record (what changed, both digests, the verdict) as JSON;
 *   `--bootstrap`            this run is the candidate's own tool, because the baseline predates this check;
 *   `--probe`                print `trust-baseline-check/1` and exit: how `trust-check.sh` tells a baseline
 *                            that can judge a candidate from one that cannot.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  SIGNOFF_LEDGER_PATH, SNAPSHOT_PATH, TRUST_SIGNOFF_APPROVERS, TrustExtractionError, compareTrustSnapshots, controlDelta, diffSnapshots,
  extractTrustSnapshot, fsReader, gitReader, ledgerOf, readLedger, releaseVerdict, resolveMode, serializeSnapshot, snapshotDigest,
  touchesTrustInputs, type ReleaseVerdict, type TrustLedger, type TrustSnapshot, type TrustSnapshotChange,
} from './trust-snapshot'

const ROOT = resolve(import.meta.dirname, '..', '..', '..')

const git = (root: string, ...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/
const semverOf = (v: string): [number, number, number] | undefined => {
  const m = SEMVER.exec(v)
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])]
}
const semverLess = (a: [number, number, number], b: [number, number, number]): boolean =>
  a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2]

/** The version the candidate is: its own tag name, or the `package.json` version of its tree. */
function candidateVersion(ref: string, root: string): [number, number, number] | undefined {
  const fromTag = semverOf(ref)
  if (fromTag !== undefined) return fromTag
  try {
    const pkg = JSON.parse(execFileSync('git', ['-C', root, 'show', `${ref}:package.json`], { encoding: 'utf8' })) as { version?: string }
    return semverOf(pkg.version ?? '')
  } catch {
    return undefined
  }
}

/**
 * The previous release: the newest whole `vX.Y.Z` tag reachable from `ref` whose version is STRICTLY LOWER
 * than the candidate's and whose commit is not the candidate. Tags are mutable, so the baseline is never
 * "the newest tag" — a forged high tag cannot be chosen as the baseline for a lower candidate. (Protecting
 * `v*` tags in the repository settings is still the control that stops a tag being moved.) Throws when the
 * answer cannot be trusted: a shallow clone with no tags reads as "no previous release", which would turn
 * an unchanged snapshot into a demand for a sign-off — or hide a changed one.
 */
export function previousReleaseTag(ref = 'HEAD', root = ROOT): string | undefined {
  const head = git(root, 'rev-parse', `${ref}^{commit}`)
  // Whole releases only: `v0.21.25`, not the per-platform `v0.21.25-android` tags cut beside it.
  const tags = git(root, 'tag', '--merged', ref, '--list', 'v[0-9]*', '--sort=-v:refname').split('\n').filter((t) => SEMVER.test(t))
  if (tags.length === 0 && git(root, 'rev-parse', '--is-shallow-repository') === 'true') {
    throw new TrustExtractionError(
      'this is a shallow clone with no release tags, so the previous release cannot be found — fetch with full history and tags (git fetch --unshallow --tags) and re-run',
    )
  }
  const own = candidateVersion(ref, root)
  return tags.find((t) => {
    const v = semverOf(t) as [number, number, number]
    return (own === undefined || semverLess(v, own)) && git(root, 'rev-parse', `${t}^{commit}`) !== head
  })
}

/** True for the two CI contexts that PRODUCE a release: the release PR and a release tag push. */
export function isReleaseCandidate(env: Record<string, string | undefined>): boolean {
  return env['GITHUB_HEAD_REF'] === 'release' || (env['GITHUB_REF_TYPE'] === 'tag' && /^v\d/.test(env['GITHUB_REF_NAME'] ?? ''))
}

/** True when `rev` names a commit in the repository at `root`. */
function resolves(root: string, rev: string): boolean {
  try {
    git(root, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`)
    return true
  } catch {
    return false
  }
}

/**
 * The first enforcing release (#3189): the ledger sets `enforce` and the baseline's did not, so the tool that
 * will judge every later release is the baseline's — a tree whose release-control files may have changed in
 * `record` mode with no human having read them. A human therefore signs the control-file change from a point
 * they reviewed (`enforcementBaseline.reviewed`) to the release whose tree supplies that tool
 * (`enforcementBaseline.tag`). What this returns is that digest and every reason it cannot be checked.
 */
function attestationFor(root: string, ledger: TrustLedger, against: string | undefined): { digest: string; tag: string; reviewed: string; problems: string[] } {
  const eb = ledger.enforcementBaseline
  if (eb === undefined) {
    return { digest: '', tag: '', reviewed: '', problems: [`the ledger sets "enforcement": "enforce" but names no "enforcementBaseline" ({ "tag", "reviewed" })`] }
  }
  const problems: string[] = []
  if (semverOf(eb.tag) === undefined || !/^v/.test(eb.tag)) problems.push(`the baseline ${eb.tag} is not a whole release tag (vX.Y.Z)`)
  if (!resolves(root, eb.tag)) problems.push(`the baseline tag ${eb.tag} does not exist here`)
  if (!resolves(root, eb.reviewed)) problems.push(`the reviewed revision ${eb.reviewed} does not exist here`)
  if (problems.length === 0) {
    try {
      git(root, 'merge-base', '--is-ancestor', eb.reviewed, eb.tag)
    } catch {
      problems.push(`the reviewed revision ${eb.reviewed} is not an ancestor of ${eb.tag}`)
    }
  }
  if (problems.length === 0 && against !== undefined && eb.tag !== against && controlDelta(gitReader(root, eb.tag), gitReader(root, against)).changed) {
    problems.push(`the previous release ${against} changed release-control files since the attested baseline ${eb.tag}, so the attestation does not cover the tool that judges this release`)
  }
  if (problems.length > 0) return { digest: '', tag: eb.tag, reviewed: eb.reviewed, problems }
  return { digest: controlDelta(gitReader(root, eb.reviewed), gitReader(root, eb.tag)).digest, tag: eb.tag, reviewed: eb.reviewed, problems }
}

/**
 * The release verdict for building a client artifact from `candidate` (default: the working tree): its
 * snapshot against the last release's, the cumulative change to the release-control files, and the sign-offs
 * recorded in the candidate's own tree. WHERE this runs decides what it is worth: run from the candidate's own
 * tree it is the candidate judging itself, so the release scripts and CI run it from the last release's tree
 * (`scripts/release/trust-check.sh`), and `bootstrap` marks the one run that cannot be.
 */
export function runReleaseCheck(
  opts: { candidate?: string; against?: string; root?: string; bootstrap?: boolean } = {},
): { against: string | undefined; verdict: ReleaseVerdict } {
  const root = opts.root ?? ROOT
  const tree = opts.candidate === undefined ? fsReader(root) : gitReader(root, opts.candidate)
  const candidate = extractTrustSnapshot(tree)
  const against = opts.against ?? previousReleaseTag(opts.candidate ?? 'HEAD', root)
  const baseTree = against === undefined ? undefined : gitReader(root, against)
  const baseline = baseTree === undefined ? undefined : extractTrustSnapshot(baseTree)
  const ledger = ledgerOf(tree)
  const baseLedger = ledgerOf(baseTree)
  const mode = resolveMode(baseLedger, ledger)
  const transition = ledger.enforcement === 'enforce' && baseLedger.enforcement !== 'enforce'
  const unverifiable = mode === 'enforce' && (opts.bootstrap === true || baseTree === undefined)
    ? 'enforcement needs a previous release whose own check judges this one, and there is none that can: cut a release in record mode first'
    : undefined
  return {
    against,
    verdict: releaseVerdict({
      baseline, candidate, signoffs: ledger.signoffs, mode, control: controlDelta(baseTree, tree),
      ...(transition ? { attestation: attestationFor(root, ledger, against) } : {}),
      ...(unverifiable === undefined ? {} : { unverifiable }),
    }),
  }
}

/** What a release record carries: the evidence a later reader needs without re-running anything. */
export function releaseRecord(input: { candidate: string | undefined; against: string | undefined; bootstrap: boolean; verdict: ReleaseVerdict }): unknown {
  const v = input.verdict
  return {
    candidate: input.candidate ?? '(working tree)',
    against: input.against ?? null,
    judgedBy: input.bootstrap ? 'the candidate (the baseline predates the baseline-run check)' : 'the baseline release tree',
    mode: v.mode,
    outcome: !v.ok ? 'refused' : v.recordedOnly ? 'recorded' : 'ok',
    trustSnapshot: { changed: v.changed, digest: v.digest, baselineDigest: v.baselineDigest ?? null, diff: v.changed ? v.diff : [] },
    releaseControl: { changed: v.controlChanged, anchorsSha256: v.controlDigest, files: v.controlDiff },
    missing: v.missing,
    reason: v.reason,
  }
}

function loadLedger(): TrustLedger {
  const path = join(ROOT, SIGNOFF_LEDGER_PATH)
  return existsSync(path) ? readLedger(JSON.parse(readFileSync(path, 'utf8'))) : readLedger({ signoffs: [] })
}

/**
 * What the fleet gate shows about a PR's trust snapshot (`VerifyReport.trustSnapshot`, #3069): `null` when
 * no changed file is one the extractor reads, otherwise the comparison of the two revisions. Both sides are
 * read from git objects in `repo`, so the revision under judgement is data and none of its code runs. The
 * gate runs this in a child process rather than importing it: `orchestrator/src` imports nothing from
 * outside itself (the credential-boundary rail), and the child gets no credential-bearing environment.
 */
export function compareForGate(repo: string, base: string, head: string, changedFiles: readonly string[]): TrustSnapshotChange | null {
  if (!touchesTrustInputs(changedFiles)) return null
  let mergeBase: string
  try {
    mergeBase = git(repo, 'merge-base', base, head)
  } catch {
    mergeBase = ''
  }
  if (mergeBase === '') return { changed: false, changes: [], error: 'the merge base could not be resolved, so the trust snapshot could not be compared' }
  return compareTrustSnapshots(gitReader(repo, mergeBase), gitReader(repo, head))
}

function parseChangedFiles(stdin: string): string[] {
  const parsed: unknown = JSON.parse(stdin)
  if (!Array.isArray(parsed) || !parsed.every((f): f is string => typeof f === 'string')) {
    throw new Error('stdin must be a JSON array of changed file paths')
  }
  return parsed
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv
  const opt = (name: string): string | undefined => {
    const i = rest.indexOf(name)
    return i >= 0 ? rest[i + 1] : undefined
  }
  if (cmd === 'compare') {
    const root = opt('--root')
    const [base, head] = rest.filter((a, i) => a !== '--root' && rest[i - 1] !== '--root')
    if (root === undefined || base === undefined || head === undefined) {
      console.error('usage: trust-snapshot-cli compare --root <repo> <base-rev> <head-rev>  (changed files as a JSON array on stdin)')
      return 2
    }
    const changed = parseChangedFiles(readFileSync(0, 'utf8'))
    process.stdout.write(`${JSON.stringify(compareForGate(root, base, head, changed))}\n`)
    return 0
  }
  if (cmd === 'release-check') {
    if (rest.includes('--probe')) {
      console.log('trust-baseline-check/1')
      return 0
    }
    const candidate = opt('--candidate')
    const bootstrap = rest.includes('--bootstrap')
    const { against, verdict } = runReleaseCheck({ candidate, against: opt('--against'), root: opt('--root'), bootstrap })
    const word = !verdict.ok ? 'REFUSED' : verdict.recordedOnly ? 'RECORDED' : 'OK'
    console.log(`trust release check against ${against ?? '(no previous release)'}: ${word} — ${verdict.reason}`)
    console.log(`  mode: ${verdict.mode}${bootstrap ? ' (bootstrap: the baseline predates the baseline-run check, so this is the candidate\'s own tool)' : ''}`)
    console.log(`  trust snapshot digest: ${verdict.digest}${verdict.changed ? ' (changed)' : ' (unchanged)'}`)
    console.log(`  release-control digest: anchors-sha256:${verdict.controlDigest}${verdict.controlChanged ? ' (changed)' : ' (unchanged)'}`)
    if (verdict.changed) for (const l of verdict.diff) console.log(`  ${l}`)
    if (verdict.controlChanged) for (const l of verdict.controlDiff) console.log(`  ${l}`)
    const recordPath = opt('--record')
    if (recordPath !== undefined) {
      writeFileSync(recordPath, `${JSON.stringify(releaseRecord({ candidate, against, bootstrap, verdict }), null, 2)}\n`)
    }
    return verdict.ok ? 0 : 1
  }
  if (cmd === 'control-diff') {
    const [against, head] = rest.filter((a, i) => !a.startsWith('--') && !rest[i - 1]?.startsWith('--'))
    const from = against ?? previousReleaseTag('HEAD', ROOT)
    if (from === undefined) {
      console.error('usage: trust:control-diff [<against-rev> [<head-rev>]] — no previous release tag was found to compare against')
      return 2
    }
    const delta = controlDelta(gitReader(ROOT, from), head === undefined ? fsReader(ROOT) : gitReader(ROOT, head))
    console.log(delta.changed ? delta.files.join('\n') : `no release-control file changed since ${from}`)
    console.log(`anchors-sha256:${delta.digest}`)
    if (delta.changed) console.log(`read it with: git diff ${from} ${head ?? ''} -- ${[...delta.files.map((l) => l.split(' ')[1])].join(' ')}`)
    return 0
  }
  const tree: TrustSnapshot = extractTrustSnapshot(fsReader(ROOT))
  switch (cmd) {
    case 'snapshot': {
      writeFileSync(join(ROOT, SNAPSHOT_PATH), serializeSnapshot(tree))
      console.log(`wrote ${SNAPSHOT_PATH} (digest ${snapshotDigest(tree)})`)
      return 0
    }
    case 'check': {
      const path = join(ROOT, SNAPSHOT_PATH)
      const committed = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as TrustSnapshot) : undefined
      if (committed === undefined) {
        console.error(`${SNAPSHOT_PATH} does not exist — run: bun run trust:snapshot`)
        return 1
      }
      const diff = diffSnapshots(committed, tree)
      if (diff.length === 0 && readFileSync(path, 'utf8') === serializeSnapshot(tree)) {
        console.log(`trust snapshot is current (digest ${snapshotDigest(tree)})`)
        return 0
      }
      console.error(`${SNAPSHOT_PATH} is stale: the tree's trust configuration differs from the committed snapshot.`)
      for (const l of diff) console.error(`  ${l}`)
      console.error('Review the change above — it is what a release sign-off will be asked about — then run: bun run trust:snapshot')
      return 1
    }
    case 'diff': {
      const [base, head] = rest
      if (base === undefined) {
        console.error('usage: trust:diff <base-rev> [head-rev]')
        return 2
      }
      const a = extractTrustSnapshot(gitReader(ROOT, base))
      const b = head === undefined ? tree : extractTrustSnapshot(gitReader(ROOT, head))
      const diff = diffSnapshots(a, b)
      console.log(diff.length === 0 ? 'trust snapshot unchanged' : diff.join('\n'))
      return 0
    }
    case 'signoff': {
      const digest = rest[0]
      // A digest names one of two things a release asks about: this tree's trust snapshot, or the cumulative
      // change to the release-control files from a reviewed point (`--from`, default the last release) to a
      // revision (`--to`, default this tree).
      const from = opt('--from') ?? previousReleaseTag('HEAD', ROOT)
      const to = opt('--to')
      const snapshot = snapshotDigest(tree)
      const control = from === undefined ? undefined : controlDelta(gitReader(ROOT, from), to === undefined ? fsReader(ROOT) : gitReader(ROOT, to)).digest
      if (digest === undefined || (digest !== snapshot && digest !== control)) {
        console.error(
          `refusing: the digest must name THIS tree's snapshot (${snapshot}) or the release-control change since ${from ?? '(no release)'} ` +
            `(${control === undefined ? 'none' : `anchors-sha256:${control}`}); review it with trust:diff first`,
        )
        return 1
      }
      // This writes a line; it does not authenticate anyone. What makes the line mean something is that
      // the ledger is owned in CODEOWNERS and held by the write gate: a PR that adds an entry lands only
      // with the approver's own review of that exact head. The name below is a record, not the proof.
      const signedBy = process.env['TRUST_SIGNOFF_AS'] ?? ''
      if (!TRUST_SIGNOFF_APPROVERS.includes(signedBy)) {
        console.error(`refusing: set TRUST_SIGNOFF_AS to an approver (${TRUST_SIGNOFF_APPROVERS.join(', ')}); signing is a human act`)
        return 1
      }
      const named = digest === snapshot ? { digest } : { anchorsSha256: digest, note: `release-control change ${from}..${to ?? 'working tree'}` }
      const prior = loadLedger()
      const ledger = {
        enforcement: prior.enforcement,
        ...(prior.enforcementBaseline === undefined ? {} : { enforcementBaseline: prior.enforcementBaseline }),
        signoffs: [...prior.signoffs, { ...named, signedBy, signedAt: new Date().toISOString() }],
      }
      writeFileSync(join(ROOT, SIGNOFF_LEDGER_PATH), `${JSON.stringify(ledger, null, 2)}\n`)
      console.log(`recorded sign-off for ${digest} by ${signedBy} in ${SIGNOFF_LEDGER_PATH}`)
      return 0
    }
    default:
      console.error('usage: trust-snapshot-cli <snapshot|check|diff|release-check|control-diff|signoff|compare>')
      return 2
  }
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (e) {
    if (e instanceof TrustExtractionError) {
      console.error(`could not read the trust configuration: ${e.message}`)
      process.exit(1)
    }
    throw e
  }
}
