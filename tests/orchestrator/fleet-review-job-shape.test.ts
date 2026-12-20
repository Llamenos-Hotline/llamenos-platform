import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { jobNameOn, type RunEvent } from './required-context-creation'

/**
 * Rails for the shape of `fleet/review` after #3868 round 3 (F5).
 *
 * `fleet/review` is not a required context any more (ruleset 15885614 requires
 * `ci-status`, `gitleaks`, `CodeQL`, `fleet/verify` and a code-owner
 * approval). The merge-queue arm that used to REPORT its verdict on the queue
 * ref (#1187) therefore blocked nothing — and on a rejected head it printed
 * "fleet/review PASS — reported". It is deleted, with its trigger, its step,
 * its ~25 `!= 'merge_group'` guards and the 850-line test file that pinned it.
 * What stays pinned is what still matters: the carrier name is the literal
 * `fleet/review` on every head event, exactly one job carries it, and that job
 * is never skipped by a job-level `if:`.
 */

const FLEET_REVIEW_YML = join(process.cwd(), '.github', 'workflows', 'fleet-review.yml')
const REQUIRED_CONTEXT = 'fleet/review'

interface WorkflowJob { name?: string; if?: string }
interface WorkflowDoc { on?: Record<string, unknown>; jobs: Record<string, WorkflowJob> }

const text = (): string => readFileSync(FLEET_REVIEW_YML, 'utf8')
const doc = (): WorkflowDoc => parseYaml(text()) as WorkflowDoc
const reviewJob = (): WorkflowJob => {
  const job = doc().jobs['fleet-review']
  if (!job) throw new Error('no "fleet-review" job — the parser must not pass vacuously')
  return job
}

describe('rail: no merge-queue arm (#3868 round 3, F5)', () => {
  it('does not trigger on merge_group', () => {
    expect(Object.keys(doc().on ?? {})).not.toContain('merge_group')
  })

  it('mentions merge_group nowhere in executable text — no step, guard, env or expression', () => {
    const code = text().split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    expect(code).not.toMatch(/merge_group/)
    expect(code).not.toMatch(/steps\.queue\b/)
  })

  it('still triggers on a review request (through its caller), a head push, and a manual dispatch', () => {
    const on = doc().on ?? {}
    expect(on['pull_request']).toBeDefined()
    expect(on['workflow_call']).toBeDefined()
    expect(on['workflow_dispatch']).toBeDefined()
  })
})

describe('rail: the carrier is byte-identical `fleet/review` on every head event', () => {
  const CARRIER_EVENTS: RunEvent[] = [
    { event: 'pull_request', action: 'opened' },
    { event: 'pull_request', action: 'synchronize' },
  ]

  it('the carrier job is named exactly `fleet/review` on every head event', () => {
    for (const e of CARRIER_EVENTS) {
      expect(jobNameOn('fleet-review.yml', 'fleet-review', reviewJob(), e), `${e.event}.${e.action}`).toBe(REQUIRED_CONTEXT)
    }
  })

  it('the `name:` line carries the literal bytes, with nothing around them', () => {
    const nameLines = text().split('\n').filter((l) => /^ {4}name: /.test(l))
    const carrierLines = nameLines.filter((l) => l.includes(`'${REQUIRED_CONTEXT}'`))
    expect(carrierLines, 'no job-level name: line carries the literal — the grep must not pass vacuously').toHaveLength(1)
    expect(carrierLines[0]).toMatch(/^ {4}name: \$\{\{ .* \}\}$/)
  })

  it('exactly one job declares that name — never a second, event-split copy', () => {
    const events: RunEvent[] = [...CARRIER_EVENTS, { event: 'pull_request', action: 'review_requested' }, { event: 'workflow_dispatch' }]
    const producers = Object.entries(doc().jobs)
      .filter(([key, job]) => events.some((e) => jobNameOn('fleet-review.yml', key, job, e) === REQUIRED_CONTEXT))
    expect(producers.map(([key]) => key)).toEqual(['fleet-review'])
  })

  it('that one job carries no job-level if: — so it is never skipped (#848)', () => {
    expect(reviewJob().if).toBeUndefined()
  })
})
