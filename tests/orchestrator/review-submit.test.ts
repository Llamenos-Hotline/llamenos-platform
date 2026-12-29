import { beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import {
  buildReviewPayload, diffAnchors, realReviewerSession, reviewEventFor, submitReview,
  type PostReviewInput, type ReviewIo, type ReviewPayload, type ReviewerSession, type ReviewVerdict,
} from '../../orchestrator/src/review-submit.js'
import { classesFromBody, classesFromFiles, reviewClasses } from '../../orchestrator/src/review-classes.js'
import { TRUST_ANCHOR_APPROVERS, TRUST_ANCHOR_FILES } from '../../orchestrator/src/config.js'
import { fakeOperatorPat } from './fake-credentials.js'

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  const custom = Symbol.for('nodejs.util.promisify.custom')
  const fn = vi.fn() as ReturnType<typeof vi.fn> & Record<symbol, unknown>
  fn[custom] = fn
  return { ...real, execFile: fn }
})
const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>

const SHA = 'a'.repeat(40)
const CODE_OWNER = TRUST_ANCHOR_APPROVERS[0] as string

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' line1',
  '+line2',
  ' line3',
  '',
].join('\n')

const FINDINGS = [
  'Reviewed the change.',
  '',
  '## Findings',
  '',
  'F1 issue (blocking): the guard is skipped',
  '- path: src/a.ts:2',
  '- problem: line two bypasses the guard',
  '- fix: route it through the guard',
  '',
  'F2 suggestion (non-blocking): rename the helper',
  '- path: src/elsewhere.ts:40',
  '- problem: the name hides what it does',
  '- fix: call it what it does',
].join('\n')

const NONE = 'Reviewed the change.\n\n## Findings\n\nNone.'

const input = (over: Partial<PostReviewInput> = {}): PostReviewInput => ({
  pr: '42', headSha: SHA, verdict: 'PASS', text: NONE, diff: DIFF, changedFiles: ['apps/ios/Sources/App/Foo.swift'], ...over,
})

describe('reviewEventFor — the one verdict-to-event table', () => {
  it.each([
    ['PASS', [], 'APPROVE'],
    ['PASS', ['crypto'], 'COMMENT'],
    ['PASS', ['security'], 'COMMENT'],
    ['PASS', ['supply-chain'], 'COMMENT'],
    ['PASS', ['crypto', 'security', 'supply-chain'], 'COMMENT'],
    ['FAIL', [], 'REQUEST_CHANGES'],
    ['FAIL', ['crypto'], 'REQUEST_CHANGES'],
    ['FAIL', ['supply-chain'], 'REQUEST_CHANGES'],
    ['UNREADABLE', [], 'COMMENT'],
    ['UNREADABLE', ['security'], 'COMMENT'],
  ] as const)('%s with classes [%s] is %s', (verdict, classes, event) => {
    expect(reviewEventFor(verdict, classes)).toBe(event)
  })

  it.each(['PASS', 'FAIL', 'UNREADABLE'] as const)(
    'a PR the reviewer identity authored is %s as a comment — GitHub refuses it an approval or a rejection', (verdict) => {
      expect(reviewEventFor(verdict, [], true)).toBe('COMMENT')
    })
})

describe('review classes', () => {
  it.each([
    ['packages/crypto/src/hpke.rs', 'crypto'],
    ['packages/protocol/schemas/note.ts', 'crypto'],
    ['apps/worker/lib/hub-key-manager.ts', 'crypto'],
    ['apps/worker/lib/auth.ts', 'security'],
    ['apps/worker/routes/records.ts', 'security'],
    ['apps/worker/services/roles.ts', 'security'],
    ['apps/worker/lib/some-new-file.ts', 'security'],
    ['apps/worker/app.ts', 'security'],
    ['apps/desktop/capabilities/default.json', 'security'],
    ['apps/desktop/src/cert_pin.rs', 'security'],
    ['apps/ios/Sources/Services/AuthService.swift', 'security'],
    ['apps/ios/Sources/Services/PermissionService.swift', 'security'],
    ['apps/android/app/src/main/java/org/llamenos/hotline/api/AuthInterceptor.kt', 'security'],
    ['src/client/lib/permission-check.ts', 'security'],
    ['packages/protocol/trust.snapshot.json', 'security'],
    ['scripts/check-codegen-drift.ts', 'security'],
    ['tests/orchestrator/guards.test.ts', 'security'],
    ['sip-bridge/src/index.ts', 'security'],
    ['.github/workflows/ci.yml', 'supply-chain'],
    ['deploy/docker/docker-compose.yml', 'supply-chain'],
    ['package.json', 'supply-chain'],
  ])('%s is %s', (file, cls) => {
    expect(classesFromFiles([file])).toContain(cls)
  })

  it.each([
    'apps/ios/Sources/App/Foo.swift', 'docs/runbooks/review-large-diffs.md', 'src/client/components/Banner.tsx',
  ])('%s is in no class', (file) => {
    expect(classesFromFiles([file])).toEqual([])
  })

  it('puts every trust-anchor file in a class, so a fleet PASS on one is never an approval', () => {
    for (const { path } of TRUST_ANCHOR_FILES) {
      expect(classesFromFiles([path]).length, path).toBeGreaterThan(0)
    }
  })

  it('reads the classes the PR body names, and a PR body can only ADD one', () => {
    const body = 'Summary\n\n## Review classes\n\n- security: auth change\n- supply-chain: workflow\n\n## Test plan\ncrypto test'
    expect(classesFromBody(body)).toEqual(['security', 'supply-chain'])
    expect(classesFromBody('## Review classes\n\nnone')).toEqual([])
    expect(classesFromBody('no such section, but mentions crypto')).toEqual([])
    // The files say crypto; a body that says `none` does not remove it.
    expect(reviewClasses(['packages/crypto/src/hpke.rs'], '## Review classes\n\nnone')).toEqual(['crypto'])
    // The files say nothing; the body adds one.
    expect(reviewClasses(['apps/ios/Sources/App/Foo.swift'], '## Review classes\n\nsecurity')).toEqual(['security'])
  })
})

describe('diffAnchors', () => {
  it('anchors added and context lines on the new side, and no removed line', () => {
    const anchors = diffAnchors(`${DIFF}@@ -9,1 +9,0 @@\n-gone\n`)
    expect([...anchors].sort()).toEqual(['src/a.ts:1', 'src/a.ts:2', 'src/a.ts:3'])
  })
})

describe('buildReviewPayload', () => {
  it('pins the review to the reviewed head with commit_id', () => {
    expect(buildReviewPayload(input(), []).commit_id).toBe(SHA)
  })

  it('PASS with no findings approves, saying so', () => {
    const p = buildReviewPayload(input(), [])
    expect(p.event).toBe('APPROVE')
    expect(p.body).toContain('**Approved**')
    expect(p.comments).toEqual([])
  })

  it('PASS in a gate class is comment-only and says the gate review approves', () => {
    const p = buildReviewPayload(input(), ['supply-chain'])
    expect(p.event).toBe('COMMENT')
    expect(p.body).toContain('comment only')
    expect(p.body).toContain('supply-chain')
    expect(p.body).not.toContain('**Approved**')
  })

  it('FAIL requests changes; the finding on a changed line rides on the same review as an inline comment', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: FINDINGS }), [])
    expect(p.event).toBe('REQUEST_CHANGES')
    expect(p.comments).toHaveLength(1)
    expect(p.comments[0]).toMatchObject({ path: 'src/a.ts', line: 2, side: 'RIGHT' })
    expect(p.comments[0]?.body).toContain('F1 issue (blocking): the guard is skipped')
    expect(p.comments[0]?.body).toContain('Fix: route it through the guard')
  })

  it('numbers every finding in the body; one that is not on a diff line stays in the body alone', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: FINDINGS }), [])
    expect(p.body).toContain('F1 issue (blocking): the guard is skipped')
    expect(p.body).toContain('F2 suggestion (non-blocking): rename the helper')
    expect(p.body).toContain('not a line this diff changes, so it stays in the body')
    expect(p.comments.map((c) => c.path)).not.toContain('src/elsewhere.ts')
  })

  it('a verdict whose findings are not in the numbered format still posts, with its full text folded in the body', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: 'VERDICT: FAIL — nope' }), [])
    expect(p.event).toBe('REQUEST_CHANGES')
    expect(p.comments).toEqual([])
    expect(p.body).toContain('VERDICT: FAIL — nope')
  })

  it('a PASS that cannot show what it checked is comment-only: bare verdict, or a question it needed answered', () => {
    const bare = buildReviewPayload(input({ text: 'VERDICT: PASS' }), [])
    expect(bare.event).toBe('COMMENT')
    expect(bare.body).toContain('cannot show')
    const question = [
      '## Findings', '', 'F1 question (non-blocking): is this intended?', '- path: src/a.ts:2', '- problem: unclear', '- fix: answer it',
    ].join('\n')
    expect(buildReviewPayload(input({ text: question }), []).event).toBe('COMMENT')
    // A FAIL is never softened by this: it still rejects.
    expect(buildReviewPayload(input({ verdict: 'FAIL', text: 'VERDICT: FAIL — nope' }), []).event).toBe('REQUEST_CHANGES')
  })

  it('UNREADABLE is comment-only and says plainly that no independent review happened', () => {
    const p = buildReviewPayload(input({ verdict: 'UNREADABLE', text: '(reviewer engine was unreachable)' }), [])
    expect(p.event).toBe('COMMENT')
    expect(p.body).toContain('No independent review happened')
    expect(p.body).toContain('(reviewer engine was unreachable)')
    expect(p.body).toContain('only review')
    expect(p.comments).toEqual([])
  })

  it('keeps the body under GitHub\'s limit', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: `${'x'.repeat(100_000)}\n${FINDINGS}` }), [])
    expect(p.body.length).toBeLessThan(65_536)
  })
})

function fakeIo(over: { body?: string; author?: string; head?: string; post?: ReviewerSession['post'] } = {}): { io: ReviewIo; posts: { pr: string; payload: ReviewPayload }[] } {
  const posts: { pr: string; payload: ReviewPayload }[] = []
  const io: ReviewIo = {
    readPr: async () => ({ body: over.body ?? '', author: over.author ?? 'llamenos-auto', head: over.head ?? SHA }),
    reviewerSession: async () => ({
      login: CODE_OWNER,
      post: over.post ?? (async (pr, payload) => { posts.push({ pr, payload: structuredClone(payload) }) }),
    }),
  }
  return { io, posts }
}

describe('submitReview', () => {
  it.each([
    ['PASS', 'APPROVE'], ['FAIL', 'REQUEST_CHANGES'], ['UNREADABLE', 'COMMENT'],
  ] as [ReviewVerdict, string][])('submits exactly one review for %s, as %s, pinned to the head', async (verdict, event) => {
    const { io, posts } = fakeIo()
    await submitReview(input({ verdict, text: verdict === 'FAIL' ? FINDINGS : NONE }), io)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.pr).toBe('42')
    expect(posts[0]?.payload).toMatchObject({ commit_id: SHA, event })
  })

  it('downgrades a PASS to a comment for a path class the changed files put the PR in', async () => {
    const { io, posts } = fakeIo()
    await submitReview(input({ changedFiles: ['.github/workflows/ci.yml'] }), io)
    expect(posts[0]?.payload.event).toBe('COMMENT')
  })

  it('downgrades a PASS to a comment for a class the PR body adds, and never lifts one the paths imply', async () => {
    const added = fakeIo({ body: '## Review classes\n\nsecurity: auth' })
    await submitReview(input(), added.io)
    expect(added.posts[0]?.payload.event).toBe('COMMENT')

    const claimsNone = fakeIo({ body: '## Review classes\n\nnone' })
    await submitReview(input({ changedFiles: ['packages/crypto/src/hpke.rs'] }), claimsNone.io)
    expect(claimsNone.posts[0]?.payload.event).toBe('COMMENT')
  })

  it('never approves a head the review did not read: a moved head makes a PASS a comment, and a FAIL still rejects', async () => {
    const moved = fakeIo({ head: 'b'.repeat(40) })
    await submitReview(input(), moved.io)
    expect(moved.posts[0]?.payload).toMatchObject({ event: 'COMMENT', commit_id: SHA })
    expect(moved.posts[0]?.payload.body).toContain('pushed to after this review read it')

    const failed = fakeIo({ head: 'b'.repeat(40) })
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), failed.io)
    expect(failed.posts[0]?.payload).toMatchObject({ event: 'REQUEST_CHANGES', commit_id: SHA })
  })

  it('submits a PR the code owner authored as a comment — GitHub refuses it an approval', async () => {
    const { io, posts } = fakeIo({ author: CODE_OWNER.toUpperCase() })
    await submitReview(input(), io)
    expect(posts[0]?.payload.event).toBe('COMMENT')
  })

  it('carries inline comments on the submitted review and posts nothing else', async () => {
    const { io, posts } = fakeIo()
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), io)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.payload.comments).toHaveLength(1)
  })

  it('retries ONCE without inline comments when GitHub refuses an anchor, keeping the findings in the body', async () => {
    const seen: ReviewPayload[] = []
    const post: ReviewerSession['post'] = async (_pr, payload) => {
      seen.push(structuredClone(payload))
      if (payload.comments.length > 0) throw new Error('exit 1: gh: Unprocessable Entity (HTTP 422)')
    }
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), fakeIo({ post }).io)
    expect(seen).toHaveLength(2)
    expect(seen[1]?.comments).toEqual([])
    expect(seen[1]?.body).toContain('F1 issue (blocking)')
  })

  it('does not retry any other failure, so a review GitHub may have created is never duplicated', async () => {
    const post = vi.fn(async () => { throw new Error('killed (SIGTERM): timeout') })
    await expect(submitReview(input({ verdict: 'FAIL', text: FINDINGS }), fakeIo({ post }).io)).rejects.toThrow('timeout')
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('posts nothing when the reviewer identity cannot be established', async () => {
    const readPr = vi.fn(async () => ({ body: '', author: 'llamenos-auto', head: SHA }))
    const io: ReviewIo = { readPr, reviewerSession: async () => { throw new Error('no stored gh login') } }
    await expect(submitReview(input(), io)).rejects.toThrow('no stored gh login')
  })

  it.each(['abc', '12/../34', '', '1 2'])('refuses %j as a pull request number, before anything is read', async (pr) => {
    const { io, posts } = fakeIo()
    await expect(submitReview(input({ pr }), io)).rejects.toThrow(/not a pull request number/)
    expect(posts).toEqual([])
  })

  it('accepts a PR URL, as a worker status file may carry one', async () => {
    const { io, posts } = fakeIo()
    await submitReview(input({ pr: 'https://github.com/o/r/pull/42' }), io)
    expect(posts[0]?.pr).toBe('42')
  })

  it.each(['', 'deadbeef', 'A'.repeat(40)])('refuses %j as the reviewed head', async (headSha) => {
    const { io, posts } = fakeIo()
    await expect(submitReview(input({ headSha }), io)).rejects.toThrow(/40-hex commit SHA/)
    expect(posts).toEqual([])
  })
})

describe('realReviewerSession — the identity and its credential', () => {
  const TOKEN = fakeOperatorPat()
  beforeEach(() => { mockExecFile.mockReset() })

  const asLogin = (login: string) => async () => ({ kind: 'login' as const, login })

  it('reads the code owner\'s stored gh login, proves whose it is, and posts with it only in the child\'s environment', async () => {
    mockExecFile.mockResolvedValue({ stdout: `${TOKEN}\n`, stderr: '' })
    const session = await realReviewerSession(asLogin(CODE_OWNER))
    expect(session.login).toBe(CODE_OWNER)
    const authCall = mockExecFile.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }]
    expect(authCall[1]).toEqual(['auth', 'token', '--user', CODE_OWNER])
    expect(authCall[2].env['GH_TOKEN']).toBeUndefined()

    await session.post('42', buildReviewPayload(input(), []))
    const post = mockExecFile.mock.calls[1] as [string, string[], { env: NodeJS.ProcessEnv }]
    expect(post[1].slice(0, 4)).toEqual(['api', '--method', 'POST', expect.stringMatching(/\/pulls\/42\/reviews$/)])
    expect(post[1].join(' ')).not.toContain(TOKEN)
    expect(post[2].env['GH_TOKEN']).toBe(TOKEN)
    expect(process.env['GH_TOKEN']).not.toBe(TOKEN)
  })

  it('refuses a credential that resolves to anyone but the code owner, without echoing it', async () => {
    mockExecFile.mockResolvedValue({ stdout: TOKEN, stderr: '' })
    const err = await realReviewerSession(asLogin('llamenos-auto')).catch((e: unknown) => e as Error)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('"llamenos-auto"')
    expect((err as Error).message).not.toContain(TOKEN)
  })

  it('refuses when whose credential it is cannot be established', async () => {
    mockExecFile.mockResolvedValue({ stdout: TOKEN, stderr: '' })
    const unresolved = async () => ({ kind: 'unresolved' as const, reason: `HTTP 401 for ${TOKEN}` })
    const err = await realReviewerSession(unresolved).catch((e: unknown) => e as Error)
    expect((err as Error).message).toMatch(/could not verify/)
    expect((err as Error).message).not.toContain(TOKEN)
  })

  it('names the missing login when the host holds none', async () => {
    mockExecFile.mockRejectedValue(Object.assign(new Error('no oauth token found'), { code: 1 }))
    await expect(realReviewerSession(asLogin(CODE_OWNER))).rejects.toThrow(`no stored gh login for the code-owner reviewer ${CODE_OWNER}`)
  })

  it('scrubs the credential out of a failed post', async () => {
    mockExecFile.mockResolvedValueOnce({ stdout: TOKEN, stderr: '' })
    const session = await realReviewerSession(asLogin(CODE_OWNER))
    mockExecFile.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 1, stderr: `bad credentials ${TOKEN}` }))
    const err = await session.post('42', buildReviewPayload(input(), [])).catch((e: unknown) => e as Error)
    expect((err as Error).message).toContain('bad credentials')
    expect((err as Error).message).not.toContain(TOKEN)
  })
})
