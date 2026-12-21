import { readFile, readdir } from 'node:fs/promises'
import { appendFileSync, cpSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, it, expect, afterAll } from 'vitest'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'

afterAll(cleanupTmpDirs)

/**
 * Guard for the fold done in `.claude/agents/fragments/_worker-rules.md`:
 * the determinism rules that bind every dispatched worker (never-merge,
 * foreground-only execution, etc.) live in exactly ONE fragment, shared by
 * every lane via `build-agents.sh`. Before this fold, "never merge" and
 * "run in the foreground" text accumulated independently across per-lane
 * fragments and the assembled skill files — the same instruction stated N
 * times is N places that can silently drift out of sync with each other.
 *
 * This test pins the fold two ways: the shared fragment must actually carry
 * both rules, and no per-lane fragment may restate either one. Re-adding a
 * duplicate to a lane fragment (the regression this guards against) fails
 * the second assertion immediately, before it ever reaches a generated
 * agent definition.
 */

const FRAGMENTS_DIR = join(process.cwd(), '.claude', 'agents', 'fragments')
const SHARED_FRAGMENT = '_worker-rules.md'

const NEVER_MERGE_RE = /never merge/i
const FOREGROUND_RE = /foreground/i

async function laneFragmentFiles(): Promise<string[]> {
  const files = await readdir(FRAGMENTS_DIR)
  return files.filter((f) => f.endsWith('-supervisor.md.source'))
}

describe('shared worker-rules fragment', () => {
  it('exists and carries the never-merge rule', async () => {
    const text = await readFile(join(FRAGMENTS_DIR, SHARED_FRAGMENT), 'utf8')
    expect(text).toMatch(NEVER_MERGE_RE)
  })

  it('exists and carries the foreground-only rule', async () => {
    const text = await readFile(join(FRAGMENTS_DIR, SHARED_FRAGMENT), 'utf8')
    expect(text).toMatch(FOREGROUND_RE)
  })

  it('is the ONLY fragment stating the never-merge rule — no lane fragment restates it', async () => {
    const lanes = await laneFragmentFiles()
    expect(lanes.length).toBeGreaterThan(0)
    for (const lane of lanes) {
      const text = await readFile(join(FRAGMENTS_DIR, lane), 'utf8')
      expect(text, `${lane} must not restate the never-merge rule — it lives only in ${SHARED_FRAGMENT}`)
        .not.toMatch(NEVER_MERGE_RE)
    }
  })

  it('is the ONLY fragment stating the foreground-only rule — no lane fragment restates it', async () => {
    const lanes = await laneFragmentFiles()
    expect(lanes.length).toBeGreaterThan(0)
    for (const lane of lanes) {
      const text = await readFile(join(FRAGMENTS_DIR, lane), 'utf8')
      expect(text, `${lane} must not restate the foreground-only rule — it lives only in ${SHARED_FRAGMENT}`)
        .not.toMatch(FOREGROUND_RE)
    }
  })
})

/**
 * The scope gate reads the lane sources in `.claude/agents/fragments/`; the
 * supervisor that briefs the worker reads the ASSEMBLED `.claude/agents/<lane>-supervisor.md`
 * that `build-agents.sh` writes from it. Nothing rebuilt the assembled files
 * when a fragment changed, and five of the six had drifted: desktop's
 * assembled definition still said "Does NOT own: `tests/steps/`" long after
 * its fragment granted every non-backend directory under it, and none of them
 * had heard of the `packages/test-specs/features/` shared-write from #847/#908.
 *
 * That drift is a scope-DEFINITION error, and it fails in the direction that
 * does not show up as a red check: the gate lets the diff through while the
 * supervisor tells its worker the path is out of lane, so the worker
 * volunteers the partial fix.
 *
 * The first version of this guard pinned only the lane fragment as a prefix.
 * #2557 then rewrote the write-gate rules in `_worker-rules.md` — the second
 * input — and all six assembled files kept describing the old gate while this
 * test stayed green (#2559). So the guard now regenerates EVERY output from
 * EVERY input (lane fragment, `_worker-rules.md`, `.claude/agents/shared/*`)
 * with the build script's own `--check` mode and fails on any byte of drift.
 * Running the real script, rather than re-implementing its concatenation
 * here, means the test cannot agree with a layout the script does not produce.
 */
const BUILD_SCRIPT = join(FRAGMENTS_DIR, '..', 'build-agents.sh')

describe('agent discovery', () => {
  it('resolves every declared agent name to one discoverable definition', () => {
    const agentsDir = join(FRAGMENTS_DIR, '..')
    const definitions = new Map<string, string[]>()
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (entry.name.endsWith('.md')) {
          const name = /^name:\s*(.+)$/m.exec(readFileSync(path, 'utf8'))?.[1]?.trim()
          if (name) definitions.set(name, [...(definitions.get(name) ?? []), path])
        }
      }
    }
    walk(agentsDir)
    const ambiguous = Object.fromEntries([...definitions].filter(([, paths]) => paths.length > 1))
    expect(ambiguous).toEqual({})
  })
})

describe('assembled agent definitions stay in sync with all of their sources', () => {
  it('build-agents.sh --check finds no drift', () => {
    const run = spawnSync('bash', [BUILD_SCRIPT, '--check'], { encoding: 'utf8' })
    expect(run.error).toBeUndefined()
    expect(
      run.status,
      `an assembled .claude/agents/<lane>-supervisor.md is stale — run \`bun run agents:build\` and commit the result:\n${run.stderr}`,
    ).toBe(0)
    // A check that built nothing compared nothing; pin that every lane was assembled.
    expect(run.stdout).toContain('Check passed: 7 agent definitions match their sources.')
  })

  it('renders mixed legacy .md and migrated .md.source lane sources', () => {
    const tmp = tmpDir('llamenos-build-agents-migration-')
    try {
      const agents = join(tmp, 'agents')
      cpSync(join(FRAGMENTS_DIR, '..'), agents, { recursive: true })
      renameSync(
        join(agents, 'fragments', 'infra-supervisor.md.source'),
        join(agents, 'fragments', 'infra-supervisor.md'),
      )
      const run = spawnSync('bash', [join(agents, 'build-agents.sh'), '--check'], { encoding: 'utf8' })
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout).toContain('Check passed: 7 agent definitions match their sources.')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it.each(['desktop', 'ios', 'android', 'backend', 'shared', 'infra', 'mac'] as const)(
    '%s-supervisor.md carries the shared worker rules, not only its lane fragment',
    async (lane) => {
      const fragment = await readFile(join(FRAGMENTS_DIR, `${lane}-supervisor.md.source`), 'utf8')
      const shared = await readFile(join(FRAGMENTS_DIR, SHARED_FRAGMENT), 'utf8')
      const assembled = await readFile(join(FRAGMENTS_DIR, '..', `${lane}-supervisor.md`), 'utf8')
      expect(assembled.startsWith(`${fragment}\n${shared}`)).toBe(true)
    },
  )
})

/**
 * #1840 — a failing build must leave the tree unchanged, name EVERY offender in
 * one run, and point at the SOURCE file and line (a generated output is a file
 * nobody may hand-edit). Audited by breaking it: run the real script on a copy
 * of the agents directory with leaks planted in two different sources.
 */
describe('build-agents.sh is atomic and reports every leak at its source (#1840)', () => {
  const snapshot = (dir: string): Record<string, string> =>
    Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]))

  it('two planted leaks: exit 1, both named by source file:line, and no output rewritten', () => {
    const tmp = tmpDir('llamenos-build-agents-')
    try {
      const agents = join(tmp, 'agents')
      cpSync(join(FRAGMENTS_DIR, '..'), agents, { recursive: true })
      const before = snapshot(agents)
      appendFileSync(join(agents, 'fragments', 'ios-supervisor.md.source'), '\nsee /home/operator/x\n')
      appendFileSync(join(agents, 'shared', 'model-routing.md'), '\nand /media/somebody/y\n')
      const run = spawnSync('bash', [join(agents, 'build-agents.sh')], { encoding: 'utf8' })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('nothing was written')
      expect(run.stderr).toMatch(/ios-supervisor <- fragments\/ios-supervisor\.md\.source:\d+:see \/home\/operator\/x/)
      expect(run.stderr).toMatch(/shared-supervisor <- shared\/model-routing\.md:\d+:and \/media\/somebody\/y/)
      expect(snapshot(agents)).toEqual(before)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
