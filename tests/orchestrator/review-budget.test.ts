import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  FABLE_REVIEW_WEEKLY_LIMIT, isoWeekKey, reserveFableReviewInvocation,
} from '../../orchestrator/src/review-budget.js'
import { buildReviewPrompt, invokeVerifierEngine } from '../../orchestrator/src/review.js'
import { decideReviewGate } from '../../orchestrator/src/ci.js'
import type { VerifyReport } from '../../orchestrator/src/verify.js'

// A passthrough over the real module whose only job is to give the publication
// tests a seam at the two steps a concurrent reader or a crash can interleave
// with: the hard-link that publishes a slot, and the removal of the claimant's
// own temporary file. Every other call, and every other test, is the real fs.
const hooks = vi.hoisted(() => ({
  beforeLink: undefined as undefined | ((source: string, target: string) => Promise<void>),
  unlinkError: undefined as undefined | Error,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    link: async (source: string, target: string) => {
      await hooks.beforeLink?.(source, target)
      return actual.link(source, target)
    },
    unlink: async (path: string) => {
      if (hooks.unlinkError !== undefined) throw hooks.unlinkError
      return actual.unlink(path)
    },
  }
})

const NOW = new Date('2026-12-14T12:00:00Z')
const MODEL = 'claude-FaBlE-test'
const input = (kind: 'review' | 'chunk' | 'salvage' | 'verdict-reask' | 'smoke' = 'review') => ({
  model: MODEL, kind, pr: '42', run: 'run-7', pid: 123,
})
const options = (fleetDir: string, now = NOW) => ({ fleetDir, now: () => now, sharedStore: true })
const slots = (fleetDir: string, week = '2026-W51'): string[] => {
  const dir = join(fleetDir, 'fable-review-budget', week)
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

describe('the shared Fable ISO-week reservation ledger', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'llamenos-fable-budget-')) })
  afterEach(() => {
    hooks.beforeLink = undefined
    hooks.unlinkError = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  it('admits exactly four and refuses the fifth without growing the ledger', async () => {
    const results = []
    for (let i = 0; i < 4; i++) results.push(await reserveFableReviewInvocation(input(), options(dir)))
    expect(results.map((r) => r.status)).toEqual(['reserved', 'reserved', 'reserved', 'reserved'])
    expect(slots(dir)).toEqual(['slot-1.json', 'slot-2.json', 'slot-3.json', 'slot-4.json'])
    const record = JSON.parse(readFileSync(join(dir, 'fable-review-budget', '2026-W51', 'slot-1.json'), 'utf8'))
    expect(record).toMatchObject({ timestamp: NOW.toISOString(), kind: 'review', pr: '42', run: 'run-7', pid: 123 })
    const fifth = await reserveFableReviewInvocation(input('smoke'), options(dir))
    expect(fifth).toMatchObject({ status: 'refused', week: '2026-W51' })
    expect(fifth.status === 'refused' && fifth.reason).toContain('4/4')
    expect(slots(dir)).toHaveLength(4)
  })

  it('allows only four winners under parallel contention, and every loser is refused for the cap, never for an unreadable claim', async () => {
    for (let round = 0; round < 10; round++) {
      const roundDir = join(dir, `round-${round}`)
      const results = await Promise.all(Array.from({ length: 12 }, () =>
        reserveFableReviewInvocation(input('chunk'), options(roundDir))))
      expect(results.filter((r) => r.status === 'reserved')).toHaveLength(FABLE_REVIEW_WEEKLY_LIMIT)
      const refusals = results.flatMap((r) => (r.status === 'refused' ? [r.reason] : []))
      expect(refusals).toHaveLength(8)
      for (const reason of refusals) expect(reason).toContain('4/4')
      expect(slots(roundDir)).toEqual(['slot-1.json', 'slot-2.json', 'slot-3.json', 'slot-4.json'])
    }
  })

  it('publishes a slot only complete: a reader that lists the week mid-claim sees no partial JSON and no corruption', async () => {
    let observed = 0
    hooks.beforeLink = async (temp, target) => {
      hooks.beforeLink = undefined
      observed++
      // The claimant has written its whole record but not yet published it.
      expect(existsSync(target)).toBe(false)
      expect(JSON.parse(readFileSync(temp, 'utf8'))).toMatchObject({ version: 1, week: '2026-W51', slot: 1, kind: 'chunk' })
      expect(statSync(temp).mode & 0o777).toBe(0o600)
      // A second reservation reads the week right now: it must neither refuse
      // nor take a fifth slot, and it wins the slot the first one has not published.
      const concurrent = await reserveFableReviewInvocation(input('review'), options(dir))
      expect(concurrent).toMatchObject({ status: 'reserved', slot: 1 })
    }
    const first = await reserveFableReviewInvocation(input('chunk'), options(dir))
    expect(observed).toBe(1)
    expect(first).toMatchObject({ status: 'reserved', slot: 2 })
    expect(slots(dir)).toEqual(['slot-1.json', 'slot-2.json'])
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    expect(JSON.parse(readFileSync(join(weekDir, 'slot-1.json'), 'utf8')).kind).toBe('review')
    expect(JSON.parse(readFileSync(join(weekDir, 'slot-2.json'), 'utf8')).kind).toBe('chunk')
  })

  it('a failed publication spends nothing and leaves no temporary file behind', async () => {
    hooks.beforeLink = async () => { throw Object.assign(new Error('EIO: disk gone'), { code: 'EIO' }) }
    const failed = await reserveFableReviewInvocation(input(), options(dir))
    expect(failed.status).toBe('refused')
    expect(failed.status === 'refused' && failed.reason).toContain('disk gone')
    expect(failed.status === 'refused' && failed.reason).toContain('no slot was spent')
    expect(slots(dir)).toEqual([])
    hooks.beforeLink = undefined
    expect(await reserveFableReviewInvocation(input(), options(dir))).toMatchObject({ status: 'reserved', slot: 1 })
    expect(slots(dir)).toEqual(['slot-1.json'])
  })

  it('a published slot stays spent when its own temporary file cannot be removed', async () => {
    hooks.unlinkError = Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    const result = await reserveFableReviewInvocation(input(), options(dir))
    expect(result).toMatchObject({ status: 'reserved', slot: 1 })
    hooks.unlinkError = undefined
    const next = await reserveFableReviewInvocation(input(), options(dir))
    expect(next).toMatchObject({ status: 'reserved', slot: 2 })
    expect(JSON.parse(readFileSync(join(dir, 'fable-review-budget', '2026-W51', 'slot-1.json'), 'utf8'))).toMatchObject({ slot: 1 })
  })

  it('removes only its own temporary file and leaves a foreign claimant untouched', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    const foreign = join(weekDir, '.slot-1.999.0a1b2c3d-0000-4000-8000-000000000000.tmp')
    writeFileSync(foreign, '{partial')
    const result = await reserveFableReviewInvocation(input(), options(dir))
    expect(result).toMatchObject({ status: 'reserved', slot: 1 })
    expect(readFileSync(foreign, 'utf8')).toBe('{partial')
    expect(slots(dir)).toEqual(['.slot-1.999.0a1b2c3d-0000-4000-8000-000000000000.tmp', 'slot-1.json'])
  })

  it.each([
    ['2024-12-30T23:00:00Z', '2025-W01'],
    ['2025-01-05T23:00:00Z', '2025-W01'],
    ['2025-01-06T00:00:00Z', '2025-W02'],
    ['2026-12-31T23:00:00Z', '2026-W53'],
    ['2027-01-03T23:00:00Z', '2026-W53'],
    ['2027-01-04T00:00:00Z', '2027-W01'],
  ])('uses the ISO week and year for %s', (date, week) => {
    expect(isoWeekKey(new Date(date))).toBe(week)
  })

  it('starts a fresh four-slot week at Monday rollover, including across years', async () => {
    for (let i = 0; i < 4; i++) await reserveFableReviewInvocation(input(), options(dir, new Date('2027-01-03T23:00:00Z')))
    const next = await reserveFableReviewInvocation(input(), options(dir, new Date('2027-01-04T00:00:00Z')))
    expect(next).toMatchObject({ status: 'reserved', week: '2027-W01', slot: 1 })
    expect(slots(dir, '2026-W53')).toHaveLength(4)
    expect(slots(dir, '2027-W01')).toHaveLength(1)
  })

  it('fails closed without the explicitly designated shared store', async () => {
    const result = await reserveFableReviewInvocation(input(), { fleetDir: dir, now: () => NOW, sharedStore: false })
    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.reason).toContain('independent per-host ledgers')
    expect(existsSync(join(dir, 'fable-review-budget'))).toBe(false)
  })

  it('fails closed when the store cannot be written', async () => {
    writeFileSync(join(dir, 'fable-review-budget'), 'not a directory')
    const result = await reserveFableReviewInvocation(input(), options(dir))
    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.reason).toContain('cannot be created or written')
    expect(readdirSync(dir)).toEqual(['fable-review-budget'])
  })

  it('fails closed on an unreadable claim and never refunds or rewrites it', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    writeFileSync(join(weekDir, 'slot-1.json'), '{broken')
    const result = await reserveFableReviewInvocation(input(), options(dir))
    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.reason).toContain('never refunded')
    expect(readFileSync(join(weekDir, 'slot-1.json'), 'utf8')).toBe('{broken')
    expect(slots(dir)).toEqual(['slot-1.json'])
  })

  it('a pre-existing empty or truncated slot is spent and fails closed, never rewritten, with no temporary file left', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    writeFileSync(join(weekDir, 'slot-2.json'), '')
    const result = await reserveFableReviewInvocation(input(), options(dir))
    expect(result.status === 'refused' && result.reason).toContain('never refunded')
    expect(readFileSync(join(weekDir, 'slot-2.json'), 'utf8')).toBe('')
    expect(slots(dir)).toEqual(['slot-2.json'])
  })

  it('still refuses an unexpected entry rather than infer free slots', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    writeFileSync(join(weekDir, 'notes.txt'), 'hi')
    const result = await reserveFableReviewInvocation(input(), options(dir))
    expect(result.status === 'refused' && result.reason).toContain('unexpected entry notes.txt')
    expect(slots(dir)).toEqual(['notes.txt'])
  })

  it('passes every non-Fable model through without creating state, even without shared-store confirmation', async () => {
    for (const model of ['sonnet', 'opus', 'fa-ble-not-a-match']) {
      expect(await reserveFableReviewInvocation({ ...input(), model }, { fleetDir: dir, sharedStore: false }))
        .toEqual({ status: 'not-fable' })
    }
    expect(readdirSync(dir)).toEqual([])
  })
})

// A real Claude stand-in: full reviews read every diff part; a read-grant-less
// call is the salvage/re-ask. Calls and outcomes cross the actual spawn path.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const dir = path.dirname(process.argv[1])
fs.appendFileSync(path.join(dir, 'calls'), process.argv.slice(2).includes('--add-dir') ? 'review\n' : 'salvage\n')
const text = fs.readFileSync(0, 'utf8')
const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8').trim()
if (!process.argv.slice(2).includes('--add-dir')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'VERDICT: PASS' }))
  process.exit(0)
}
let id = 0
for (const m of text.matchAll(/\`(\/[^\`]*\/part-\d+\.diff)\`/g)) {
  const lines = fs.readFileSync(m[1], 'utf8').split('\n'); if (lines.at(-1) === '') lines.pop()
  const tid = 'tool_' + id++
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: m[1] } }] } }))
  console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tid, content: lines.map((l, i) => (i + 1) + '\t' + l).join('\n') }] } }))
}
if (mode === 'exhausted') {
  console.error('Error: Reached max turns (20)')
  console.log(JSON.stringify({ type: 'result', subtype: 'error_max_turns', result: '' }))
  process.exit(1)
}
if (mode === 'failed') {
  console.error('provider failed')
  process.exit(1)
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: mode === 'no-verdict' ? 'A complete review without a token' : 'Reviewed\nVERDICT: PASS' }))
`

function diffOfParts(n: number): string {
  const out: string[] = []
  for (let f = 0; f < n; f++) {
    out.push(`diff --git a/apps/worker/f${f}.ts b/apps/worker/f${f}.ts`, 'index 1111111..2222222 100644',
      `--- a/apps/worker/f${f}.ts`, `+++ b/apps/worker/f${f}.ts`, '@@ -0,0 +1,580 @@')
    for (let l = 0; l < 580; l++) out.push(`+export const v${f}_${l} = ${l}`)
  }
  return out.join('\n') + '\n'
}

const report: VerifyReport = {
  passed: true, reasons: [], changedFiles: ['apps/worker/f0.ts'], addedLines: 40_000,
  impact: 'high', impactReasons: ['orchestrator/'],
}

function ledgerRecords(fleetDir: string): Array<{ kind: string; pr?: string; pid?: number }> {
  const root = join(fleetDir, 'fable-review-budget')
  if (!existsSync(root)) return []
  return readdirSync(root).flatMap((week) => readdirSync(join(root, week)).sort()
    .map((name) => JSON.parse(readFileSync(join(root, week, name), 'utf8'))))
}

describe('every real Fable invocation consumes the shared budget', () => {
  let scratch: string
  let bin: string
  let fleetDir: string
  let exportDir: string
  let saved: Record<string, string | undefined>
  const setEnv = (key: string, value: string) => { process.env[key] = value }

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'llamenos-fable-invocations-'))
    bin = join(scratch, 'bin')
    fleetDir = join(scratch, 'home', '.llamenos-fleet')
    exportDir = join(scratch, 'export')
    mkdirSync(bin)
    mkdirSync(exportDir)
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
    chmodSync(join(bin, 'claude'), 0o755)
    writeFileSync(join(bin, 'mode'), 'pass')
    saved = {
      PATH: process.env['PATH'], FLEET_HOME: process.env['FLEET_HOME'],
      FLEET_REVIEW_BUDGET_SHARED: process.env['FLEET_REVIEW_BUDGET_SHARED'],
      FLEET_REVIEW_PRIMARY: process.env['FLEET_REVIEW_PRIMARY'], FLEET_REVIEW_FALLBACK: process.env['FLEET_REVIEW_FALLBACK'],
    }
    setEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`)
    setEnv('FLEET_HOME', join(scratch, 'home'))
    setEnv('FLEET_REVIEW_BUDGET_SHARED', '1')
    setEnv('FLEET_REVIEW_PRIMARY', 'claude')
    setEnv('FLEET_REVIEW_FALLBACK', 'off')
  })

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    rmSync(scratch, { recursive: true, force: true })
  })

  const review = (parts = 3) => invokeVerifierEngine({
    authorEngine: 'claude', exportDir, diff: diffOfParts(parts), maxTurns: 20, timeoutMs: 120_000,
    pr: '42', modelPin: MODEL,
    brief: (plan) => buildReviewPrompt('42', plan, report, exportDir),
  })
  const callCount = () => existsSync(join(bin, 'calls'))
    ? readFileSync(join(bin, 'calls'), 'utf8').split('\n').filter(Boolean).length : 0

  it('counts concurrent chunks and profiles as separate spawns and denies a parallel fifth', async () => {
    const [chunks, profile, extra] = await Promise.all([review(70), review(3), review(3)])
    expect(chunks.sessions).toHaveLength(3)
    const denied = [chunks, profile, extra].filter((run) => run.failureKind === 'review-quota-exhausted')
    expect(denied).toHaveLength(1)
    for (const run of [chunks, profile, extra].filter((run) => run.failureKind !== 'review-quota-exhausted')) {
      expect(run.reached, run.diagnostics).toBe(true)
    }
    expect(callCount()).toBe(4)
    const actual = ledgerRecords(fleetDir)
    expect(actual).toHaveLength(4)
    expect(actual.filter((r) => r.kind === 'chunk').length).toBeGreaterThan(0)
    expect(actual.filter((r) => r.kind === 'review').length).toBeGreaterThan(0)
    expect(actual.every((r) => r.pr === '42' && typeof r.pid === 'number')).toBe(true)
  })

  it('counts a missing-verdict re-ask and turns a cap refusal into quota, not another unreadable retry', async () => {
    for (let i = 0; i < 3; i++) await reserveFableReviewInvocation(input('review'), { fleetDir, sharedStore: true })
    writeFileSync(join(bin, 'mode'), 'no-verdict')
    const run = await review()
    expect(run.failureKind, run.diagnostics).toBe('review-quota-exhausted')
    expect(run.diagnostics).toContain('4/4')
    expect(callCount()).toBe(1)
    expect(ledgerRecords(fleetDir)).toHaveLength(4)
  })

  it('counts salvage after turn exhaustion and refuses it without refund when the cap is full', async () => {
    for (let i = 0; i < 3; i++) await reserveFableReviewInvocation(input('review'), { fleetDir, sharedStore: true })
    writeFileSync(join(bin, 'mode'), 'exhausted')
    const run = await review()
    expect(run.failureKind).toBe('review-quota-exhausted')
    expect(callCount()).toBe(1)
    expect(ledgerRecords(fleetDir)).toHaveLength(4)
  })

  it('never refunds failed processes; the fifth invocation does not spawn', async () => {
    writeFileSync(join(bin, 'mode'), 'failed')
    const runs = await Promise.all([review(), review(), review(), review()])
    expect(runs.every((run) => run.failureKind === 'engine-unavailable'), runs.map((run) => run.diagnostics).join('\n')).toBe(true)
    const fifth = await review()
    expect(fifth.failureKind).toBe('review-quota-exhausted')
    expect(callCount()).toBe(4)
    expect(ledgerRecords(fleetDir)).toHaveLength(4)
  })

  it('a cache hit returns before the smoke path or reviewer and creates no ledger', async () => {
    const outcome = await decideReviewGate({
      ctx: { branch: 'fleet/infra/42', repoDir: '/base', headDir: '/head', baseSha: 'a', headSha: 'b', pr: '42' },
      prDiff: async () => 'diff', changedFiles: async () => ['orchestrator/src/review.ts'],
      headTree: async () => 'a'.repeat(40), prClaim: async () => ({ title: 'title', body: 'body' }),
      cacheFor: () => ({ lookup: async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS (cached)' }), record: async () => {} }),
      requested: true, republishOnly: false,
      reviewSet: async () => ({ ok: true, profiles: [], fromLabels: [], askedFor: [], reasons: [] }), log: () => {},
    })
    expect(outcome.kind).toBe('cache-hit')
    expect(existsSync(join(fleetDir, 'fable-review-budget'))).toBe(false)
    expect(callCount()).toBe(0)
  })
})
