// @suite: repo
// A job on the self-hosted Mac runs as a non-admin user, and /opt/homebrew belongs to the
// admin. `brew install <formula>` takes a lock under /opt/homebrew/var/homebrew/locks first,
// so it fails with "Permission denied @ rb_sysopen" even when the formula is already
// installed (ci.yml ios-build-test, merge-group run 49734314832). The admin installs the
// tools once; a job must use them when present and only install where one is absent.
//
// Break-it: drop the `command -v <tool> ... ||` guard from any step below and this fails.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

const WORKFLOWS = join(import.meta.dir, '..', '..', '.github', 'workflows')

type Step = { name?: string; run?: string }
type Job = { 'runs-on'?: unknown; steps?: Step[] }

const runsOnSelfHostedMac = (job: Job): boolean => {
  const labels = JSON.stringify(job['runs-on'] ?? '')
  return labels.includes('self-hosted') && labels.includes('macOS')
}

const brewSteps: { where: string; run: string }[] = []
for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
  const doc = parseYaml(readFileSync(join(WORKFLOWS, file), 'utf8')) as { jobs?: Record<string, Job> }
  for (const [id, job] of Object.entries(doc.jobs ?? {})) {
    if (!runsOnSelfHostedMac(job)) continue
    for (const step of job.steps ?? []) {
      if (step.run && /\bbrew\s+install\b/.test(step.run)) {
        brewSteps.push({ where: `${file} › ${id} › ${step.name ?? '(unnamed)'}`, run: step.run })
      }
    }
  }
}

describe('brew install on the self-hosted Mac runners', () => {
  test('the scan finds the steps it is meant to guard', () => {
    // A scan that matches nothing would pass vacuously.
    expect(brewSteps.map((s) => s.where).join('\n')).toContain('ci.yml › ios-build-test › Install xcodegen')
    expect(brewSteps.map((s) => s.where).join('\n')).toContain('ci.yml › ios-build-test › Install xcbeautify')
    expect(brewSteps.map((s) => s.where).join('\n')).toContain('ios-e2e.yml')
  })

  test.each(brewSteps.map((s) => [s.where, s.run] as const))('%s only installs a tool that is absent', (_where, run) => {
    for (const line of run.split('\n').filter((l) => /\bbrew\s+install\b/.test(l))) {
      const m = line.match(/^\s*command -v (\S+) >\/dev\/null 2>&1 \|\| brew install (\S+)\s*$/)
      expect(m, `unguarded: ${line.trim()}`).not.toBeNull()
      expect(m?.[1]).toBe(m?.[2])
    }
  })
})
