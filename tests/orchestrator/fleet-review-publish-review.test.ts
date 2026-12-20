import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/**
 * #3861: the review IS the gate. These rails drive the publish job's REAL
 * review-posting and infrastructure scripts (parsed out of fleet-review.yml,
 * run under `bash -e` as GitHub runs them) against a fake `gh` that records
 * every call:
 *  - a substantive FAIL posts REQUEST_CHANGES with the payload's inline
 *    comments; a PASS posts COMMENT and dismisses the fleet reviewer's OWN
 *    earlier changes-requested reviews — never anyone else's;
 *  - an infrastructure outcome comments once per class per head and re-runs
 *    once where a re-run can help; the dedup marker is the re-run cap;
 *  - inline anchors refused by the API fall back to a body-only review, and
 *    then to a comment — the verdict must land.
 */

const FLEET_REVIEW_YML = join(process.cwd(), '.github', 'workflows', 'fleet-review.yml')
const INFRA_RERUN_YML = join(process.cwd(), '.github', 'workflows', 'fleet-review-infra-rerun.yml')
const REVIEW_STEP = 'Post the fleet review — REQUEST_CHANGES or COMMENT (#3861)'
const INFRA_STEP = 'Infrastructure outcome — comment once (#3861)'

interface WorkflowStep { name?: string; run?: string; id?: string; if?: string }
interface WorkflowDoc { jobs: Record<string, { steps: WorkflowStep[] }> }

function stepScript(name: string, job = 'publish-reviews', file = FLEET_REVIEW_YML): string {
  const j = (parseYaml(readFileSync(file, 'utf8')) as WorkflowDoc).jobs[job]
  if (!j) throw new Error(`no "${job}" job — the parser must not pass vacuously`)
  const s = j.steps.find((x) => x.name === name)
  if (!s || typeof s.run !== 'string') throw new Error(`no "${name}" step with a run: block — vacuous`)
  return s.run
}

let work: string
beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'fleet-publish-review-')) })
afterEach(() => { rmSync(work, { recursive: true, force: true }) })

const HEAD = 'f2eea15ba0f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5'

interface Payload { event: 'REQUEST_CHANGES' | 'COMMENT'; body: string; comments: { path: string; line: number; body: string }[] }

function payload(over: Partial<Payload> = {}): Payload {
  return {
    event: 'REQUEST_CHANGES',
    body: '**Changes requested**\n\n## Findings\n\nF1 issue (blocking): x\n- path: a.ts:1\n- problem: p\n- fix: f',
    comments: [{ path: 'a.ts', line: 1, body: 'F1 issue (blocking): x\n\np\n\nFix: f' }],
    ...over,
  }
}

/** A fake gh that records every call and answers the reads the steps make.
 *  `ownReviews` are the review objects the dismissal read returns;
 *  `existingComments` the issue-comment bodies the infra dedup reads;
 *  `failReviewPost` makes the FIRST review POST fail (the 422 shape). */
function installGh(opts: { ownReviews?: unknown[]; existingComments?: string[]; failReviewPost?: boolean; commentObjects?: unknown[] } = {}): string {
  const bin = join(work, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(work, 'own-reviews.json'), JSON.stringify(opts.ownReviews ?? []))
  writeFileSync(join(work, 'existing-comments.json'), JSON.stringify(opts.existingComments ?? []))
  writeFileSync(join(work, 'comment-objects.json'), JSON.stringify(opts.commentObjects ?? []))
  const stub = `#!/usr/bin/env bash
set -u
printf '%s\\n' "$*" >> "${join(work, 'gh-calls')}"
method="GET"; path=""; input=""; jqf=""; bodyfile=""
prev=""
for a in "$@"; do
  case "$prev" in
    -X) method="$a" ;;
    --input) input="$a" ;;
    --jq) jqf="$a" ;;
    --body-file) bodyfile="$a" ;;
  esac
  case "$a" in
    repos/*|run|pr) [ -z "$path" ] && path="$a" ;;
  esac
  prev="$a"
done
case "$path" in
  repos/*/reviews/*/dismissals)
    echo "dismissed" ;;
  repos/*/pulls/*/reviews*)
    if [ "$method" = "POST" ]; then
      n=$(grep -c 'POST.*reviews' "${join(work, 'gh-calls')}" 2>/dev/null || true)
      n=\${n:-0}
      if [ "\${FAIL_REVIEW_POST:-}" = "1" ] && [ "$n" -le 1 ]; then
        echo "gh: Unprocessable Entity (HTTP 422)" >&2; exit 1
      fi
      if [ "\${FAIL_ALL_REVIEW_POSTS:-}" = "1" ]; then
        echo "gh: Unprocessable Entity (HTTP 422)" >&2; exit 1
      fi
      cp "$input" "${join(work, 'posted-review')}.json"
      exit 0
    fi
    if [ -n "$jqf" ]; then jq -c "$jqf" "${join(work, 'own-reviews.json')}"; else cat "${join(work, 'own-reviews.json')}"; fi
    ;;
  repos/*/issues/*/comments\?*)
    jq -r "$jqf" "${join(work, 'comment-objects.json')}" ;;
  repos/*/issues/*/comments)
    jq -r '.[]' "${join(work, 'existing-comments.json')}" ;;
  pr)
    cp "$bodyfile" "${join(work, 'posted-comment')}.md" ;;
  run)
    echo "re-ran" ;;
  *)
    echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`
  writeFileSync(join(bin, 'gh'), stub)
  chmodSync(join(bin, 'gh'), 0o755)
  return bin
}

function runStep(name: string, opts: {
  token: string; payload?: Payload; bin: string
  env?: Record<string, string>; job?: string; file?: string
}): { status: number | null; out: string } {
  const temp = join(work, 'runner-temp')
  mkdirSync(join(temp, 'review-report'), { recursive: true })
  if (opts.payload !== undefined) {
    writeFileSync(join(temp, 'review-report', 'review-payload.json'), JSON.stringify(opts.payload))
  }
  const file = join(work, 'step.sh')
  writeFileSync(file, stepScript(name, opts.job, opts.file))
  const r = spawnSync('bash', ['-e', file], {
    encoding: 'utf8',
    env: {
      PATH: `${opts.bin}${delimiter}${process.env['PATH'] ?? ''}`,
      HOME: process.env['HOME'] ?? '',
      RUNNER_TEMP: temp,
      GH_TOKEN: 'x', REPO: 'o/r', PR: '12', RUN_ID: '77',
      OUTCOME_TOKEN: opts.token, HEAD_SHA: HEAD,
      ...opts.env,
    },
  })
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}

const calls = (): string[] => {
  try { return readFileSync(join(work, 'gh-calls'), 'utf8').trim().split('\n').filter(Boolean) } catch { return [] }
}

describe('rail: the publish job posts the review that is the gate (#3861)', () => {
  it('a substantive FAIL posts REQUEST_CHANGES with the payload\'s inline comments', () => {
    const bin = installGh()
    const r = runStep(REVIEW_STEP, { token: 'REJECTED:reviewed', payload: payload(), bin })
    expect(r.status, r.out).toBe(0)
    const posted = JSON.parse(readFileSync(join(work, 'posted-review.json'), 'utf8')) as Payload & { commit_id: string }
    expect(posted.event).toBe('REQUEST_CHANGES')
    expect(posted.commit_id).toBe(HEAD)
    expect(posted.comments).toHaveLength(1)
    expect(posted.comments[0]?.body).toMatch(/^F1 issue \(blocking\):/)
    expect(calls().some((c) => c.includes('-X POST') && c.includes('/pulls/12/reviews'))).toBe(true)
  })

  it('a PASS posts COMMENT and dismisses the fleet reviewer\'s OWN earlier changes-requested reviews', () => {
    const bin = installGh({
      ownReviews: [
        { id: 101, user: { login: 'github-actions[bot]' }, state: 'CHANGES_REQUESTED' },
        { id: 102, user: { login: 'a-person' }, state: 'CHANGES_REQUESTED' },
        { id: 103, user: { login: 'github-actions[bot]' }, state: 'COMMENTED' },
      ],
    })
    const r = runStep(REVIEW_STEP, { token: 'PASS:reviewed', payload: payload({ event: 'COMMENT', comments: [] }), bin })
    expect(r.status, r.out).toBe(0)
    const posted = JSON.parse(readFileSync(join(work, 'posted-review.json'), 'utf8')) as Payload
    expect(posted.event).toBe('COMMENT')
    expect(posted.comments).toEqual([])
    const dismissals = calls().filter((c) => c.includes('/dismissals'))
    expect(dismissals).toHaveLength(1)
    expect(dismissals[0]).toContain('/reviews/101/dismissals')
    // Never anyone else's review, and never a non-changes-requested one.
    expect(dismissals.some((c) => c.includes('/reviews/102/'))).toBe(false)
    expect(dismissals.some((c) => c.includes('/reviews/103/'))).toBe(false)
  })

  it('a no-review-needed PASS posts nothing', () => {
    const bin = installGh()
    const r = runStep(REVIEW_STEP, { token: 'PASS:low-tier', payload: payload(), bin })
    expect(r.status, r.out).toBe(0)
    expect(calls()).toEqual([])
  })

  it('refused inline anchors fall back to a body-only review — the verdict still lands', () => {
    const bin = installGh()
    const r = runStep(REVIEW_STEP, { token: 'REJECTED:reviewed', payload: payload(), bin, env: { FAIL_REVIEW_POST: '1' } })
    expect(r.status, r.out).toBe(0)
    const posted = JSON.parse(readFileSync(join(work, 'posted-review.json'), 'utf8')) as Payload
    expect(posted.event).toBe('REQUEST_CHANGES')
    expect(posted.comments).toEqual([])
    expect(r.out).toContain('retrying without them')
  })

  it('a FAIL with no payload still posts a body-only REQUEST_CHANGES — the rejection lands (#3868 F3)', () => {
    const bin = installGh()
    const r = runStep(REVIEW_STEP, { token: 'REJECTED:reviewed', bin })
    expect(r.status, r.out).toBe(0)
    const posted = JSON.parse(readFileSync(join(work, 'posted-review.json'), 'utf8')) as Payload
    expect(posted.event).toBe('REQUEST_CHANGES')
    expect(posted.comments).toEqual([])
    expect(posted.body).toContain('Changes requested')
    expect(r.out).toContain('body-only REQUEST_CHANGES')
  })

  describe('a carried verdict restates a FAIL no reviewer read this head for (#3868 round 7)', () => {
    const EARNED = '0123456789abcdef0123456789abcdef01234567'
    const findingsComment = (over: { login?: string; head?: string; verdict?: string; url?: string } = {}) => ({
      user: { login: over.login ?? 'llamenos-auto' },
      html_url: over.url ?? 'https://github.com/o/r/pull/12#issuecomment-111',
      body: `<!-- fleet/review:general:abc123:tree-def -->\n\n### fleet/review\n\nJudged head \`${over.head ?? EARNED}\`, tree \`t\`.\n\n**${over.verdict ?? 'FAIL'}**`,
    })
    const carried = (commentObjects: unknown[], earned = EARNED) => {
      const bin = installGh({ commentObjects })
      const r = runStep(REVIEW_STEP, { token: 'REJECTED:carried', bin, env: { EARNED_SHA: earned } })
      expect(r.status, r.out).toBe(0)
      return JSON.parse(readFileSync(join(work, 'posted-review.json'), 'utf8')) as Payload
    }

    it('says no reviewer read this head, names the earned head, links the earlier findings, and never claims they are posted', () => {
      const posted = carried([
        findingsComment({ head: 'f'.repeat(40), url: 'https://github.com/o/r/pull/12#issuecomment-1' }),
        findingsComment(),
      ])
      expect(posted.event).toBe('REQUEST_CHANGES')
      expect(posted.body).toContain('no reviewer read this head')
      expect(posted.body).toContain(EARNED)
      expect(posted.body).toContain('https://github.com/o/r/pull/12#issuecomment-111')
      expect(posted.body).not.toContain('posted as comments')
    })

    it('says so, with no invented link, when the earlier findings comment cannot be found', () => {
      const posted = carried([
        findingsComment({ login: 'someone-else' }),
        findingsComment({ verdict: 'PASS' }),
      ])
      expect(posted.body).toContain('no reviewer read this head')
      expect(posted.body).toContain(EARNED)
      expect(posted.body).toContain('could not be found')
      expect(posted.body).not.toContain('http')
      expect(posted.body).not.toContain('posted as comments')
    })

    it('a run that did post findings keeps the sentence — REJECTED:reviewed with no payload', () => {
      const bin = installGh()
      const r = runStep(REVIEW_STEP, { token: 'REJECTED:reviewed', bin })
      expect(r.status, r.out).toBe(0)
      const posted = JSON.parse(readFileSync(join(work, 'posted-review.json'), 'utf8')) as Payload
      expect(posted.body).toContain('posted as comments')
    })
  })

  it('a PASS with no payload posts nothing — the PASS is the recorded verdict', () => {
    const bin = installGh()
    const r = runStep(REVIEW_STEP, { token: 'PASS:reviewed', bin })
    expect(r.status, r.out).toBe(0)
    expect(calls().some((c) => c.includes('-X POST') && c.includes('/reviews'))).toBe(false)
  })

  it('a post that cannot land fails the job loudly — never a silent success (#3868 F3)', () => {
    const bin = installGh()
    const r = runStep(REVIEW_STEP, { token: 'REJECTED:reviewed', payload: payload(), bin, env: { FAIL_ALL_REVIEW_POSTS: '1' } })
    expect(r.status, r.out).not.toBe(0)
    expect(r.out).toContain('the verdict did not land')
  })
})

describe('rail: an infrastructure outcome comments once; the re-run lives in infra-rerun (#3868 F5)', () => {
  it('NO-VERDICT comments the cause but does NOT re-run from this actions:read job', () => {
    const bin = installGh()
    const r = runStep(INFRA_STEP, { token: 'NO-VERDICT:engine-unavailable', bin })
    expect(r.status, r.out).toBe(0)
    const c = calls()
    expect(c.some((x) => x.startsWith('pr comment'))).toBe(true)
    // F5: publish-reviews holds actions:read and runs while the run is in
    // progress — a re-run here could only warn. It must not even attempt one.
    expect(c.some((x) => x.startsWith('run rerun'))).toBe(false)
  })

  it('the dedup marker is the cap: a second run for the same head+class neither comments nor re-runs', () => {
    const marker = `<!-- fleet-review:infra:engine-unavailable:${HEAD} -->`
    const bin = installGh({ existingComments: [`earlier notice\n${marker}`] })
    const r = runStep(INFRA_STEP, { token: 'NO-VERDICT:engine-unavailable', bin })
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('no second comment, no second re-run')
    expect(calls().some((x) => x.startsWith('pr comment'))).toBe(false)
    expect(calls().some((x) => x.startsWith('run rerun'))).toBe(false)
  })

  it.each(['not-requested', 'unreviewed', 'tree-changed', 'budget-exhausted', 'base-stale', 'scope'])(
    'NO-VERDICT:%s comments but does NOT re-run — the remedy is not a re-run', (cls) => {
      const bin = installGh()
      const r = runStep(INFRA_STEP, { token: `NO-VERDICT:${cls}`, bin })
      expect(r.status, r.out).toBe(0)
      expect(calls().some((x) => x.startsWith('pr comment'))).toBe(true)
      expect(calls().some((x) => x.startsWith('run rerun'))).toBe(false)
    })

  it('a PASS or REJECTED token is not an infrastructure outcome — nothing here', () => {
    for (const token of ['PASS:reviewed', 'REJECTED:reviewed', 'PASS:low-tier']) {
      rmSync(work, { recursive: true, force: true })
      mkdirSync(work, { recursive: true })
      const bin = installGh()
      const r = runStep(INFRA_STEP, { token, bin })
      expect(r.status, r.out).toBe(0)
      expect(calls()).toEqual([])
    }
  })
})

describe('rail: the capped infrastructure re-run is a SEPARATE workflow_run workflow (#3868 round 3, F4)', () => {
  // A run cannot be re-run while it is still executing, and `publish-reviews`
  // holds only `actions: read`. A job inside the run (round 2's `infra-rerun`)
  // was therefore refused twice over. GitHub's `workflow_run` `completed`
  // event fires AFTER the run completed, runs with write tokens, and names
  // `run_attempt` — so the cap is that attempt number.
  const RERUN_STEP = 'Re-run the completed run once for a recoverable infrastructure outcome'
  const RUN_MARKER = (cls: string): string => `<!-- fleet-review:infra-run:77:${cls} -->`
  interface Wf { on: { workflow_run?: { workflows: string[]; types: string[] } }; permissions?: unknown; jobs: Record<string, { if?: string; permissions?: Record<string, string> }> }
  const rerunWf = (): Wf => parseYaml(readFileSync(INFRA_RERUN_YML, 'utf8')) as Wf
  const rerun = (comments: string[], cls = 'engine-unavailable') => {
    const bin = installGh({ existingComments: comments })
    return runStep(RERUN_STEP, { token: `NO-VERDICT:${cls}`, bin, job: 'rerun', file: INFRA_RERUN_YML })
  }

  it('fires on the COMPLETION of Fleet Review, once (attempt 1), with actions:write', () => {
    const wf = rerunWf()
    expect(wf.on.workflow_run?.workflows).toEqual(['Fleet Review'])
    expect(wf.on.workflow_run?.types).toEqual(['completed'])
    expect(wf.jobs['rerun']?.permissions?.['actions']).toBe('write')
    expect(String(wf.jobs['rerun']?.if)).toContain('github.event.workflow_run.run_attempt == 1')
    expect(String(wf.jobs['rerun']?.if)).toContain('head_repository.full_name == github.repository')
  })

  it('fleet-review.yml carries no in-run rerun job, and the publish job (actions: read) never calls `gh run rerun`', () => {
    const doc = parseYaml(readFileSync(FLEET_REVIEW_YML, 'utf8')) as Wf & { jobs: Record<string, { steps?: WorkflowStep[] }> }
    expect(Object.keys(doc.jobs)).not.toContain('infra-rerun')
    expect(doc.jobs['publish-reviews']?.permissions?.['actions']).toBe('read')
    const publishRuns = (doc.jobs['publish-reviews']?.steps ?? []).map((st) => st.run ?? '').join('\n')
    expect(publishRuns).not.toMatch(/gh run rerun/)
  })

  it('the publish notice carries the run-scoped marker the re-run workflow reads', () => {
    const bin = installGh()
    const r = runStep(INFRA_STEP, { token: 'NO-VERDICT:engine-unavailable', bin })
    expect(r.status, r.out).toBe(0)
    const comment = readFileSync(join(work, 'posted-comment.md'), 'utf8')
    expect(comment).toContain(RUN_MARKER('engine-unavailable'))
  })

  it.each(['engine-unavailable', 'engine-unreadable'])('a notice this run posted for the recoverable class %s re-runs the completed run', (cls) => {
    const r = rerun([`notice\n${RUN_MARKER(cls)}`], cls)
    expect(r.status, r.out).toBe(0)
    expect(calls().some((c) => c.startsWith('run rerun 77'))).toBe(true)
  })

  // An ALLOWLIST: every class not named above — and any class added later — is not re-run.
  it.each(['not-requested', 'unreviewed', 'tree-changed', 'budget-exhausted', 'base-stale', 'engine-auth', 'engine-quota', 'partial-fail', 'partial-pass', 'a-class-added-later'])(
    'class %s is not re-run — the comment names the remedy', (cls) => {
      const r = rerun([`notice\n${RUN_MARKER(cls)}`], cls)
      expect(r.status, r.out).toBe(0)
      expect(calls().some((c) => c.startsWith('run rerun'))).toBe(false)
    })

  it('no notice from THIS run (a PASS, a REJECTION, or a notice an earlier run already posted) means no re-run', () => {
    expect(rerun([]).status).toBe(0)
    expect(calls().some((c) => c.startsWith('run rerun'))).toBe(false)
    // A marker for ANOTHER run: an earlier run's notice never re-runs this one.
    rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true })
    expect(rerun(['<!-- fleet-review:infra-run:76:engine-unavailable -->']).status).toBe(0)
    expect(calls().some((c) => c.startsWith('run rerun'))).toBe(false)
  })
})

/**
 * #3868 F3: the publish job's check is green by design, so a REJECTED verdict
 * that never posts is invisible. The steps that post it must run even when the
 * earlier findings step failed (`always()`), but never past a failed fork
 * guard (`always()` alone would, and this job holds a write token).
 */
describe('a REJECTED verdict reaches the PR even when the findings step fails (#3868 F3)', () => {
  const steps = (): WorkflowStep[] => (parseYaml(readFileSync(FLEET_REVIEW_YML, 'utf8')) as WorkflowDoc).jobs['publish-reviews']!.steps
  const find = (name: string): WorkflowStep => {
    const st = steps().find((x) => x.name === name)
    if (!st) throw new Error(`no "${name}" step — vacuous`)
    return st
  }
  const FINDINGS_STEP = "Post each reviewer's findings on the PR, then clear the labels it passed"

  it('the findings step runs under the default condition, so it CAN fail and skip what follows', () => {
    expect(find(FINDINGS_STEP).if).toBeUndefined()
  })

  it.each([REVIEW_STEP, INFRA_STEP])('"%s" runs after a failed earlier step, guarded on the fork guard', (name) => {
    const cond = find(name).if ?? ''
    expect(cond).toContain('always()')
    expect(cond).toContain("steps.fork-guard.outcome == 'success'")
  })

  it('the fork guard carries the id the conditions name, and precedes both steps', () => {
    const all = steps()
    const guard = all.findIndex((x) => x.id === 'fork-guard')
    expect(guard, 'no step has id fork-guard').toBeGreaterThanOrEqual(0)
    expect(guard).toBeLessThan(all.findIndex((x) => x.name === REVIEW_STEP))
    expect(guard).toBeLessThan(all.findIndex((x) => x.name === INFRA_STEP))
  })
})
