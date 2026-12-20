import { describe, it, expect } from 'vitest'
import {
  coverageVerdict, decideGroupRecord, decideHeadRecord, diffSignature, groupTag, recordHeadVerdicts, recordQueueVerdicts,
  runRecordedSweep, SIGNATURE_FILE_CAP,
  type PatchFile, type RecordedSweepDeps, type SweepPr, type QueueEntry,
} from '../../orchestrator/src/review-recorded-sweep.js'
import { REVIEW_RECORDER_APP_SLUG, type AppRecordedVerdict } from '../../orchestrator/src/review-app-verdict.js'
import { REVIEW_RECORDED_JOB } from '../../orchestrator/src/ci.js'
import { reviewBinding } from '../../orchestrator/src/review-cache.js'
import { claimDigest } from '../../orchestrator/src/review.js'
import type { HeadCheckRun } from '../../orchestrator/src/missing-checks.js'

const H = 'a'.repeat(40)
const G = 'b'.repeat(40)
const BASE = 'c'.repeat(40)
const BINDING = reviewBinding(undefined, claimDigest({ title: 't', body: 'b' }))

const run = (o: Partial<HeadCheckRun> & { id: number }): HeadCheckRun => ({
  name: REVIEW_RECORDED_JOB, status: 'completed', conclusion: 'success', appSlug: REVIEW_RECORDER_APP_SLUG,
  startedAt: `2026-12-03T10:00:0${o.id}Z`, externalId: BINDING, ...o,
})

const file = (filename: string, patch: string, extra: Partial<PatchFile> = {}): PatchFile =>
  ({ filename, status: 'modified', patch, changes: 1, ...extra })

describe('diffSignature — "the group changes this PR exactly as it was reviewed"', () => {
  it('ignores context lines and hunk headers, which a clean merge onto a moved base shifts', () => {
    const reviewed = [file('a.ts', '@@ -1,3 +1,3 @@\n ctx one\n-old\n+new\n ctx two')]
    const inGroup = [file('a.ts', '@@ -41,3 +44,3 @@\n different ctx\n-old\n+new\n more ctx')]
    expect(diffSignature(reviewed)).toBeDefined()
    expect(diffSignature(reviewed)).toBe(diffSignature(inGroup))
  })

  it('is order-independent across files and sensitive to a changed line', () => {
    const a = file('a.ts', '@@ @@\n-x\n+y')
    const b = file('b.ts', '@@ @@\n-p\n+q')
    expect(diffSignature([a, b])).toBe(diffSignature([b, a]))
    expect(diffSignature([a, b])).not.toBe(diffSignature([a, file('b.ts', '@@ @@\n-p\n+q2')]))
    expect(diffSignature([a])).not.toBe(diffSignature([file('other.ts', '@@ @@\n-x\n+y')]))
  })

  it('cannot say — never "equal" — for a file that changed with no patch to read', () => {
    expect(diffSignature([{ filename: 'big.ts', status: 'modified', changes: 4000 }])).toBeUndefined()
  })

  it('identifies a pure rename or mode change by its blob', () => {
    const rename = (sha: string): PatchFile => ({ filename: 'n.ts', status: 'renamed', previousFilename: 'o.ts', sha, changes: 0 })
    expect(diffSignature([rename('1')])).toBe(diffSignature([rename('1')]))
    expect(diffSignature([rename('1')])).not.toBe(diffSignature([rename('2')]))
  })

  it('refuses a listing long enough that GitHub may have cut it', () => {
    const many = Array.from({ length: SIGNATURE_FILE_CAP }, (_, i) => file(`f${i}.ts`, '@@ @@\n-a\n+b'))
    expect(diffSignature(many)).toBeUndefined()
    expect(diffSignature(many.slice(1))).toBeDefined()
  })
})

describe('decideHeadRecord — a PR head', () => {
  const pass: AppRecordedVerdict = { kind: 'pass', checkRunId: 7, url: 'check run 7' }
  const none: AppRecordedVerdict = { kind: 'none', reason: 'nothing' }
  const skip = { covered: true as const, via: 'bot-authored (dependabot[bot])' }
  const noSkip = { covered: false as const, reason: 'needs a review' }
  const base = { head: H, binding: BINDING, recorded: [] as HeadCheckRun[] }

  it('leaves a bound PASS alone', () => {
    expect(decideHeadRecord({ ...base, verdict: pass, skip: noSkip }).act).toBe('present')
  })

  it('records a skip as a PASS bound exactly like a real verdict, so the gate reads it too', () => {
    const d = decideHeadRecord({ ...base, verdict: none, skip })
    expect(d).toMatchObject({ act: 'post', verdict: 'PASS', externalId: BINDING })
    expect((d as { text: string }).text).toContain('bot-authored')
    expect((d as { text: string }).text).toContain('not read from the Actions carrier')
  })

  it('supersedes a green recorded for a different set or description with a failure', () => {
    const stale = run({ id: 1, externalId: 'fleet-review:v1;set=general;claim=old' })
    const d = decideHeadRecord({ ...base, verdict: none, recorded: [stale], skip: noSkip })
    expect(d).toMatchObject({ act: 'post', verdict: 'FAIL' })
  })

  it('does not repeat its own staleness failure', () => {
    const stale = run({ id: 1, externalId: 'fleet-review:v1;set=general;claim=old' })
    const failure = run({ id: 2, conclusion: 'failure', externalId: `stale:${BINDING}` })
    expect(decideHeadRecord({ ...base, verdict: none, recorded: [failure, stale], skip: noSkip }).act).toBe('present')
  })

  it('re-asserts an earlier bound PASS once the set and description come back to what it judged', () => {
    const earlier = run({ id: 1 })
    const failure = run({ id: 2, conclusion: 'failure', externalId: 'stale:other' })
    const d = decideHeadRecord({ ...base, verdict: none, recorded: [failure, earlier], skip: noSkip })
    expect(d).toMatchObject({ act: 'post', verdict: 'PASS', externalId: BINDING })
  })

  it('NEVER posts over a reviewer\'s FAIL — not a skip, not a re-assert', () => {
    const earlier = run({ id: 1 })
    const reviewerFail = run({ id: 2, conclusion: 'failure' }) // binding matches: a real `--fresh` review found a problem
    expect(decideHeadRecord({ ...base, verdict: none, recorded: [reviewerFail, earlier], skip: noSkip }).act).toBe('wait')
    expect(decideHeadRecord({ ...base, verdict: none, recorded: [reviewerFail, earlier], skip }).act).toBe('wait')
    const cancelled = run({ id: 3, conclusion: 'cancelled' })
    expect(decideHeadRecord({ ...base, verdict: none, recorded: [cancelled], skip }).act).toBe('wait')
  })

  it('a skip may replace the recorder\'s own staleness failure', () => {
    const own = run({ id: 2, conclusion: 'failure', externalId: 'stale:fleet-review:v1;set=general;claim=zzz' })
    expect(decideHeadRecord({ ...base, verdict: none, recorded: [own], skip })).toMatchObject({ act: 'post', verdict: 'PASS' })
  })

  it('invents no verdict for a PR that nothing reviewed and the gate does not skip', () => {
    const d = decideHeadRecord({ ...base, verdict: none, skip: noSkip })
    expect(d.act).toBe('wait')
    expect((d as { reason: string }).reason).toContain('no-verdict-source')
  })

  it('waits on an unreadable verdict rather than posting over it', () => {
    expect(decideHeadRecord({ ...base, verdict: { kind: 'unreadable', reason: 'rate limited' }, skip }).act).toBe('wait')
  })
})

describe('decideGroupRecord — a merge-group commit', () => {
  const pass: AppRecordedVerdict = { kind: 'pass', checkRunId: 7, url: 'check run 7' }
  const base = { pr: 12, prHead: H, groupHead: G, headVerdict: pass, reviewedSignature: 'd'.repeat(64), groupSignature: 'd'.repeat(64), recorded: [] as HeadCheckRun[] }

  it('carries the PR head verdict when the group changes the PR as it was reviewed', () => {
    expect(decideGroupRecord(base)).toMatchObject({ act: 'post', verdict: 'PASS', externalId: groupTag(12, H, 'd'.repeat(64)) })
  })

  it('FAILS a group whose effective diff for the PR is not the reviewed one', () => {
    const d = decideGroupRecord({ ...base, groupSignature: 'e'.repeat(64) })
    expect(d).toMatchObject({ act: 'post', verdict: 'FAIL' })
    expect((d as { text: string }).text).toContain('never judged')
  })

  it('waits — posts nothing — when either diff cannot be read whole', () => {
    expect(decideGroupRecord({ ...base, groupSignature: undefined }).act).toBe('wait')
    expect(decideGroupRecord({ ...base, reviewedSignature: undefined }).act).toBe('wait')
  })

  it('carries nothing from a head with no bound PASS', () => {
    expect(decideGroupRecord({ ...base, headVerdict: { kind: 'none', reason: 'no run' } }).act).toBe('wait')
    expect(decideGroupRecord({ ...base, headVerdict: { kind: 'unreadable', reason: 'x' } }).act).toBe('wait')
  })

  it('does not post twice', () => {
    const done = run({ id: 3, externalId: groupTag(12, H, 'd'.repeat(64)) })
    expect(decideGroupRecord({ ...base, recorded: [done] }).act).toBe('present')
  })

  it('posts again when the carried verdict was for a different head or diff', () => {
    const old = run({ id: 3, externalId: groupTag(12, 'f'.repeat(40), 'd'.repeat(64)) })
    expect(decideGroupRecord({ ...base, recorded: [old] }).act).toBe('post')
  })
})

describe('coverageVerdict — the evidence the ruleset edit waits on', () => {
  const g = (...has: boolean[]) => has.map((hasApp, i) => ({ sha: String(i).repeat(40), hasApp }))
  it('is met by three newest groups and a skipped PR, all with the App run', () => {
    expect(coverageVerdict({ groups: g(true, true, true, false), skipped: [{ pr: 9, sha: H, hasApp: true }] }).met).toBe(true)
  })
  it('is not met by a gap in the newest three', () => {
    expect(coverageVerdict({ groups: g(true, false, true), skipped: [{ pr: 9, sha: H, hasApp: true }] }).met).toBe(false)
  })
  it('is not met by fewer than three groups, or no skipped PR with the run', () => {
    expect(coverageVerdict({ groups: g(true, true), skipped: [{ pr: 9, sha: H, hasApp: true }] }).met).toBe(false)
    expect(coverageVerdict({ groups: g(true, true, true), skipped: [] }).met).toBe(false)
    expect(coverageVerdict({ groups: g(true, true, true), skipped: [{ pr: 9, sha: H, hasApp: false }] }).met).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Orchestration, against a fake GitHub.
// ---------------------------------------------------------------------------

const pr = (o: Partial<SweepPr> = {}): SweepPr => ({
  number: 12, headRefOid: H, headRefName: 'fleet/infra/12', baseRefName: 'main', isDraft: false, labels: [],
  claim: { title: 't', body: 'b' }, description: 't\n\nb', author: 'llamenos-auto', ...o,
})

function fake(over: Partial<RecordedSweepDeps> & { runs?: Record<string, HeadCheckRun[]> } = {}) {
  const posted: { sha: string; verdict: string; externalId: string; title: string; text: string }[] = []
  const runs = over.runs ?? {}
  const deps: RecordedSweepDeps = {
    checkHalt: async () => ({ halted: false }),
    recorderReady: async () => ({ ok: true }),
    listOpenPrs: async () => [pr()],
    readPr: async () => pr(),
    readPrPatchFiles: async () => [file('apps/worker/x.ts', '@@ @@\n-a\n+b')],
    // The reviewed side compares the PR's own base branch with its head; the group side compares two SHAs.
    readCompareFiles: async (base) => (base === BASE
      ? [file('apps/worker/x.ts', '@@ -9 +9 @@\n ctx\n-a\n+b')]
      : [file('apps/worker/x.ts', '@@ -1 +1 @@\n-a\n+b')]),
    listQueueEntries: async () => [],
    readCheckRuns: async (sha) => runs[sha] ?? [],
    resolveReviewer: async () => ({ ok: false, reason: 'no profiles in this test' }) as never,
    readPrCommits: async () => [],
    readPrDiff: async () => undefined,
    readKnopeToml: async () => undefined,
    post: async (sha, verdict, text, externalId, title) => { posted.push({ sha, verdict, text, externalId, title }) },
    log: () => {},
    ...over,
  }
  return { deps, posted }
}

describe('recordQueueVerdicts', () => {
  const entry: QueueEntry = { pr: 12, state: 'AWAITING_CHECKS', baseCommit: BASE, headCommit: G }

  it('carries a bound PASS onto the merge-group commit', async () => {
    const { deps, posted } = fake({ listQueueEntries: async () => [entry], runs: { [H]: [run({ id: 1 })] } })
    const r = await recordQueueVerdicts(deps, 'main')
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ sha: G, verdict: 'PASS' })
    expect(posted[0]?.externalId).toMatch(/^fleet-review-carry:v1;pr=12;head=a{40};diff=[0-9a-f]{32}$/)
    expect(r.outcomes.map((o) => o.act)).toEqual(['posted-pass'])
  })

  it('posts a FAILURE for a group that changed the PR differently', async () => {
    const { deps, posted } = fake({
      listQueueEntries: async () => [entry], runs: { [H]: [run({ id: 1 })] },
      readCompareFiles: async (base) => [file('apps/worker/x.ts', base === BASE ? '@@ @@\n-a\n+SOMETHING ELSE' : '@@ @@\n-a\n+b')],
    })
    await recordQueueVerdicts(deps, 'main')
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ sha: G, verdict: 'FAIL' })
  })

  it('posts nothing for a PR with no recorded verdict and no skip — the unmeasured population', async () => {
    const { deps, posted } = fake({ listQueueEntries: async () => [entry] })
    const r = await recordQueueVerdicts(deps, 'main')
    expect(posted).toEqual([])
    expect(r.outcomes[0]?.act).toBe('wait')
    expect(r.outcomes[0]?.detail).toContain('no-verdict-source')
  })

  it('skips an entry whose group GitHub has not built yet', async () => {
    const { deps, posted } = fake({ listQueueEntries: async () => [{ ...entry, headCommit: undefined }] })
    expect((await recordQueueVerdicts(deps, 'main')).outcomes).toEqual([])
    expect(posted).toEqual([])
  })

  it('posts nothing when the group diff cannot be read, and again nothing when it is already recorded', async () => {
    const unread = fake({ listQueueEntries: async () => [entry], runs: { [H]: [run({ id: 1 })] }, readCompareFiles: async () => undefined })
    await recordQueueVerdicts(unread.deps, 'main')
    expect(unread.posted).toEqual([])

    const first = fake({ listQueueEntries: async () => [entry], runs: { [H]: [run({ id: 1 })] } })
    await recordQueueVerdicts(first.deps, 'main')
    const carried = run({ id: 2, externalId: first.posted[0]?.externalId })
    const again = fake({ listQueueEntries: async () => [entry], runs: { [H]: [run({ id: 1 })], [G]: [carried] } })
    const r = await recordQueueVerdicts(again.deps, 'main')
    expect(again.posted).toEqual([])
    expect(r.outcomes[0]?.act).toBe('present')
  })

  it('does not post when the PR head moved while the group was judged', async () => {
    let reads = 0
    const { deps, posted } = fake({
      listQueueEntries: async () => [entry], runs: { [H]: [run({ id: 1 })] },
      readPr: async () => pr({ headRefOid: ++reads === 1 ? H : 'f'.repeat(40) }),
    })
    await recordQueueVerdicts(deps, 'main')
    expect(posted).toEqual([])
  })

  it('reports an unreadable queue as undecidable, never as an empty one', async () => {
    const { deps } = fake({ listQueueEntries: async () => undefined })
    expect((await recordQueueVerdicts(deps, 'main')).undecidable).toHaveLength(1)
  })

  it('records a review-skipped PR head first, so its group is not a pass behind', async () => {
    const doc = [file('docs/guide.md', '@@ @@\n-a\n+b')]
    const { deps, posted } = fake({ listQueueEntries: async () => [entry], readPrPatchFiles: async () => doc, readCompareFiles: async () => doc })
    const r = await recordQueueVerdicts(deps, 'main')
    expect(posted.map((p) => [p.sha, p.verdict])).toEqual([[H, 'PASS'], [G, 'PASS']])
    expect(r.outcomes.map((o) => o.act)).toEqual(['posted-pass', 'posted-pass'])
  })

  it('does not carry a verdict onto a group when the head record it needed was a staleness failure', async () => {
    const stale = run({ id: 1, externalId: 'fleet-review:v1;set=general;claim=old' })
    const { deps, posted } = fake({ listQueueEntries: async () => [entry], runs: { [H]: [stale] } })
    const r = await recordQueueVerdicts(deps, 'main')
    expect(posted.map((p) => [p.sha, p.verdict])).toEqual([[H, 'FAIL']])
    expect(r.outcomes.at(-1)?.act).toBe('wait')
  })
})

describe('recordHeadVerdicts', () => {
  it('records a low-tier PR head, and not a reviewable one', async () => {
    const low = fake({
      listOpenPrs: async () => [pr({ number: 1 }), pr({ number: 2, headRefOid: 'd'.repeat(40) })],
      readPrPatchFiles: async (n) => (n === 1 ? [file('docs/guide.md', '@@ @@\n-a\n+b')] : [file('apps/worker/x.ts', '@@ @@\n-a\n+b')]),
    })
    const r = await recordHeadVerdicts(low.deps, 'main')
    expect(low.posted.map((p) => p.sha)).toEqual([H])
    expect(low.posted[0]).toMatchObject({ verdict: 'PASS', title: 'No review needed' })
    expect(r.outcomes.find((o) => o.target === 'PR #2')?.act).toBe('wait')
  })

  // #3868: the listing names only the destination of a rename. Without the
  // old path the set is empty, the tier is 0, and this pass would record a
  // no-review-needed PASS for a workflow moved into docs/ — the exact diff
  // the gate requires a security review of.
  it('does not record a no-review-needed PASS for a rename out of a supply-chain path', async () => {
    const renamed: PatchFile = {
      filename: 'docs/some-check.md', status: 'renamed', previousFilename: '.github/workflows/some-check.yml',
      changes: 0, sha: 'e'.repeat(40),
    }
    const { deps, posted } = fake({
      listOpenPrs: async () => [pr({ author: 'rhonda-rodododo' })],
      readPrPatchFiles: async () => [renamed],
      resolveReviewer: async (name) => ({ ok: true, profile: { agent: name, instructions: 'review' } }),
    })
    const r = await recordHeadVerdicts(deps, 'main')
    expect(posted).toEqual([])
    expect(r.outcomes[0]?.act).toBe('wait')
  })

  it('is idempotent: a head already carrying the bound record is left alone', async () => {
    const { deps, posted } = fake({
      readPrPatchFiles: async () => [file('docs/guide.md', '@@ @@\n-a\n+b')],
      runs: { [H]: [run({ id: 1 })] },
    })
    const r = await recordHeadVerdicts(deps, 'main')
    expect(posted).toEqual([])
    expect(r.outcomes[0]?.act).toBe('present')
  })

  it('posts nothing for a head that moved while it was judged', async () => {
    let reads = 0
    const { deps, posted } = fake({
      readPrPatchFiles: async () => [file('docs/guide.md', '@@ @@\n-a\n+b')],
      readPr: async () => pr({ headRefOid: ++reads === 1 ? 'f'.repeat(40) : H }),
    })
    const r = await recordHeadVerdicts(deps, 'main')
    expect(posted).toEqual([])
    expect(r.outcomes[0]?.detail).toContain('head moved')
  })

  it('never judges a draft', async () => {
    const { deps, posted } = fake({ listOpenPrs: async () => [pr({ isDraft: true })], readPrPatchFiles: async () => [file('docs/a.md', '@@ @@\n-a\n+b')] })
    expect((await recordHeadVerdicts(deps, 'main')).outcomes).toEqual([])
    expect(posted).toEqual([])
  })

  it('reports a failed write as an error outcome and carries on', async () => {
    const { deps } = fake({
      readPrPatchFiles: async () => [file('docs/guide.md', '@@ @@\n-a\n+b')],
      post: async () => { throw new Error('HTTP 403') },
    })
    const r = await recordHeadVerdicts(deps, 'main')
    expect(r.outcomes[0]).toMatchObject({ act: 'error' })
  })
})

describe('runRecordedSweep', () => {
  it('does nothing while the fleet is halted', async () => {
    const { deps, posted } = fake({ checkHalt: async () => ({ halted: true, reason: 'x' }), readPrPatchFiles: async () => [file('docs/a.md', '@@ @@\n-a\n+b')] })
    const r = await runRecordedSweep(deps, 'main', 'all')
    expect(r.halted).toBe(true)
    expect(posted).toEqual([])
  })

  it('refuses before reading anything when no verdict can be recorded', async () => {
    const { deps } = fake({ recorderReady: async () => ({ ok: false, reason: 'FLEET_REVIEW_APP_ID is not set' }) })
    const r = await runRecordedSweep(deps, 'main', 'all')
    expect(r.undecidable[0]).toContain('FLEET_REVIEW_APP_ID')
    expect(r.outcomes).toEqual([])
  })

  it('--queue touches no PR head that is not in the queue, and --heads touches no group', async () => {
    const a = fake({ readPrPatchFiles: async () => [file('docs/a.md', '@@ @@\n-a\n+b')] })
    await runRecordedSweep(a.deps, 'main', 'queue')
    expect(a.posted).toEqual([])
    const b = fake({ listQueueEntries: async () => { throw new Error('must not read the queue') }, readPrPatchFiles: async () => [file('docs/a.md', '@@ @@\n-a\n+b')] })
    await runRecordedSweep(b.deps, 'main', 'heads')
    expect(b.posted).toHaveLength(1)
  })
})
