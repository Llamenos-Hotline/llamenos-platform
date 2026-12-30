// @suite: repo
// The live-release check holds a store credential on disk (#3587). What it installs must be
// the recorded files and nothing else, and must be installed before the credential exists.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const workflow = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/verify-release-live.yml'), 'utf8')) as {
  jobs: Record<string, { steps: { run?: string; env?: Record<string, string> }[] }>
}

/** `pip install …` commands of a step, continuation lines joined. */
const installs = (run: string): string[] => run.replaceAll('\\\n', ' ').match(/\bpip3? install\b.*/g) ?? []

describe('verify-release-live dependencies', () => {
  test('every pip install demands recorded hashes and wheels', () => {
    const all = Object.values(workflow.jobs).flatMap((job) => job.steps.flatMap((s) => installs(s.run ?? '')))
    expect(all.length).toBeGreaterThan(0)
    for (const command of all) {
      expect(command).toContain('--require-hashes')
      expect(command).toContain('--only-binary=:all:')
      expect(command).toContain('-r .github/scripts/verify-release-live/requirements.txt')
    }
  })

  test('the install step runs before, and apart from, anything that holds a secret', () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const install = job.steps.findIndex((s) => installs(s.run ?? '').length > 0)
      if (install === -1) continue
      const secret = job.steps.findIndex((s) => Object.values(s.env ?? {}).some((v) => v.includes('secrets.')))
      expect(secret, name).toBeGreaterThan(install)
    }
  })
})
