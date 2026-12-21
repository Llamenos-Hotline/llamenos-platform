import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  reviewRequestFor, reviewRequestEventFromEnv, reviewTriggerLogins,
  REVIEW_REQUEST_LOGIN, RELEASE_REVIEW_REQUEST_LOGIN, REVIEW_REQUEST_ACTION, REVIEW_REQUEST_EVENT, REVIEW_TRIGGER_LOGINS,
  type ReviewRequestDecision, type ReviewRequestEvent,
} from '../../orchestrator/src/ci.js'
import { KNOPE_RELEASE_BRANCH } from '../../orchestrator/src/roles/release.js'

/**
 * Rails for WHO may start the fleet review (#1232), and on WHICH event
 * (#3868: only `pull_request_target`/`review_requested`).
 *
 * THE BUG. The fleet review runs only when a review is requested from a
 * recognised login. After #1164 that meant
 * `llamenos-auto` anywhere, or `rhonda-rodododo` on the `release` branch
 * only. A PR `llamenos-auto` itself authored on any other branch therefore
 * had no route at all: GitHub refuses to request a PR's own author (422),
 * the operator was refused off `release`, and a team request carries no
 * `requested_reviewer`. #1183 sat unmergeable with nothing to press.
 *
 * THE INVARIANT, pinned for every author and branch this repo sees: some
 * review request GitHub will accept starts the review, and no request
 * naming the PR's own author — directly or through a team — ever does.
 *
 * Half of this file drives `reviewRequestFor` directly. The other half runs
 * the real chain: the review step's `env:` from fleet-review.yml, evaluated
 * against `review_requested` payloads shaped like #1183's own events, read
 * by the CLI's own env reader, judged by the CLI's own decision. The pure
 * function alone cannot catch the half of the bug that lives in the
 * workflow — a gate that needs the PR's author is no fix if the workflow
 * never hands the author over.
 */

const AUTO = REVIEW_REQUEST_LOGIN
const OPERATOR = RELEASE_REVIEW_REQUEST_LOGIN

/** Who opens PRs here — the last 300: `rhonda-rodododo` 265, dependabot 23,
 *  `llamenos-auto` 7 (4 of them knope release PRs), github-actions 5 — plus
 *  a colleague, who has not happened yet but will. */
const AUTHORS = [AUTO, OPERATOR, 'dependabot[bot]', 'github-actions[bot]', 'some-colleague']
const BRANCHES = [KNOPE_RELEASE_BRANCH, 'fleet/infra/1', 'll-fix-1124-verify-trigger']
const CELLS = AUTHORS.flatMap((author) => BRANCHES.map((branch) => [author, branch] as const))

/** Every USER a review could be requested from. GitHub refuses exactly one
 *  of them per PR: its author. */
const USERS = [AUTO, OPERATOR, 'some-colleague', 'another-human']
const requestableOn = (author: string): string[] => USERS.filter((u) => u.toLowerCase() !== author.toLowerCase())

const pullRequest = (over: Partial<ReviewRequestEvent>): ReviewRequestEvent => ({
  eventName: REVIEW_REQUEST_EVENT, action: REVIEW_REQUEST_ACTION, requestedReviewer: undefined, requestedTeam: undefined,
  prAuthor: undefined, branch: 'fleet/infra/1', ...over,
})

describe('rail: only a review request starts a review (#3868)', () => {
  it.each([
    ['pull_request_target', 'opened'], ['pull_request_target', 'synchronize'], ['pull_request_target', 'reopened'],
    ['pull_request_target', 'labeled'], ['pull_request', 'review_requested'], ['pull_request', 'synchronize'],
    ['push', ''], ['merge_group', 'checks_requested'], ['workflow_dispatch', ''],
  ])('%s/%s with a trigger login named starts nothing', (eventName, action) => {
    const d = reviewRequestFor(pullRequest({ eventName, action, requestedReviewer: AUTO, prAuthor: OPERATOR }))
    expect(d.requested).toBe(false)
    expect(!d.requested && d.reason).toContain(`only \`${REVIEW_REQUEST_EVENT}\`/\`${REVIEW_REQUEST_ACTION}\``)
  })

  it('every login reviewTriggerLogins can return is in REVIEW_TRIGGER_LOGINS, and every one is returned somewhere', () => {
    const seen = new Set(CELLS.flatMap(([prAuthor, branch]) => reviewTriggerLogins({ prAuthor, branch })))
    expect([...seen].sort()).toEqual([...REVIEW_TRIGGER_LOGINS].sort())
  })
})

describe('rail: every PR has a route to a fleet review (#1232)', () => {
  it.each(CELLS)('a PR by %s on %s can be sent for review by a request GitHub accepts', (author, branch) => {
    const routes = requestableOn(author).filter((login) =>
      reviewRequestFor(pullRequest({ requestedReviewer: login, prAuthor: author, branch })).requested)
    expect(
      routes,
      `no review request GitHub would accept starts the fleet review on a PR by ${author} on ${branch} — it can never merge`,
    ).not.toEqual([])
  })

  // The live instance, exactly: #1183, `llamenos-auto`'s PR on a feature branch.
  it('#1183: requesting the operator on llamenos-auto\'s feature-branch PR starts the review', () => {
    expect(reviewRequestFor(pullRequest({
      requestedReviewer: OPERATOR, prAuthor: AUTO, branch: 'll-fix-1124-verify-trigger',
    }))).toEqual({ requested: true })
  })

  // `pr-why` and the board name `reviewTriggerLogins` as who to request. It
  // must name exactly the users the gate accepts — a login it names but the
  // gate refuses is #1183's circle again, and one the gate accepts but it
  // never names is a route nobody is told about.
  it.each(CELLS)('on a PR by %s on %s, the logins the tools tell you to request are exactly the ones that work', (author, branch) => {
    const accepted = USERS.filter((login) =>
      reviewRequestFor(pullRequest({ requestedReviewer: login, prAuthor: author, branch })).requested)
    expect([...reviewTriggerLogins({ prAuthor: author, branch })].sort()).toEqual([...accepted].sort())
  })
})

describe('rail: nobody can start their own review', () => {
  it.each(CELLS)('a request naming the PR\'s own author (%s, on %s) never starts it, in any letter case', (author, branch) => {
    for (const spelling of [author, author.toUpperCase(), ` ${author} `]) {
      expect(reviewRequestFor(pullRequest({ requestedReviewer: spelling, prAuthor: author, branch })).requested).toBe(false)
    }
    expect(reviewTriggerLogins({ prAuthor: author, branch }).map((l) => l.toLowerCase())).not.toContain(author.toLowerCase())
  })

  // GitHub refuses to request a PR's author but accepts a TEAM the author is
  // on. On #1183 the operator requested `review-agent-team`, whose only
  // member is `llamenos-auto` — the PR's own author. A team is therefore
  // never a trigger; what the rail checks is that the refusal SAYS so and
  // names who to ask, instead of the old silent no-op.
  it.each(CELLS)('a TEAM request on a PR by %s on %s never starts it, and the refusal names the team', (author, branch) => {
    const d = reviewRequestFor(pullRequest({ requestedTeam: 'review-agent-team', prAuthor: author, branch }))
    expect(d.requested).toBe(false)
    expect(!d.requested && d.reason).toContain('`review-agent-team`')
    expect(!d.requested && d.reason).toMatch(/team is never a trigger/)
  })
})

describe('rail: the operator stands in only where llamenos-auto cannot be asked', () => {
  // CODEOWNERS names `rhonda-rodododo` on every high-impact path, so GitHub
  // requests that login by itself when almost any PR opens. Accepting it on
  // every PR it did not write would start a model review on every
  // dependabot PR at the moment it is opened.
  it.each([
    ['dependabot[bot]', 'dependabot/github_actions/actions/checkout-7'],
    ['github-actions[bot]', 'fleet/infra/1'],
    ['some-colleague', 'feature/x'],
  ])('the CODEOWNERS request for the operator on a PR by %s (%s) does not start a review', (author, branch) => {
    const d = reviewRequestFor(pullRequest({ requestedReviewer: OPERATOR, prAuthor: author, branch }))
    expect(d.requested).toBe(false)
    expect(!d.requested && d.reason).toContain(`only \`${AUTO}\` is`)
  })

  it('an unknown author only ever narrows: the stand-in route stays shut without one', () => {
    expect(reviewRequestFor(pullRequest({ requestedReviewer: OPERATOR, branch: 'fleet/infra/1' })).requested).toBe(false)
    expect(reviewRequestFor(pullRequest({ requestedReviewer: OPERATOR, prAuthor: '', branch: 'fleet/infra/1' })).requested).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The workflow half: fleet-review.yml's review `env:` → the CLI's own reader →
// the CLI's own decision, against payloads shaped like #1183's events.
// ---------------------------------------------------------------------------

interface WorkflowStep { id?: string; env?: Record<string, unknown>; run?: string }
interface WorkflowJob { if?: string; steps?: WorkflowStep[] }
interface WorkflowDoc { jobs: Record<string, WorkflowJob> }

const FLEET_REVIEW_YML = join(process.cwd(), '.github', 'workflows', 'fleet-review.yml')
const fleetReview = (): WorkflowDoc => parseYaml(readFileSync(FLEET_REVIEW_YML, 'utf8')) as WorkflowDoc

function reviewStep(): WorkflowStep {
  const step = fleetReview().jobs['review']?.steps?.find((s) => s.id === 'review')
  if (step?.env === undefined) throw new Error('no `review` step with an env: block in fleet-review.yml — this rail must not pass vacuously')
  return step
}

/** GitHub's evaluation of `${{ <context path> }}` for the review step's
 *  event fields: a missing property is `null`, which `env:` renders as ''.
 *  Any other expression over `github.event*` is refused outright — the rule
 *  must never be re-expressed in YAML (#1213's shim was). */
function evaluateReviewEnv(context: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, raw] of Object.entries(reviewStep().env ?? {})) {
    const value = String(raw)
    const path = /^\$\{\{\s*([A-Za-z_][\w.]*)\s*\}\}$/.exec(value)?.[1]
    if (path === undefined) {
      if (value.includes('github.event')) {
        throw new Error(`${key} is not a single context path (${value}) — the review step must hand over raw event fields only`)
      }
      env[key] = value
      continue
    }
    let v: unknown = context
    for (const part of path.split('.')) v = v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined
    env[key] = v === undefined || v === null ? '' : String(v)
  }
  return env
}

interface PrPayload { number: number; user: { login: string }; head: { ref: string } }
const PR_1183: PrPayload = { number: 1183, user: { login: AUTO }, head: { ref: 'll-fix-1124-verify-trigger' } }
const FLEET_PR: PrPayload = { number: 1230, user: { login: OPERATOR }, head: { ref: 'fleet/infra/1230' } }
const DEPENDABOT_PR: PrPayload = { number: 946, user: { login: 'dependabot[bot]' }, head: { ref: 'dependabot/docker/deploy/docker/node-24' } }

/** Judge one `review_requested` delivery exactly as the review step would. */
function judge(pr: PrPayload, requested: { requested_reviewer: { login: string } } | { requested_team: { name: string; slug: string } }): ReviewRequestDecision {
  const env = evaluateReviewEnv({
    github: { event_name: 'pull_request_target', event: { action: 'review_requested', number: pr.number, pull_request: pr, ...requested } },
  })
  return reviewRequestFor(reviewRequestEventFromEnv(env, pr.head.ref))
}

describe('rail: the workflow hands the review step what it needs to decide (#1232)', () => {
  it('#1183: the operator\'s request on llamenos-auto\'s PR starts the review', () => {
    expect(judge(PR_1183, { requested_reviewer: { login: OPERATOR } })).toEqual({ requested: true })
  })

  it('an operator-authored fleet PR is still started by requesting llamenos-auto', () => {
    expect(judge(FLEET_PR, { requested_reviewer: { login: AUTO } })).toEqual({ requested: true })
  })

  it('a dependabot PR is not started by the CODEOWNERS request for the operator', () => {
    expect(judge(DEPENDABOT_PR, { requested_reviewer: { login: OPERATOR } }).requested).toBe(false)
    expect(judge(DEPENDABOT_PR, { requested_reviewer: { login: AUTO } })).toEqual({ requested: true })
  })

  // The job `if:` is a pre-filter, so a CODEOWNERS request for some other
  // reviewer never starts the self-hosted runner. It may name logins only as
  // the exact union ci.ts can return: a login missing from it is a route the
  // `if:` silently closes; an extra one starts runs ci.ts always refuses.
  it('the job if: pre-filters on exactly REVIEW_TRIGGER_LOGINS, and on a same-repo head', () => {
    const cond = fleetReview().jobs['review']?.if ?? ''
    const list = /contains\(fromJSON\('(\[[^']*\])'\), github\.event\.requested_reviewer\.login\)/.exec(cond)?.[1]
    expect(list, 'no requested-reviewer pre-filter in the review job if:').toBeDefined()
    expect((JSON.parse(list ?? '[]') as string[]).sort()).toEqual([...REVIEW_TRIGGER_LOGINS].sort())
    expect(cond).toContain('github.event.pull_request.head.repo.full_name == github.repository')
  })

  it('no other expression in fleet-review.yml names a trigger login — the rule lives in ci.ts', () => {
    const body = readFileSync(FLEET_REVIEW_YML, 'utf8').split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n')
    const exprs = [...body.matchAll(/\$\{\{[^}]*\}\}/g)].map(([e]) => e.toLowerCase())
    for (const expr of exprs) {
      expect(expr, expr).not.toContain(AUTO)
      expect(expr, expr).not.toContain(OPERATOR)
    }
  })

  // The chain above proves the YAML and ci.ts agree; this pins the one line
  // of glue between them, so the CLI cannot drift back to reading the
  // variables itself and bypass the reader tested here.
  it('the review-ci command reads the event through reviewRequestEventFromEnv', () => {
    const cli = readFileSync(join(process.cwd(), 'orchestrator', 'src', 'cli.ts'), 'utf8')
    expect(cli).toContain('reviewRequestFor(reviewRequestEventFromEnv(process.env, ctx.branch))')
    expect(cli).not.toContain("process.env['FLEET_REVIEW_REQUESTED_REVIEWER']")
  })
})
