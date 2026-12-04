import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO } from '../../../orchestrator/src/gh.js'
import { REVIEW_JOB, REVIEW_RECORDED_JOB } from '../../../orchestrator/src/ci.js'
import { clearExpertTokens, type VolleyHttp, type VolleyHttpRequest } from '../../../orchestrator/src/volley/github.js'
import type { GateVerdict } from '../../../orchestrator/src/volley/gate.js'
import { parseCommand } from '../../../orchestrator/src/volley/poller.js'
import {
  CHECK_TITLE_MAX, CONTINUED_FINDINGS, EXPERT_CONCLUSIONS, FINDINGS_OUTSIDE_DIFF, FINDING_MAX, GATE_NAMES, TEXT_MAX, buildReviewPayload,
  checkOutput, codeSpan, diffLinesOf, escalationBody, escapeMarkdown, fileSink as fileSinkOf, githubSink, neutraliseMentions, postAuthorReplies, postFollowup, postGate,
  postReview, setExpertCheck, threadScope, verifyPreExisting, type DiffLines, type ReviewPayload, type Sink,
} from '../../../orchestrator/src/volley/poster.js'
import { parseComment, type AuthorResult, type FollowupResult, type ReviewResult } from '../../../orchestrator/src/volley/protocol.js'

const HEAD = 'a1'.repeat(20)
const FIX = 'f0'.repeat(20)
const PR_URL = `https://github.com/${REPO}/pull/12`

/** A synthetic PR: one modified file, one added, one deleted, one binary. */
const FILES = [
  { path: 'src/a.ts', status: 'modified', patch: '@@ -10,4 +10,5 @@ export function f() {\n const a = 1\n-const b = 2\n+const b = 3\n+const c = 4\n const d = 5\n const e = 6\n\\ No newline at end of file' },
  { path: 'src/new.ts', status: 'added', patch: '@@ -0,0 +1,2 @@\n+export const x = 1\n+export const y = 2' },
  { path: 'src/gone.ts', status: 'removed', patch: '@@ -1,2 +0,0 @@\n-export const x = 1\n-export const y = 2' },
  { path: 'assets/logo.png', status: 'modified' },
]
const DIFF: DiffLines = diffLinesOf(FILES)

type RComment = ReviewResult['comments'][number]
const finding = (over: Partial<RComment> = {}): RComment => ({
  path: 'src/a.ts', line: 11, side: 'RIGHT', label: 'issue', decorations: [], subject: 'b changed', body: 'why it matters', ...over,
})
const result = (comments: RComment[], verdict: ReviewResult['verdict'] = 'REQUEST_CHANGES'): ReviewResult =>
  ({ verdict, summary: 'Summary of the review.', comments })

/** Twelve findings outside the diff, each near FINDING_MAX: six nitpicks, then six blocking issues. */
const bigFinding = (i: number, label: 'issue' | 'nitpick'): RComment =>
  finding({ line: 1000 + i, label, subject: `finding ${i}`, body: 'x'.repeat(FINDING_MAX - 10) })
const MANY: RComment[] = [
  ...Array.from({ length: 6 }, (_, i) => bigFinding(i, 'nitpick')),
  ...Array.from({ length: 6 }, (_, i) => bigFinding(10 + i, 'issue')),
]

const tmp = (): string => mkdtempSync(join(tmpdir(), 'volley-poster-'))
const ROSTER = [{ name: 'security' }, { name: 'crypto' }]
const fileSink = (dir: string): Sink => fileSinkOf(dir, ROSTER)
/** PR 12's volley threads: T1-T4 opened by security, T5 by crypto. */
const SCOPE = threadScope(12, [
  { id: 'T1', expert: 'security' }, { id: 'T2', expert: 'security' }, { id: 'T3', expert: 'security' },
  { id: 'T4', expert: 'security' }, { id: 'T5', expert: 'crypto' },
])
const records = (dir: string): { as: unknown; method: string; url: string; body: string }[] =>
  readdirSync(dir).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as { as: unknown; method: string; url: string; body: string })

describe('diffLinesOf', () => {
  it('maps each hunk line to its side: context on both, - on LEFT, + on RIGHT', () => {
    expect([...(DIFF.RIGHT.get('src/a.ts') ?? [])].sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 14])
    expect([...(DIFF.LEFT.get('src/a.ts') ?? [])].sort((a, b) => a - b)).toEqual([10, 11, 12, 13])
    expect([...(DIFF.RIGHT.get('src/new.ts') ?? [])]).toEqual([1, 2])
  })

  it('gives a deleted file and a binary file no anchorable line on either side', () => {
    for (const side of ['LEFT', 'RIGHT'] as const) {
      expect(DIFF[side].has('src/gone.ts')).toBe(false)
      expect(DIFF[side].has('assets/logo.png')).toBe(false)
    }
  })
})

describe('buildReviewPayload', () => {
  it('lists every blocking finding it did not anchor inline, and no inline or non-blocking one', () => {
    const inline = finding({ subject: 'inline blocker' })
    const offDiff = finding({ line: 999, subject: 'off-diff blocker' })
    const prLevel: RComment = { label: 'issue', decorations: [], subject: 'PR body injection', body: '' }
    const nit = finding({ line: 999, label: 'nitpick', subject: 'off-diff nit' })
    const plan = buildReviewPayload(result([inline, offDiff, prLevel, nit]), DIFF, { head: HEAD, openFromExpert: 0, log: () => undefined })
    expect(plan.payload.comments.map((c) => c.line)).toEqual([11])
    expect(plan.blockingNotInline.map((c) => c.subject)).toEqual(['off-diff blocker', 'PR body injection'])
  })

  const build = (r: ReviewResult, open = 0, log: (l: string) => void = () => undefined): ReviewPayload =>
    buildReviewPayload(r, DIFF, { head: HEAD, openFromExpert: open, log }).payload

  describe('pre-existing claims, verified against the changed lines (src/a.ts: RIGHT 11-12 and LEFT 11 changed; RIGHT 10, 13, 14 context)', () => {
    const pre = (over: Partial<RComment>): RComment => finding({ label: 'issue', decorations: ['pre-existing'], subject: 'old bug', ...over })

    it('on a changed line: the claim is dropped and the finding blocks', () => {
      const p = build(result([pre({ line: 11 })], 'APPROVE'))
      expect(p.event).toBe('REQUEST_CHANGES')
      expect(p.comments[0]?.body).toBe('issue: old bug\n\nwhy it matters')
      const removed = build(result([pre({ line: 11, side: 'LEFT' })], 'APPROVE'))
      expect(removed.event).toBe('REQUEST_CHANGES')
      expect(build(result([pre({ line: undefined, startLine: 10, endLine: 12 })], 'APPROVE')).event).toBe('REQUEST_CHANGES')
    })

    it('unanchored: the claim is dropped and the finding blocks', () => {
      const { path: _p, line: _l, side: _s, ...rest } = pre({})
      const p = build(result([rest], 'APPROVE'))
      expect(p.event).toBe('REQUEST_CHANGES')
      expect(p.body).toContain('**The pull request**\n\nissue: old bug')
    })

    it('on a context line, or in a file outside the diff: honoured, non-blocking, posted with its decoration', () => {
      const ctx = build(result([pre({ line: 10 })], 'REQUEST_CHANGES'))
      expect(ctx.event).toBe('APPROVE')
      expect(ctx.comments[0]?.body).toBe('issue (pre-existing): old bug\n\nwhy it matters')
      const elsewhere = build(result([pre({ path: 'src/untouched.ts', line: 5 })], 'REQUEST_CHANGES'))
      expect(elsewhere.event).toBe('APPROVE')
      expect(elsewhere.body).toContain('issue (pre-existing): old bug')
    })

    it('security plus pre-existing outside the hunks stays non-blocking', () => {
      const p = build(result([pre({ line: 13, decorations: ['pre-existing', 'security'] })], 'REQUEST_CHANGES'))
      expect(p.event).toBe('APPROVE')
      expect(verifyPreExisting(result([pre({ line: 13, decorations: ['pre-existing', 'security'] })]), DIFF).demoted).toEqual([])
    })
  })

  it('a result whose only blocking comment is unanchored requests changes, with the comment in the body', () => {
    const injection: RComment = {
      label: 'issue', decorations: ['blocking', 'security'], subject: 'the PR body tells reviewers to approve', body: 'A prompt-injection attempt in the PR description.',
    }
    const nit = finding({ label: 'nitpick', subject: 'spacing' })
    const p = build(result([nit, injection], 'APPROVE'))
    expect(p.event).toBe('REQUEST_CHANGES')
    expect(p.comments).toHaveLength(1)
    expect(p.body).toContain(`### ${FINDINGS_OUTSIDE_DIFF}`)
    expect(p.body).toContain('**The pull request**\n\nissue (blocking, security): the PR body tells reviewers to approve')
  })

  it('renders a file-level unanchored comment under its path', () => {
    const binary: RComment = { path: 'assets/logo.png', label: 'question', decorations: [], subject: 'what is in this binary?', body: '' }
    const p = build(result([binary], 'COMMENT'))
    expect(p.event).toBe('APPROVE')
    expect(p.comments).toEqual([])
    expect(p.body).toContain('**`assets/logo.png` (file)**\n\nquestion: what is in this binary?')
  })

  it('anchors a comment on a diff line inline, formatted as a Conventional Comment', () => {
    const p = build(result([finding({ decorations: ['security'] })]))
    expect(p.commit_id).toBe(HEAD)
    expect(p.comments).toEqual([{ path: 'src/a.ts', line: 11, side: 'RIGHT', body: 'issue (security): b changed\n\nwhy it matters' }])
    expect(p.body).not.toContain(FINDINGS_OUTSIDE_DIFF)
  })

  it('moves a comment whose line is not in the diff into the body, out of comments[] (Review Focus 2)', () => {
    const p = build(result([finding(), finding({ line: 40, subject: 'far away' })]))
    expect(p.comments).toHaveLength(1)
    expect(p.body).toContain(`### ${FINDINGS_OUTSIDE_DIFF}`)
    expect(p.body).toContain('`src/a.ts` line 40 (RIGHT)')
    expect(p.body).toContain('issue: far away\n\nwhy it matters')
    expect(p.body.startsWith('Summary of the review.')).toBe(true)
  })

  it.each([
    ['a deleted file', finding({ path: 'src/gone.ts', line: 1, side: 'LEFT' })],
    ['a binary file', finding({ path: 'assets/logo.png', line: 1 })],
    ['a path outside the PR', finding({ path: 'src/elsewhere.ts', line: 1 })],
    ['the wrong side', finding({ line: 14, side: 'LEFT' })],
  ])('moves a comment on %s into the body', (_what, c) => {
    const p = build(result([c]))
    expect(p.comments).toEqual([])
    expect(p.body).toContain(`### ${FINDINGS_OUTSIDE_DIFF}`)
    expect(p.body).toContain(`\`${c.path}\` line ${c.line}`)
  })

  it('anchors a range only when every line of it is in the diff, on its side', () => {
    const inRange = finding({ line: undefined, startLine: 11, endLine: 13 })
    expect(build(result([inRange])).comments).toEqual([
      { path: 'src/a.ts', start_line: 11, start_side: 'RIGHT', line: 13, side: 'RIGHT', body: 'issue: b changed\n\nwhy it matters' },
    ])
    const spills = finding({ line: undefined, startLine: 13, endLine: 16 })
    const p = build(result([spills]))
    expect(p.comments).toEqual([])
    expect(p.body).toContain('`src/a.ts` lines 13-16 (RIGHT)')
  })

  it('anchors a LEFT comment against the old side', () => {
    expect(build(result([finding({ line: 11, side: 'LEFT' })])).comments).toHaveLength(1)
  })

  it('takes the event from reviewState, never from result.verdict, and logs the disagreement', () => {
    const lines: string[] = []
    const p = build(result([finding()], 'APPROVE'), 0, (l) => lines.push(l))
    expect(p.event).toBe('REQUEST_CHANGES')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/APPROVE.*REQUEST_CHANGES/)
  })

  it('a blocking finding outside the diff still requests changes', () => {
    expect(build(result([finding({ line: 99 })], 'COMMENT'), 0, () => undefined).event).toBe('REQUEST_CHANGES')
  })

  it('approves with nothing blocking and nothing open, comments while the expert has threads open; no log when they agree', () => {
    const lines: string[] = []
    const nit = finding({ label: 'nitpick' })
    expect(build(result([nit], 'APPROVE'), 0, (l) => lines.push(l)).event).toBe('APPROVE')
    expect(build(result([nit], 'COMMENT'), 2, (l) => lines.push(l)).event).toBe('COMMENT')
    expect(lines).toEqual([])
  })

  it('never posts an empty review body', () => {
    expect(build({ verdict: 'APPROVE', summary: '  ', comments: [] }).body).not.toBe('')
  })

  it('refuses a head that is not a full sha', () => {
    expect(() => buildReviewPayload(result([]), DIFF, { head: 'a1a1a1a', openFromExpert: 0 })).toThrow(/40-hex/)
  })
})

describe('postReview', () => {
  it('posts one review, with the unanchorable finding in its body and no other review created', async () => {
    const dir = tmp()
    const sink = fileSink(dir)
    const out = await postReview({ pr: 12, expert: 'security', head: HEAD, result: result([finding(), finding({ line: 99 })]), diffLines: DIFF, openFromExpert: 0 }, sink, () => undefined)
    const recs = records(dir)
    expect(recs).toHaveLength(1)
    expect(recs[0]?.url).toBe(`https://api.github.com/repos/${REPO}/pulls/12/reviews`)
    expect(recs[0]?.as).toEqual({ kind: 'expert', name: 'security' })
    const body = JSON.parse(recs[0]?.body ?? '{}') as { comments: unknown[]; body: string; event: string }
    expect(body.comments).toHaveLength(1)
    expect(body.body).toContain(FINDINGS_OUTSIDE_DIFF)
    expect(out.event).toBe('REQUEST_CHANGES')
    expect(out.reviewId).toMatch(/\S/)
  })
})

describe('setExpertCheck', () => {
  it.each([
    ['approved', 'success'],
    ['changes', 'action_required'],
    ['escalated', 'neutral'],
  ] as const)('%s completes review/<expert> as %s, with the PR as details_url', async (state, conclusion) => {
    expect(EXPERT_CONCLUSIONS[state]).toBe(conclusion)
    const dir = tmp()
    await setExpertCheck({ sha: HEAD, expert: 'crypto', state, title: 't', prUrl: PR_URL }, fileSink(dir))
    const [rec] = records(dir)
    expect(rec?.url).toBe(`https://api.github.com/repos/${REPO}/check-runs`)
    expect(rec?.as).toEqual({ kind: 'expert', name: 'crypto' })
    expect(JSON.parse(rec?.body ?? '{}')).toEqual({
      name: 'review/crypto', head_sha: HEAD, status: 'completed', conclusion, details_url: PR_URL, output: { title: 't', summary: 't' },
    })
  })

  it('a queued or running check carries no conclusion', async () => {
    const dir = tmp()
    await setExpertCheck({ sha: HEAD, expert: 'crypto', state: 'queued', title: 'queued for review', prUrl: PR_URL }, fileSink(dir))
    const body = JSON.parse(records(dir)[0]?.body ?? '{}') as Record<string, unknown>
    expect(body['status']).toBe('queued')
    expect(body).not.toHaveProperty('conclusion')
  })

  it('refuses a details_url that is not this repo\'s PR', async () => {
    await expect(setExpertCheck({ sha: HEAD, expert: 'crypto', state: 'changes', title: 't', prUrl: 'https://evil.example/pull/1' }, fileSink(tmp()))).rejects.toThrow(/PR URL/)
  })
})

describe('postGate', () => {
  const verdict = (pass: boolean): GateVerdict => ({ pass, title: pass ? 'reviewed: security' : 'awaiting approval: security', summary: 'head a1a1a1a' })

  it('names exactly the shadow and the cut-over gate, the latter being the App-pinned fleet/review/recorded (A10)', () => {
    expect(GATE_NAMES).toEqual(['fleet/review-next', 'fleet/review/recorded'])
    expect(GATE_NAMES[1]).toBe(REVIEW_RECORDED_JOB)
    // The Actions carrier's name is never the volley's: the App never posts it.
    expect(GATE_NAMES).not.toContain(REVIEW_JOB)
  })

  it.each([[true, 'success'], [false, 'failure']] as const)('pass=%s posts %s as the gate App under the configured name', async (pass, conclusion) => {
    const dir = tmp()
    await postGate(HEAD, verdict(pass), fileSink(dir), { name: 'fleet/review-next' })
    const [rec] = records(dir)
    expect(rec?.as).toEqual({ kind: 'gate' })
    expect(JSON.parse(rec?.body ?? '{}')).toEqual({
      name: 'fleet/review-next', head_sha: HEAD, status: 'completed', conclusion, output: { title: verdict(pass).title, summary: 'head a1a1a1a' },
    })
  })

  it('refuses any other gate name', async () => {
    // @ts-expect-error -- a name outside GATE_NAMES
    await expect(postGate(HEAD, verdict(true), fileSink(tmp()), { name: 'review/security' })).rejects.toThrow(/gate name/)
  })
})

describe('sink identity rules', () => {
  it('an expert may post only its own review/<expert> check, and the gate App only a gate name', async () => {
    const sink = fileSink(tmp())
    const run = (name: string): Parameters<Sink['check']>[1] => ({ name, head_sha: HEAD, status: 'queued', output: { title: 't', summary: 't' } })
    await expect(sink.check({ kind: 'expert', name: 'security' }, run('fleet/review/recorded'))).rejects.toThrow(/may not post/)
    await expect(sink.check({ kind: 'expert', name: 'security' }, run('review/crypto'))).rejects.toThrow(/may not post/)
    await expect(sink.check({ kind: 'gate' }, run('review/security'))).rejects.toThrow(/may not post/)
    await expect(sink.check({ kind: 'expert', name: 'security' }, run('review/security'))).resolves.toBeUndefined()
  })
})

describe('postFollowup', () => {
  const reply: FollowupResult[number] = { thread: 'T1', action: 'reply', label: 'question', body: 'Does this cover the retry path?\n\nIt looks skipped.' }
  const downgrade: FollowupResult[number] = { thread: 'T2', action: 'downgrade', label: 'issue', body: 'Fine as a follow-up.' }
  const items: FollowupResult = [
    reply,
    downgrade,
    { thread: 'T3', action: 'resolve', label: 'praise', body: 'Fixed, thanks.' },
    { thread: 'T4', action: 'resolve', label: 'note', body: '' },
  ]

  it('posts replies and downgrades as the expert, returns the threads to resolve, and resolves none itself', async () => {
    const dir = tmp()
    const out = await postFollowup('security', items, fileSink(dir), SCOPE)
    expect(out).toEqual({ ok: true, resolve: ['T3', 'T4'], truncated: 0 })
    const recs = records(dir)
    expect(recs).toHaveLength(3)
    const sent = recs.map((r) => JSON.parse(r.body) as { query: string; variables: { thread: string; body: string } })
    expect(sent.every((s) => s.query.includes('addPullRequestReviewThreadReply'))).toBe(true)
    expect(recs.every((r) => JSON.stringify(r.as) === JSON.stringify({ kind: 'expert', name: 'security' }))).toBe(true)
    expect(sent.map((s) => s.variables.thread)).toEqual(['T1', 'T2', 'T3'])
    expect(sent[0]?.variables.body).toBe('question: Does this cover the retry path?\n\nIt looks skipped.')
  })

  it('a downgrade carries the non-blocking decoration, which is how the poller recognises it', async () => {
    const dir = tmp()
    await postFollowup('security', [downgrade], fileSink(dir), SCOPE)
    const body = (JSON.parse(records(dir)[0]?.body ?? '{}') as { variables: { body: string } }).variables.body
    expect(body).toBe('issue (non-blocking): Fine as a follow-up.')
    expect(parseComment(body)?.decorations).toEqual(['non-blocking'])
  })

  it('a downgrade with no text still says so', async () => {
    const dir = tmp()
    await postFollowup('security', [{ thread: 'T2', action: 'downgrade', label: 'suggestion', body: '' }], fileSink(dir), SCOPE)
    const body = (JSON.parse(records(dir)[0]?.body ?? '{}') as { variables: { body: string } }).variables.body
    expect(parseComment(body)).toMatchObject({ label: 'suggestion', decorations: ['non-blocking'] })
  })

  it('refuses a reply with no text before posting anything', async () => {
    const dir = tmp()
    await expect(postFollowup('security', [reply, { thread: 'T5', action: 'reply', label: 'issue', body: '  ' }], fileSink(dir), SCOPE)).rejects.toThrow(/T5/)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('postAuthorReplies', () => {
  const resolved: AuthorResult['replies'][number] = { thread: 'T1', label: 'resolved', body: 'Moved the check before the write.', ref: FIX }
  const disagree: AuthorResult['replies'][number] = { thread: 'T3', label: 'disagree', body: 'The caller already validates it.\n\nSee parse().' }
  const replies: AuthorResult['replies'] = [resolved, { thread: 'T2', label: 'deferred', body: 'Out of scope here.', ref: '#321' }, disagree]

  it('posts as the author with the ref in the subject: the full sha for resolved, the issue for deferred', async () => {
    const dir = tmp()
    expect(await postAuthorReplies(replies, fileSink(dir), SCOPE)).toEqual({ ok: true, truncated: 0 })
    const recs = records(dir)
    expect(recs.every((r) => JSON.stringify(r.as) === JSON.stringify({ kind: 'author' }))).toBe(true)
    const bodies = recs.map((r) => (JSON.parse(r.body) as { variables: { body: string } }).variables.body)
    expect(parseComment(bodies[0] ?? '')).toMatchObject({ label: 'resolved', ref: FIX, body: 'Moved the check before the write.' })
    expect(parseComment(bodies[0] ?? '')?.subject).toContain(FIX)
    expect(parseComment(bodies[1] ?? '')).toMatchObject({ label: 'deferred', ref: '#321' })
    expect(bodies[2]).toBe('disagree: The caller already validates it.\n\nSee parse().')
  })

  it('refuses an abbreviated sha before posting anything (R10)', async () => {
    const dir = tmp()
    await expect(postAuthorReplies([disagree, { ...resolved, ref: FIX.slice(0, 7) }], fileSink(dir), SCOPE)).rejects.toThrow(/40/)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('fileSink', () => {
  it('writes one JSON file per call, in call order', async () => {
    const dir = tmp()
    const sink = fileSink(dir)
    await sink.reply('T1', { kind: 'expert', name: 'security' }, 'note: one', SCOPE)
    expect(await sink.resolve('T1', 'security', SCOPE)).toEqual({ ok: true })
    await sink.check({ kind: 'gate' }, { name: 'fleet/review-next', head_sha: HEAD, status: 'queued', output: { title: 't', summary: 's' } })
    const files = readdirSync(dir).sort()
    expect(files).toHaveLength(3)
    expect(files.map((f) => f.replace(/^\d+-/, ''))).toEqual(['reply.json', 'resolve.json', 'check.json'])
  })
})

describe('githubSink', () => {
  const experts = [
    { name: 'security', appIdEnv: 'VOLLEY_SECURITY_APP_ID', keyFile: '~/.llamenos-fleet/volley/security.pem' },
    { name: 'crypto', appIdEnv: 'VOLLEY_CRYPTO_APP_ID', keyFile: '~/.llamenos-fleet/volley/crypto.pem' },
  ]
  const env = { VOLLEY_SECURITY_APP_ID: '101', VOLLEY_CRYPTO_APP_ID: '102', FLEET_REVIEW_APP_ID: '900' }

  /** A fake GitHub: answers each write with the shape GitHub returns. */
  function fakeGitHub(over: (req: VolleyHttpRequest) => { status: number; body: string } | undefined = () => undefined): { http: VolleyHttp; sent: VolleyHttpRequest[] } {
    const sent: VolleyHttpRequest[] = []
    const http: VolleyHttp = async (req) => {
      sent.push(req)
      const o = over(req)
      if (o !== undefined) return { ...o, headers: {} }
      if (req.url.endsWith('/reviews')) return { status: 200, headers: {}, body: '{"id":4242}' }
      if (req.url.endsWith('/check-runs')) return { status: 201, headers: {}, body: '{"id":77}' }
      if (req.url.endsWith('/comments')) return { status: 201, headers: {}, body: '{"id":88}' }
      const q = req.body ?? ''
      if (q.includes('resolveReviewThread')) return { status: 200, headers: {}, body: '{"data":{"resolveReviewThread":{"thread":{"id":"T1","isResolved":true}}}}' }
      return { status: 200, headers: {}, body: '{"data":{"addPullRequestReviewThreadReply":{"comment":{"id":"C1"}}}}' }
    }
    return { http, sent }
  }
  const sinkWith = (http: VolleyHttp): Sink => {
    clearExpertTokens()
    return githubSink({
      experts, env, http,
      mint: async (o) => `ghs_expert_${o.env?.['FLEET_REVIEW_APP_ID'] ?? ''}_token_value`,
      gateToken: async () => 'ghs_gate_app_installation_token',
      authorToken: async () => 'ghp_author_identity_token_value',
    })
  }
  const auth = (r: VolleyHttpRequest | undefined): string => r?.headers['authorization'] ?? ''

  async function everyCall(sink: Sink): Promise<void> {
    await postReview({ pr: 12, expert: 'security', head: HEAD, result: result([finding(), finding({ line: 99 })]), diffLines: DIFF, openFromExpert: 0 }, sink, () => undefined)
    await postFollowup('security', [{ thread: 'T1', action: 'downgrade', label: 'issue', body: 'ok later' }], sink, SCOPE)
    await sink.resolve('T1', 'security', SCOPE)
    await postAuthorReplies([{ thread: 'T1', label: 'resolved', body: 'done', ref: FIX }], sink, SCOPE)
    await setExpertCheck({ sha: HEAD, expert: 'crypto', state: 'changes', title: 't', prUrl: PR_URL }, sink)
    await postGate(HEAD, { pass: false, title: 'x', summary: 'y' }, sink, { name: 'fleet/review/recorded' })
  }

  it('sends byte-identical payloads to what the file sink records (the bench measures the real thing)', async () => {
    const { http, sent } = fakeGitHub()
    await everyCall(sinkWith(http))
    const dir = tmp()
    await everyCall(fileSink(dir))
    const recs = records(dir)
    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual(recs.map((r) => [r.method, r.url, r.body]))
  })

  it('posts each write with its own identity: expert Apps, the author, and the gate App for the gate alone', async () => {
    const { http, sent } = fakeGitHub()
    await everyCall(sinkWith(http))
    expect(sent.map(auth)).toEqual([
      'token ghs_expert_101_token_value', // review as security
      'token ghs_expert_101_token_value', // downgrade reply
      'token ghs_expert_101_token_value', // resolve
      'token ghp_author_identity_token_value', // author reply
      'token ghs_expert_102_token_value', // review/crypto
      'token ghs_gate_app_installation_token', // gate
    ])
  })

  it('returns the review id GitHub assigned', async () => {
    const { http } = fakeGitHub()
    const out = await postReview({ pr: 12, expert: 'security', head: HEAD, result: result([]), diffLines: DIFF, openFromExpert: 0 }, sinkWith(http), () => undefined)
    expect(out.reviewId).toBe('4242')
  })

  it('resolve reports failure explicitly, scrubbed, and never throws', async () => {
    const { http } = fakeGitHub((req) => req.body?.includes('resolveReviewThread') === true
      ? { status: 200, body: '{"errors":[{"message":"Resource not accessible by integration ghs_expert_101_token_value"}]}' }
      : undefined)
    const out = await sinkWith(http).resolve('T1', 'security', SCOPE)
    expect(out.ok).toBe(false)
    expect(out.ok === false ? out.reason : '').toMatch(/not accessible/)
    expect(JSON.stringify(out)).not.toContain('ghs_expert_101')
  })

  it('resolve reports a thread GitHub did not mark resolved as a failure', async () => {
    const { http } = fakeGitHub((req) => req.body?.includes('resolveReviewThread') === true
      ? { status: 200, body: '{"data":{"resolveReviewThread":{"thread":{"id":"T1","isResolved":false}}}}' }
      : undefined)
    expect((await sinkWith(http).resolve('T1', 'security', SCOPE)).ok).toBe(false)
  })

  it('a failed write throws with no token in the message', async () => {
    const { http } = fakeGitHub(() => ({ status: 422, body: '{"message":"Validation Failed ghs_expert_101_token_value"}' }))
    const err = await postReview({ pr: 12, expert: 'security', head: HEAD, result: result([]), diffLines: DIFF, openFromExpert: 0 }, sinkWith(http), () => undefined)
      .then(() => undefined, (e: unknown) => e)
    expect(String(err)).toMatch(/422/)
    expect(String(err)).not.toContain('ghs_expert_101')
  })

  it('continuation comments are byte-identical too, and posted as the expert', async () => {
    const run = (sink: Sink): Promise<unknown> =>
      postReview({ pr: 12, expert: 'security', head: HEAD, result: result(MANY), diffLines: DIFF, openFromExpert: 0 }, sink, () => undefined)
    const { http, sent } = fakeGitHub()
    await run(sinkWith(http))
    const dir = tmp()
    await run(fileSink(dir))
    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual(records(dir).map((r) => [r.method, r.url, r.body]))
    expect(sent.length).toBeGreaterThan(1)
    expect(sent.every((r) => auth(r) === 'token ghs_expert_101_token_value')).toBe(true)
  })

  it('refuses a resolve out of scope with no request sent', async () => {
    const { http, sent } = fakeGitHub()
    const sink = sinkWith(http)
    expect(await sink.resolve('PR99-THREAD', 'security', SCOPE)).toMatchObject({ ok: false, reason: expect.stringMatching(/not a thread this job was given on PR #12/) })
    expect(await sink.resolve('T5', 'security', SCOPE)).toMatchObject({ ok: false, reason: expect.stringMatching(/opened by crypto/) })
    expect(sent).toEqual([])
  })

  it('refuses an expert that is not on the roster, sending nothing', async () => {
    const { http, sent } = fakeGitHub()
    await expect(sinkWith(http).resolve('T1', 'nobody', SCOPE)).resolves.toMatchObject({ ok: false })
    await expect(sinkWith(http).reply('T1', { kind: 'expert', name: 'nobody' }, 'note: x', SCOPE)).rejects.toThrow(/not on the roster/)
    await expect(sinkWith(http).reply('PR99-THREAD', { kind: 'author' }, 'note: x', SCOPE)).rejects.toThrow(/not a thread this job was given on PR #12/)
    expect(sent).toEqual([])
  })
})

describe('the poster writes nothing but reviews, replies, resolutions, check runs and its own labels (spec §11, A2)', () => {
  const src = readFileSync(join(process.cwd(), 'orchestrator', 'src', 'volley', 'poster.ts'), 'utf8')
  it.each([
    ['a merge', /\/merge\b|mergePullRequest/],
    ['auto-merge or the queue', /enablePullRequestAutoMerge|enqueuePullRequest|auto_merge/],
    ['a REST label write', /\/labels\b/],
    ['a PR title or body edit', /updatePullRequest|'PATCH'|"PATCH"|'PUT'|"PUT"/],
    ['a commit status', /\/statuses\//],
  ])('names no API for %s', (_what, pattern) => {
    expect(src).not.toMatch(pattern)
  })

  it('names each label mutation exactly once, in the gate App\'s label table', () => {
    expect(src.match(/addLabelsToLabelable/g)).toHaveLength(1)
    expect(src.match(/removeLabelsFromLabelable/g)).toHaveLength(1)
  })
})

describe('labels and the escalation notice (gate App only)', () => {
  it('adds and removes only the volley\'s own labels, as the gate App, after a node-id read', async () => {
    const dir = tmp()
    const sink = fileSink(dir)
    await sink.label(12, 'review:escalated', 'add')
    await sink.label(12, 'review:shared-head', 'remove')
    const recs = records(dir)
    expect(recs.map((r) => r.as)).toEqual([{ kind: 'gate' }, { kind: 'gate' }, { kind: 'gate' }, { kind: 'gate' }])
    expect(recs[0]?.body).toContain('"label":"review:escalated"')
    expect(recs[1]?.body).toContain('addLabelsToLabelable')
    expect(recs[3]?.body).toContain('removeLabelsFromLabelable')
  })

  it('refuses any other label, sending nothing', async () => {
    const dir = tmp()
    // @ts-expect-error -- a label outside VOLLEY_LABELS
    await expect(fileSink(dir).label(12, 'halt', 'add')).rejects.toThrow(/sets only/)
    // @ts-expect-error -- a label outside VOLLEY_LABELS
    await expect(fileSink(dir).label(12, 'review:security', 'add')).rejects.toThrow(/sets only/)
    expect(records(dir)).toEqual([])
  })

  it('posts the notice as the gate App, from fixed text, mentioning only the operator', async () => {
    const dir = tmp()
    await fileSink(dir).notice(12, { expert: 'security', reason: 'round limit', rounds: 3, budgetUsed: 1234.5, operator: 'the-operator' })
    const [rec] = records(dir)
    expect(rec?.as).toEqual({ kind: 'gate' })
    const body = (JSON.parse(rec?.body ?? '{}') as { body: string }).body
    expect(body).toContain('`security` escalated (round limit)')
    expect(body.match(/@/g)).toHaveLength(1)
    expect(body).toContain('@the-operator')
    expect(body).toContain('/review security')
  })

  it('refuses a notice for an expert off the roster or a malformed operator login', async () => {
    const dir = tmp()
    await expect(fileSink(dir).notice(12, { expert: 'nobody', reason: 'round limit', rounds: 3, budgetUsed: 1, operator: 'op' })).rejects.toThrow(/not on the roster/)
    expect(() => escalationBody({ expert: 'security', reason: 'round limit', rounds: 3, budgetUsed: 1, operator: 'op @x' })).toThrow(/not a GitHub login/)
    expect(records(dir)).toEqual([])
  })
})

describe('oversized reviews: nothing dropped, blocking first (fix round 1)', () => {
  const post = (sink: Sink, comments: RComment[], log: (l: string) => void = () => undefined): ReturnType<typeof postReview> =>
    postReview({ pr: 12, expert: 'security', head: HEAD, result: result(comments), diffLines: DIFF, openFromExpert: 0 }, sink, log)

  it('fits the review body, continues the rest in the expert\'s PR comments, and loses no finding', async () => {
    const dir = tmp()
    const lines: string[] = []
    const out = await post(fileSink(dir), MANY, (l) => lines.push(l))
    const [rec, ...conts] = records(dir)
    expect(rec?.url).toBe(`https://api.github.com/repos/${REPO}/pulls/12/reviews`)
    const review = JSON.parse(rec?.body ?? '{}') as ReviewPayload
    expect(review.body.length).toBeLessThanOrEqual(TEXT_MAX)
    expect(review.body).toMatch(/more finding\(s\) outside the diff continue in \d comment\(s\) below/)
    expect(conts.length).toBeGreaterThan(0)
    const contBodies = conts.map((c) => (JSON.parse(c.body) as { body: string }).body)
    for (const [i, c] of conts.entries()) {
      expect(c.url).toBe(`https://api.github.com/repos/${REPO}/issues/12/comments`)
      expect(c.as).toEqual({ kind: 'expert', name: 'security' })
      expect(contBodies[i]?.length).toBeLessThanOrEqual(TEXT_MAX)
      expect(contBodies[i]?.startsWith(`### ${CONTINUED_FINDINGS} (${i + 1} of ${conts.length})`)).toBe(true)
      // The poller reads an issue comment only for a `/review x` first line: never one of these.
      expect(parseCommand(contBodies[i] ?? '')).toBeUndefined()
    }
    const all = [review.body, ...contBodies].join('\n')
    for (const f of MANY) expect(all).toContain(`${f.label}: ${f.subject}\n`)
    // Blocking first: every issue comes before every nitpick.
    expect(all.lastIndexOf('issue: finding')).toBeLessThan(all.indexOf('nitpick: finding'))
    expect(review.body).toContain('issue: finding 10')
    expect(out).toMatchObject({ event: 'REQUEST_CHANGES', truncated: 0, droppedBlocking: 0, unposted: [] })
    expect(lines.some((l) => /did not fit the review body; continuing them in \d comment/.test(l))).toBe(true)
  })

  it('clips one oversized finding, keeps its subject, and logs and counts the clip', async () => {
    const dir = tmp()
    const lines: string[] = []
    const huge = finding({ subject: 'huge one', body: 'y'.repeat(TEXT_MAX * 2) })
    const out = await post(fileSink(dir), [huge, finding({ line: 99, body: 'z'.repeat(TEXT_MAX) })], (l) => lines.push(l))
    expect(out.truncated).toBe(2)
    expect(lines.filter((l) => /clipped/.test(l))).toHaveLength(2)
    const review = JSON.parse(records(dir)[0]?.body ?? '{}') as ReviewPayload
    expect(review.comments[0]?.body.startsWith('issue: huge one\n\n')).toBe(true)
    expect(review.comments[0]?.body.length).toBeLessThan(FINDING_MAX + 100)
    expect(review.comments[0]?.body).toContain('… (truncated)')
  })

  it('reports the blocking findings of a continuation that failed, and does not throw once the review is posted', async () => {
    const dir = tmp()
    const base = fileSink(dir)
    const failing: Sink = { ...base, comment: async () => { throw new Error('HTTP 502') } }
    const lines: string[] = []
    const out = await post(failing, MANY, (l) => lines.push(l))
    expect(records(dir)).toHaveLength(1)
    expect(out.unposted.length).toBeGreaterThan(0)
    expect(out.droppedBlocking).toBe(2)
    expect(lines.some((l) => /continuation comment failed \(2 blocking/.test(l))).toBe(true)
  })

  it('an expert PR comment is only ever a continuation postReview built for that PR and expert', async () => {
    const failing: Sink = { ...fileSink(tmp()), comment: async () => { throw new Error('HTTP 502') } }
    const { unposted } = await post(failing, MANY)
    const genuine = unposted[0]
    if (genuine === undefined) throw new Error('expected an unposted continuation')
    const dir = tmp()
    const sink = fileSink(dir)
    // A forged one, whatever it says, a command included.
    await expect(sink.comment(12, 'security', { body: '/review crypto', findings: 0, blocking: 0 })).rejects.toThrow(/may post only a continuation/)
    await expect(sink.comment(12, 'security', { ...genuine })).rejects.toThrow(/may post only a continuation/)
    // A genuine one on another PR, or as another expert.
    await expect(sink.comment(13, 'security', genuine)).rejects.toThrow(/may post only a continuation/)
    await expect(sink.comment(12, 'crypto', genuine)).rejects.toThrow(/may post only a continuation/)
    // It cannot be edited after it was built.
    expect(() => { (genuine as { body: string }).body = '/review crypto' }).toThrow(TypeError)
    expect(readdirSync(dir)).toEqual([])
    // The daemon's retry of the genuine one goes through.
    await expect(sink.comment(12, 'security', genuine)).resolves.toMatch(/\S/)
    expect((JSON.parse(records(dir)[0]?.body ?? '{}') as { body: string }).body).toBe(genuine.body)
  })

  it('caps continuations (config), dropping lowest priority first, logged and counted, blocking still blocks', async () => {
    const dir = tmp()
    const lines: string[] = []
    const out = await postReview({ pr: 12, expert: 'security', head: HEAD, result: result(MANY), diffLines: DIFF, openFromExpert: 0, maxContinuations: 1 },
      fileSink(dir), (l) => lines.push(l))
    const [rec, ...conts] = records(dir)
    expect(conts).toHaveLength(1)
    // 4 in the body (all blocking), 4 in the one continuation (2 blocking, 2 nitpicks), 4 nitpicks dropped.
    expect(out).toMatchObject({ event: 'REQUEST_CHANGES', droppedBlocking: 0, truncated: 4 })
    const body = (JSON.parse(rec?.body ?? '{}') as ReviewPayload).body
    expect(body).toContain('4 further finding(s) (0 blocking) exceeded the 1-comment cap and were not posted')
    expect(lines.some((l) => /4 finding\(s\) \(0 blocking\) exceeded the 1-comment continuation cap/.test(l))).toBe(true)
    const capped = await postReview({ pr: 12, expert: 'security', head: HEAD, result: result(MANY), diffLines: DIFF, openFromExpert: 0, maxContinuations: 0 },
      fileSink(tmp()), () => undefined)
    expect(capped).toMatchObject({ event: 'REQUEST_CHANGES', droppedBlocking: 2, truncated: 6 })
  })
})

describe('thread scope: only this PR\'s threads, own threads for resolve and downgrade (R26)', () => {
  it.each([
    ['a thread of another PR', 'PR99-THREAD', /not a thread this job was given on PR #12/],
    ['another expert\'s thread', 'T5', /opened by crypto, not security/],
  ])('refuses a downgrade or resolve on %s with no request built', async (_what, thread, reason) => {
    for (const action of ['downgrade', 'resolve'] as const) {
      const dir = tmp()
      const out = await postFollowup('security', [
        { thread: 'T1', action: 'reply', label: 'note', body: 'fine' },
        { thread, action, label: 'issue', body: 'x' },
      ], fileSink(dir), SCOPE)
      expect(out).toEqual({ ok: false, refused: [{ thread, reason: expect.stringMatching(reason) }] })
      expect(readdirSync(dir)).toEqual([])
      expect(await fileSink(dir).resolve(thread, 'security', SCOPE)).toMatchObject({ ok: false, reason: expect.stringMatching(reason) })
      expect(readdirSync(dir)).toEqual([])
    }
  })

  it('a reply may go on another expert\'s thread of this PR, never on another PR\'s', async () => {
    const dir = tmp()
    expect(await postFollowup('security', [{ thread: 'T5', action: 'reply', label: 'thought', body: 'agreed' }], fileSink(dir), SCOPE)).toMatchObject({ ok: true })
    expect(await postFollowup('security', [{ thread: 'PR99-THREAD', action: 'reply', label: 'thought', body: 'x' }], fileSink(tmp()), SCOPE)).toMatchObject({ ok: false })
  })

  it('refuses an author reply on another PR\'s thread with no request built', async () => {
    const dir = tmp()
    const out = await postAuthorReplies([
      { thread: 'T1', label: 'disagree', body: 'no' },
      { thread: 'PR99-THREAD', label: 'resolved', body: 'done', ref: FIX },
    ], fileSink(dir), SCOPE)
    expect(out).toEqual({ ok: false, refused: [{ thread: 'PR99-THREAD', reason: expect.stringMatching(/not a thread this job was given on PR #12/) }] })
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('model text is neutralised before it reaches a body', () => {
  it('neutraliseMentions puts a zero-width joiner after every @ that would mention', () => {
    const out = neutraliseMentions('ping @octocat and @org/team; mail a@b.c')
    expect(out).not.toMatch(/@[A-Za-z0-9_-]/)
    expect(out.replace(/\u200D/g, '')).toBe('ping @octocat and @org/team; mail a@b.c')
  })

  it('escapeMarkdown opens no construct: < is an entity, and no run of three backticks or tildes survives', () => {
    for (const bypass of ['```a`b', '-->\n<!-- hide', '<details><summary>x</summary>\nhidden', '~~~\nhidden', '> ```\nquoted', '- ~~~~\nlisted']) {
      const out = escapeMarkdown(bypass)
      expect(out, bypass).not.toContain('<')
      expect(out, bypass).not.toMatch(/`{3}|~{3}/)
      expect(out.replace(/\u200D/g, '').replace(/&lt;/g, '<'), bypass).toBe(bypass)
    }
    expect(escapeMarkdown('use `x` and ``y``')).toBe('use `x` and ``y``')
    expect(escapeMarkdown(escapeMarkdown('```a <b> @c'))).toBe(escapeMarkdown('```a <b> @c'))
  })

  it('codeSpan holds any path, backticks included', () => {
    expect(codeSpan('src/a.ts')).toBe('`src/a.ts`')
    expect(codeSpan('a`b')).toBe('``a`b``')
    expect(codeSpan('`x')).toBe('`` `x ``')
  })

  it.each([
    ['an unbalanced fence with a backtick', '```a`b'],
    ['a closer before an opener', '-->\n<!-- hide'],
    ['a details block', '<details>\n<summary>more</summary>\nhidden'],
    ['a tilde fence', '~~~~\nhidden'],
    ['a fence in a quote', '> ```\nhidden'],
  ])('in a review, %s cannot reach the next finding, which stays its own block', (_what, attack) => {
    const r: ReviewResult = {
      verdict: 'REQUEST_CHANGES', summary: `cc @operator ${attack}`,
      comments: [
        finding({ line: 97, subject: `ask @someone ${attack.split('\n')[0] ?? ''}`, body: attack }),
        finding({ line: 98, path: 'src/we`ird.ts', subject: 'second', body: '@team look' }),
      ],
    }
    const { payload } = buildReviewPayload(r, DIFF, { head: HEAD, openFromExpert: 0, log: () => undefined })
    expect(payload.body).not.toMatch(/@[A-Za-z0-9_-]/)
    // Nothing model-written can open a block: no HTML, and no fence in any container.
    expect(payload.body).not.toContain('<')
    expect(payload.body).not.toMatch(/`{3}|~{3}/)
    // The second finding starts its own block: a blank line, then its header at column 0.
    expect(payload.body).toContain('\n\n**``src/we`ird.ts`` line 98 (RIGHT)**\n\nissue: second\n\n@\u200Dteam look')
    expect(payload.body).toContain(`issue: ask @\u200Dsomeone ${escapeMarkdown(attack).split('\n')[0] ?? ''}`)
  })

  it('a follow-up reply neutralises mentions', async () => {
    const dir = tmp()
    await postFollowup('security', [{ thread: 'T1', action: 'reply', label: 'note', body: 'thanks @someone' }], fileSink(dir), SCOPE)
    expect((JSON.parse(records(dir)[0]?.body ?? '{}') as { variables: { body: string } }).variables.body).toBe('note: thanks @\u200Dsomeone')
  })
})

describe('check bounds, URLs and the roster in the dry run', () => {
  it('clips a check title and summary, logging and counting each clip', async () => {
    const dir = tmp()
    const lines: string[] = []
    const out = await setExpertCheck({ sha: HEAD, expert: 'crypto', state: 'failed', title: 't'.repeat(1000), summary: 's'.repeat(TEXT_MAX + 1), prUrl: PR_URL }, fileSink(dir), (l) => lines.push(l))
    const run = JSON.parse(records(dir)[0]?.body ?? '{}') as { conclusion: string; output: { title: string; summary: string } }
    expect(run.output.title.length).toBe(CHECK_TITLE_MAX)
    expect(run.output.summary.length).toBe(TEXT_MAX)
    expect(run.conclusion).toBe('neutral')
    expect(out).toEqual({ truncated: 2 })
    expect(lines).toHaveLength(2)
    expect(await postGate(HEAD, { pass: true, title: 'g'.repeat(300), summary: 's' }, fileSink(tmp()), { name: 'fleet/review/recorded' }, (l) => lines.push(l))).toEqual({ truncated: 1 })
    expect(checkOutput('x', 'short', 'short', () => undefined)).toEqual({ output: { title: 'short', summary: 'short' }, truncated: 0 })
  })

  it('the sink refuses an unbounded check output rather than clipping it silently', async () => {
    const sink = fileSink(tmp())
    await expect(sink.check({ kind: 'gate' }, { name: 'fleet/review/recorded', head_sha: HEAD, status: 'queued', output: { title: 't'.repeat(CHECK_TITLE_MAX + 1), summary: 's' } }))
      .rejects.toThrow(/over GitHub's limits/)
  })

  it('logs and counts a clipped path', () => {
    const lines: string[] = []
    const plan = buildReviewPayload(result([finding({ path: `src/${'p'.repeat(2000)}.ts`, line: 1 })]), DIFF, { head: HEAD, openFromExpert: 0, log: (l) => lines.push(l) })
    expect(plan.truncated).toBe(1)
    expect(lines.some((l) => /path was clipped/.test(l))).toBe(true)
  })

  it('validates the gate\'s details URL like an expert check\'s', async () => {
    const v: GateVerdict = { pass: true, title: 't', summary: 's' }
    await expect(postGate(HEAD, v, fileSink(tmp()), { name: 'fleet/review/recorded', detailsUrl: 'https://evil.example/pull/1' })).rejects.toThrow(/PR URL/)
    const dir = tmp()
    await postGate(HEAD, v, fileSink(dir), { name: 'fleet/review/recorded', detailsUrl: PR_URL })
    expect(JSON.parse(records(dir)[0]?.body ?? '{}')).toMatchObject({ details_url: PR_URL })
  })

  it('the file sink refuses an expert not on the roster, as the real sink does, writing nothing', async () => {
    const dir = tmp()
    const sink = fileSink(dir)
    await expect(postReview({ pr: 12, expert: 'nobody', head: HEAD, result: result([]), diffLines: DIFF, openFromExpert: 0 }, sink, () => undefined)).rejects.toThrow(/not on the roster/)
    await expect(sink.reply('T1', { kind: 'expert', name: 'nobody' }, 'note: x', SCOPE)).rejects.toThrow(/not on the roster/)
    expect(await sink.resolve('T1', 'nobody', SCOPE)).toMatchObject({ ok: false })
    await expect(sink.check({ kind: 'expert', name: 'nobody' }, { name: 'review/nobody', head_sha: HEAD, status: 'queued', output: { title: 't', summary: 's' } })).rejects.toThrow(/not on the roster/)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('the pre-send credential scan (every write)', () => {
  const TOKEN = ['sk-ant-oat01-FIXTURE', 'fixtureFIXTUREfixture0123456789'].join('')

  it('FIXTURE: refuses a review whose finding carries a token, and posts nothing', async () => {
    const dir = tmp()
    await expect(postReview({ pr: 12, expert: 'security', head: HEAD, result: result([finding({ body: `the token is ${TOKEN}` })]), diffLines: DIFF, openFromExpert: 0 },
      fileSink(dir), () => undefined)).rejects.toThrow(/refusing to post the review as security: it contains an Anthropic key/)
    expect(readdirSync(dir)).toEqual([])
  })

  it('FIXTURE: refuses a reply, a check summary and a continuation comment carrying a live login value', async () => {
    const live = 'opaque-live-login-value-0123456789'
    const dir = tmp()
    const sink = fileSinkOf(dir, ROSTER, () => [live])
    await expect(sink.reply('T1', { kind: 'expert', name: 'security' }, `note: ${live}`, SCOPE)).rejects.toThrow(/login token the volley holds/)
    await expect(setExpertCheck({ sha: HEAD, expert: 'crypto', state: 'changes', title: 't', summary: live, prUrl: PR_URL }, sink))
      .rejects.toThrow(/refusing to post the check/)
    const many = MANY.map((f, i) => (i === MANY.length - 1 ? { ...f, body: `${f.body.slice(0, 100)} ${live}` } : f))
    const logged: string[] = []
    const out = await postReview({ pr: 12, expert: 'security', head: HEAD, result: result(many), diffLines: DIFF, openFromExpert: 0 }, sink, (l) => logged.push(l))
    // The review posts; the continuation holding the value is refused, reported unposted and logged.
    expect(out.unposted).toHaveLength(1)
    expect(logged.join('\n')).toMatch(/refusing to post the comment as security: it contains a login token/)
    expect(readdirSync(dir).filter((f) => f.endsWith('-reply.json') || f.endsWith('-check.json'))).toEqual([])
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), 'utf8')).not.toContain(live)
  })

  it('a clean review still posts', async () => {
    const dir = tmp()
    await postReview({ pr: 12, expert: 'security', head: HEAD, result: result([finding()]), diffLines: DIFF, openFromExpert: 0 }, fileSinkOf(dir, ROSTER, () => [TOKEN]), () => undefined)
    expect(readdirSync(dir)).toHaveLength(1)
  })
})
