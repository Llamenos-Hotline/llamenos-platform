import { afterAll, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { runShellStep } from './helpers/workflow-shell.js'

/**
 * Rail for #3797 (and #2628's cache path): the backend's Docker images are built ONCE per
 * CI run and every job that starts the stack loads exactly those bytes.
 *
 * What went wrong. Ten jobs per merge-queue run each ran `docker compose up --build` and
 * rebuilt the app image and three sidecars from scratch on their own runner: ~33
 * runner-minutes per run, measured on run 50196392952. Nothing reported it, because a
 * rebuild succeeds.
 *
 * What this pins, each as behaviour rather than as a grep for the right words:
 *   - no workflow or action builds the stack with compose (`up --build`, `compose build`);
 *     the only image build is scripts/ci/backend-images.sh, called by one job in one file;
 *   - every job that starts the stack needs the image job, hands its manifest to the loader,
 *     holds `packages: read` and never write, and starts compose with --no-build on top of
 *     the overlay that pins the loaded image names;
 *   - `packages: write` exists only on the image job (its caller in each workflow, and the
 *     reusable job itself) and on the retention job;
 *   - the REAL mode step is executed for each event: a fork PR and Dependabot never get a
 *     registry login, a cache write or a package push; only a merge group or the default
 *     branch writes the layer cache;
 *   - nothing here can name or write the release package;
 *   - the image job runs whenever any consumer does.
 * The artifact/digest behaviour of the script itself is in scripts/ci/backend-images.test.ts.
 */

const ROOT = process.cwd()
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

interface Step { name?: string; id?: string; uses?: string; run?: string; if?: string; with?: Record<string, string>; env?: Record<string, string> }
interface Job {
  needs?: string | string[]
  if?: string
  uses?: string
  permissions?: Record<string, string>
  outputs?: Record<string, string>
  steps?: Step[]
}
interface Workflow { permissions?: Record<string, string>; on?: unknown; jobs: Record<string, Job> }
interface Action { runs: { steps: Step[] } }

const yamlOf = <T,>(p: string): T => parseYaml(read(p)) as T
const workflowFiles = (): string[] => readdirSync(join(ROOT, '.github/workflows')).filter((f) => f.endsWith('.yml')).sort()
const actionFiles = (): string[] =>
  readdirSync(join(ROOT, '.github/actions')).map((d) => `.github/actions/${d}/action.yml`)
const needsOf = (j: Job): string[] => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs])
const CALLERS = ['ci.yml', 'main-canary.yml', 'android-nightly.yml'] as const

/** Every `run:` block of every workflow and composite action, with a label. */
function allRunBlocks(): { where: string; run: string }[] {
  const out: { where: string; run: string }[] = []
  for (const f of workflowFiles()) {
    const wf = yamlOf<Workflow>(`.github/workflows/${f}`)
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const s of job.steps ?? []) if (s.run) out.push({ where: `${f}#${name}/${s.name ?? s.id ?? '?'}`, run: s.run })
    }
  }
  for (const a of actionFiles()) {
    for (const s of yamlOf<Action>(a).runs.steps) if (s.run) out.push({ where: `${a}/${s.name ?? s.id ?? '?'}`, run: s.run })
  }
  return out
}

/** Logical shell commands: backslash continuations joined. */
const commandsOf = (run: string): string[] => run.replace(/\\\n\s*/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean)

/** The compose subcommand of one command line, skipping compose's global options and their values. */
function composeSubcommand(command: string): string | undefined {
  const t = command.split(/\s+/)
  let i = t.indexOf('compose') + 1
  if (i === 0) return undefined
  const VALUED = new Set(['-f', '--file', '-p', '--project-name', '--env-file', '--profile', '--project-directory', '--ansi', '--progress'])
  while (i < t.length && t[i]!.startsWith('-')) i += VALUED.has(t[i]!) ? 2 : 1
  return t[i]
}

/** Compose commands that BUILD the stack: `compose ... up ... --build` and `compose ... build`. */
function composeBuilds(run: string): string[] {
  return commandsOf(run).filter((c) => {
    const sub = composeSubcommand(c)
    return sub === 'build' || (sub === 'up' && c.split(/\s+/).includes('--build'))
  })
}

describe('one build', () => {
  it('no workflow or action builds the stack with docker compose', () => {
    const offenders = allRunBlocks().flatMap(({ where, run }) => composeBuilds(run).map((c) => `${where}: ${c}`))
    expect(offenders).toEqual([])
  })

  it('the detector is not vacuous: it sees the commands it forbids', () => {
    expect(composeBuilds('docker compose --env-file .env \\\n  -f a.yml \\\n  up -d --build --wait app')).toHaveLength(1)
    expect(composeBuilds('compose up -d --build')).toHaveLength(1)
    expect(composeBuilds('docker compose -f a.yml build app')).toHaveLength(1)
    expect(composeBuilds('docker compose -f a.yml up -d --no-build app')).toHaveLength(0)
    expect(composeBuilds('docker compose -p smoke --env-file .env -f a.yml --profile signal up -d --build')).toHaveLength(1)
    expect(composeBuilds('docker compose -f a.yml ps -q app')).toHaveLength(0)
  })

  it('scripts/ci/backend-images.sh build is invoked from exactly one step in the whole tree of workflows and actions', () => {
    const callers = allRunBlocks().filter(({ run }) => /backend-images\.sh\s+build\b/.test(run))
    expect(callers.map((c) => c.where)).toEqual(['backend-images.yml#build/Build the images'])
  })

  it('the reusable workflow is called by exactly one job in each calling workflow, and by nothing else', () => {
    for (const f of workflowFiles()) {
      const wf = yamlOf<Workflow>(`.github/workflows/${f}`)
      const callers = Object.entries(wf.jobs).filter(([, j]) => j.uses === './.github/workflows/backend-images.yml').map(([n]) => n)
      expect(callers, f).toEqual((CALLERS as readonly string[]).includes(f) ? ['backend-images'] : [])
    }
  })
})

describe('every consumer loads, never builds', () => {
  const consumers = CALLERS.flatMap((f) => {
    const wf = yamlOf<Workflow>(`.github/workflows/${f}`)
    return Object.entries(wf.jobs)
      .filter(([, j]) => (j.steps ?? []).some((s) => /\.github\/actions\/(bootstrap-backend|load-backend-images)$/.test(s.uses ?? '')))
      .map(([name, job]) => ({ f, name, job }))
  })

  it('finds the jobs that start the stack (it must not pass vacuously)', () => {
    expect(consumers.map((c) => `${c.f}#${c.name}`).sort()).toEqual([
      'android-nightly.yml#android-e2e',
      'ci.yml#android-e2e',
      'ci.yml#backend-bdd',
      'ci.yml#backend-bdd-opt-in',
      'ci.yml#desktop-e2e',
      'ci.yml#e2e',
      'ci.yml#production-smoke',
      'main-canary.yml#android-e2e',
      'main-canary.yml#desktop-e2e',
      'main-canary.yml#e2e',
    ])
  })

  for (const f of CALLERS) {
    const wf = yamlOf<Workflow>(`.github/workflows/${f}`)
    for (const [name, job] of Object.entries(wf.jobs)) {
      const loader = (job.steps ?? []).find((s) => /\.github\/actions\/(bootstrap-backend|load-backend-images)$/.test(s.uses ?? ''))
      if (!loader) continue
      describe(`${f} ${name}`, () => {
        it('needs the image job and passes its manifest to the loader', () => {
          expect(needsOf(job)).toContain('backend-images')
          expect(loader.with?.backend_images).toBe('${{ needs.backend-images.outputs.images }}')
          expect(loader.with?.github_token).toBe('${{ github.token }}')
        })
        it('can only read packages', () => {
          expect(job.permissions?.packages).toBe('read')
        })
        it('starts compose with --no-build on top of the overlay that pins the loaded images, and never builds', () => {
          const ups = (job.steps ?? []).flatMap((s) => (s.run ? commandsOf(s.run) : [])).filter((c) => /\bcompose\b/.test(c) && /\bup\b/.test(c))
          // bootstrap-backend is a composite action: its own `up` commands are pinned below.
          for (const c of ups) {
            expect(c, c).toContain('--no-build')
            expect(c, c).not.toContain('--build ')
          }
        })
      })
    }
  }

  it('bootstrap-backend loads and verifies the images before any compose command, and every `up` is --no-build on the overlay', () => {
    const steps = yamlOf<Action>('.github/actions/bootstrap-backend/action.yml').runs.steps
    const load = steps.findIndex((s) => s.uses === './.github/actions/load-backend-images')
    expect(load).toBeGreaterThanOrEqual(0)
    const firstCompose = steps.findIndex((s) => s.run !== undefined && /docker compose/.test(s.run))
    expect(load).toBeLessThan(firstCompose)
    const ups = steps.flatMap((s) => (s.run ? s.run.replace(/\\\n\s*/g, ' ').split('\n') : [])).filter((l) => /docker compose/.test(l) && /\bup\b/.test(l))
    expect(ups.length).toBeGreaterThanOrEqual(3)
    for (const c of ups) {
      expect(c).toContain('--no-build')
      expect(c).toContain('docker-compose.ci-images.yml')
    }
  })

  it('the loader hands the manifest to the script, which fails closed on a missing or mismatched image', () => {
    const steps = yamlOf<Action>('.github/actions/load-backend-images/action.yml').runs.steps
    const load = steps.find((s) => /backend-images\.sh load/.test(s.run ?? ''))
    const pull = steps.find((s) => /backend-images\.sh pull/.test(s.run ?? ''))
    expect(load?.if).toContain("== 'artifact'")
    expect(pull?.if).toContain("== 'registry'")
    expect(pull?.env?.BACKEND_IMAGES).toBe('${{ inputs.backend_images }}')
    // The artifact download is required, never optional: a missing one fails the step.
    const dl = steps.find((s) => (s.uses ?? '').startsWith('actions/download-artifact@'))
    expect(dl?.with?.name).toBe('backend-images')
    expect(JSON.stringify(dl)).not.toContain('continue-on-error')
    // The manifest step refuses an empty manifest and one for another commit.
    const manifest = steps.find((s) => s.id === 'manifest')
    expect(manifest?.run).toContain('no image manifest')
    expect(manifest?.run).toContain('this run tests')
  })

  it('the overlay pins every locally built service, never pulls, and matches the names in the script', () => {
    type Svc = { image?: string; pull_policy?: string; build?: { context?: string; dockerfile?: string; target?: string } }
    const overlay = yamlOf<{ services: Record<string, Svc> }>('deploy/docker/docker-compose.ci-images.yml').services
    const base = yamlOf<{ services: Record<string, Svc> }>('deploy/docker/docker-compose.yml').services
    const script = read('scripts/ci/backend-images.sh')
    const rows = [...script.matchAll(/^ {2}"([a-z-]+)\|([^|]*)\|([^|]*)\|([^|]*)\|([a-z-]+)"$/gm)].map((m) => ({
      svc: m[1]!, context: m[2]!, file: m[3]!, target: m[4]!,
    }))
    const builtInBase = Object.entries(base).filter(([, s]) => s.build !== undefined).map(([n]) => n).sort()
    expect(rows.map((r) => r.svc).sort(), 'the script must build exactly the services compose builds').toEqual(builtInBase)
    expect(Object.keys(overlay).sort()).toEqual(builtInBase)
    for (const r of rows) {
      expect(overlay[r.svc]?.image, r.svc).toMatch(new RegExp(`^llamenos-ci/${r.svc}:\\$\\{CI_SOURCE_SHA:\\?`))
      expect(overlay[r.svc]?.pull_policy, r.svc).toBe('never')
      // The script's build table is compose's, resolved against the compose file's directory.
      const b = base[r.svc]!.build!
      const ctx = join('deploy/docker', b.context ?? '.').replace(/\/$/, '')
      expect(join(r.context), `${r.svc} context`).toBe(ctx === '' ? '.' : ctx)
      expect(r.file, `${r.svc} dockerfile`).toBe(b.dockerfile)
      expect(r.target, `${r.svc} target`).toBe(b.target ?? '')
    }
  })
})

describe('permissions: write only where the images are pushed', () => {
  const hasWrite = (p: Record<string, string> | undefined): boolean => p?.packages === 'write'

  it('the reusable workflow denies by default and grants write to its one job', () => {
    const wf = yamlOf<Workflow>('.github/workflows/backend-images.yml')
    expect(wf.permissions).toEqual({})
    expect(Object.keys(wf.jobs)).toEqual(['build'])
    expect(wf.jobs.build!.permissions).toEqual({ contents: 'read', actions: 'read', packages: 'write' })
  })

  for (const f of CALLERS) {
    it(`${f}: only the image job's caller has packages: write`, () => {
      const wf = yamlOf<Workflow>(`.github/workflows/${f}`)
      expect(wf.permissions ?? {}).toEqual({})
      const writers = Object.entries(wf.jobs).filter(([, j]) => hasWrite(j.permissions)).map(([n]) => n)
      expect(writers).toEqual(['backend-images'])
      expect(wf.jobs['backend-images']!.permissions).toEqual({ contents: 'read', actions: 'read', packages: 'write' })
    })
  }

  it('across every workflow, packages: write is held only by the image job, the retention job and the release publish', () => {
    const writers = workflowFiles().flatMap((f) => {
      const wf = yamlOf<Workflow>(`.github/workflows/${f}`)
      const top = hasWrite(wf.permissions) ? [`${f}#<workflow>`] : []
      return [...top, ...Object.entries(wf.jobs).filter(([, j]) => hasWrite(j.permissions)).map(([n]) => `${f}#${n}`)]
    })
    // release.yml's publish jobs write the RELEASE package and are not this change's. The base-image
    // nightly writes its own `llamenos-ci-base` package, not a backend image. Every other writer must
    // be one of the entries below. The old cache refresh (docker-buildcache.yml) is gone.
    const outsideRelease = writers.filter((w) => !w.startsWith('release.yml#')).sort()
    expect(outsideRelease).toEqual([
      'android-nightly.yml#backend-images',
      'backend-images.yml#build',
      'ci-base-image-nightly.yml#build',
      'ci-image-retention.yml#prune',
      'ci.yml#backend-images',
      'main-canary.yml#backend-images',
    ])
  })
})

describe('fork behaviour and who may write', () => {
  const wf = yamlOf<Workflow>('.github/workflows/backend-images.yml')
  const steps = wf.jobs.build!.steps!
  const modeStep = steps.find((s) => s.id === 'mode')!
  const decide = (env: Record<string, string>): Record<string, string> => {
    const r = runShellStep(modeStep.run!, {
      EVENT_NAME: 'pull_request', REF: 'refs/pull/1/merge', GITHUB_REPOSITORY_OWNER: 'Llamenos-Hotline', ...env,
    })
    expect(r.status, r.stderr).toBe(0)
    return r.outputs
  }

  it('every pull request builds locally: artifact mode, no registry, no cache write (a fork PR, Dependabot and a same-repo PR alike)', () => {
    // The mode step is decided from the event and ref only, so the same answer holds for all three.
    expect(decide({})).toMatchObject({ mode: 'artifact', cache_write: 'false' })
    expect(modeStep.env).not.toHaveProperty('HEAD_REPO')
  })

  it('a manual or scheduled run on another branch builds locally too', () => {
    expect(decide({ EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/some-branch' })).toMatchObject({ mode: 'artifact', cache_write: 'false' })
    expect(decide({ EVENT_NAME: 'push', REF: 'refs/heads/desktop' })).toMatchObject({ mode: 'artifact', cache_write: 'false' })
  })

  it('a merge group pushes digest-pinned images and imports the layer cache, but only the default branch writes it', () => {
    expect(decide({ EVENT_NAME: 'merge_group', REF: 'refs/heads/gh-readonly-queue/main/pr-1-abc' })).toMatchObject({ mode: 'registry', cache_write: 'false' })
    expect(decide({ EVENT_NAME: 'schedule', REF: 'refs/heads/main' })).toMatchObject({ mode: 'registry', cache_write: 'true' })
    expect(decide({ EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main' })).toMatchObject({ mode: 'registry', cache_write: 'true' })
  })

  it('the registry owner is folded to lowercase (OCI refuses a mixed-case path)', () => {
    expect(decide({}).owner).toBe('llamenos-hotline')
  })

  it('the registry login happens only in registry mode, with the job token, and before the build', () => {
    const idx = steps.findIndex((s) => (s.uses ?? '').startsWith('docker/login-action@'))
    const build = steps.findIndex((s) => s.id === 'build')
    expect(idx).toBeGreaterThanOrEqual(0)
    expect(idx).toBeLessThan(build)
    expect(steps[idx]!.if).toBe("steps.mode.outputs.mode == 'registry'")
    expect(steps[idx]!.with?.password).toBe('${{ github.token }}')
    expect(steps[idx]!.with?.registry).toBe('ghcr.io')
  })

  it('the archive is uploaded only in artifact mode, and an empty upload is an error', () => {
    const up = steps.find((s) => (s.uses ?? '').startsWith('actions/upload-artifact@'))!
    expect(up.if).toBe("steps.mode.outputs.mode == 'artifact'")
    expect(up.with?.['if-no-files-found']).toBe('error')
    expect(up.with?.name).toBe('backend-images')
  })

  it('the build step asks for the cache write only when the mode step allowed it, and uses no other secret', () => {
    const build = steps.find((s) => s.id === 'build')!
    expect(build.env?.CACHE_WRITE).toBe('${{ steps.mode.outputs.cache_write }}')
    expect(build.run).toMatch(/\[ "\$CACHE_WRITE" = true \].*--cache-write/)
    const all = JSON.stringify(wf)
    expect(all).not.toContain('secrets.')
  })
})

describe('the release package is never named', () => {
  const files = [
    'scripts/ci/backend-images.sh',
    '.github/workflows/backend-images.yml',
    '.github/actions/load-backend-images/action.yml',
    '.github/actions/bootstrap-backend/action.yml',
    'deploy/docker/docker-compose.ci-images.yml',
  ]
  it('no CI image reference is derived from the repository name: they come from the owner and `llamenos-ci-`', () => {
    for (const f of files) {
      const text = read(f)
      expect(text, f).not.toMatch(/ghcr\.io\/\$\{\{\s*github\.repository\s*\}\}/)
      expect(text, f).not.toMatch(/ghcr\.io\/[^\s"']*llamenos-platform/)
    }
    expect(read('scripts/ci/backend-images.sh')).toMatch(/ghcr\.io\/%s\/llamenos-ci-%s/)
  })

  it('no compose file imports a registry cache any more (the anonymous release-package import 401d: #2628)', () => {
    for (const f of ['docker-compose.test.yml', 'docker-compose.prove-e2e.yml', 'docker-compose.ci-images.yml']) {
      expect(read(`deploy/docker/${f}`), f).not.toMatch(/type=registry/)
    }
  })

  it('the anonymous-pull cache refresh is gone', () => {
    expect(workflowFiles()).not.toContain('docker-buildcache.yml')
  })
})

describe('retention', () => {
  const wf = yamlOf<Workflow & { on: { schedule?: unknown[] } }>('.github/workflows/ci-image-retention.yml')
  it('runs on a schedule, holds write on its one job only, and runs the prune script from the default branch', () => {
    expect(wf.jobs.prune!.if).toBe("github.ref == 'refs/heads/main'")
    expect(wf.on.schedule?.length).toBeGreaterThan(0)
    expect(wf.permissions).toEqual({})
    expect(Object.keys(wf.jobs)).toEqual(['prune'])
    expect(wf.jobs.prune!.permissions).toMatchObject({ packages: 'write', actions: 'read', contents: 'read' })
    expect(wf.jobs.prune!.steps!.some((s) => /bun scripts\/ci\/prune-ci-images\.ts/.test(s.run ?? ''))).toBe(true)
  })
  it('the script deletes after 14 days and only from the CI packages', () => {
    const script = read('scripts/ci/prune-ci-images.ts')
    expect(script).toMatch(/RETENTION_DAYS = 14/)
    expect(script).not.toMatch(/'llamenos-platform'/)
  })
})

describe('the image job runs whenever a consumer does', () => {
  const ci = yamlOf<Workflow>('.github/workflows/ci.yml')
  const FLAGS = ['revalidate', 'pr_gate', 'backend', 'desktop', 'android', 'ansible'] as const

  /** `needs.changes.outputs.<flag> == 'true'` terms joined by && / || with parentheses. */
  function evalIf(expr: string, on: ReadonlySet<string>): boolean {
    const tokens = expr.match(/\(|\)|\|\||&&|needs\.changes\.outputs\.[a-z_]+ == 'true'/g) ?? []
    if (tokens.join('').replace(/\s+/g, '') !== expr.replace(/\s+/g, '')) throw new Error(`unrecognised if: ${expr}`)
    let i = 0
    const or = (): boolean => { let v = and(); while (tokens[i] === '||') { i++; v = and() || v } return v }
    const and = (): boolean => { let v = prim(); while (tokens[i] === '&&') { i++; v = prim() && v } return v }
    const prim = (): boolean => {
      const t = tokens[i++]!
      if (t === '(') { const v = or(); i++; return v }
      return on.has(/outputs\.([a-z_]+)/.exec(t)![1]!)
    }
    return or()
  }

  it('is true for every combination of change flags under which any consumer is true', () => {
    const consumers = ['e2e', 'desktop-e2e', 'backend-bdd', 'backend-bdd-opt-in', 'android-e2e', 'production-smoke']
    const imageIf = ci.jobs['backend-images']!.if!
    let checked = 0
    for (let mask = 0; mask < 1 << FLAGS.length; mask++) {
      const on = new Set(FLAGS.filter((_, k) => mask & (1 << k)))
      for (const c of consumers) {
        const cIf = ci.jobs[c]!.if!
        if (evalIf(cIf, on)) {
          expect(evalIf(imageIf, on), `${c} runs with {${[...on]}} but backend-images does not`).toBe(true)
          checked++
        }
      }
    }
    expect(checked).toBeGreaterThan(100)
  })

  it('is false when nothing that starts the stack changed (it does not run on a docs-only PR)', () => {
    expect(evalIf(ci.jobs['backend-images']!.if!, new Set(['revalidate', 'pr_gate']))).toBe(false)
  })

  it('every consumer of ci.yml needs it, and ci-status reports its failure instead of reading the skipped consumers as a pass', () => {
    for (const c of ['e2e', 'desktop-e2e', 'backend-bdd', 'backend-bdd-opt-in', 'android-e2e', 'production-smoke']) {
      expect(needsOf(ci.jobs[c]!), c).toContain('backend-images')
    }
    expect(needsOf(ci.jobs['ci-status']!)).toContain('backend-images')
    const run = ci.jobs['ci-status']!.steps!.find((s) => /check_job "build"/.test(s.run ?? ''))!.run!
    expect(run).toContain('check_job "backend-images" "${{ needs.backend-images.result }}"')
  })

  it('the image job starts at once: it needs only the change classifier, so it runs in parallel with the fast jobs', () => {
    expect(needsOf(ci.jobs['backend-images']!)).toEqual(['changes'])
  })
})

describe('registry pulls survive transient infrastructure failures (#2411)', () => {
  const scratch: string[] = []
  const digest = `sha256:${'a'.repeat(64)}`
  const manifest = JSON.stringify({
    mode: 'registry',
    sha: 'b'.repeat(40),
    images: { app: `ghcr.io/llamenos-hotline/llamenos-ci-backend@${digest}` },
  })

  afterAll(() => {
    for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
  })

  function executable(path: string, text: string): void {
    writeFileSync(path, text)
    chmodSync(path, 0o755)
  }

  function fixture(kind: 'ghcr' | 'backing', failures: number) {
    const root = mkdtempSync(join(tmpdir(), `registry-pull-${kind}-`))
    scratch.push(root)
    const bin = join(root, 'bin')
    const attempts = join(root, 'attempts')
    const sleeps = join(root, 'sleeps')
    mkdirSync(bin)
    executable(join(bin, 'sleep'), `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> '${sleeps}'\n`)
    if (kind === 'ghcr') {
      mkdirSync(join(root, 'scripts', 'ci'), { recursive: true })
      executable(join(root, 'scripts', 'ci', 'backend-images.sh'), `#!/usr/bin/env bash
printf '%s\\n' "$2" >> '${attempts}'
count=$(wc -l < '${attempts}')
if [ "$count" -le '${failures}' ]; then
  echo 'EOF downloading pinned GHCR blob' >&2
  exit 1
fi
`)
    } else {
      executable(join(bin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${attempts}'
count=$(wc -l < '${attempts}')
if [ "$count" -le '${failures}' ]; then
  echo 'failed to copy blob from Docker Hub' >&2
  exit 1
fi
`)
    }
    return {
      root,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        BACKEND_IMAGES: manifest,
        TIMEOUT_CMD: 'timeout',
      },
      attempts: (): string[] => readFileSync(attempts, 'utf8').trim().split('\n'),
      sleeps: (): string[] => readFileSync(sleeps, 'utf8').trim().split('\n').filter(Boolean),
    }
  }

  function actionStep(path: string, name: string): Step | undefined {
    return yamlOf<Action>(path).runs.steps.find((s) => s.name === name)
  }

  for (const kind of ['ghcr', 'backing'] as const) {
    const path = kind === 'ghcr'
      ? '.github/actions/load-backend-images/action.yml'
      : '.github/actions/bootstrap-backend/action.yml'
    const name = kind === 'ghcr' ? 'Pull the images by digest' : 'Pull backing-service images (retry/backoff)'

    it(`${kind}: a transient registry failure is retried successfully without changing the pinned input`, () => {
      const step = actionStep(path, name)
      expect(step, `${name} step exists`).toBeDefined()
      if (!step) return
      const f = fixture(kind, 1)
      const result = runShellStep(step.run!, f.env, f.root)
      expect(result.status, result.stderr).toBe(0)
      expect(f.attempts()).toHaveLength(2)
      if (kind === 'ghcr') {
        expect(f.attempts()).toEqual([manifest, manifest])
      } else {
        expect(f.attempts().every((command) => command.endsWith('pull postgres rustfs'))).toBe(true)
      }
      expect(f.sleeps()).toEqual(['10'])
    })

    it(`${kind}: persistent registry failure stops after three attempts and reports the infrastructure cause`, () => {
      const step = actionStep(path, name)
      expect(step, `${name} step exists`).toBeDefined()
      if (!step) return
      const f = fixture(kind, 99)
      const result = runShellStep(step.run!, f.env, f.root)
      expect(result.status).toBe(2)
      expect(f.attempts()).toHaveLength(3)
      expect(f.sleeps()).toEqual(['10', '20'])
      expect(result.stderr).toContain('Infrastructure image pull failure')
      expect(result.stderr).toContain('after 3 attempts')
      expect(result.stderr).toContain(kind === 'ghcr' ? 'EOF downloading pinned GHCR blob' : 'failed to copy blob from Docker Hub')
    })
  }
})
