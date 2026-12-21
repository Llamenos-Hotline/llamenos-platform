import { afterEach, beforeEach, describe, expect, it, vi, afterAll } from 'vitest'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import {
  FABLE_REVIEW_WEEKLY_LIMIT, isoWeekKey, reserveFableReviewPass,
} from '../../orchestrator/src/review-budget.js'
import { buildReviewPrompt, invokeVerifierEngine } from '../../orchestrator/src/review.js'
import type { VerifyReport } from '../../orchestrator/src/verify.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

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
// ONE slot = ONE review PASS for a PR (#3866): distinct PRs to fill the week.
const input = (pr = '42') => ({ model: MODEL, pr })
const options = (fleetDir: string, now = NOW) => ({ fleetDir, now: () => now, sharedStore: true })
const slots = (fleetDir: string, week = '2026-W51'): string[] => {
  const dir = join(fleetDir, 'fable-review-budget', week)
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

describe('the shared Fable ISO-week pass ledger', () => {
  let dir: string
  beforeEach(() => { dir = tmpDir('llamenos-fable-budget-') })
  afterEach(() => {
    hooks.beforeLink = undefined
    hooks.unlinkError = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  it('admits exactly four passes and refuses the fifth without growing the ledger', async () => {
    const results = []
    for (let i = 0; i < 4; i++) results.push(await reserveFableReviewPass(input(`pr-${i}`), options(dir)))
    expect(results.map((r) => r.status)).toEqual(['reserved', 'reserved', 'reserved', 'reserved'])
    expect(slots(dir)).toEqual(['slot-1.json', 'slot-2.json', 'slot-3.json', 'slot-4.json'])
    const record = JSON.parse(readFileSync(join(dir, 'fable-review-budget', '2026-W51', 'slot-1.json'), 'utf8'))
    expect(record).toMatchObject({ timestamp: NOW.toISOString(), pr: 'pr-0', model: MODEL })
    expect(record.pid).toBeTypeOf('number')
    const fifth = await reserveFableReviewPass(input('pr-4'), options(dir))
    expect(fifth).toMatchObject({ status: 'refused', week: '2026-W51' })
    expect(fifth.status === 'refused' && fifth.reason).toContain('4/4')
    expect(slots(dir)).toHaveLength(4)
  })

  it('one pass per PR per week: a second reservation for the same PR is refused, and a re-request finishes on Opus', async () => {
    expect(await reserveFableReviewPass(input('42'), options(dir))).toMatchObject({ status: 'reserved', slot: 1 })
    const again = await reserveFableReviewPass(input('42'), options(dir))
    expect(again.status).toBe('refused')
    expect(again.status === 'refused' && again.reason).toContain('PR #42 already used its Fable pass')
    expect(slots(dir)).toEqual(['slot-1.json'])
    // A different PR still gets its own pass.
    expect(await reserveFableReviewPass(input('43'), options(dir))).toMatchObject({ status: 'reserved', slot: 2 })
  })

  it('the same PR may reserve again in a new week', async () => {
    expect(await reserveFableReviewPass(input('42'), options(dir, new Date('2027-01-03T23:00:00Z'))))
      .toMatchObject({ status: 'reserved', week: '2026-W53' })
    expect(await reserveFableReviewPass(input('42'), options(dir, new Date('2027-01-04T00:00:00Z'))))
      .toMatchObject({ status: 'reserved', week: '2027-W01', slot: 1 })
  })

  it('refuses an anonymous reservation — a pass is reserved for a PR', async () => {
    const r = await reserveFableReviewPass({ model: MODEL, pr: '' }, options(dir))
    expect(r.status).toBe('refused')
    expect(slots(dir)).toEqual([])
  })

  it('allows only four winners under parallel contention, and every loser is refused for the cap or its own spent pass, never for an unreadable claim', async () => {
    for (let round = 0; round < 10; round++) {
      const roundDir = join(dir, `round-${round}`)
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
        reserveFableReviewPass(input(`pr-${i}`), options(roundDir))))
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
      expect(JSON.parse(readFileSync(temp, 'utf8'))).toMatchObject({ version: 2, week: '2026-W51', slot: 1, pr: '42' })
      expect(statSync(temp).mode & 0o777).toBe(0o600)
      // A second reservation reads the week right now: it must neither refuse
      // nor take a fifth slot, and it wins the slot the first one has not published.
      const concurrent = await reserveFableReviewPass(input('43'), options(dir))
      expect(concurrent).toMatchObject({ status: 'reserved', slot: 1 })
    }
    const first = await reserveFableReviewPass(input('42'), options(dir))
    expect(observed).toBe(1)
    expect(first).toMatchObject({ status: 'reserved', slot: 2 })
    expect(slots(dir)).toEqual(['slot-1.json', 'slot-2.json'])
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    expect(JSON.parse(readFileSync(join(weekDir, 'slot-1.json'), 'utf8')).pr).toBe('43')
    expect(JSON.parse(readFileSync(join(weekDir, 'slot-2.json'), 'utf8')).pr).toBe('42')
  })

  it('a failed publication spends nothing and leaves no temporary file behind', async () => {
    hooks.beforeLink = async () => { throw Object.assign(new Error('EIO: disk gone'), { code: 'EIO' }) }
    const failed = await reserveFableReviewPass(input(), options(dir))
    expect(failed.status).toBe('refused')
    expect(failed.status === 'refused' && failed.reason).toContain('disk gone')
    expect(failed.status === 'refused' && failed.reason).toContain('no slot was spent')
    expect(slots(dir)).toEqual([])
    hooks.beforeLink = undefined
    expect(await reserveFableReviewPass(input(), options(dir))).toMatchObject({ status: 'reserved', slot: 1 })
    expect(slots(dir)).toEqual(['slot-1.json'])
  })

  it('a published slot stays spent when its own temporary file cannot be removed', async () => {
    hooks.unlinkError = Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    const result = await reserveFableReviewPass(input(), options(dir))
    expect(result).toMatchObject({ status: 'reserved', slot: 1 })
    hooks.unlinkError = undefined
    const next = await reserveFableReviewPass(input('43'), options(dir))
    expect(next).toMatchObject({ status: 'reserved', slot: 2 })
    expect(JSON.parse(readFileSync(join(dir, 'fable-review-budget', '2026-W51', 'slot-1.json'), 'utf8'))).toMatchObject({ slot: 1 })
  })

  it('removes only its own temporary file and leaves a foreign claimant untouched', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    const foreign = join(weekDir, '.slot-1.999.0a1b2c3d-0000-4000-8000-000000000000.tmp')
    writeFileSync(foreign, '{partial')
    const result = await reserveFableReviewPass(input(), options(dir))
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
    for (let i = 0; i < 4; i++) await reserveFableReviewPass(input(`pr-${i}`), options(dir, new Date('2027-01-03T23:00:00Z')))
    const next = await reserveFableReviewPass(input('pr-4'), options(dir, new Date('2027-01-04T00:00:00Z')))
    expect(next).toMatchObject({ status: 'reserved', week: '2027-W01', slot: 1 })
    expect(slots(dir, '2026-W53')).toHaveLength(4)
    expect(slots(dir, '2027-W01')).toHaveLength(1)
  })

  it('fails closed without the explicitly designated shared store', async () => {
    const result = await reserveFableReviewPass(input(), { fleetDir: dir, now: () => NOW, sharedStore: false })
    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.reason).toContain('independent per-host ledgers')
    expect(existsSync(join(dir, 'fable-review-budget'))).toBe(false)
  })

  it('fails closed when the store cannot be written', async () => {
    writeFileSync(join(dir, 'fable-review-budget'), 'not a directory')
    const result = await reserveFableReviewPass(input(), options(dir))
    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.reason).toContain('cannot be created or written')
    expect(readdirSync(dir)).toEqual(['fable-review-budget'])
  })

  it('fails closed on an unreadable claim and never refunds or rewrites it', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    writeFileSync(join(weekDir, 'slot-1.json'), '{broken')
    const result = await reserveFableReviewPass(input(), options(dir))
    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.reason).toContain('never refunded')
    expect(readFileSync(join(weekDir, 'slot-1.json'), 'utf8')).toBe('{broken')
    expect(slots(dir)).toEqual(['slot-1.json'])
  })

  it('a pre-existing empty or truncated slot is spent and fails closed, never rewritten, with no temporary file left', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    writeFileSync(join(weekDir, 'slot-2.json'), '')
    const result = await reserveFableReviewPass(input(), options(dir))
    expect(result.status === 'refused' && result.reason).toContain('never refunded')
    expect(readFileSync(join(weekDir, 'slot-2.json'), 'utf8')).toBe('')
    expect(slots(dir)).toEqual(['slot-2.json'])
  })

  it('a stale version-1 record is refused as invalid and never refunded — the Opus verdict stands (F8)', async () => {
    // Version 1 predated the required `pr` field. The version bump makes the
    // refusal explicit: a v1 record is invalid, not a slot with no PR, and it
    // is never rewritten or refunded — the reservation fails safe to Opus.
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    const v1 = { version: 1, week: '2026-W51', slot: 1, timestamp: NOW.toISOString(), model: MODEL, pid: process.pid }
    writeFileSync(join(weekDir, 'slot-1.json'), JSON.stringify(v1))
    const result = await reserveFableReviewPass(input(), options(dir))
    expect(result.status).toBe('refused')
    expect(result.status === 'refused' && result.reason).toContain('invalid and is never refunded')
    expect(result.status === 'refused' && result.reason).toContain('The Opus verdict stands')
    expect(readFileSync(join(weekDir, 'slot-1.json'), 'utf8')).toBe(JSON.stringify(v1))
    expect(slots(dir)).toEqual(['slot-1.json'])
  })

  it('still refuses an unexpected entry rather than infer free slots', async () => {
    const weekDir = join(dir, 'fable-review-budget', '2026-W51')
    mkdirSync(weekDir, { recursive: true })
    writeFileSync(join(weekDir, 'notes.txt'), 'hi')
    const result = await reserveFableReviewPass(input(), options(dir))
    expect(result.status === 'refused' && result.reason).toContain('unexpected entry notes.txt')
    expect(slots(dir)).toEqual(['notes.txt'])
  })

  it('passes every non-Fable model through without creating state, even without shared-store confirmation', async () => {
    for (const model of ['sonnet', 'opus', 'fa-ble-not-a-match']) {
      expect(await reserveFableReviewPass({ ...input(), model }, { fleetDir: dir, sharedStore: false }))
        .toEqual({ status: 'not-fable' })
    }
    expect(readdirSync(dir)).toEqual([])
  })
})

// A real Claude stand-in: full reviews read every diff part; a read-grant-less
// call is the salvage/re-ask. Calls, models and outcomes cross the actual spawn
// path. The engine no longer reserves anything — the budget GUARD is what a
// Fable id meets here: without a reserved slot it runs on Opus.
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const dir = path.dirname(process.argv[1])
const argv = process.argv.slice(2)
const model = argv[argv.indexOf('--model') + 1]
fs.appendFileSync(path.join(dir, 'calls'), (argv.includes('--add-dir') ? 'review' : 'salvage') + ' ' + model + '\n')
const text = fs.readFileSync(0, 'utf8')
const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8').trim()
if (!argv.includes('--add-dir')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'VERDICT: PASS' }))
  process.exit(0)
}
let id = 0
for (const m of text.matchAll(/\`(\/[^\`]*\/part-\d+\.diff)\`/g)) {
  const lines = fs.readFileSync(m[1], 'utf8').split('\n'); if (lines.at(-1) === '') lines.pop()
  const tid = 'tool_' + id++
  console.log(JSON.stringify({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: m[1] } }] } }))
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

function ledgerRecords(fleetDir: string): Array<{ pr?: string; pid?: number }> {
  const root = join(fleetDir, 'fable-review-budget')
  if (!existsSync(root)) return []
  return readdirSync(root).flatMap((week) => readdirSync(join(root, week)).sort()
    .map((name) => JSON.parse(readFileSync(join(root, week, name), 'utf8'))))
}

describe('the budget guard: a Fable id runs only with a reserved pass slot', () => {
  let scratch: string
  let bin: string
  let fleetDir: string
  let exportDir: string
  let saved: Record<string, string | undefined>
  const setEnv = (key: string, value: string) => { process.env[key] = value }

  beforeEach(() => {
    scratch = tmpDir('llamenos-fable-invocations-')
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
      FLEET_REVIEW_MODEL: process.env['FLEET_REVIEW_MODEL'],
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

  const review = (parts = 3, fableSlot?: { week: string; slot: number }) => invokeVerifierEngine({
    authorEngine: 'claude', exportDir, diff: diffOfParts(parts), maxTurns: 20, timeoutMs: 120_000,
    pr: '42', modelPin: MODEL, fableSlot,
    brief: (plan) => buildReviewPrompt('42', plan, report, exportDir),
  })
  const calls = () => existsSync(join(bin, 'calls'))
    ? readFileSync(join(bin, 'calls'), 'utf8').split('\n').filter(Boolean) : []

  it('a Fable pin WITHOUT a reserved slot runs on Opus, says so, and spends nothing', async () => {
    const run = await review()
    expect(run.reached, run.diagnostics).toBe(true)
    expect(run.sessions?.every((s) => s.model === 'opus')).toBe(true)
    expect(run.modelPinNotice).toContain('budget guard')
    expect(calls()).toEqual(['review opus'])
    expect(ledgerRecords(fleetDir)).toEqual([])
  })

  it('a Fable pin WITH a reserved slot runs on Fable — and the engine writes no ledger entry itself', async () => {
    const run = await review(3, { week: '2026-W51', slot: 1 })
    expect(run.reached, run.diagnostics).toBe(true)
    expect(run.sessions?.every((s) => s.model === MODEL)).toBe(true)
    expect(run.modelPinNotice).toBeUndefined()
    expect(calls()).toEqual([`review ${MODEL}`])
    // The reservation is the caller's one act (ci.ts); the pass's processes
    // ride it without touching the ledger.
    expect(ledgerRecords(fleetDir)).toEqual([])
  })

  it('every chunk of one reserved pass rides the one reservation on Fable', async () => {
    const run = await review(70, { week: '2026-W51', slot: 1 })
    expect(run.sessions).toHaveLength(3)
    expect(run.reached, run.diagnostics).toBe(true)
    expect(calls()).toEqual([`review ${MODEL}`, `review ${MODEL}`, `review ${MODEL}`])
    expect(ledgerRecords(fleetDir)).toEqual([])
  })

  it('salvage inside a reserved Fable pass stays on Fable without a second reservation', async () => {
    writeFileSync(join(bin, 'mode'), 'exhausted')
    const run = await review(3, { week: '2026-W51', slot: 1 })
    expect(run.failureKind).toBe('budget-exhausted')
    expect(calls()).toEqual([`review ${MODEL}`, `salvage ${MODEL}`])
    expect(ledgerRecords(fleetDir)).toEqual([])
  })

  it('the operator dial naming Fable is guarded too — no definition or dial bypasses the ledger', async () => {
    setEnv('FLEET_REVIEW_MODEL', MODEL)
    const run = await invokeVerifierEngine({
      authorEngine: 'claude', exportDir, diff: diffOfParts(3), maxTurns: 20, timeoutMs: 120_000,
      pr: '42',
      brief: (plan) => buildReviewPrompt('42', plan, report, exportDir),
    })
    expect(run.reached, run.diagnostics).toBe(true)
    expect(run.sessions?.every((s) => s.model === 'opus')).toBe(true)
    expect(run.modelPinNotice).toContain('budget guard')
    expect(calls()).toEqual(['review opus'])
  })

  it('a non-Fable pin is untouched by the guard', async () => {
    const run = await invokeVerifierEngine({
      authorEngine: 'claude', exportDir, diff: diffOfParts(3), maxTurns: 20, timeoutMs: 120_000,
      pr: '42', modelPin: 'opus',
      brief: (plan) => buildReviewPrompt('42', plan, report, exportDir),
    })
    expect(run.reached, run.diagnostics).toBe(true)
    expect(run.modelPinNotice).toBeUndefined()
    expect(calls()).toEqual(['review opus'])
  })
})
