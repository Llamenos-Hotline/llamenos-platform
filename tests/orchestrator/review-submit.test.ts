import { beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  buildReviewPayload, diffAnchors, realReviewerSession, realReviewIo, reviewEventFor, reviewRequest, submitReview,
  type PostReviewInput, type PriorReview, type ReviewIo, type ReviewPayload, type ReviewerSession, type ReviewVerdict,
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
  pr: '42', headSha: SHA, verifiedSha: SHA, treeSha: SHA, baseRef: 'main', diffComplete: true, verdict: 'PASS', text: NONE, diff: DIFF, changedFiles: ['apps/ios/Sources/Views/Foo.swift'], ...over,
})

/** What GitHub is asked to record: the event in the bytes that would be posted. */
const eventOf = (p: ReviewPayload | undefined): string => {
  if (p === undefined) throw new Error('nothing was posted')
  return (JSON.parse(reviewRequest(p)) as { event: string }).event
}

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

  // F3 of the #4187 gate review: the files it named, then the same families under
  // names nobody has used yet, in the spelling of each platform.
  it.each([
    'src/client/lib/group-keys.ts', 'src/client/lib/thread-keys.ts', 'src/client/lib/rekeying.ts', 'src/client/lib/relay/device-wipe.ts',
    'apps/ios/Sources/Services/GroupKeysService.swift', 'apps/ios/Sources/Services/ThreadKeysService.swift',
    'apps/ios/Sources/Services/OwnUserChain.swift', 'apps/ios/Sources/Services/CertificatePinning.swift', 'apps/ios/Sources/Services/WipeService.swift',
    'apps/android/app/src/main/java/org/llamenos/hotline/hub/GroupKeysService.kt',
    'apps/android/app/src/main/java/org/llamenos/hotline/hub/ThreadKeysService.kt',
    'apps/android/app/src/main/java/org/llamenos/hotline/hub/OwnUserChain.kt',
    'apps/android/app/src/main/java/org/llamenos/hotline/api/CertificatePins.kt',
    'apps/android/app/src/main/java/org/llamenos/hotline/api/DeviceWipeVerifier.kt',
    'apps/android/app/src/main/res/xml/network_security_config.xml', 'apps/android/app/src/debug/res/xml/network_security_config.xml',
    'apps/android/app/src/main/AndroidManifest.xml',
    'lefthook.yml', 'vitest.unit.config.ts', 'vitest.integration.config.ts', 'vitest.desktop.config.ts', 'vitest.orchestrator.config.ts',
  ])('%s is withheld from approval', (file) => {
    expect(classesFromFiles([file])).not.toEqual([])
  })

  const NEW_FILES = ['group keys', 'user chain', 'cert pinning', 'tls trust', 'local wipe', 'hard lock', 'pin entry', 'sealed draft']
    .flatMap((name) => {
      const words = name.split(' ')
      const pascal = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
      return [`src/client/components/${words.join('-')}.tsx`, `apps/ios/Sources/Views/${pascal}View.swift`,
        `apps/android/app/src/main/java/org/llamenos/hotline/ui/misc/${pascal}.kt`, `tools/${words.join('_')}.rs`]
    })
  it.each(NEW_FILES)('a new file named %s is withheld from approval', (file) => {
    expect(classesFromFiles([file])).not.toEqual([])
  })

  it('matches whole words, so an ordinary name that contains a short one is in no class', () => {
    for (const f of ['src/client/components/mapping.tsx', 'src/client/components/clock-block.tsx', 'src/client/components/keyboard-hint.tsx', 'src/client/components/spinner.tsx']) {
      expect(classesFromFiles([f]), f).toEqual([])
    }
  })

  it.each([
    'apps/ios/Sources/Views/Foo.swift', 'docs/runbooks/review-large-diffs.md', 'src/client/components/Banner.tsx',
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
    expect(reviewClasses(['apps/ios/Sources/Views/Foo.swift'], '## Review classes\n\nsecurity')).toEqual(['security'])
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
    expect(eventOf(p)).toBe('APPROVE')
    expect(p.body).toContain('**Approved**')
    expect(p.comments).toEqual([])
  })

  it('PASS in a gate class is comment-only and says the gate review approves', () => {
    const p = buildReviewPayload(input(), ['supply-chain'])
    expect(eventOf(p)).toBe('COMMENT')
    expect(p.body).toContain('comment only')
    expect(p.body).toContain('supply-chain')
    expect(p.body).not.toContain('**Approved**')
  })

  it('FAIL requests changes; the finding on a changed line rides on the same review as an inline comment', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: FINDINGS }), [])
    expect(eventOf(p)).toBe('REQUEST_CHANGES')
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
    expect(eventOf(p)).toBe('REQUEST_CHANGES')
    expect(p.comments).toEqual([])
    expect(p.body).toContain('VERDICT: FAIL — nope')
  })

  it('a PASS that cannot show what it checked is comment-only: bare verdict, or a question it needed answered', () => {
    const bare = buildReviewPayload(input({ text: 'VERDICT: PASS' }), [])
    expect(eventOf(bare)).toBe('COMMENT')
    expect(bare.body).toContain('cannot show')
    const question = [
      '## Findings', '', 'F1 question (non-blocking): is this intended?', '- path: src/a.ts:2', '- problem: unclear', '- fix: answer it',
    ].join('\n')
    expect(eventOf(buildReviewPayload(input({ text: question }), []))).toBe('COMMENT')
    // A FAIL is never softened by this: it still rejects.
    expect(eventOf(buildReviewPayload(input({ verdict: 'FAIL', text: 'VERDICT: FAIL — nope' }), []))).toBe('REQUEST_CHANGES')
  })

  it('UNREADABLE is comment-only and says plainly that no independent review happened', () => {
    const p = buildReviewPayload(input({ verdict: 'UNREADABLE', text: '(reviewer engine was unreachable)' }), [])
    expect(eventOf(p)).toBe('COMMENT')
    expect(p.body).toContain('No independent review happened')
    expect(p.body).toContain('(reviewer engine was unreachable)')
    expect(p.body).toContain('only review')
    expect(p.comments).toEqual([])
  })

  it('keeps the body under GitHub\'s limit', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: `${'x'.repeat(100_000)}\n${FINDINGS}` }), [])
    const sent = JSON.parse(reviewRequest(p)) as { body: string }
    expect(sent.body.length).toBeLessThan(65_536)
    expect(sent.body).toContain('truncated')
  })
})

function fakeIo(over: { body?: string; author?: string; head?: string; base?: string; reviews?: PriorReview[]; trees?: Record<string, string>; post?: ReviewerSession['post'] } = {}): { io: ReviewIo; posts: { pr: string; payload: ReviewPayload }[] } {
  const posts: { pr: string; payload: ReviewPayload }[] = []
  const io: ReviewIo = {
    readPr: async () => ({ body: over.body ?? '', author: over.author ?? 'llamenos-auto', head: over.head ?? SHA, base: over.base ?? 'main', reviews: over.reviews ?? [] }),
    treeOf: async (commit) => over.trees?.[commit] ?? `tree of ${commit}`,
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
    expect(posts[0]?.payload.commit_id).toBe(SHA)
    expect(eventOf(posts[0]?.payload)).toBe(event)
  })

  it('downgrades a PASS to a comment for a path class the changed files put the PR in', async () => {
    const { io, posts } = fakeIo()
    await submitReview(input({ changedFiles: ['.github/workflows/ci.yml'] }), io)
    expect(eventOf(posts[0]?.payload)).toBe('COMMENT')
  })

  it('downgrades a PASS to a comment for a class the PR body adds, and never lifts one the paths imply', async () => {
    const added = fakeIo({ body: '## Review classes\n\nsecurity: auth' })
    await submitReview(input(), added.io)
    expect(eventOf(added.posts[0]?.payload)).toBe('COMMENT')

    const claimsNone = fakeIo({ body: '## Review classes\n\nnone' })
    await submitReview(input({ changedFiles: ['packages/crypto/src/hpke.rs'] }), claimsNone.io)
    expect(eventOf(claimsNone.posts[0]?.payload)).toBe('COMMENT')
  })

  it('never approves a head the review did not read: a moved head makes a PASS a comment, and a FAIL still rejects', async () => {
    const moved = fakeIo({ head: 'b'.repeat(40) })
    await submitReview(input(), moved.io)
    expect(eventOf(moved.posts[0]?.payload)).toBe('COMMENT')
    expect(moved.posts[0]?.payload.commit_id).toBe(SHA)
    expect(moved.posts[0]?.payload.body).toContain('pushed to after this review read it')

    const failed = fakeIo({ head: 'b'.repeat(40) })
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), failed.io)
    expect(eventOf(failed.posts[0]?.payload)).toBe('REQUEST_CHANGES')
    expect(failed.posts[0]?.payload.commit_id).toBe(SHA)
  })

  // F2 of the #4187 gate review. The case it names: the local branch is ahead of
  // the PR, so the diff read was the older remote commit's, and the push lands
  // while the review runs. The head at post time then equals what was verified.
  it('never approves when the diff read is not the verified commit\'s, even if the PR\'s head now is', async () => {
    const LOCAL = 'b'.repeat(40)
    const { io, posts } = fakeIo({ head: LOCAL })
    await submitReview(input({ headSha: SHA, verifiedSha: LOCAL, treeSha: LOCAL }), io)
    expect(eventOf(posts[0]?.payload)).toBe('COMMENT')
    expect(posts[0]?.payload.commit_id).toBe(SHA)
    expect(posts[0]?.payload.body).toContain('not all the same commit')
  })

  it.each([
    ['the verified commit differs', { verifiedSha: 'b'.repeat(40) }],
    ['the verified commit is unknown', { verifiedSha: undefined }],
    ['the exported tree differs', { treeSha: 'b'.repeat(40) }],
    ['the exported tree is unknown', { treeSha: undefined }],
    ['the diff is not the whole change', { diffComplete: false }],
  ] as [string, Partial<PostReviewInput>][])('does not approve when %s, and a FAIL still rejects', async (_what, over) => {
    const pass = fakeIo()
    await submitReview(input(over), pass.io)
    expect(eventOf(pass.posts[0]?.payload)).toBe('COMMENT')
    const fail = fakeIo()
    await submitReview(input({ ...over, verdict: 'FAIL', text: FINDINGS }), fail.io)
    expect(eventOf(fail.posts[0]?.payload)).toBe('REQUEST_CHANGES')
  })

  const OLD = 'b'.repeat(40)
  const prior = (over: Partial<PriorReview> = {}): PriorReview =>
    ({ author: CODE_OWNER, state: 'CHANGES_REQUESTED', commit: OLD, advisory: true, ...over })

  it.each([
    ['on this commit', { reviews: [prior({ commit: SHA })] }, 'COMMENT'],
    ['on this commit, by someone else', { reviews: [prior({ commit: SHA, author: 'someone' })] }, 'COMMENT'],
    ['on a commit with the same content', { reviews: [prior()], trees: { [SHA]: 't', [OLD]: 't' } }, 'COMMENT'],
    ['on an older commit since fixed', { reviews: [prior()] }, 'APPROVE'],
    ['on this commit, since dismissed', { reviews: [prior({ commit: SHA, state: 'DISMISSED' })] }, 'APPROVE'],
  ] as [string, Parameters<typeof fakeIo>[0], string][])('a PASS after this loop requested changes %s', async (_what, over, event) => {
    const { io, posts } = fakeIo(over)
    await submitReview(input(), io)
    expect(eventOf(posts[0]?.payload)).toBe(event)
    if (event === 'COMMENT') expect(posts[0]?.payload.body).toContain('already requested changes on this commit')
  })

  it('does not approve when the content of a rejected commit cannot be read', async () => {
    const { io, posts } = fakeIo({ reviews: [prior()] })
    await expect(submitReview(input(), { ...io, treeOf: async () => { throw new Error('HTTP 502') } })).rejects.toThrow('502')
    expect(posts).toEqual([])
  })

  // The loop submits as the account the gate reviewer uses, so its APPROVE would
  // replace that reviewer's change request.
  const gate = (over: Partial<PriorReview> = {}): PriorReview => prior({ advisory: false, ...over })
  it.each([
    ['nothing else', []],
    ['a comment from this loop', [prior({ state: 'COMMENTED' })]],
    ['this loop\'s own change request', [prior()]],
    ['this loop\'s own change request, dismissed', [prior({ state: 'DISMISSED' })]],
    ['this loop\'s own approval', [prior({ state: 'APPROVED' })]],
    ['a later gate review, dismissed', [gate({ state: 'DISMISSED' })]],
  ] as [string, PriorReview[]][])('never clears a change request the code owner wrote, when it is followed by %s', async (_what, later) => {
    const { io, posts } = fakeIo({ reviews: [gate(), ...later] })
    await submitReview(input(), io)
    expect(eventOf(posts[0]?.payload)).toBe('COMMENT')
    expect(posts[0]?.payload.body).toContain('does not clear it')
  })

  it.each([
    ['approved since', [gate(), gate({ state: 'APPROVED' })]],
    ['dismissed', [gate({ state: 'DISMISSED' })]],
  ] as [string, PriorReview[]][])('approves once the code owner\'s change request is %s', async (_what, reviews) => {
    const { io, posts } = fakeIo({ reviews })
    await submitReview(input(), io)
    expect(eventOf(posts[0]?.payload)).toBe('APPROVE')
  })

  it('does not approve a PR retargeted to another base since its diff was read', async () => {
    const { io, posts } = fakeIo({ base: 'release' })
    await submitReview(input(), io)
    expect(eventOf(posts[0]?.payload)).toBe('COMMENT')
    expect(posts[0]?.payload.body).toContain('different branch')
  })

  it('submits a PR the code owner authored as a comment — GitHub refuses it an approval', async () => {
    const { io, posts } = fakeIo({ author: CODE_OWNER.toUpperCase() })
    await submitReview(input(), io)
    expect(eventOf(posts[0]?.payload)).toBe('COMMENT')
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
    const readPr = vi.fn(async () => ({ body: '', author: 'llamenos-auto', head: SHA, base: 'main', reviews: [] }))
    const io: ReviewIo = { readPr, treeOf: async (c) => c, reviewerSession: async () => { throw new Error('no stored gh login') } }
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

// F6 of the #4187 gate review: the reviewer's own words are published.
describe('nothing secret-shaped is published', () => {
  const LEAK = fakeOperatorPat()
  const leaky = [
    `The log shows ${LEAK}.`, '', '## Findings', '',
    `F1 issue (blocking): prints ${LEAK}`, '- path: src/a.ts:2', `- problem: the value ${LEAK} is logged`, `- fix: remove ${LEAK}`, '',
    'F2 issue (blocking): second', `- path: src/${LEAK}.ts:4`, '- problem: still here', '- fix: y',
  ].join('\n')

  it.each(['FAIL', 'PASS'] as const)('scrubs the summary and every field of every finding on a %s', (verdict) => {
    const p = buildReviewPayload(input({ verdict, text: leaky }), [])
    expect(p.comments).toHaveLength(1)
    expect(reviewRequest(p)).not.toContain(LEAK)
    expect(p.comments[0]?.body).toContain('[redacted]')
    expect(p.body).toContain('F2 issue (blocking): second')
  })

  it('scrubs the reason of an UNREADABLE review', () => {
    expect(reviewRequest(buildReviewPayload(input({ verdict: 'UNREADABLE', text: `engine said ${LEAK}` }), []))).not.toContain(LEAK)
  })

  it('scrubs before the body is cut to length, so no part of a token survives at the cut', () => {
    for (let pad = 59_000; pad < 60_100; pad += 13) {
      const sent = reviewRequest(buildReviewPayload(input({ verdict: 'FAIL', text: `${'x'.repeat(pad)} ${LEAK}` }), []))
      expect(sent.includes(LEAK.slice(0, 12)), `pad ${pad}`).toBe(false)
    }
  })
})

describe('realReviewIo.readPr', () => {
  beforeEach(() => { mockExecFile.mockReset() })
  // The shape `gh pr view --json reviews` returns (gh 2.108.0, read from PR 4187).
  const view = { body: 'b', author: { login: 'llamenos-auto' }, headRefOid: SHA, baseRefName: 'main', reviews: [
    { author: { login: CODE_OWNER }, state: 'CHANGES_REQUESTED', body: 'Security gate: changes requested', commit: { oid: SHA } },
    { author: { login: CODE_OWNER }, state: 'COMMENTED', body: buildReviewPayload(input(), []).body, commit: null },
  ] }

  it('reports each prior review, and which ones this loop wrote', async () => {
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(view), stderr: '' })
    expect(await realReviewIo.readPr('42')).toEqual({ body: 'b', author: 'llamenos-auto', head: SHA, base: 'main', reviews: [
      { author: CODE_OWNER, state: 'CHANGES_REQUESTED', commit: SHA, advisory: false },
      { author: CODE_OWNER, state: 'COMMENTED', commit: undefined, advisory: true },
    ] })
  })

  it('refuses to answer without the reviews, rather than reporting none', async () => {
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ ...view, reviews: undefined }), stderr: '' })
    await expect(realReviewIo.readPr('42')).rejects.toThrow(/could not read the reviews/)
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

  it('scrubs the credential itself, whatever its shape, from the bytes it posts', async () => {
    const ODD = 'a-credential-with-no-known-shape'
    let sent = ''
    mockExecFile.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'auth') return { stdout: ODD, stderr: '' }
      sent = readFileSync(args[args.indexOf('--input') + 1] as string, 'utf8')
      return { stdout: '', stderr: '' }
    })
    const session = await realReviewerSession(asLogin(CODE_OWNER))
    await session.post('42', buildReviewPayload(input({ verdict: 'FAIL', text: FINDINGS.replaceAll('guard', ODD) }), []))
    const body = JSON.parse(sent) as { event: string; comments: unknown[] }
    expect(body.event).toBe('REQUEST_CHANGES')
    expect(body.comments).toHaveLength(1)
    expect(sent).not.toContain(ODD)
  })
})
