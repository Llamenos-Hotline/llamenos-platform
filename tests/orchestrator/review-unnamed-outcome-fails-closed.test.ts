import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  reviewOutcomeToken, REVIEW_OUTCOME_TOKENS, REVIEW_GATE_STANDING, REVIEW_CI_RESULTS,
  type ReviewGateOutcome,
} from '../../orchestrator/src/ci.js'

/**
 * Rail for #1588, as amended by #3861: `fleet/review` may not be NAMED a pass
 * by a path nobody classified.
 *
 * The original defect: the naming step's success branch ended
 * `*) token="PASS:unclassified"`, so any gate outcome the step did not
 * recognise concluded a green required context with a `PASS:` name — live on
 * four Dependabot PRs (`bot-authored` had no case at all).
 *
 * #3861 removed the check's power to gate (the review the publish job posts
 * is the gate now, and the job always concludes success), so the naming step
 * no longer exits non-zero. What remains of #1588 is the DIRECTION OF THE
 * NAME: an outcome this step cannot name is `NO-VERDICT:unclassified` —
 * never a `PASS:` — and the publish job reads that token to comment and
 * re-run once, never to post a pass review. A gate branch added later is
 * therefore still fail-closed in the only sense left: it cannot claim the
 * diff was judged until somebody deliberately classifies it.
 *
 * Everything below runs the REAL artefact: fleet-review.yml's own naming
 * script, parsed out with a YAML parser and executed with `bash -e` exactly
 * as GitHub runs an unshelled step.
 */

const FLEET_REVIEW_YML = join(process.cwd(), '.github', 'workflows', 'fleet-review.yml')
const NAMING_STEP = "Name this run's outcome"
const HEAD = 'f2eea15ba0f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5'

interface WorkflowStep { name?: string; run?: string }
interface WorkflowDoc { jobs: Record<string, { steps: WorkflowStep[] }> }

function namingScript(): string {
  const j = (parseYaml(readFileSync(FLEET_REVIEW_YML, 'utf8')) as WorkflowDoc).jobs['fleet-review']
  if (!j) throw new Error('no "fleet-review" job in fleet-review.yml — the parser must not pass vacuously')
  const s = j.steps.find((x) => x.name === NAMING_STEP)
  if (!s || typeof s.run !== 'string') {
    throw new Error(`no "${NAMING_STEP}" step with a run: block — the parser must not pass vacuously`)
  }
  return s.run
}

let work: string
beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'unnamed-outcome-rail-')) })
afterEach(() => { rmSync(work, { recursive: true, force: true }) })

interface Facts { OUTCOME?: string; GATE_OUTCOME?: string; JOB_STATUS?: string; REVIEW_OUTCOME?: string; CACHE_VERDICT?: string; result?: string }
interface Named { status: number | null; token: string | undefined; level: string | null; stdout: string }

function name(facts: Facts, script: string = namingScript()): Named {
  const dir = mkdtempSync(join(work, 'step-'))
  const temp = mkdtempSync(join(work, 'runner-temp-'))
  const resultFile = join(temp, 'fleet-review-result')
  if (facts.result !== undefined) writeFileSync(resultFile, `${facts.result}\n`)
  const file = join(dir, 'step.sh')
  writeFileSync(file, script)
  const summaryFile = join(temp, 'step-summary.md')
  const r = spawnSync('bash', ['-e', file], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: process.env['HOME'] ?? '',
      RUNNER_TEMP: temp,
      RESULT_FILE: resultFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      HEAD_SHA: HEAD,
      BASE_GATE_OUTCOME: 'success',
      JOB_STATUS: facts.JOB_STATUS ?? 'success',
      GATE_OUTCOME: facts.GATE_OUTCOME ?? 'success',
      GATE_CONCLUSION: 'success',
      OUTCOME: facts.OUTCOME ?? '',
      CACHE_VERDICT: facts.CACHE_VERDICT ?? 'PASS',
      SMOKE_OUTCOME: 'success',
      REVIEW_OUTCOME: facts.REVIEW_OUTCOME ?? '',
      EARNED_SHA: '',
    },
  })
  const out = r.stdout + r.stderr
  const m = /^::(notice|error) title=fleet\/review outcome::(.*)$/m.exec(r.stdout)
  if (!existsSync(summaryFile)) throw new Error(`the naming step wrote no summary:\n${out}`)
  return { status: r.status, token: reviewOutcomeToken(m?.[2]), level: m?.[1] ?? null, stdout: out }
}

/** The gate outcomes that may legitimately be NAMED a pass — every kind
 *  whose `REVIEW_GATE_STANDING` is not `no-verdict`, read off the exported
 *  table rather than retyped, so a kind added to the gate lands in this rail
 *  automatically. */
const greenCapableKinds = (Object.keys(REVIEW_GATE_STANDING) as ReviewGateOutcome['kind'][])
  .filter((k) => REVIEW_GATE_STANDING[k] !== 'no-verdict')

/** `run-engine` is the one of those whose name depends on a recorded result,
 *  so it is driven through the result axis below instead of here. `carried`
 *  is `judged` but carries only a FAIL since #2014, so it is never green. */
const greenKindsNamedOutright = greenCapableKinds.filter((k) => k !== 'run-engine' && k !== 'carried')

describe('rail: an outcome the naming step cannot name is NO-VERDICT, never a pass (#1588, #3861)', () => {
  it('declares no PASS:unclassified in the vocabulary at all', () => {
    expect(REVIEW_OUTCOME_TOKENS as readonly string[]).not.toContain('PASS:unclassified')
    expect(REVIEW_OUTCOME_TOKENS as readonly string[]).toContain('NO-VERDICT:unclassified')
  })

  it.each([
    ['a gate branch added later and never classified', 'some-future-outcome'],
    ['an outcome name with a typo in it', 'cache-hitt'],
  ])('%s → NO-VERDICT:unclassified, job green', (_label, outcome) => {
    const named = name({ OUTCOME: outcome })
    expect(named.token, named.stdout).toBe('NO-VERDICT:unclassified')
    expect(named.level).toBe('error')
    // #3861: naming never fails the job — the publish job comments and
    // re-runs once on this token.
    expect(named.status, named.stdout).toBe(0)
  })

  it('bot-authored — the one that was live — is NAMED, and legitimately a pass', () => {
    const named = name({ OUTCOME: 'bot-authored' })
    expect(named.token).toBe('PASS:bot-authored')
    expect(named.status, named.stdout).toBe(0)
  })

  it('a run-engine result with no name of its own is unclassified; every known result has one', () => {
    const named = name({ OUTCOME: 'run-engine', REVIEW_OUTCOME: 'success', result: 'some-future-result' })
    expect(named.token, named.stdout).toBe('NO-VERDICT:unclassified')
    expect(named.status, named.stdout).toBe(0)
    for (const result of REVIEW_CI_RESULTS) {
      const n = name({ OUTCOME: 'run-engine', REVIEW_OUTCOME: 'success', result })
      expect(n.token, `result=${result}:\n${n.stdout}`).toBeDefined()
      expect(n.token, `result=${result} fell through to the catch-all`).not.toBe('NO-VERDICT:unclassified')
    }
  })

  // The other half: the fix must not have made the gate always fail. Every
  // legitimately green outcome keeps its own name and exits 0.
  it.each(greenKindsNamedOutright)('%s still concludes green, with a name of its own', (kind) => {
    const named = name({ OUTCOME: kind })
    expect(named.token, `${kind} lost its name:\n${named.stdout}`).toBeDefined()
    expect(named.token, `${kind} fell through to the catch-all — name it`).not.toBe('NO-VERDICT:unclassified')
    expect(named.token as string).toMatch(/^PASS:/)
    expect(named.level).toBe('notice')
    expect(named.status, named.stdout).toBe(0)
  })

  // #2014: only a FAIL is carried, and it is named as the rejection it is —
  // the publish job re-requests changes on this head.
  it('a carried verdict is REJECTED:carried — only a FAIL is carried (#2014)', () => {
    const named = name({ OUTCOME: 'carried' })
    expect(named.token, named.stdout).toBe('REJECTED:carried')
    expect(named.level).toBe('error')
    expect(named.status, named.stdout).toBe(0)
  })

  it.each(['pass', 'cache-pass'])('run-engine with result=%s still concludes green', (result) => {
    const named = name({ OUTCOME: 'run-engine', REVIEW_OUTCOME: 'success', result })
    expect(named.token as string).toMatch(/^PASS:/)
    expect(named.status, named.stdout).toBe(0)
  })

  it('names every no-verdict and rejected outcome without failing the job', () => {
    for (const [facts, token] of [
      [{ OUTCOME: 'unreviewed' }, 'NO-VERDICT:unreviewed'],
      [{ OUTCOME: 'not-requested' }, 'NO-VERDICT:not-requested'],
      [{ OUTCOME: 'run-engine', REVIEW_OUTCOME: 'success', result: 'fail' }, 'REJECTED:reviewed'],
    ] as const) {
      const named = name(facts)
      expect(named.token, named.stdout).toBe(token)
      expect(named.status, named.stdout).toBe(0)
    }
  })

  describe('the rail can fail', () => {
    // Put the pre-#1588 default back into the shipped script and watch the
    // false pass return. This is the whole defect, in one line of shell.
    it('catches the *) PASS default coming back', () => {
      const reverted = namingScript()
        .replace(
          /^([ \t]*)\*\) token="NO-VERDICT:unclassified" ;;$/gm,
          '$1*) token="PASS:unclassified" ;;',
        )
        // …and the detail line it used to carry, so the reverted script runs
        // to completion instead of tripping `set -u` on an unnamed token.
        .replace(
          /^([ \t]*)PASS:low-tier\) detail=.*$/m,
          '$&\n$1PASS:unclassified) detail="passed by a path this step has no name for; read the log" ;;',
        )
      expect(reverted, 'the revert patch did not apply — this test is vacuous').not.toBe(namingScript())
      expect(reverted).toContain('*) token="PASS:unclassified" ;;')
      expect(reverted).toContain('PASS:unclassified) detail=')

      const broken = name({ OUTCOME: 'some-future-outcome' }, reverted)
      // A pass name, notice-level, and — because the token no longer exists
      // in the vocabulary — unreadable to tooling as well:
      // `reviewOutcomeToken` answers UNKNOWN, which is never a verdict.
      expect(broken.level, `the reverted script emitted no annotation:\n${broken.stdout}`).toBe('notice')
      expect(broken.status, 'the reverted script concluded green').toBe(0)
      expect(broken.token).toBeUndefined()
      expect(broken.stdout).toContain('PASS:unclassified')

      // And the shipped script, over the same facts, names it NO-VERDICT.
      const shipped = name({ OUTCOME: 'some-future-outcome' })
      expect(shipped.token).toBe('NO-VERDICT:unclassified')
      expect(shipped.status).toBe(0)
    })
  })
})
