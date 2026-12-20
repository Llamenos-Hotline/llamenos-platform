import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  defaultReviewAndMergeDeps, postReviewCheckRun, runReviewAndMerge,
  type PrSnapshotFacts, type ReviewAndMergeDeps,
} from '../../orchestrator/src/review-and-merge.js'
import { PR_CLAIM_BODY_MAX_CHARS } from '../../orchestrator/src/review.js'
import type { ReviewSession, VerdictProvenance } from '../../orchestrator/src/review-provenance.js'
import { fakeInstallationToken } from './fake-credentials.js'

/**
 * #3575 step 1 — every recorded verdict says what produced it, so two runs on
 * one head can be shown equivalent or not.
 *
 * End to end: the REAL `review-and-merge` reviewers (prompt construction,
 * engine selection, diff parts, chunking, coverage measurement) against fake
 * `kimi`/`claude` binaries, and the REAL check-run POST against a recording
 * HTTP double. Every assertion reads the body that would have reached GitHub.
 */

/** `kimi` stand-in: reads its brief and every part it lists, keeps a copy of
 *  the brief it was handed, answers per `answer-<reviewer>`. Names no model,
 *  exactly like the real stream. */
const FAKE_KIMI = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const argv = process.argv.slice(2)
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
if (fs.existsSync(path.join(__dirname, 'kimi-down'))) { process.stderr.write('connection refused'); process.exit(1) }
const brief = argv[argv.indexOf('-p') + 1].slice(1)
const text = fs.readFileSync(brief, 'utf8')
const who = text.includes('YOU-ARE-THE-PROFILE') ? 'profile' : 'general'
fs.writeFileSync(path.join(__dirname, 'received-' + who + '-' + process.pid), text)
let id = 0
function read(p) {
  const lines = fs.readFileSync(p, 'utf8').split('\\n'); if (lines[lines.length - 1] === '') lines.pop()
  const tid = 'tool_' + id++
  emit({ role: 'assistant', tool_calls: [{ type: 'function', id: tid, function: { name: 'Read', arguments: JSON.stringify({ path: p }) } }] })
  emit({ role: 'tool', tool_call_id: tid, content: lines.map((l, i) => (i + 1) + '\\t' + l).join('\\n') })
}
read(brief)
for (const m of text.matchAll(/\`(\\/[^\`]*\\/part-\\d+\\.diff)\`/g)) read(m[1])
emit({ role: 'assistant', content: 'Reviewed.\\nVERDICT: PASS' })
`

/** `claude` stand-in with the real stream's model fields (`system/init` and
 *  each assistant message), reading every part its brief lists. */
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const text = fs.readFileSync(0, 'utf8')
const who = text.includes('YOU-ARE-THE-PROFILE') ? 'profile' : 'general'
fs.writeFileSync(path.join(__dirname, 'received-' + who + '-' + process.pid), text)
const model = 'claude-test-model-1'
emit({ type: 'system', subtype: 'init', model })
let id = 0
for (const m of text.matchAll(/\`(\\/[^\`]*\\/part-\\d+\\.diff)\`/g)) {
  const lines = fs.readFileSync(m[1], 'utf8').split('\\n'); if (lines[lines.length - 1] === '') lines.pop()
  const tid = 'toolu_' + id++
  emit({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: m[1] } }] } })
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tid, content: lines.map((l, i) => (i + 1) + '\\t' + l).join('\\n') }] } })
}
emit({ type: 'result', subtype: 'success', num_turns: 2, result: 'Reviewed.\\nVERDICT: PASS' })
`

const KIMI_CONFIG = 'default_model = "test/kimi-model"\n[models."test/kimi-model"]\n'

const diffOf = (line: string, files = 1): string => Array.from({ length: files }, (_, f) => [
  `diff --git a/apps/worker/f${f}.ts b/apps/worker/f${f}.ts`, 'index 1111111..2222222 100644',
  `--- a/apps/worker/f${f}.ts`, `+++ b/apps/worker/f${f}.ts`, `@@ -0,0 +1,${files > 1 ? 580 : 1} @@`,
  ...(files > 1 ? Array.from({ length: 580 }, (_, l) => `+export const v${f}_${l} = ${l}`) : [`+${line}`]),
].join('\n')).join('\n') + '\n'

interface Posted { external_id: string; output: { title: string; summary: string; text: string } }

describe('a recorded verdict says what produced it', () => {
  let scratch: string
  let binDir: string
  const saved: Record<string, string | undefined> = {}
  const setEnv = (k: string, v: string | undefined): void => {
    if (!(k in saved)) saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'llamenos-review-provenance-test-'))
    binDir = join(scratch, 'bin')
    mkdirSync(binDir)
    mkdirSync(join(scratch, 'home', '.kimi-code'), { recursive: true })
    writeFileSync(join(scratch, 'home', '.kimi-code', 'config.toml'), KIMI_CONFIG)
    for (const [name, source] of [['kimi', FAKE_KIMI], ['claude', FAKE_CLAUDE]] as const) {
      writeFileSync(join(binDir, name), source)
      chmodSync(join(binDir, name), 0o755)
    }
    setEnv('PATH', `${binDir}${delimiter}${process.env['PATH'] ?? ''}`)
    setEnv('HOME', join(scratch, 'home'))
    setEnv('FLEET_REVIEW_PRIMARY', 'kimi')
    setEnv('FLEET_REVIEW_FALLBACK', 'on')
    setEnv('FLEET_REVIEW_KIMI_MODEL', undefined)
    setEnv('FLEET_REVIEW_REPORT_DIR', undefined)
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    for (const k of Object.keys(saved)) delete saved[k]
    rmSync(scratch, { recursive: true, force: true })
  })

  /** One whole `review-and-merge` run; returns the check run it would post. */
  async function record(opts: { body?: string; diff?: string } = {}): Promise<{ posted: Posted; exportDir: string }> {
    const real = defaultReviewAndMergeDeps(scratch, () => {})
    // A FRESH export directory every run, as in production: its random path is
    // in the brief, and must not make two identical runs look different.
    const exportDir = mkdtempSync(join(scratch, 'export-'))
    const facts: PrSnapshotFacts = {
      headSha: 'head111', baseSha: 'base000', changedFiles: ['apps/worker/f0.ts'], addedLines: 1,
      authorLogin: 'rhonda-rodododo', authorIsBot: false, headBranch: 'fleet/infra/9',
      claim: { title: 'chore: a thing', body: opts.body ?? 'because of a reason' },
    }
    let posted: Posted | undefined
    const deps: ReviewAndMergeDeps = {
      ...real,
      prState: async () => 'OPEN',
      readPr: async () => facts,
      prDiff: async () => opts.diff ?? diffOf('export const a = 1'),
      fetchReviewCheckRuns: async () => undefined,
      exportHead: async () => ({ dir: exportDir, cleanup: async () => {} }),
      reviewSet: async () => ({ ok: true, profiles: ['crypto-security-reviewer'], fromLabels: [], askedFor: ['crypto-security-reviewer'], reasons: [] }),
      resolveProfile: async (name) => ({ ok: true, profile: { agent: name, instructions: 'YOU-ARE-THE-PROFILE' } }),
      recorderReady: async () => ({ ok: true }),
      postCheckRun: (sha, verdict, text, binding, provenance) => postReviewCheckRun(sha, verdict, text, binding, provenance, {
        mintToken: async () => fakeInstallationToken(),
        http: async (req) => { posted = JSON.parse(req.body ?? '') as Posted; return { status: 201, body: '{}' } },
      }),
      refreshCarrier: async () => 'no carrier',
      nestedIn: () => undefined,
      acquireInFlight: () => ({ ok: true, release: () => {} }),
      recordAttempt: () => ({ ok: true, attempt: 1, ceiling: 5 }),
    }
    await runReviewAndMerge('9', deps)
    if (posted === undefined) throw new Error('nothing was posted')
    return { posted, exportDir }
  }

  const reviewersOf = (posted: Posted) => {
    const p = JSON.parse(posted.output.text) as VerdictProvenance & { format: string }
    expect(p.format).toBe('fleet-review-provenance:v1')
    if (p.producer !== 'review') throw new Error(`producer ${p.producer}`)
    return p.reviewers
  }
  const briefsOf = (posted: Posted): string[] => reviewersOf(posted).flatMap((r) => r.sessions.map((s) => s.brief))
  /** The first session of the `i`th reviewer. */
  const session = (posted: Posted, i = 0): ReviewSession => {
    const found = reviewersOf(posted)[i]?.sessions[0]
    if (found === undefined) throw new Error(`reviewer ${i} recorded no session`)
    return found
  }

  it('carries, for each reviewer profile, its verdict, engine, model id and hashes', async () => {
    const { posted } = await record()
    const reviewers = reviewersOf(posted)
    expect(reviewers.map((r) => r.reviewer)).toEqual(['general', 'crypto-security-reviewer'])
    // The dial says kimi: the general reviewer follows it, the crypto profile
    // requires claude (`profileEngineInputs`).
    const ran = [{ engine: 'kimi', model: 'test/kimi-model' }, { engine: 'claude', model: 'claude-test-model-1' }]
    for (const [i, r] of reviewers.entries()) {
      expect(r.verdict).toBe('PASS')
      expect(r.sessions).toEqual([{
        ...ran[i],
        brief: expect.stringMatching(/^[0-9a-f]{64}$/), diff: expect.stringMatching(/^[0-9a-f]{64}$/),
      }])
    }
    expect(session(posted, 0).brief, 'each profile has its own brief').not.toBe(session(posted, 1).brief)
  })

  it('hashes the brief the engine actually received, with only the per-run directories replaced', async () => {
    const { posted, exportDir } = await record()
    for (const [i, who] of ['general', 'profile'].entries()) {
      const file = readdirSync(binDir).find((f) => f.startsWith(`received-${who}-`)) ?? `no-brief-for-${who}`
      const received = readFileSync(join(binDir, file), 'utf8')
      const diffDir = /(\/[^`\s]*llamenos-review-diff-[^/`]+)/.exec(received)?.[1] ?? 'no-diff-dir-in-brief'
      const normalised = received.replaceAll(diffDir, '<diff>').replaceAll(exportDir, '<export>')
      expect(session(posted, i).brief).toBe(createHash('sha256').update(normalised).digest('hex'))
    }
  })

  it('two runs with identical inputs record identical provenance', async () => {
    const [a, b] = [await record(), await record()]
    expect(a.exportDir).not.toBe(b.exportDir)
    expect(b.posted.output.text).toBe(a.posted.output.text)
  })

  it('a changed PR description changes every brief hash and no diff hash', async () => {
    const a = (await record()).posted
    const b = (await record({ body: 'because of another reason' })).posted
    const [ha, hb] = [briefsOf(a), briefsOf(b)]
    expect(hb[0]).not.toBe(ha[0])
    expect(hb[1]).not.toBe(ha[1])
    expect([session(b, 0).diff, session(b, 1).diff]).toEqual([session(a, 0).diff, session(a, 1).diff])
  })

  it('a changed diff line changes the diff hash even though the brief, which only indexes it, does not', async () => {
    const a = (await record({ diff: diffOf('export const a = 1') })).posted
    const b = (await record({ diff: diffOf('export const a = 2') })).posted
    expect(briefsOf(b)).toEqual(briefsOf(a))
    expect(session(b).diff).not.toBe(session(a).diff)
  })

  it('hashes AFTER truncation: text the reviewer never saw does not move the hash', async () => {
    const shown = 'x'.repeat(PR_CLAIM_BODY_MAX_CHARS)
    const a = (await record({ body: `${shown}UNSEEN-ONE` })).posted
    const b = (await record({ body: `${shown}UNSEEN-TWO` })).posted
    expect(briefsOf(b)).toEqual(briefsOf(a))
    // The truncation notice states the full length, which the reviewer DOES see.
    const c = (await record({ body: `${shown}UNSEEN-LONGER-THAN-THE-OTHERS` })).posted
    expect(briefsOf(c)).not.toEqual(briefsOf(a))
  })

  it('records claude\'s model as its own transcript names it, not the alias it was asked for', async () => {
    setEnv('FLEET_REVIEW_PRIMARY', 'claude')
    for (const r of reviewersOf((await record()).posted)) {
      expect(r.sessions).toMatchObject([{ engine: 'claude', model: 'claude-test-model-1' }])
    }
  })

  it('says when the fallback engine produced the verdict, with the same brief as the primary', async () => {
    const viaKimi = (await record()).posted
    writeFileSync(join(binDir, 'kimi-down'), '')
    const fellBack = (await record()).posted
    expect(session(fellBack, 0)).toMatchObject({ engine: 'claude', fallbackFor: 'kimi', model: 'claude-test-model-1' })
    // The crypto profile started on claude, so a kimi outage is no fallback for it.
    expect(session(fellBack, 1)).toMatchObject({ engine: 'claude', model: 'claude-test-model-1' })
    expect(session(fellBack, 1)).not.toHaveProperty('fallbackFor')
    expect(briefsOf(fellBack)).toEqual(briefsOf(viaKimi))
  })

  it('records the kimi override, and null (never a guess) when no model id can be resolved', async () => {
    setEnv('FLEET_REVIEW_KIMI_MODEL', 'test/kimi-model')
    writeFileSync(join(scratch, 'home', '.kimi-code', 'config.toml'), '[models."test/kimi-model"]\n')
    expect(session((await record()).posted).model).toBe('test/kimi-model')
    setEnv('FLEET_REVIEW_KIMI_MODEL', undefined)
    rmSync(join(scratch, 'home', '.kimi-code', 'config.toml'))
    expect(session((await record()).posted).model).toBeNull()
  })

  it('records one session per chunk of a large diff', async () => {
    const reviewers = reviewersOf((await record({ diff: diffOf('', 70) })).posted)
    for (const r of reviewers) {
      expect(r.sessions).toHaveLength(3)
      expect(new Set(r.sessions.map((s) => s.brief)).size).toBe(3)
      expect(new Set(r.sessions.map((s) => s.diff)).size).toBe(3)
    }
  })

  it('stores hashes only, and spends none of the summary or the binding on them', async () => {
    const { posted } = await record({ body: 'SENTINEL-DESCRIPTION-TEXT' })
    expect(posted.output.text).not.toContain('SENTINEL-DESCRIPTION-TEXT')
    expect(posted.output.text).not.toContain('VERDICT')
    for (const hash of briefsOf(posted)) {
      expect(posted.output.summary).not.toContain(hash)
      expect(posted.external_id).not.toContain(hash)
    }
    expect(posted.output.summary).not.toContain('test/kimi-model')
    expect(posted.external_id).toMatch(/^fleet-review:v1;set=set-[0-9a-f]{12};claim=[0-9a-f]+$/)
  })
})
