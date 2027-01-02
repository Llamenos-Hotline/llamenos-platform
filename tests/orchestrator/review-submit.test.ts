import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  APPROVER_COMMAND_ENV, approverCommand, buildReviewPayload, diffAnchors, realReviewIo, realReviewIoWith, reviewEventFor, reviewRequest,
  ReviewSubmitError, submitReview,
  type PostReviewInput, type PriorReview, type ReviewIo, type ReviewPayload, type ReviewRequest, type ReviewVerdict, type RunResult,
} from '../../orchestrator/src/review-submit.js'
import { classesFromBody, classesFromFiles, reviewClasses } from '../../orchestrator/src/review-classes.js'
import { TRUST_ANCHOR_APPROVERS, TRUST_ANCHOR_FILES } from '../../orchestrator/src/config.js'
import { REPO } from '../../orchestrator/src/gh.js'
import { fakeOperatorPat } from './fake-credentials.js'
import { cleanupTmpDirs, tmpDir } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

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

/** An approver command path, for the payloads that go through one. */
const APPROVER = '/opt/llamenos-approver/submit-review'
const VIA = { approver: APPROVER }

interface Sent { via: ReviewRequest['via']; command: string; args: readonly string[]; pr: string; sha: string; event: string; body: string; comments: { path: string; line: number; side?: string; body: string }[] }

/** What one submission asks for, read back from the request the way its receiver
 *  reads it: the approver from its argv and stdin, GitHub from its JSON body. */
function decode(r: ReviewRequest): Sent {
  if (r.via === 'fleet') {
    const pr = /\/pulls\/(\d+)\/reviews$/.exec(r.args[3] ?? '')?.[1] ?? ''
    const j = JSON.parse(r.stdin) as { commit_id: string; event: string; body: string; comments: Sent['comments'] }
    return { via: r.via, command: r.command, args: r.args, pr, sha: j.commit_id, event: j.event, body: j.body, comments: j.comments }
  }
  const flag = (f: string): string => r.args[r.args.indexOf(f) + 1] ?? ''
  const json = r.args.includes('--comments-json')
  const j = json ? JSON.parse(r.stdin) as { body: string; comments: Sent['comments'] } : { body: r.stdin, comments: [] }
  return { via: r.via, command: r.command, args: r.args, pr: flag('--pr'), sha: flag('--sha'), event: flag('--event'), body: j.body, comments: j.comments }
}
const sentOf = (p: ReviewPayload): Sent => decode(reviewRequest(p, '42'))
/** The event a composed review would be submitted with. */
const eventOf = (p: ReviewPayload): string => sentOf(p).event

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
    expect(reviewEventFor(verdict, classes, true)).toBe(event)
  })

  it.each(['PASS', 'FAIL', 'UNREADABLE'] as const)(
    'a PR the reviewer identity authored is %s as a comment — GitHub refuses it an approval or a rejection', (verdict) => {
      expect(reviewEventFor(verdict, [], true, true)).toBe('COMMENT')
    })

  // The #4171 ruling: without an approver command nothing approves or rejects.
  it.each(['PASS', 'FAIL', 'UNREADABLE'] as const)('without an approver command, %s is a comment', (verdict) => {
    expect(reviewEventFor(verdict, [], false)).toBe('COMMENT')
    expect(reviewEventFor(verdict, ['security'], false)).toBe('COMMENT')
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
    ['apps/ios/scripts/release-readiness.py', 'security'],
    ['apps/ios/scripts/test_release_readiness.py', 'security'],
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
    expect(buildReviewPayload(input(), [], VIA).commit_id).toBe(SHA)
  })

  it('PASS with no findings approves, saying so', () => {
    const p = buildReviewPayload(input(), [], VIA)
    expect(eventOf(p)).toBe('APPROVE')
    expect(p.body).toContain('**Approved**')
    expect(p.comments).toEqual([])
  })

  it('PASS in a gate class is comment-only and says the gate review approves', () => {
    const p = buildReviewPayload(input(), ['supply-chain'], VIA)
    expect(eventOf(p)).toBe('COMMENT')
    expect(p.body).toContain('comment only')
    expect(p.body).toContain('supply-chain')
    expect(p.body).not.toContain('**Approved**')
  })

  it('FAIL requests changes; the finding on a changed line rides on the same review as an inline comment', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: FINDINGS }), [], VIA)
    expect(eventOf(p)).toBe('REQUEST_CHANGES')
    expect(p.comments).toHaveLength(1)
    expect(p.comments[0]).toMatchObject({ path: 'src/a.ts', line: 2, side: 'RIGHT' })
    expect(p.comments[0]?.body).toContain('F1 issue (blocking): the guard is skipped')
    expect(p.comments[0]?.body).toContain('Fix: route it through the guard')
  })

  it('numbers every finding in the body; one that is not on a diff line stays in the body alone', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: FINDINGS }), [], VIA)
    expect(p.body).toContain('F1 issue (blocking): the guard is skipped')
    expect(p.body).toContain('F2 suggestion (non-blocking): rename the helper')
    expect(p.body).toContain('not a line this diff changes, so it stays in the body')
    expect(p.comments.map((c) => c.path)).not.toContain('src/elsewhere.ts')
  })

  it('a verdict whose findings are not in the numbered format still posts, with its full text folded in the body', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: 'VERDICT: FAIL — nope' }), [], VIA)
    expect(eventOf(p)).toBe('REQUEST_CHANGES')
    expect(p.comments).toEqual([])
    expect(p.body).toContain('VERDICT: FAIL — nope')
  })

  it('a PASS that cannot show what it checked is comment-only: bare verdict, or a question it needed answered', () => {
    const bare = buildReviewPayload(input({ text: 'VERDICT: PASS' }), [], VIA)
    expect(eventOf(bare)).toBe('COMMENT')
    expect(bare.body).toContain('cannot show')
    const question = [
      '## Findings', '', 'F1 question (non-blocking): is this intended?', '- path: src/a.ts:2', '- problem: unclear', '- fix: answer it',
    ].join('\n')
    expect(eventOf(buildReviewPayload(input({ text: question }), [], VIA))).toBe('COMMENT')
    // A FAIL is never softened by this: it still rejects.
    expect(eventOf(buildReviewPayload(input({ verdict: 'FAIL', text: 'VERDICT: FAIL — nope' }), [], VIA))).toBe('REQUEST_CHANGES')
  })

  it('UNREADABLE is comment-only and says plainly that no independent review happened', () => {
    const p = buildReviewPayload(input({ verdict: 'UNREADABLE', text: '(reviewer engine was unreachable)' }), [], VIA)
    expect(eventOf(p)).toBe('COMMENT')
    expect(p.body).toContain('No independent review happened')
    expect(p.body).toContain('(reviewer engine was unreachable)')
    expect(p.body).toContain('only review')
    expect(p.comments).toEqual([])
  })

  it('keeps the body under GitHub\'s limit', () => {
    const p = buildReviewPayload(input({ verdict: 'FAIL', text: `${'é'.repeat(100_000)}\n${FINDINGS}` }), [], VIA)
    const sent = sentOf(p)
    expect(sent.body.length).toBeLessThan(65_536)
    expect(sent.body).toContain('truncated')
    // The approver's contract caps stdin at 64 KiB, in bytes.
    expect(Buffer.byteLength(reviewRequest(p, '42').stdin, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    expect(sent.body).not.toContain('\uFFFD')
  })
})

/** The error a submission rejected with; fails the test if it resolved. */
async function rejection(p: Promise<unknown>): Promise<ReviewSubmitError> {
  const e = await p.then(() => undefined, (err: unknown) => err)
  expect(e).toBeInstanceOf(ReviewSubmitError)
  return e as ReviewSubmitError
}

const OK: RunResult = { started: true, code: 0, signal: null, stderr: '' }

interface FakeOver {
  body?: string; author?: string; head?: string; base?: string; reviews?: PriorReview[]; trees?: Record<string, string>
  /** The configured approver command; `null` for none. Defaults to one. */
  approver?: string | null
  fleetLogin?: string | Error
  run?: (r: ReviewRequest) => RunResult
}

/** Every submission is recorded as its receiver would read it. */
function fakeIo(over: FakeOver = {}): { io: ReviewIo; posts: Sent[] } {
  const posts: Sent[] = []
  const io: ReviewIo = {
    readPr: async () => ({ body: over.body ?? '', author: over.author ?? 'llamenos-auto', head: over.head ?? SHA, base: over.base ?? 'main', reviews: over.reviews ?? [] }),
    treeOf: async (commit) => over.trees?.[commit] ?? `tree of ${commit}`,
    approver: () => over.approver === null ? undefined : over.approver ?? APPROVER,
    fleetLogin: async () => {
      if (over.fleetLogin instanceof Error) throw over.fleetLogin
      return over.fleetLogin ?? 'llamenos-auto'
    },
    run: async (r) => { posts.push(decode(r)); return over.run?.(r) ?? OK },
  }
  return { io, posts }
}

describe('submitReview', () => {
  it.each([
    ['PASS', 'APPROVE'], ['FAIL', 'REQUEST_CHANGES'], ['UNREADABLE', 'COMMENT'],
  ] as [ReviewVerdict, string][])('submits exactly one review for %s through the approver, as %s, pinned to the head', async (verdict, event) => {
    const { io, posts } = fakeIo()
    await submitReview(input({ verdict, text: verdict === 'FAIL' ? FINDINGS : NONE }), io)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.pr).toBe('42')
    expect(posts[0]?.sha).toBe(SHA)
    expect(posts[0]?.event).toBe(event)
  })

  it('hands the approver exactly the pinned SHA, in the argv its contract names, and the body on stdin', async () => {
    const { io, posts } = fakeIo()
    await submitReview(input(), io)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.command).toBe(APPROVER)
    expect(posts[0]?.args).toEqual(['--repo', REPO, '--pr', '42', '--sha', SHA, '--event', 'APPROVE'])
    expect(posts[0]?.body).toContain('Advisory verdict: PASS')
  })

  it('hands inline comments to the approver as --comments-json, so the pass is still one review', async () => {
    const { io, posts } = fakeIo()
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), io)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.args).toEqual(['--repo', REPO, '--pr', '42', '--sha', SHA, '--event', 'REQUEST_CHANGES', '--comments-json'])
    expect(posts[0]?.comments).toEqual([expect.objectContaining({ path: 'src/a.ts', line: 2, side: 'RIGHT' })])
    expect(posts[0]?.body).toContain('F1 issue (blocking)')
  })

  it('downgrades a PASS to a comment for a path class the changed files put the PR in', async () => {
    const { io, posts } = fakeIo()
    await submitReview(input({ changedFiles: ['.github/workflows/ci.yml'] }), io)
    expect(posts[0]?.event).toBe('COMMENT')
  })

  it('downgrades a PASS to a comment for a class the PR body adds, and never lifts one the paths imply', async () => {
    const added = fakeIo({ body: '## Review classes\n\nsecurity: auth' })
    await submitReview(input(), added.io)
    expect(added.posts[0]?.event).toBe('COMMENT')

    const claimsNone = fakeIo({ body: '## Review classes\n\nnone' })
    await submitReview(input({ changedFiles: ['packages/crypto/src/hpke.rs'] }), claimsNone.io)
    expect(claimsNone.posts[0]?.event).toBe('COMMENT')
  })

  it('never approves a head the review did not read: a moved head makes a PASS a comment, and a FAIL still rejects', async () => {
    const moved = fakeIo({ head: 'b'.repeat(40) })
    await submitReview(input(), moved.io)
    expect(moved.posts[0]?.event).toBe('COMMENT')
    expect(moved.posts[0]?.sha).toBe(SHA)
    expect(moved.posts[0]?.body).toContain('pushed to after this review read it')

    const failed = fakeIo({ head: 'b'.repeat(40) })
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), failed.io)
    expect(failed.posts[0]?.event).toBe('REQUEST_CHANGES')
    expect(failed.posts[0]?.sha).toBe(SHA)
  })

  // F2 of the #4187 gate review. The case it names: the local branch is ahead of
  // the PR, so the diff read was the older remote commit's, and the push lands
  // while the review runs. The head at post time then equals what was verified.
  it('never approves when the diff read is not the verified commit\'s, even if the PR\'s head now is', async () => {
    const LOCAL = 'b'.repeat(40)
    const { io, posts } = fakeIo({ head: LOCAL })
    await submitReview(input({ headSha: SHA, verifiedSha: LOCAL, treeSha: LOCAL }), io)
    expect(posts[0]?.event).toBe('COMMENT')
    expect(posts[0]?.sha).toBe(SHA)
    expect(posts[0]?.body).toContain('not all the same commit')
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
    expect(pass.posts[0]?.event).toBe('COMMENT')
    const fail = fakeIo()
    await submitReview(input({ ...over, verdict: 'FAIL', text: FINDINGS }), fail.io)
    expect(fail.posts[0]?.event).toBe('REQUEST_CHANGES')
  })

  const OLD = 'b'.repeat(40)
  const prior = (over: Partial<PriorReview> = {}): PriorReview =>
    ({ author: CODE_OWNER, state: 'CHANGES_REQUESTED', commit: OLD, advisory: true, verdict: 'FAIL', ...over })

  it.each([
    ['on this commit', { reviews: [prior({ commit: SHA })] }, 'COMMENT'],
    ['on this commit, by someone else', { reviews: [prior({ commit: SHA, author: 'someone' })] }, 'COMMENT'],
    ['on a commit with the same content', { reviews: [prior()], trees: { [SHA]: 't', [OLD]: 't' } }, 'COMMENT'],
    ['on an older commit since fixed', { reviews: [prior()] }, 'APPROVE'],
    ['on this commit, since dismissed', { reviews: [prior({ commit: SHA, state: 'DISMISSED' })] }, 'APPROVE'],
  ] as [string, FakeOver, string][])('a PASS after this loop requested changes %s', async (_what, over, event) => {
    const { io, posts } = fakeIo(over)
    await submitReview(input(), io)
    expect(posts[0]?.event).toBe(event)
    if (event === 'COMMENT') expect(posts[0]?.body).toContain('already requested changes on this commit')
  })

  // A FAIL posted while no approver was configured is a COMMENT; once one is, a
  // PASS on the same content must not approve over it.
  const advisory = (over: Partial<PriorReview>): PriorReview =>
    prior({ author: 'llamenos-auto', state: 'COMMENTED', advisory: true, verdict: 'FAIL', ...over })
  it.each([
    ['an advisory FAIL comment on this commit', [advisory({ commit: SHA })], {}, 'COMMENT'],
    ['an advisory FAIL comment on a commit with the same content', [advisory({})], { [SHA]: 't', [OLD]: 't' }, 'COMMENT'],
    ['an advisory FAIL comment on an older commit since fixed', [advisory({})], {}, 'APPROVE'],
    ['an advisory PASS comment on this commit', [advisory({ commit: SHA, verdict: 'PASS' })], {}, 'APPROVE'],
    ['a FAIL-looking comment that is not advisory', [advisory({ commit: SHA, advisory: false, verdict: undefined })], {}, 'APPROVE'],
  ] as [string, PriorReview[], Record<string, string>, string][])('a PASS through the approver after %s', async (_what, reviews, trees, event) => {
    const { io, posts } = fakeIo({ reviews, trees })
    await submitReview(input(), io)
    expect(posts[0]?.event).toBe(event)
  })

  it('does not approve when the content of a rejected commit cannot be read', async () => {
    const { io, posts } = fakeIo({ reviews: [prior()] })
    await expect(submitReview(input(), { ...io, treeOf: async () => { throw new Error('HTTP 502') } })).rejects.toThrow('502')
    expect(posts).toEqual([])
  })

  // The approver submits as the account the gate reviewer uses, so its APPROVE
  // would replace that reviewer's change request.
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
    expect(posts[0]?.event).toBe('COMMENT')
    expect(posts[0]?.body).toContain('does not clear it')
  })

  it.each([
    ['approved since', [gate(), gate({ state: 'APPROVED' })]],
    ['dismissed', [gate({ state: 'DISMISSED' })]],
  ] as [string, PriorReview[]][])('approves once the code owner\'s change request is %s', async (_what, reviews) => {
    const { io, posts } = fakeIo({ reviews })
    await submitReview(input(), io)
    expect(posts[0]?.event).toBe('APPROVE')
  })

  it('does not approve a PR retargeted to another base since its diff was read', async () => {
    const { io, posts } = fakeIo({ base: 'release' })
    await submitReview(input(), io)
    expect(posts[0]?.event).toBe('COMMENT')
    expect(posts[0]?.body).toContain('different branch')
  })

  it('submits a PR the code owner authored as a comment — GitHub refuses it an approval', async () => {
    const { io, posts } = fakeIo({ author: CODE_OWNER.toUpperCase() })
    await submitReview(input(), io)
    expect(posts[0]?.event).toBe('COMMENT')
  })

  it('retries ONCE without inline comments when GitHub refuses an anchor (exit 4), keeping the findings in the body', async () => {
    const { io, posts } = fakeIo({ run: (r) => r.args.includes('--comments-json')
      ? { started: true, code: 4, signal: null, stderr: 'gh: Unprocessable Entity (HTTP 422): Pull request review thread line must be part of the diff' }
      : OK })
    const sent = await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), io)
    expect(posts).toHaveLength(2)
    expect(posts[1]?.comments).toEqual([])
    expect(posts[1]?.args).not.toContain('--comments-json')
    expect(posts[1]?.body).toContain('F1 issue (blocking)')
    expect(sent.comments).toEqual([])
  })

  // The approver contract's exit codes: each is surfaced, never swallowed, and
  // one that may have submitted is never retried.
  it.each([
    [2, false, /invalid/], [3, false, /head moved/], [4, false, /GitHub refused/], [5, false, /configuration or log/],
    [6, true, /MAY have been submitted/], [7, true, /WAS submitted/], [1, true, /does not define/],
  ] as [number, boolean, RegExp][])('surfaces approver exit %i, maybe-submitted %s, and does not retry it', async (code, maybe, what) => {
    const { io, posts } = fakeIo({ run: () => ({ started: true, code, signal: null, stderr: 'from the approver' }) })
    const err = await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), io).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReviewSubmitError)
    expect((err as ReviewSubmitError).exitCode).toBe(code)
    expect((err as ReviewSubmitError).maybeSubmitted).toBe(maybe)
    expect((err as Error).message).toMatch(what)
    expect((err as Error).message).toContain(`exit ${code}`)
    expect((err as Error).message).toContain('from the approver')
    expect(posts).toHaveLength(1)
  })

  it('surfaces an approver killed by its timeout as maybe submitted, and does not retry it', async () => {
    const { io, posts } = fakeIo({ run: () => ({ started: true, code: null, signal: 'SIGTERM', stderr: '' }) })
    const err = await rejection(submitReview(input(), io))
    expect(err.maybeSubmitted).toBe(true)
    expect(err.message).toContain('killed (SIGTERM)')
    expect(posts).toHaveLength(1)
  })

  it('surfaces an approver that could not start as nothing submitted', async () => {
    const { io } = fakeIo({ run: () => ({ started: false, code: null, signal: null, stderr: 'spawn ENOENT' }) })
    const err = await rejection(submitReview(input(), io))
    expect(err).toBeInstanceOf(ReviewSubmitError)
    expect(err.maybeSubmitted).toBe(false)
    expect(err.message).toContain('ENOENT')
  })

  it('posts nothing when a configured approver command is unusable', async () => {
    const { io, posts } = fakeIo()
    await expect(submitReview(input(), { ...io, approver: () => { throw new Error(`${APPROVER_COMMAND_ENV} is set but unusable`) } })).rejects.toThrow('unusable')
    expect(posts).toEqual([])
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

// The #4171 ruling on F5 of the #4187 gate review: with no approver command the
// fleet's own account posts, and it neither approves nor requests changes.
describe('submitReview without an approver command', () => {
  const unconfigured = (over: FakeOver = {}) => fakeIo({ approver: null, ...over })

  it('posts a PASS as ONE comment-only review from the fleet\'s own gh, pinned, with the verdict in the body', async () => {
    const { io, posts } = unconfigured()
    await submitReview(input(), io)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.via).toBe('fleet')
    expect(posts[0]?.command).toBe('gh')
    expect(posts[0]?.args).toEqual(['api', '--method', 'POST', `repos/${REPO}/pulls/42/reviews`, '--input', '-'])
    expect(posts[0]?.sha).toBe(SHA)
    expect(posts[0]?.event).toBe('COMMENT')
    expect(posts[0]?.body).toContain('Advisory verdict: PASS')
    expect(posts[0]?.body).toContain('no approver command is configured')
    expect(posts[0]?.body).not.toContain('**Approved**')
  })

  // Every state that would make a configured FAIL a REQUEST_CHANGES.
  it.each([
    ['plain', {}, {}],
    ['in a class', { changedFiles: ['.github/workflows/ci.yml'] }, {}],
    ['on a moved head', {}, { head: 'b'.repeat(40) }],
    ['on a PR the code owner authored', {}, { author: CODE_OWNER }],
  ] as [string, Partial<PostReviewInput>, FakeOver][])('never posts a FAIL as REQUEST_CHANGES (%s): a comment whose body says FAIL', async (_what, inOver, ioOver) => {
    const { io, posts } = unconfigured(ioOver)
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS, ...inOver }), io)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.event).toBe('COMMENT')
    expect(posts[0]?.body).toContain('Advisory verdict: FAIL')
    expect(posts[0]?.body).toContain('F1 issue (blocking)')
    expect(posts[0]?.comments).toHaveLength(1)
  })

  it('posts UNREADABLE as a comment saying no independent review happened', async () => {
    const { io, posts } = unconfigured()
    await submitReview(input({ verdict: 'UNREADABLE', text: 'engine down' }), io)
    expect(posts[0]?.event).toBe('COMMENT')
    expect(posts[0]?.body).toContain('No independent review happened')
  })

  it.each(TRUST_ANCHOR_APPROVERS.flatMap((a) => [a, a.toUpperCase()]))('posts nothing when the fleet\'s own gh acts as the code owner %s', async (login) => {
    const { io, posts } = unconfigured({ fleetLogin: login })
    const err = await rejection(submitReview(input(), io))
    expect(err).toBeInstanceOf(ReviewSubmitError)
    expect(err.maybeSubmitted).toBe(false)
    expect(err.message).toContain('code owner')
    expect(posts).toEqual([])
  })

  it('posts nothing when which account the fleet\'s gh acts as cannot be told', async () => {
    const { io, posts } = unconfigured({ fleetLogin: new Error('HTTP 401') })
    await expect(submitReview(input(), io)).rejects.toThrow('401')
    expect(posts).toEqual([])
  })

  it('surfaces a refused POST as nothing submitted, and a dropped one as maybe submitted; neither is retried', async () => {
    const refused = unconfigured({ run: () => ({ started: true, code: 1, signal: null, stderr: 'gh: Not Found (HTTP 404)' }) })
    const e1 = await rejection(submitReview(input(), refused.io))
    expect(e1.maybeSubmitted).toBe(false)
    expect(refused.posts).toHaveLength(1)
    const dropped = unconfigured({ run: () => ({ started: true, code: 1, signal: null, stderr: 'read: connection reset by peer' }) })
    const e2 = await rejection(submitReview(input(), dropped.io))
    expect(e2.maybeSubmitted).toBe(true)
    expect(e2.message).toContain('MAY have been submitted')
    expect(dropped.posts).toHaveLength(1)
  })

  it('retries ONCE without inline comments when GitHub refuses an anchor with a 422', async () => {
    const { io, posts } = unconfigured({ run: (r) => decode(r).comments.length > 0
      ? { started: true, code: 1, signal: null, stderr: 'gh: Unprocessable Entity (HTTP 422)' } : OK })
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), io)
    expect(posts).toHaveLength(2)
    expect(posts[1]?.comments).toEqual([])
    expect(posts[1]?.event).toBe('COMMENT')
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
    const p = buildReviewPayload(input({ verdict, text: leaky }), [], VIA)
    expect(p.comments).toHaveLength(1)
    expect(JSON.stringify(reviewRequest(p, '42'))).not.toContain(LEAK)
    expect(p.comments[0]?.body).toContain('[redacted]')
    expect(p.body).toContain('F2 issue (blocking): second')
  })

  it('scrubs the reason of an UNREADABLE review', () => {
    expect(reviewRequest(buildReviewPayload(input({ verdict: 'UNREADABLE', text: `engine said ${LEAK}` }), [], VIA), '42').stdin).not.toContain(LEAK)
  })

  it('scrubs before the body is cut to length, so no part of a token survives at the cut', () => {
    for (let pad = 59_000; pad < 60_100; pad += 13) {
      const sent = reviewRequest(buildReviewPayload(input({ verdict: 'FAIL', text: `${'x'.repeat(pad)} ${LEAK}` }), [], VIA), '42').stdin
      expect(sent.includes(LEAK.slice(0, 12)), `pad ${pad}`).toBe(false)
    }
  })
})

describe('realReviewIo.readPr', () => {
  beforeEach(() => { mockExecFile.mockReset() })
  // The shape `gh pr view --json reviews` returns (gh 2.108.0, read from PR 4187).
  const view = { body: 'b', author: { login: 'llamenos-auto' }, headRefOid: SHA, baseRefName: 'main', reviews: [
    { author: { login: CODE_OWNER }, state: 'CHANGES_REQUESTED', body: 'Security gate: changes requested', commit: { oid: SHA } },
    { author: { login: CODE_OWNER }, state: 'COMMENTED', body: buildReviewPayload(input(), [], VIA).body, commit: null },
    { author: { login: 'llamenos-auto' }, state: 'COMMENTED', body: buildReviewPayload(input({ verdict: 'FAIL', text: FINDINGS }), []).body, commit: { oid: SHA } },
  ] }

  it('reports each prior review, and which ones this loop wrote', async () => {
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(view), stderr: '' })
    expect(await realReviewIo.readPr('42')).toEqual({ body: 'b', author: 'llamenos-auto', head: SHA, base: 'main', reviews: [
      { author: CODE_OWNER, state: 'CHANGES_REQUESTED', commit: SHA, advisory: false, verdict: undefined },
      { author: CODE_OWNER, state: 'COMMENTED', commit: undefined, advisory: true, verdict: 'PASS' },
      { author: 'llamenos-auto', state: 'COMMENTED', commit: SHA, advisory: true, verdict: 'FAIL' },
    ] })
  })

  it('refuses to answer without the reviews, rather than reporting none', async () => {
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify({ ...view, reviews: undefined }), stderr: '' })
    await expect(realReviewIo.readPr('42')).rejects.toThrow(/could not read the reviews/)
  })
})

// The real seams: no code path reads a keyring or the code owner's credential.
describe('the real review io — no keyring, no code-owner credential', () => {
  const FLEET_TOKEN = fakeOperatorPat('FleetBotTokenForTheAdvisoryPosts')
  let dir: string
  const saved = { PATH: process.env['PATH'], GH_TOKEN: process.env['GH_TOKEN'], GITHUB_TOKEN: process.env['GITHUB_TOKEN'] }
  beforeEach(() => {
    mockExecFile.mockReset()
    dir = tmpDir('review-io-')
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  })

  /** A program that records its argv, stdin and credential variables, then exits `code`. */
  const recorder = (name: string, code = 0): string => {
    const file = join(dir, name)
    writeFileSync(file, [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > "${dir}/${name}.argv"`,
      `cat > "${dir}/${name}.stdin"`,
      `printf 'GH_TOKEN=%s\\nGITHUB_TOKEN=%s\\n' "\${GH_TOKEN-unset}" "\${GITHUB_TOKEN-unset}" > "${dir}/${name}.env"`,
      `echo "stderr from ${name}" >&2`,
      `exit ${code}`,
      '',
    ].join('\n'))
    chmodSync(file, 0o755)
    return file
  }
  const read = (name: string, what: string): string => readFileSync(join(dir, `${name}.${what}`), 'utf8')
  const view = { body: '', author: { login: 'llamenos-auto' }, headRefOid: SHA, baseRefName: 'main', reviews: [] }

  it('runs the configured approver with exactly the pinned SHA, the body on stdin, and none of the fleet\'s credentials', async () => {
    const approver = recorder('approver')
    process.env['GH_TOKEN'] = FLEET_TOKEN
    process.env['GITHUB_TOKEN'] = FLEET_TOKEN
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(view), stderr: '' })
    const resolve = vi.fn(async () => ({ kind: 'login' as const, login: 'llamenos-auto' }))
    const io = { ...realReviewIoWith(resolve), approver: () => approver }
    await submitReview(input(), io)
    expect(read('approver', 'argv').trim().split('\n')).toEqual(['--repo', REPO, '--pr', '42', '--sha', SHA, '--event', 'APPROVE'])
    expect(read('approver', 'stdin')).toContain('Advisory verdict: PASS')
    expect(read('approver', 'env')).toBe('GH_TOKEN=unset\nGITHUB_TOKEN=unset\n')
    // The approver path asks nobody whose credential anything is.
    expect(resolve).not.toHaveBeenCalled()
    for (const [, args] of mockExecFile.mock.calls as [string, string[]][]) expect(args.slice(0, 2)).not.toEqual(['auth', 'token'])
  })

  it('scrubs the fleet\'s own token from a failed post\'s stderr, by value, whatever its shape', async () => {
    const ODD = 'a-fleet-credential-of-no-known-shape'
    const gh = join(dir, 'gh')
    writeFileSync(gh, `#!/bin/sh\ncat > /dev/null\necho "bad credentials $GH_TOKEN" >&2\nexit 1\n`)
    chmodSync(gh, 0o755)
    process.env['PATH'] = `${dir}:${saved.PATH ?? ''}`
    process.env['GH_TOKEN'] = ODD
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(view), stderr: '' })
    const io = { ...realReviewIoWith(async () => ({ kind: 'login' as const, login: 'llamenos-auto' })), approver: () => undefined }
    const err = await rejection(submitReview(input(), io))
    expect(err.message).toContain('bad credentials')
    expect(err.message).not.toContain(ODD)
  })

  it('keeps stderr from its start, so a long one is never reported from mid-secret', async () => {
    const LEAK = fakeOperatorPat()
    const noisy = join(dir, 'noisy')
    writeFileSync(noisy, `#!/bin/sh\ncat > /dev/null\necho "first ${LEAK}" >&2\nhead -c 200000 /dev/zero | tr '\\0' 'y' >&2\nexit 4\n`)
    chmodSync(noisy, 0o755)
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(view), stderr: '' })
    const io = { ...realReviewIoWith(async () => ({ kind: 'login' as const, login: 'llamenos-auto' })), approver: () => noisy }
    const err = await rejection(submitReview(input(), io))
    expect(err.message).toContain('first [redacted]')
    expect(err.message).not.toContain(LEAK.slice(0, 12))
  })

  it('surfaces the real approver\'s exit code and stderr', async () => {
    const approver = recorder('approver', 6)
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(view), stderr: '' })
    const io = { ...realReviewIoWith(async () => ({ kind: 'login' as const, login: 'llamenos-auto' })), approver: () => approver }
    const err = await rejection(submitReview(input(), io))
    expect(err.exitCode).toBe(6)
    expect(err.maybeSubmitted).toBe(true)
    expect(err.message).toContain('stderr from approver')
  })

  it('without an approver, posts as the fleet\'s own gh: asks whose its OWN token is, and posts a COMMENT with it', async () => {
    recorder('gh')
    process.env['PATH'] = `${dir}:${saved.PATH ?? ''}`
    process.env['GH_TOKEN'] = FLEET_TOKEN
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(view), stderr: '' })
    const asked: (string | undefined)[] = []
    const io = { ...realReviewIoWith(async (t) => { asked.push(t); return { kind: 'login' as const, login: 'llamenos-auto' } }), approver: () => undefined }
    await submitReview(input({ verdict: 'FAIL', text: FINDINGS }), io)
    expect(asked).toEqual([FLEET_TOKEN])
    expect(read('gh', 'argv').trim().split('\n')).toEqual(['api', '--method', 'POST', `repos/${REPO}/pulls/42/reviews`, '--input', '-'])
    const sent = JSON.parse(read('gh', 'stdin')) as { commit_id: string; event: string; body: string }
    expect(sent).toMatchObject({ commit_id: SHA, event: 'COMMENT' })
    expect(sent.body).toContain('Advisory verdict: FAIL')
    expect(read('gh', 'env')).toContain(`GH_TOKEN=${FLEET_TOKEN}`)
    for (const [, args] of mockExecFile.mock.calls as [string, string[]][]) expect(args[0]).not.toBe('auth')
  })

  it('names no keyring read and no code-owner credential anywhere in the submission file', () => {
    // Code only: the file's comments say what it does NOT read.
    const src = readFileSync(resolve(import.meta.dirname, '../../orchestrator/src/review-submit.ts'), 'utf8')
      .split('\n').filter((l) => !/^\s*(?:\/\/|\/?\*)/.test(l)).join('\n')
    expect(src).toContain('spawn(request.command')
    expect(src).not.toMatch(/['"]auth['"]\s*,\s*['"]token['"]|\bauth\s+token\b|keyring|keytar|secret-tool|security find-generic-password/i)
    expect(src).not.toMatch(/GH_TOKEN\s*:/)
  })
})

describe('approverCommand — where the approver is configured', () => {
  let dir: string
  beforeEach(() => { dir = tmpDir('approver-') })
  const program = (mode: number, name = 'approve'): string => {
    const f = join(dir, name)
    writeFileSync(f, '#!/bin/sh\nexit 0\n')
    chmodSync(f, mode)
    return f
  }
  const env = (v: string | undefined): NodeJS.ProcessEnv => (v === undefined ? {} : { [APPROVER_COMMAND_ENV]: v })
  const CHECKOUT = resolve(import.meta.dirname, '..', '..')

  it('is none when the variable is unset or empty', () => {
    expect(approverCommand(env(undefined), CHECKOUT)).toBeUndefined()
    expect(approverCommand(env('  '), CHECKOUT)).toBeUndefined()
  })

  it('accepts an absolute path to an executable that only its owner can write', () => {
    const f = program(0o755)
    expect(approverCommand(env(f), CHECKOUT)).toBe(f)
  })

  it.each([
    ['a relative path', () => 'bin/approve', /absolute path/],
    ['a missing file', () => '/nonexistent/approve', /does not exist/],
    ['a group-writable file', () => program(0o775), /writable by its group or others/],
    ['a world-writable file', () => program(0o757), /writable by its group or others/],
    ['a file that is not executable', () => program(0o644), /not executable/],
    ['a directory', () => dir, /not a regular file/],
  ] as [string, () => string, RegExp][])('refuses %s', (_what, value, why) => {
    expect(() => approverCommand(env(value()), CHECKOUT)).toThrow(why)
  })

  it('refuses a program inside the fleet checkout, which pull requests change', () => {
    const f = program(0o755)
    expect(() => approverCommand(env(f), dir)).toThrow(/inside the fleet checkout/)
    expect(() => approverCommand(env(join(CHECKOUT, 'orchestrator/bin/llamenos-fleet')), CHECKOUT)).toThrow(/inside the fleet checkout/)
  })

  it('is left unset by every systemd unit the fleet installs', () => {
    const units = resolve(CHECKOUT, 'orchestrator/systemd')
    for (const f of readdirSync(units)) expect(readFileSync(join(units, f), 'utf8'), f).not.toContain(APPROVER_COMMAND_ENV)
  })

  it('is read by the real io from the environment', () => {
    const saved = process.env[APPROVER_COMMAND_ENV]
    try {
      delete process.env[APPROVER_COMMAND_ENV]
      expect(realReviewIo.approver()).toBeUndefined()
      process.env[APPROVER_COMMAND_ENV] = 'relative'
      expect(() => realReviewIo.approver()).toThrow(/absolute path/)
    } finally {
      if (saved === undefined) delete process.env[APPROVER_COMMAND_ENV]; else process.env[APPROVER_COMMAND_ENV] = saved
    }
  })
})
