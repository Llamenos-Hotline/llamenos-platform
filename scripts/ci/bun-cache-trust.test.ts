// @suite: repo
// Who may write bun's package cache (#3312). The rules and why they exist are in
// bun-cache-trust.ts; this file proves two things about them:
//
//   1. the real tree satisfies them, and the scan is not vacuously empty;
//   2. each rule FAILS on the diff it exists for. Every mutation below is a small,
//      plausible "speed up CI" change applied to the real tree, and the rule that
//      should reject it must. A guard that cannot fail on that diff is not a guard.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  BUN_INSTALL_ACTION,
  WARM_WORKFLOW,
  checkBunCacheTrust,
  loadDocs,
  namesBunCache,
  normPath,
  type Doc,
  type Job,
  type Step,
} from './bun-cache-trust'

const ROOT = join(import.meta.dir, '..', '..')
const real = loadDocs(ROOT)

const clone = (): Doc[] => structuredClone(real)
const doc = (docs: Doc[], file: string): Doc => {
  const d = docs.find((x) => x.file === file)
  if (!d) throw new Error(`no such document in the real tree: ${file}`)
  return d
}
const job = (docs: Doc[], file: string, id: string): Job => {
  const j = doc(docs, file).data.jobs?.[id]
  if (!j) throw new Error(`no such job: ${file}:${id}`)
  return j
}
const rules = (docs: Doc[]) => [...new Set(checkBunCacheTrust(docs).violations.map((v) => v.rule))].sort()

const HOSTED_LINUX = ['.github/workflows/ci.yml', 'repo-tests'] as const // ubuntu-latest, restores the warmed cache
const MAC = ['.github/workflows/ci.yml', 'ios-build-test'] as const // self-hosted macOS
const MAC_INSTALL_JOBS = [
  ['.github/workflows/ci.yml', 'ios-build-test'],
  ['.github/workflows/ci.yml', 'ios-compile-check'],
  ['.github/workflows/ios-e2e.yml', 'build'],
  ['.github/workflows/ios-e2e.yml', 'ui'],
] as const

describe('the real tree', () => {
  const { violations, stats } = checkBunCacheTrust(real)

  test('satisfies every rule', () => {
    expect(violations).toEqual([])
  })

  test('the scan is not vacuous: it found the one save, the one warm caller and every install site', () => {
    // Exactly one step in the whole repository writes bun's cache, and it is in the action.
    expect(stats.saveSteps).toHaveLength(1)
    expect(stats.saveSteps[0]).toContain(BUN_INSTALL_ACTION)
    expect(stats.warmCallers).toHaveLength(1)
    expect(stats.warmCallers[0]).toContain(WARM_WORKFLOW)
    expect(stats.installSites).toBeGreaterThanOrEqual(38)
    // The four jobs on the self-hosted Macs are all seen.
    for (const j of ['ci.yml:ios-build-test', 'ci.yml:ios-compile-check', 'ios-e2e.yml:build', 'ios-e2e.yml:ui']) {
      expect(stats.selfHostedWriters.some((w) => w.includes(j))).toBe(true)
    }
  })

  test('no bare `bun install` is left in any workflow or action', () => {
    expect(violations.filter((v) => v.rule === 'R7')).toEqual([])
  })

  test.each(MAC_INSTALL_JOBS)('%s:%s serializes eight resumed install attempts with isolated caches', (file, id) => {
    const steps = job(real, file, id).steps!
    const lockExport = steps.findIndex((step) => step.run?.includes('BUN_INSTALL_LOCK_FILE=$HOME/.llamenos-mac/bun-install.lock'))
    expect(lockExport).toBeGreaterThanOrEqual(0)
    const installs = steps.filter((step) => step.uses === './.github/actions/bun-install')
    expect(installs.length).toBeGreaterThan(0)
    for (const install of installs) {
      expect(lockExport).toBeLessThan(steps.indexOf(install))
      expect(install.with?.cache).toBe('isolated')
      expect(install.env?.BUN_INSTALL_MAX_ATTEMPTS).toBe('8')
      expect(install.env?.BUN_INSTALL_LOCK_WAIT_SEC).toBe('1140')
    }
  })
})

describe('R1: a step that saves bun\'s install cache is refused, whatever its key is called', () => {
  const save = (path: string, key = 'renamed-deps-v2', uses = 'actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9'): Step => ({
    name: 'Speed up CI',
    uses,
    with: { path, key },
  })
  const addTo = (s: Step, [file, id] = HOSTED_LINUX as readonly [string, string]) => {
    const d = clone()
    job(d, file, id).steps!.push(s)
    return d
  }

  test('the home cache, under an unrelated key', () => {
    expect(rules(addTo(save('~/.bun/install/cache')))).toContain('R1')
  })
  test('the combined actions/cache step, which saves on a miss', () => {
    expect(rules(addTo(save('~/.bun/install/cache', 'deps-1', 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9')))).toContain('R1')
  })
  test('spelled with $HOME, an absolute runner path, a glob or a trailing slash', () => {
    for (const p of ['$HOME/.bun/install/cache', '/home/runner/.bun/install/cache', '/Users/runner/.bun/install/cache/', '~/.bun/install/cache/**']) {
      expect(rules(addTo(save(p)))).toContain('R1')
    }
  })
  test('a directory that CONTAINS the cache, or a path inside it', () => {
    for (const p of ['~/.bun', '~', '~/.bun/install', '~/.bun/install/cache/@types']) expect(rules(addTo(save(p)))).toContain('R1')
  })
  test('one path among several in a multi-line `path`', () => {
    expect(rules(addTo(save('node_modules\n~/.bun/install/cache\n')))).toContain('R1')
  })
  test('whatever BUN_INSTALL_CACHE_DIR points at, by expression or by literal', () => {
    const d = clone()
    const j = job(d, ...HOSTED_LINUX)
    j.env = { ...(j.env ?? {}), BUN_INSTALL_CACHE_DIR: '/tmp/some/other/dir' }
    j.steps!.push(save('${{ env.BUN_INSTALL_CACHE_DIR }}'))
    expect(rules(d)).toContain('R1')

    const d2 = clone()
    const j2 = job(d2, ...HOSTED_LINUX)
    j2.env = { ...(j2.env ?? {}), BUN_INSTALL_CACHE_DIR: '/tmp/some/other/dir' }
    j2.steps!.push(save('/tmp/some/other/dir'))
    expect(rules(d2)).toContain('R1')
  })
  test('a per-job cache exported through GITHUB_ENV on a self-hosted job', () => {
    expect(rules(addTo(save('${{ runner.temp }}/bun-cache'), MAC))).toContain('R1')
  })
  test('a save in a composite action other than the bun-install action', () => {
    const d = clone()
    doc(d, '.github/actions/bootstrap-backend/action.yml').data.runs!.steps!.push(save('~/.bun/install/cache'))
    expect(rules(d)).toContain('R1')
  })
  test('a second save inside the warm workflow itself, outside the action', () => {
    const d = clone()
    job(d, WARM_WORKFLOW, 'warm').steps!.push(save('~/.bun/install/cache', 'other', 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9'))
    expect(rules(d)).toContain('R1')
  })

  test('controls: restoring it is fine, and so is saving something that is not bun\'s cache', () => {
    expect(rules(addTo(save('~/.bun/install/cache', 'bun-install-v1-x', 'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9')))).toEqual([])
    expect(rules(addTo(save('~/.cache/ms-playwright', 'playwright-1')))).toEqual([])
    expect(rules(addTo(save('node_modules/.cache/vite', 'vite-1')))).toEqual([])
  })

  test('path normalisation sees through the spellings it claims to', () => {
    expect(normPath('$HOME/.bun/install/cache')).toBe('~/.bun/install/cache')
    expect(normPath('${{ runner.temp }}/bun-cache/')).toBe('<RUNNER_TEMP>/bun-cache')
    expect(namesBunCache('~/.cache/ms-playwright')).toBe(false)
    expect(namesBunCache('~/.bun/install/cache')).toBe(true)
  })
})

describe('R2: a step that saves under a `bun-install-` key is refused wherever it is', () => {
  test('whatever it saves', () => {
    const d = clone()
    job(d, ...HOSTED_LINUX).steps!.push({
      name: 'Cache deps',
      uses: 'actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
      with: { path: 'dist', key: 'bun-install-v1-${{ runner.os }}-${{ hashFiles(\'bun.lock\') }}' },
    })
    const found = checkBunCacheTrust(d).violations
    expect(found.map((v) => v.rule)).toContain('R2')
  })
  test('in the warm workflow too, unless it goes through the action', () => {
    const d = clone()
    job(d, WARM_WORKFLOW, 'warm').steps!.push({
      name: 'Second save',
      uses: 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
      with: { path: 'dist', key: 'bun-install-v1-x' },
    })
    expect(rules(d)).toContain('R2')
  })
})

describe('R3: only the warm workflow may pass `warm`', () => {
  test('a CI job passing warm: true', () => {
    const d = clone()
    const s = job(d, ...HOSTED_LINUX).steps!.find((x) => x.uses === './.github/actions/bun-install')!
    s.with = { ...(s.with ?? {}), warm: 'true' }
    expect(rules(d)).toContain('R3')
  })
  test('warm passed as an expression, a boolean or any non-false value', () => {
    for (const v of ["${{ github.ref == 'refs/heads/main' }}", true, 'yes']) {
      const d = clone()
      const s = job(d, ...HOSTED_LINUX).steps!.find((x) => x.uses === './.github/actions/bun-install')!
      s.with = { ...(s.with ?? {}), warm: v }
      expect(rules(d)).toContain('R3')
    }
  })
  test('the action\'s default flipping to true', () => {
    const d = clone()
    doc(d, BUN_INSTALL_ACTION).data.inputs!.warm.default = 'true'
    expect(rules(d)).toContain('R3')
  })
  test('control: the warm workflow itself may', () => {
    expect(checkBunCacheTrust(clone()).stats.warmCallers).toHaveLength(1)
  })
})

describe('R4: the action\'s save step keeps `inputs.warm == \'true\'` as a required condition', () => {
  const saveStep = (d: Doc[]) => doc(d, BUN_INSTALL_ACTION).data.runs!.steps!.find((s) => s.uses?.includes('actions/cache/save'))!
  test('losing the condition', () => {
    const d = clone()
    delete saveStep(d).if
    expect(rules(d)).toContain('R4')
  })
  test('keeping only the "on a miss" half, which is what "save on miss" means', () => {
    const d = clone()
    saveStep(d).if = "steps.cache.outputs.cache-hit != 'true'"
    expect(rules(d)).toContain('R4')
  })
  test('or-ing something with it', () => {
    for (const cond of ["inputs.warm == 'true' || github.event_name == 'push'", "inputs.warm == 'true' || always()"]) {
      const d = clone()
      saveStep(d).if = cond
      expect(rules(d)).toContain('R4')
    }
  })
  test('swapping it for the combined actions/cache step', () => {
    const d = clone()
    saveStep(d).uses = 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9'
    expect(rules(d)).toContain('R1')
  })
})

describe('R5: the warm workflow keeps its triggers', () => {
  const on = (d: Doc[]) => doc(d, WARM_WORKFLOW).data.on as Record<string, unknown>
  test.each(['pull_request', 'pull_request_target', 'merge_group', 'workflow_run', 'issue_comment'])('gaining %s', (t) => {
    const d = clone()
    on(d)[t] = {}
    expect(rules(d)).toContain('R5')
  })
  test('push widening beyond main', () => {
    for (const push of [{ branches: ['main', 'release/*'] }, { branches: ['**'] }, { tags: ['v*'], branches: ['main'] }, { 'branches-ignore': ['x'] }, {}]) {
      const d = clone()
      on(d).push = push
      expect(rules(d)).toContain('R5')
    }
  })
  test('control: schedule and workflow_dispatch are allowed', () => {
    expect(Object.keys(on(clone())).sort()).toEqual(['push', 'schedule', 'workflow_dispatch'])
  })
})

describe('R6: a runner that keeps state between jobs never uses a cache that outlives the job', () => {
  const macSteps = (d: Doc[]) => job(d, ...MAC).steps!
  const installStep = (d: Doc[]) => macSteps(d).find((s) => s.uses === './.github/actions/bun-install')!
  const exporterStep = (d: Doc[]) => macSteps(d).find((s) => /BUN_INSTALL_CACHE_DIR=/.test(s.run ?? ''))!

  test('control: the real Mac job exports a per-job cache and installs with cache: isolated', () => {
    const d = clone()
    expect(exporterStep(d)).toBeDefined()
    expect(installStep(d).with?.cache).toBe('isolated')
    expect(rules(d)).toEqual([])
  })
  test('dropping the export puts bun back on the home cache every job on the runner shares', () => {
    const d = clone()
    exporterStep(d).run = exporterStep(d).run!.replace(/.*BUN_INSTALL_CACHE_DIR=.*\n/, '')
    expect(rules(d)).toContain('R6')
  })
  test('an export that points outside RUNNER_TEMP', () => {
    for (const dir of ['$HOME/.bun-cache', '/Users/runner/.bun/install/cache', '/tmp/bun-cache', '$RUNNER_TEMP/../bun-cache']) {
      const d = clone()
      exporterStep(d).run = exporterStep(d).run!.replace(/BUN_INSTALL_CACHE_DIR=\S+/, `BUN_INSTALL_CACHE_DIR=${dir}"`)
      expect(rules(d)).toContain('R6')
    }
  })
  test('a step-level override back onto the home cache', () => {
    const d = clone()
    installStep(d).env = { ...(installStep(d).env ?? {}), BUN_INSTALL_CACHE_DIR: '~/.bun/install/cache' }
    expect(rules(d)).toContain('R6')
  })
  test('a job-level BUN_INSTALL_CACHE_DIR outside RUNNER_TEMP', () => {
    const d = clone()
    const j = job(d, ...MAC)
    j.env = { ...(j.env ?? {}), BUN_INSTALL_CACHE_DIR: '/Users/runner/shared-cache' }
    expect(rules(d)).toContain('R6')
  })
  test('restoring the shared cache on the Mac (cache: restore, or no cache input at all)', () => {
    const d = clone()
    installStep(d).with = { cache: 'restore' }
    expect(rules(d)).toContain('R6')
    const d2 = clone()
    delete installStep(d2).with
    expect(rules(d2)).toContain('R6')
  })
  test('a new install step added to a self-hosted job without isolation', () => {
    const d = clone()
    macSteps(d).push({ name: 'Another install', uses: './.github/actions/bun-install' })
    expect(rules(d)).toContain('R6')
  })
  // The wrapper refuses a cache outside RUNNER_TEMP only when BUN_INSTALL_ISOLATED_CACHE=1,
  // so a self-hosted job that calls it without the variable has nothing enforcing that.
  // The fixture is a synthetic job (not a real one) so the rule stays tested whatever
  // workflows exist: its cache dir is correct, so ONLY the missing variable can fail it.
  describe('a synthetic self-hosted job that calls the bounded wrapper', () => {
    const synthetic = (env: Record<string, string>): Doc[] => {
      const d = clone()
      doc(d, MAC[0]).data.jobs!['synthetic-wrapper'] = {
        'runs-on': ['self-hosted', 'macOS'],
        env: { BUN_INSTALL_CACHE_DIR: '${{ runner.temp }}/bun-cache' },
        steps: [{ name: 'Install', run: 'bash scripts/ci/bun-install-bounded.sh', env }],
      } as Job
      return d
    }
    test('control: with BUN_INSTALL_ISOLATED_CACHE: 1 it is admitted', () => {
      expect(rules(synthetic({ BUN_INSTALL_ISOLATED_CACHE: '1' }))).toEqual([])
    })
    test('without BUN_INSTALL_ISOLATED_CACHE it is refused', () => {
      const d = synthetic({})
      expect(rules(d)).toEqual(['R6'])
      expect(checkBunCacheTrust(d).violations.map((v) => v.problem).join('\n')).toContain('BUN_INSTALL_ISOLATED_CACHE')
    })
    test('with the variable set to anything but 1 it is refused', () => {
      expect(rules(synthetic({ BUN_INSTALL_ISOLATED_CACHE: '0' }))).toEqual(['R6'])
    })
  })
  test('the Linux-built entry restored on a hosted macOS or Windows runner', () => {
    const d = clone()
    const j = job(d, '.github/workflows/tauri-release.yml', 'build')
    const s = j.steps!.find((x) => x.uses === './.github/actions/bun-install')!
    s.with = {}
    expect(rules(d)).toContain('R6')
  })
})

describe('R7: every install goes through the bounded wrapper', () => {
  test.each(['bun install --frozen-lockfile', 'bun install --frozen-lockfile && bun run codegen', 'set -e\nbun i', 'cd x && bun install'])('a bare `%s`', (run) => {
    const d = clone()
    job(d, ...HOSTED_LINUX).steps!.push({ name: 'Install', run })
    expect(rules(d)).toContain('R7')
  })
  test('a comment or a JSON string that merely mentions it is not an install', () => {
    const d = clone()
    job(d, ...HOSTED_LINUX).steps!.push({ name: 'Note', run: '# bun install --frozen-lockfile is run by the action\necho \'{"steps": ["bun install --frozen-lockfile"]}\'' })
    expect(rules(d)).toEqual([])
  })
})

describe('R8: the Actions cache service by hand', () => {
  test('a run step PUTting to the artifact cache API', () => {
    const d = clone()
    job(d, ...HOSTED_LINUX).steps!.push({ name: 'Hand-rolled save', run: 'curl -X POST "${ACTIONS_CACHE_URL}_apis/artifactcache/caches" -d @body' })
    expect(rules(d)).toContain('R8')
  })
})
