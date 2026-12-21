import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { buildReviewPayload, FINDINGS_HEADING, FLEET_REVIEW_MARKER, type ReviewPayload } from '../../orchestrator/src/review-findings.js'
import { HIGH_IMPACT_TIMEOUT_MS } from '../../orchestrator/src/review.js'
import { REVIEW_REQUEST_LOGIN } from '../../orchestrator/src/ci.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

/**
 * The fleet review is a plain GitHub pull-request review (#3868):
 *
 *  - it runs ONLY when a review is requested — `pull_request_target`,
 *    `review_requested` — and nothing runs it on a push, an open, a
 *    synchronize or a merge group;
 *  - one run posts AT MOST ONE review (APPROVE, COMMENT or REQUEST_CHANGES),
 *    findings in its body, blocking findings as inline comments — never a
 *    separate comment, never a second review — and approves only a PR the
 *    fleet or a bot opened, into the default branch, on the head it read;
 *  - the reviewer token lives in the `fleet-review` environment (deployment
 *    branch `main` only), and only the `post` job — which checks out nothing
 *    and runs no repository code — can name it. A `pull_request_target` run
 *    is on the default branch's ref; any workflow a PR adds or edits runs on
 *    the PR's ref, which the environment refuses.
 */

const WORKFLOWS = join(process.cwd(), '.github', 'workflows')
const FLEET_REVIEW = 'fleet-review.yml'
const TOKEN = 'FLEET_REVIEW_TOKEN'
const ENVIRONMENT = 'fleet-review'

interface Step { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }
interface Job {
  'runs-on'?: unknown
  if?: string
  permissions?: unknown
  environment?: unknown
  needs?: unknown
  'timeout-minutes'?: number
  steps?: Step[]
}
interface Workflow { on?: unknown; jobs?: Record<string, Job> }

const yamlText = (file: string): string => readFileSync(join(WORKFLOWS, file), 'utf8')
const workflow = (file: string): Workflow => parseYaml(yamlText(file)) as Workflow
const workflowFiles = (): string[] => readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))
/** The YAML without its comment lines — a comment names things, it runs nothing. */
const codeOf = (text: string): string => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')

describe('rail: a review runs only when one is requested (#3868)', () => {
  it('fleet-review.yml triggers on pull_request_target review_requested, and on nothing else', () => {
    expect(workflow(FLEET_REVIEW).on).toEqual({ pull_request_target: { types: ['review_requested'] } })
  })

  it('no other workflow runs the review — push, synchronize, open and merge_group start nothing', () => {
    expect(workflowFiles().length).toBeGreaterThan(10)
    const runners = workflowFiles().filter((f) => /\breview-ci\b/.test(codeOf(yamlText(f))))
    expect(runners).toEqual([FLEET_REVIEW])
  })

  it('a review request starts this workflow and no other — no re-evaluation, no carrier re-run, no extra check', () => {
    const onRequest = workflowFiles().filter((f) => JSON.stringify(workflow(f).on ?? null).includes('review_requested'))
    expect(onRequest).toEqual([FLEET_REVIEW])
    expect(workflowFiles().filter((f) => f.startsWith('fleet-review'))).toEqual([FLEET_REVIEW])
  })
})

describe('rail: only the post job can reach the reviewer token (#3868)', () => {
  it('no workflow job but fleet-review.yml\'s `post` names the token or the environment', () => {
    const holders: string[] = []
    for (const f of workflowFiles()) {
      for (const [id, job] of Object.entries(workflow(f).jobs ?? {})) {
        const text = JSON.stringify(job)
        if (text.includes(TOKEN) || JSON.stringify(job.environment ?? '').includes(ENVIRONMENT)) holders.push(`${f}:${id}`)
      }
      // Workflow-level env could hand it to every job.
      const top = parseYaml(yamlText(f)) as Record<string, unknown>
      expect(JSON.stringify(top['env'] ?? {}), `${f} names the token at workflow level`).not.toContain(TOKEN)
    }
    expect(holders).toEqual([`${FLEET_REVIEW}:post`])
  })

  // A secret is reachable only through a workflow's `secrets` context (a
  // composite action has none), so the workflows are the boundary; the CI
  // helper scripts and the orchestrator are scanned so nothing reads it from
  // the environment either.
  it('nothing else under .github/workflows/, .github/scripts/ or orchestrator/ names the token outside a comment', () => {
    const offenders: string[] = []
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.git') continue
        const full = join(dir, e.name)
        if (e.isDirectory()) walk(full)
        else if (/\.(?:ya?ml|ts|js|sh|py|json)$/.test(e.name) && full !== join(WORKFLOWS, FLEET_REVIEW)) {
          if (codeOf(readFileSync(full, 'utf8')).split('\n').some((l) => l.includes(TOKEN) && !/^\s*(?:\/\/|\*)/.test(l))) offenders.push(full)
        }
      }
    }
    for (const d of ['.github/workflows', '.github/scripts', 'orchestrator']) walk(join(process.cwd(), d))
    expect(offenders).toEqual([])
  })

  it('the post job is GitHub-hosted, environment-gated, holds no GITHUB_TOKEN scope, and checks out nothing', () => {
    const post = workflow(FLEET_REVIEW).jobs?.['post']
    expect(post).toBeDefined()
    expect(post?.environment).toBe(ENVIRONMENT)
    expect(post?.['runs-on']).toBe('ubuntu-latest')
    expect(post?.permissions).toEqual({})
    expect(post?.needs).toEqual(['review'])
    for (const step of post?.steps ?? []) {
      expect(step.uses ?? '', `${step.name}: the post job must not check out the repository`).not.toMatch(/actions\/checkout/)
      expect(step.run ?? '', `${step.name}: the post job must run no repository code`).not.toMatch(/\bbun\b|\bnode\b|\bnpx\b|\.\/|orchestrator\//)
    }
    expect(post?.steps?.map((s) => s.uses?.split('@')[0] ?? 'run')).toEqual(['actions/download-artifact', 'run'])
  })

  it('the review job is read-only, holds no secret but the engine key, and runs the default branch\'s commit', () => {
    const review = workflow(FLEET_REVIEW).jobs?.['review']
    expect(review?.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' })
    expect(review?.environment).toBeUndefined()
    expect(review?.['runs-on']).toEqual(['self-hosted', 'fleet-review'])
    expect(review?.if, 'a fork PR must never reach the self-hosted box').toContain('github.event.pull_request.head.repo.full_name == github.repository')
    expect(review?.if, 'only a PR into the default branch is reviewed').toContain('github.event.pull_request.base.ref == github.event.repository.default_branch')
    const secrets = [...JSON.stringify(review).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1])
    expect([...new Set(secrets)]).toEqual(['FLEET_REVIEW_API_KEY'])
    const checkout = review?.steps?.find((s) => s.uses?.startsWith('actions/checkout@'))
    expect(checkout?.with?.['ref'], 'the code that runs is the default branch\'s own commit, never the PR\'s base or head').toBe('${{ github.sha }}')
    expect(checkout?.with?.['persist-credentials']).toBe(false)
  })

  it('the review job outlasts the reviewer\'s own high-impact wall clock', () => {
    const minutes = workflow(FLEET_REVIEW).jobs?.['review']?.['timeout-minutes'] ?? 0
    expect(minutes * 60_000).toBeGreaterThan(HIGH_IMPACT_TIMEOUT_MS)
  })
})

// ---------------------------------------------------------------------------
// The post step, run for real against a fake `gh`.
// ---------------------------------------------------------------------------

const DIFF = 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n const a = 1\n-const b = 2\n+const b = 3\n'
const BLOCKING = `I read the diff.\n\n${FINDINGS_HEADING}\n\nF1 issue (blocking): a defect\n- path: x.ts:2\n- problem: the guard is missing\n- fix: restore it\n\nVERDICT: FAIL`
const CLEAN = `I read the diff.\n\n${FINDINGS_HEADING}\n\nNone.\n\nVERDICT: PASS`
const HEAD = 'a'.repeat(40)

function postStep(): { run: string; literalEnv: Record<string, string> } {
  const step = workflow(FLEET_REVIEW).jobs?.['post']?.steps?.find((s) => s.name === 'Post the review')
  if (typeof step?.run !== 'string') throw new Error('no "Post the review" step — the parser must not pass vacuously')
  // The step's own literal env values (not `${{ }}` expressions) are part of
  // what runs, so they are passed exactly as written.
  const literalEnv = Object.fromEntries(Object.entries(step.env ?? {}).filter(([, v]) => !String(v).includes('${{')).map(([k, v]) => [k, String(v)]))
  return { run: step.run, literalEnv }
}

/** A `gh` that records every invocation, answers the reads the step makes
 *  (pushes newest first, as the activity API lists them), and keeps the body
 *  of every POST. */
const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  "api user --jq .login") echo reviewer-bot ;;
  "api repos/"*"/pulls/"*" --jq "*) printf '%s\n' "$FAKE_PR_STATE" ;;
  "api --paginate "*"/reviews?per_page=100 --jq "*) printf '%b' "$FAKE_OWN_REVIEWS" ;;
  "api --paginate "*"/commits?per_page=100 --jq "*) printf '%b' "$FAKE_COMMITS" ;;
  "api --paginate repos/"*"/activity?ref=refs/heads/fleet/infra/7-x&per_page=100 --jq "*) printf '%b' "$FAKE_PUSHES" ;;
  "api -X POST "*"/reviews --input "*)
    n=$(ls "$POSTS" | wc -l); cp "\${@: -3:1}" "$POSTS/$n.json"; echo "posted" ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`

let scratch: string

beforeEach(() => {
  scratch = tmpDir('llamenos-fleet-review-post-')
  writeFileSync(join(scratch, 'gh'), FAKE_GH)
  chmodSync(join(scratch, 'gh'), 0o755)
  spawnSync('mkdir', ['-p', join(scratch, 'posts'), join(scratch, 'tmp')])
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function runPost(payload: ReviewPayload | Record<string, unknown>, over: Record<string, string> = {}) {
  const file = join(scratch, 'payload.json')
  writeFileSync(file, JSON.stringify(payload))
  const step = postStep()
  writeFileSync(join(scratch, 'step.sh'), step.run)
  const r = spawnSync('bash', ['-e', join(scratch, 'step.sh')], {
    encoding: 'utf8',
    env: {
      PATH: `${scratch}:${process.env['PATH'] ?? ''}`,
      ...step.literalEnv,
      GH_TOKEN: 'fake', REPO: 'o/r', PR: '7', HEAD_SHA: HEAD, PAYLOAD: file,
      RUNNER_TEMP: join(scratch, 'tmp'), CALLS: join(scratch, 'calls'), POSTS: join(scratch, 'posts'), FAKE_OWN_REVIEWS: '',
      DEFAULT_BRANCH: 'main', FAKE_PR_STATE: `main ${HEAD} llamenos-auto fleet/infra/7-x`, FAKE_COMMITS: `${HEAD}|llamenos-auto|llamenos-auto|false\\n`,
      FAKE_PUSHES: `llamenos-auto|${HEAD}\\n`,
      ...over,
    },
  })
  const calls = existsSync(join(scratch, 'calls')) ? readFileSync(join(scratch, 'calls'), 'utf8').trim().split('\n').filter(Boolean) : []
  const posts = readdirSync(join(scratch, 'posts')).map((f) => JSON.parse(readFileSync(join(scratch, 'posts', f), 'utf8')) as Record<string, unknown>)
  return { status: r.status, output: `${r.stdout}\n${r.stderr}`, calls, posts }
}

const payloadOf = (verdict: 'PASS' | 'FAIL', text: string): ReviewPayload => {
  const p = buildReviewPayload([{ reviewer: 'general', verdict, text }], DIFF)
  if (!p) throw new Error('no payload')
  return p
}

describe('rail: a requested review posts exactly one review, findings and all (#3868)', () => {
  it('a blocking review is ONE REQUEST_CHANGES with the body and an inline comment, on the reviewed head', () => {
    const { status, output, calls, posts } = runPost(payloadOf('FAIL', BLOCKING))
    expect(status, output).toBe(0)
    expect(calls).toEqual([`api -X POST repos/o/r/pulls/7/reviews --input ${join(scratch, 'tmp', 'review.json')} --jq "posted \\(.state) review \\(.id) on PR #7"`])
    expect(posts).toHaveLength(1)
    const [review] = posts
    expect(review?.['event']).toBe('REQUEST_CHANGES')
    expect(String(review?.['body'])).toMatch(new RegExp(`^${FLEET_REVIEW_MARKER}`))
    expect(String(review?.['body'])).toContain('F1 issue (blocking)')
    expect(review?.['comments']).toEqual([expect.objectContaining({ path: 'x.ts', line: 2 })])
    expect(review?.['commit_id']).toBe(HEAD)
    expect(Object.keys(review ?? {}).sort()).toEqual(['body', 'comments', 'commit_id', 'event'])
  })

  it('a clean review is ONE APPROVE, after re-reading the PR and this identity\'s own reviews', () => {
    const { status, output, calls, posts } = runPost(payloadOf('PASS', CLEAN))
    expect(status, output).toBe(0)
    expect(calls.filter((c) => c.startsWith('api -X POST'))).toHaveLength(1)
    expect(posts.map((p) => p['event'])).toEqual(['APPROVE'])
    expect(posts[0]?.['commit_id']).toBe(HEAD)
  })

  const OLD = 'c'.repeat(40)
  /** One `sha|author|committer|verified` line per commit, as the step's jq prints them. */
  const commit = (author: string, committer: string, verified = false, sha = HEAD): string => `${sha}|${author}|${committer}|${verified}\\n`
  /** One `state|marked|commit_id` line per review of this identity. */
  const review = (state: string, marked: boolean, sha: string): string => `${state}|${marked}|${sha}\\n`
  /** One `actor|after` line per push GitHub recorded to the branch, newest first. */
  const push = (actor: string, sha = HEAD): string => `${actor}|${sha}\\n`

  it.each([
    ['dependabot[bot]', commit('dependabot[bot]', 'web-flow', true, OLD) + commit('dependabot[bot]', 'dependabot[bot]', true)],
    ['LLAMENOS-AUTO', commit('llamenos-auto', 'llamenos-auto')],
  ])('approves a PR the fleet or Dependabot opened and wrote every commit of (%s)', (author, commits) => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), {
      FAKE_PR_STATE: `main ${HEAD} ${author} fleet/infra/7-x`, FAKE_COMMITS: commits, FAKE_PUSHES: push(author) + push(author, OLD),
    })
    expect(posts.map((p) => p['event'])).toEqual(['APPROVE'])
  })

  it.each([
    ['a person\'s commit pushed onto a Dependabot branch', 'dependabot[bot]', commit('dependabot[bot]', 'web-flow', true, OLD) + commit('someone', 'someone', true), 'authored by someone and committed by someone'],
    ['an unsigned commit claiming to be Dependabot\'s', 'dependabot[bot]', commit('dependabot[bot]', 'web-flow', false), 'carries no signature GitHub verified'],
    ['a fleet commit re-committed by a person', 'llamenos-auto', commit('llamenos-auto', 'someone'), 'committed by someone'],
    ['a commit whose author maps to no account', 'llamenos-auto', commit('', 'llamenos-auto'), 'authored by an unknown account'],
    ['no readable commits', 'llamenos-auto', '', 'an unknown account'],
  ])('never approves %s', (_what, author, commits, why) => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), { FAKE_PR_STATE: `main ${HEAD} ${author} fleet/infra/7-x`, FAKE_COMMITS: commits, FAKE_PUSHES: push(author) })
    expect(posts.map((p) => p['event'])).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain(why)
    expect(String(posts[0]?.['body']), 'a COMMENT must not open by saying Approved').not.toContain('**Approved**')
    expect(String(posts[0]?.['body'])).toMatch(new RegExp(`^${FLEET_REVIEW_MARKER}\n\\*\\*Not approved\\*\\* — no blocking findings`))
  })

  it.each(['rhonda-rodododo', 'some-collaborator', 'github-actions[bot]'])('never approves a PR anyone else opened (%s) — it is a COMMENT, the findings intact', (author) => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), { FAKE_PR_STATE: `main ${HEAD} ${author} fleet/infra/7-x` })
    expect(posts.map((p) => p['event'])).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain(`the PR is authored by ${author}, and a person's PR needs a person's code-owner approval`)
    expect(String(posts[0]?.['body'])).toContain('## Findings')
  })

  it('the post step\'s literals are the source\'s: the fleet author is REVIEW_REQUEST_LOGIN, the bot the one the request workflow serves', () => {
    expect(postStep().literalEnv).toEqual({ FLEET_AUTHOR: REVIEW_REQUEST_LOGIN, BOT_AUTHOR: 'dependabot[bot]', MARKER: FLEET_REVIEW_MARKER })
    expect(readFileSync(join(WORKFLOWS, 'dependabot-review-request.yml'), 'utf8')).toContain('"$author" != "dependabot[bot]"')
  })

  // Commit fields are written by whoever pushes; GitHub's record of who moved
  // the ref is not. A push forged to look like the fleet's still names its pusher.
  it.each([
    ['a person pushed commits that claim to be the fleet\'s', push('someone') + push('llamenos-auto', OLD), 'someone pushed to the PR\'s branch'],
    ['a person pushed earlier and the fleet pushed last', push('llamenos-auto') + push('someone', OLD), 'someone pushed to the PR\'s branch'],
    ['a push with no actor GitHub can name', push(''), 'an unknown account pushed to the PR\'s branch'],
    ['no recorded push of the reviewed head', push('llamenos-auto', OLD), `GitHub records no push of the reviewed head ${HEAD.slice(0, 12)}`],
    ['no recorded push at all', '', `GitHub records no push of the reviewed head ${HEAD.slice(0, 12)}`],
  ])('never approves when %s', (_what, pushes, why) => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), { FAKE_PUSHES: pushes })
    expect(posts.map((p) => p['event'])).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain(why)
  })

  it('an APPROVE is a COMMENT when the PR was retargeted away from the default branch after the review read it', () => {
    const { posts, output } = runPost(payloadOf('PASS', CLEAN), { FAKE_PR_STATE: `attacker-base ${HEAD} llamenos-auto fleet/infra/7-x` })
    expect(posts.map((p) => p['event'])).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain('Not approved:** the PR now targets attacker-base, not main')
    expect(output).toContain('not approving #7')
  })

  it('an APPROVE is a COMMENT when the head moved after the review read it', () => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), { FAKE_PR_STATE: `main ${OLD} llamenos-auto fleet/infra/7-x` })
    expect(posts.map((p) => p['event'])).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain('the head moved to cccccccccccc')
  })

  it('an APPROVE clears the fleet\'s own REQUEST_CHANGES on an EARLIER head', () => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), { FAKE_OWN_REVIEWS: review('CHANGES_REQUESTED', true, OLD) })
    expect(posts.map((p) => p['event'])).toEqual(['APPROVE'])
  })

  it('never re-rolls: the fleet\'s own REQUEST_CHANGES on THIS head blocks its APPROVE of the same head', () => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), {
      FAKE_OWN_REVIEWS: review('CHANGES_REQUESTED', true, HEAD) + review('APPROVED', true, HEAD),
    })
    expect(posts.map((p) => p['event'])).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain('this review already requested changes on this head; push the fix, then re-request the review')
  })

  it('an APPROVE never clears a REQUEST_CHANGES a person wrote by hand under this identity — it posts as a COMMENT', () => {
    const { posts, output } = runPost(payloadOf('PASS', CLEAN), {
      FAKE_OWN_REVIEWS: review('APPROVED', true, OLD) + review('CHANGES_REQUESTED', false, OLD),
    })
    expect(posts.map((p) => p['event'])).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain('Not approved:** reviewer-bot has a manual changes-requested review on this PR')
    expect(output).toContain('not approving #7')
  })

  it('a hand-written REQUEST_CHANGES still stands after a later fleet REQUEST_CHANGES on an earlier head', () => {
    const { posts, output } = runPost(payloadOf('PASS', CLEAN), {
      FAKE_OWN_REVIEWS: review('CHANGES_REQUESTED', false, OLD) + review('CHANGES_REQUESTED', true, OLD),
    })
    expect(posts.map((p) => p['event']), output).toEqual(['COMMENT'])
    expect(String(posts[0]?.['body'])).toContain('manual changes-requested review on this PR, and it still stands')
  })

  it('a person lifts their own hand-written REQUEST_CHANGES by approving by hand', () => {
    const { posts } = runPost(payloadOf('PASS', CLEAN), {
      FAKE_OWN_REVIEWS: review('CHANGES_REQUESTED', false, OLD) + review('APPROVED', false, OLD) + review('CHANGES_REQUESTED', true, OLD),
    })
    expect(posts.map((p) => p['event'])).toEqual(['APPROVE'])
  })

  it('posts nothing for an event it does not know', () => {
    const { status, posts } = runPost({ event: 'DISMISS', body: 'x', comments: [] })
    expect(status).toBe(1)
    expect(posts).toEqual([])
  })

  it('posts nothing, and fails, without the token', () => {
    const { status, calls, output } = runPost(payloadOf('FAIL', BLOCKING), { GH_TOKEN: '' })
    expect(status).toBe(1)
    expect(calls).toEqual([])
    expect(output).toContain(`${TOKEN} is not set`)
  })
})
