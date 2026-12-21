import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

/**
 * The request step of dependabot-review-request.yml, run for real against a
 * fake `gh` (#3931). The fake answers each read with JSON in the REST API's
 * shape and applies the step's own `--jq` filter with `jq`, page by page as
 * `gh --paginate` does.
 */

const HEAD = 'a'.repeat(40)
const OLD = 'c'.repeat(40)
const OWNER = 'the-owner'
const BOT = 'llamenos-auto'
const CODEOWNERS = `# policy: @someone-in-a-comment decides nothing\n*  @${OWNER}\n/deploy/  @${OWNER} # why @another-in-a-comment\n`

interface Step { run?: string; env?: Record<string, string> }
const workflow = parseYaml(readFileSync(join(process.cwd(), '.github', 'workflows', 'dependabot-review-request.yml'), 'utf8')) as {
  jobs: Record<string, { steps: Step[] }>
}
const step = workflow.jobs['request-review']?.steps[0]
if (typeof step?.run !== 'string') throw new Error('no request step — the parser must not pass vacuously')
const script = step.run

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FIXTURES/calls"
endpoint= filter=
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) filter="$2"; shift ;;
    repos/*) endpoint="$1" ;;
    -X) [ "$2" = POST ] && exit 0; shift ;;
  esac
  shift
done
case "$endpoint" in
  */commits/*/pulls) file=commit-pulls ;;
  */pulls/7) file=pull ;;
  */contents/CODEOWNERS?ref=main) exec cat "$FIXTURES/CODEOWNERS" ;;
  */pulls/7/reviews?per_page=100) file=reviews ;;
  */pulls/7/requested_reviewers) file=requested ;;
  *) echo "unexpected gh call: $endpoint" >&2; exit 9 ;;
esac
jq -r "$filter" "$FIXTURES/$file"
`

interface Review { user: { login: string } | null; state: string; commit_id: string }
const review = (login: string, state: string, commit_id = HEAD): Review => ({ user: { login }, state, commit_id })

function run({ reviewPages = [[]], requested = [], codeowners = CODEOWNERS }: {
  reviewPages?: Review[][]
  requested?: string[]
  codeowners?: string
}) {
  const dir = tmpDir('llamenos-dependabot-request-')
  writeFileSync(join(dir, 'gh'), FAKE_GH)
  chmodSync(join(dir, 'gh'), 0o755)
  writeFileSync(join(dir, 'commit-pulls'), JSON.stringify([{ number: 7, state: 'open' }]))
  writeFileSync(join(dir, 'pull'), JSON.stringify({ user: { login: 'dependabot[bot]' }, head: { sha: HEAD }, base: { ref: 'main' } }))
  writeFileSync(join(dir, 'CODEOWNERS'), codeowners)
  writeFileSync(join(dir, 'reviews'), reviewPages.map((page) => JSON.stringify(page)).join('\n'))
  writeFileSync(join(dir, 'requested'), JSON.stringify({ users: requested.map((login) => ({ login })), teams: [] }))
  writeFileSync(join(dir, 'step.sh'), script)
  const r = spawnSync('bash', [join(dir, 'step.sh')], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env['PATH'] ?? ''}`, FIXTURES: dir, GH_TOKEN: 'fake', REPO: 'o/r', HEAD_SHA: HEAD, REVIEWER: BOT },
  })
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n') : []
  return { status: r.status, output: `${r.stdout}\n${r.stderr}`, requests: calls.filter((c) => c.includes('-X POST')) }
}

const REQUEST = `api -X POST repos/o/r/pulls/7/requested_reviewers -f reviewers[]=${BOT} --silent`

describe('rail: a green Dependabot head is sent for review unless a code owner has it (#3931)', () => {
  it.each<[string, Parameters<typeof run>[0]]>([
    ['nobody has reviewed it', {}],
    ['a non-owner approved this head', { reviewPages: [[review(BOT, 'APPROVED')]] }],
    ['the owner approved an older head', { reviewPages: [[review(OWNER, 'APPROVED', OLD)]] }],
    // GitHub makes this request from CODEOWNERS when the PR opens (#3877).
    ['only the owner\'s CODEOWNERS request is pending', { reviewPages: [[review(BOT, 'APPROVED', OLD)]], requested: [OWNER] }],
    ['the owner only commented on this head', { reviewPages: [[review(OWNER, 'COMMENTED')]] }],
    ['the owner approved, then requested changes', { reviewPages: [[review(OWNER, 'APPROVED'), review(OWNER, 'CHANGES_REQUESTED')]] }],
    ['the owner\'s approval was dismissed', { reviewPages: [[review(OWNER, 'DISMISSED')]] }],
    ['the approver is named only in a CODEOWNERS comment', { reviewPages: [[review('someone-in-a-comment', 'APPROVED'), review('another-in-a-comment', 'APPROVED')]] }],
    ['the reviewer\'s account no longer exists', { reviewPages: [[{ user: null, state: 'APPROVED', commit_id: HEAD }]] }],
  ])('requests the review when %s', (_what, input) => {
    const { status, output, requests } = run(input)
    expect(status, output).toBe(0)
    expect(requests).toEqual([REQUEST])
  })

  it.each<[string, Parameters<typeof run>[0], string]>([
    ['the owner approved this head', { reviewPages: [[review(OWNER, 'APPROVED')]] }, `code owner ${OWNER} already approved`],
    ['the owner approved and then commented', { reviewPages: [[review(OWNER, 'APPROVED'), review(OWNER, 'COMMENTED')]] }, 'already approved'],
    ['the owner\'s approval is on a later page', { reviewPages: [[review(BOT, 'APPROVED')], [review(OWNER, 'APPROVED')]] }, 'already approved'],
    ['the login differs only in case', { reviewPages: [[review('The-Owner', 'APPROVED')]] }, 'already approved'],
    ['CODEOWNERS names someone else, who approved', { reviewPages: [[review('new-owner', 'APPROVED')]], codeowners: '* @new-owner\n' }, 'code owner new-owner already approved'],
    ['the request is already pending', { requested: [OWNER, BOT] }, `a review from ${BOT} is already requested`],
  ])('requests nothing when %s', (_what, input, why) => {
    const { status, output, requests } = run(input)
    expect(status, output).toBe(0)
    expect(output).toContain(why)
    expect(requests).toEqual([])
  })

  it('fails, requesting nothing, when CODEOWNERS names no owner', () => {
    const { status, output, requests } = run({ codeowners: '# nobody\n' })
    expect(status).toBe(1)
    expect(output).toContain('names no owner')
    expect(requests).toEqual([])
  })
})
