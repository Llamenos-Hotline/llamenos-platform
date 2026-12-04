import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  parseKimiWire, parseClaudeTranscript, advisoryRevisionUsage, isReviewPrompt, reviewPrNumber,
  fixRedispatchTimes, medianUsage, summarisePrFacts, summariseBaseline, harvestBaseline,
  cached, createThrottle, worktreeOfCwd, type HarvestDeps,
} from '../../../orchestrator/src/volley/metrics/baseline.js'
import { addUsage, uncachedEquivalent } from '../../../orchestrator/src/volley/metrics/usage.js'
import { parseLedger } from '../../../orchestrator/src/ledger.js'

const fx = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8')

describe('usage', () => {
  it('prices cache reads at a tenth and writes at 1.25x', () => {
    expect(uncachedEquivalent({ input: 100, cacheRead: 1000, cacheWrite: 100, output: 10 })).toBe(335)
  })
  it('adds bucket-wise', () => {
    expect(addUsage({ input: 1, cacheRead: 2, cacheWrite: 3, output: 4 }, { input: 10, cacheRead: 20, cacheWrite: 30, output: 40 }))
      .toEqual({ input: 11, cacheRead: 22, cacheWrite: 33, output: 44 })
  })
})

describe('parseKimiWire', () => {
  it('sums each turn once and maps the cache buckets', () => {
    const w = parseKimiWire(fx('kimi-wire-review.jsonl'))
    expect(w.usage).toEqual({ input: 110, cacheRead: 4000, cacheWrite: 200, output: 70 })
    expect(w.turns).toBe(2)
  })
  it('resolves an @file prompt to the brief kimi read, without line numbers', () => {
    const w = parseKimiWire(fx('kimi-wire-review.jsonl'))
    expect(w.firstPrompt).toContain('## Pull request\n\n4242\n')
    expect(w.firstPrompt).not.toMatch(/^ *\d+\t/m)
  })
})

describe('review classifier', () => {
  it('marks the review session a review and finds its PR', () => {
    const p = parseKimiWire(fx('kimi-wire-review.jsonl')).firstPrompt
    expect(isReviewPrompt(p)).toBe(true)
    expect(reviewPrNumber(p)).toBe(4242)
  })
  it('does not mark a health check, which quotes the verdict but has no PR header', () => {
    expect(isReviewPrompt(parseKimiWire(fx('kimi-wire-health.jsonl')).firstPrompt)).toBe(false)
  })
  it.each([
    ['## Pull request\n\n7\n\nVERDICT: PASS\nor\nVERDICT: FAIL', 7],
    ['## Pull request\n\nhttps://example.test/o/r/pull/8\n\nVERDICT: PASS\nor\nVERDICT: FAIL', 8],
    ['## Pull request\n\n9 — fix(x): y\n\nVERDICT: PASS\nor\nVERDICT: FAIL', 9],
    ['## Pull request\n\n#10 y\n\nVERDICT: PASS\nor\nVERDICT: FAIL', 10],
  ])('reads the PR header form %#', (prompt, n) => {
    expect(reviewPrNumber(prompt)).toBe(n)
  })
})

describe('parseClaudeTranscript', () => {
  it('counts a message once however many lines repeat it, and maps cache fields', () => {
    const t = parseClaudeTranscript(fx('claude-transcript-worker.jsonl'))
    expect(t.usage).toEqual({ input: 17, cacheRead: 17000, cacheWrite: 310, output: 230 })
    expect(t.turns).toBe(4)
    expect(t.cwd).toBe('/work/example-fleet-lane-1')
  })
  it('charges only what followed the advisory feedback to the pre-PR loop', () => {
    expect(advisoryRevisionUsage(fx('claude-transcript-worker.jsonl')))
      .toEqual({ input: 5, cacheRead: 11000, cacheWrite: 10, output: 90 })
  })
})

describe('derivations', () => {
  it('re-dispatches are the dispatches after the first FAIL', () => {
    expect(fixRedispatchTimes([10, 20, 30], 15)).toEqual([20, 30])
    expect(fixRedispatchTimes([10, 20], undefined)).toEqual([])
    expect(fixRedispatchTimes([10, 15], 15)).toEqual([])
  })
  it('takes a bucket-wise median', () => {
    const u = (n: number) => ({ input: n, cacheRead: n, cacheWrite: n, output: n })
    expect(medianUsage([u(1), u(9), u(3)])).toEqual(u(3))
    expect(medianUsage([u(1), u(3)])).toEqual(u(2))
  })
  it('reads FAIL verdicts, fallbacks and heads from reviews and comments', () => {
    const f = summarisePrFacts(
      [{ body: 'x\n\nVERDICT: FAIL — nope', submitted_at: '2026-11-02T00:00:00Z', commit_id: 'aaa' },
       { body: 'VERDICT: PASS', submitted_at: '2026-11-03T00:00:00Z', commit_id: 'bbb' }],
      [{ body: 'reviewed by claude (kimi unavailable)\nVERDICT: PASS', created_at: '2026-11-04T00:00:00Z' }],
    )
    expect(f).toEqual({ failTimes: [Date.parse('2026-11-02T00:00:00Z')], claudeFallbacks: 1, heads: ['aaa', 'bbb'] })
  })
  it('summarises', () => {
    const z = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    const row = (reviewRuns: number, out: number, fix: number) =>
      ({ pr: 1, reviewRuns, reviewUsage: { ...z, output: out }, fixRedispatches: fix, fixUsage: z, preprUsage: z, actionsRuns: 0, failVerdicts: 0, claudeFallbacks: 0 })
    expect(summariseBaseline([row(1, 10, 1), row(0, 30, 0), row(2, 20, 2)]))
      .toEqual({ totalPrs: 3, medianReviewTokens: 20, totalFixRedispatches: 3, prsWithoutKimiSession: 1 })
  })
})

describe('harvestBaseline', () => {
  it('joins kimi reviews, the ledger, worker transcripts and GitHub facts per PR', async () => {
    const rows = parseLedger(fx('ledger-rows.jsonl'))
    const failAt = (rows[1]?.ts ?? 0) + 1
    const t = fx('claude-transcript-worker.jsonl')
    const progress: [number, number][] = []
    const deps: HarvestDeps = {
      progress: (d, t) => { progress.push([d, t]); return Promise.resolve() },
      ledger: () => rows,
      kimiSessions: async function* () { yield { createdAt: 1790000000000, text: fx('kimi-wire-review.jsonl') } },
      claudeTranscripts: async function* () {
        yield { text: t.replaceAll('/work/example-fleet-lane-1', '/work/llamenos-fleet-lane-1') }
      },
      prFacts: () => Promise.resolve({ failTimes: [failAt], claudeFallbacks: 0, heads: ['h1', 'h2'] }),
      actionsRuns: () => Promise.resolve(3),
    }
    // the fixture ledger sits at 1793e9 ms (2026-10-31..11-01); the kimi session at 1790e9 (2026-09-22)
    const out = await harvestBaseline({ since: '2026-09-01', until: '2026-12-31' }, deps)
    expect(out).toHaveLength(1)
    expect(progress).toEqual([[1, 1]])
    expect(out[0]).toMatchObject({
      pr: 4242, reviewRuns: 1, fixRedispatches: 1, failVerdicts: 1, actionsRuns: 6, claudeFallbacks: 0,
      reviewUsage: { input: 110, cacheRead: 4000, cacheWrite: 200, output: 70 },
      fixUsage: { input: 17, cacheRead: 17000, cacheWrite: 310, output: 230 },
      preprUsage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    })
  })
})

describe('harvestBaseline fix detection', () => {
  it('counts a re-dispatch after a ledger REJECTED row even when no FAIL comment exists', async () => {
    const rows = parseLedger(fx('ledger-rows.jsonl'))
    const deps: HarvestDeps = {
      ledger: () => rows,
      kimiSessions: async function* () { /* none */ },
      claudeTranscripts: async function* () { /* none */ },
      prFacts: () => Promise.resolve({ failTimes: [], claudeFallbacks: 0, heads: [] }),
      actionsRuns: () => Promise.resolve(0),
    }
    const out = await harvestBaseline({ since: '2026-10-20', until: '2026-12-31' }, deps)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ pr: 4242, reviewRuns: 0, fixRedispatches: 1, failVerdicts: 1 })
  })
})

describe('worktreeOfCwd', () => {
  it.each([
    ['/w/projects/llamenos-fleet-runtime-fleet-infra-12', 'llamenos-fleet-infra-12'],
    ['/w/projects/llamenos-fleet-infra-12/apps/x', 'llamenos-fleet-infra-12'],
    ['/w/projects/other', undefined],
  ])('%s', (cwd, key) => { expect(worktreeOfCwd(cwd)).toBe(key) })
})

describe('cached', () => {
  it('treats a truncated entry as a miss, refetches, and leaves a valid entry and no temp file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'baseline-cache-test-'))
    writeFileSync(join(dir, 'pr-1.json'), '{"failTimes":[12')
    let fetches = 0
    const fetch = (): Promise<{ n: number }> => { fetches++; return Promise.resolve({ n: 7 }) }
    expect(await cached(dir, 'pr-1', fetch)).toEqual({ n: 7 })
    expect(await cached(dir, 'pr-1', fetch)).toEqual({ n: 7 })
    expect(fetches).toBe(1)
    expect(readdirSync(dir)).toEqual(['pr-1.json'])
  })
})

describe('createThrottle', () => {
  const setup = (remaining: number[]) => {
    const log: string[] = []
    const sleeps: number[] = []
    let reads = 0
    const t = createThrottle({
      read: () => Promise.resolve({ remaining: remaining[Math.min(reads++, remaining.length - 1)] ?? 0, reset: 1000 }),
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve() },
      log: (m) => { log.push(m); return Promise.resolve() },
      now: () => 400_000, every: 3, floor: 1500, margin: 500,
    })
    return { t, log, sleeps, reads: () => reads }
  }
  it('sleeps to the reset when remaining is at floor plus margin, and logs it', async () => {
    const { t, log, sleeps } = setup([2000, 5000])
    await t.before()
    expect(sleeps).toEqual([605_000])
    expect(log).toHaveLength(2)
    expect(log[0]).toContain('sleeping 605s')
  })
  it('does not sleep above floor plus margin, and re-reads only every N calls', async () => {
    const { t, sleeps, reads } = setup([2001])
    for (let i = 0; i < 7; i++) await t.before()
    expect(sleeps).toEqual([])
    expect(reads()).toBe(3) // calls 0, 3 and 6
  })
})
