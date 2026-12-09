// @suite: repo
// The audit gate must see every dependency tree the repo resolves (#3389).
//
// `bun audit` reads only the lockfile of the directory it runs in, and the root
// `workspaces` list leaves signal-notifier/ and sip-bridge/ out, so a root-only audit
// reported green over trees it never read. This file proves:
//
//   1. the real repo's plan is sound and equals every tracked lockfile directory;
//   2. each way a tree could escape the gate is REFUSED: a lockfile `bun audit`
//      cannot read, a package.json with no lockfile and no workspace parent, a new
//      sidecar (which must be picked up without anyone editing a list);
//   3. the CI wiring is real: the audit job runs this script, and the path filter that
//      gates the job fires on a sidecar's manifest and lockfile (a root-only anchor
//      let a PR touching only signal-notifier/package.json skip the audit entirely).
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ignoreArgs, planTrees, workspaceGlobs } from './audit-dependency-trees'

const ROOT = join(import.meta.dir, '..', '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const tracked = (): string[] => {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  expect(r.status).toBe(0)
  return r.stdout.split('\0').filter(Boolean)
}

const FILES = ['package.json', 'bun.lockb', 'apps/worker/package.json', 'packages/a/package.json', 'site/package.json']
const MANIFESTS: Record<string, string> = {
  'package.json': JSON.stringify({ workspaces: ['packages/*', 'apps/worker', 'site'] }),
}
const readFake = (p: string): string => MANIFESTS[p] ?? '{}'

describe('the real repo', () => {
  test('every tracked lockfile directory is audited and nothing is left over', () => {
    const files = tracked()
    const plan = planTrees(files, read)
    expect(plan.problems).toEqual([])
    const lockDirs = [
      ...new Set(
        files
          .filter((f) => /(^|\/)bun\.lockb?$/.test(f))
          .map((f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.')),
      ),
    ].sort()
    expect([...plan.trees]).toEqual(lockDirs)
  })

  test('the scan is not vacuous: root and both sidecars are trees', () => {
    const plan = planTrees(tracked(), read)
    expect(plan.trees).toContain('.')
    expect(plan.trees).toContain('signal-notifier')
    expect(plan.trees).toContain('sip-bridge')
  })

  test('the allowlist yields one --ignore per GHSA line and nothing else', () => {
    const text = read('.github/ci/audit-allowlist.txt')
    const ids = text.split('\n').filter((l) => /^GHSA-/.test(l)).length
    expect(ids).toBeGreaterThan(0)
    expect(ignoreArgs(text)).toHaveLength(ids)
  })
})

describe('plan mutations', () => {
  test('a workspace member is covered by its parent tree', () => {
    expect(planTrees(FILES, readFake)).toEqual({ trees: ['.'], problems: [] })
  })

  test('a new sidecar with its own bun.lock is picked up with no list edited', () => {
    const plan = planTrees([...FILES, 'newcar/package.json', 'newcar/bun.lock'], readFake)
    expect(plan.trees).toEqual(['.', 'newcar'])
    expect(plan.problems).toEqual([])
  })

  test('a lockfile bun audit cannot read is refused', () => {
    for (const lock of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json']) {
      const plan = planTrees([...FILES, `newcar/package.json`, `newcar/${lock}`], readFake)
      expect(plan.problems.join('\n')).toContain(`newcar/${lock}`)
    }
  })

  test('a package.json with no lockfile and no workspace parent is refused', () => {
    const plan = planTrees([...FILES, 'newcar/package.json'], readFake)
    expect(plan.problems).toHaveLength(1)
    expect(plan.problems[0]).toContain('newcar/package.json')
  })

  test('a package.json under a tree that does not list it as a workspace is refused', () => {
    const plan = planTrees([...FILES, 'packages/a/deep/package.json', 'tools/x/package.json'], readFake)
    expect(plan.problems.map((p) => p.split(':')[0]).sort()).toEqual(['packages/a/deep/package.json', 'tools/x/package.json'])
  })

  test('workspaces in object form are read', () => {
    expect(workspaceGlobs(JSON.stringify({ workspaces: { packages: ['a/*'] } }))).toEqual(['a/*'])
    expect(workspaceGlobs('{}')).toEqual([])
  })
})

describe('CI wiring', () => {
  const ci = read('.github/workflows/ci.yml')
  const auditJob = ci.slice(ci.indexOf('\n  audit:\n'), ci.indexOf('\n  e2e:\n'))

  test('the audit job runs the every-tree script and no longer a root-only bun audit', () => {
    expect(auditJob).toContain('bun scripts/ci/audit-dependency-trees.ts')
    expect(auditJob).not.toMatch(/^\s*bun audit/m)
    expect(auditJob).not.toContain('continue-on-error')
  })

  test('--audit-level is high and never relaxed', () => {
    const script = read('scripts/ci/audit-dependency-trees.ts')
    expect(script).toContain("'--audit-level=high'")
    expect(script).not.toMatch(/--audit-level=(moderate|low)/)
  })

  const auditRe = (() => {
    const m = /^AUDIT_RE='(.*)'$/m.exec(read('.github/scripts/detect-changed-platforms.sh'))
    if (!m?.[1]) throw new Error('AUDIT_RE not found in detect-changed-platforms.sh')
    return new RegExp(m[1])
  })()

  test.each([
    'package.json',
    'bun.lockb',
    'signal-notifier/package.json',
    'signal-notifier/bun.lock',
    'sip-bridge/package.json',
    'sip-bridge/bun.lock',
    'apps/worker/package.json',
    'newcar/package-lock.json',
    '.github/ci/audit-allowlist.txt',
    'scripts/ci/audit-dependency-trees.ts',
  ])('a change to %s triggers the audit', (file) => {
    expect(auditRe.test(file)).toBe(true)
  })

  test.each(['README.md', 'signal-notifier/src/index.ts', 'docs/package.json.md', 'apps/worker/app.ts', 'site/src/package.jsonx'])(
    'a change to %s does not',
    (file) => {
      expect(auditRe.test(file)).toBe(false)
    },
  )
})
