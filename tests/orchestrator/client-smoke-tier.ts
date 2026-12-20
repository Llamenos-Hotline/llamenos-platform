import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

const ROOT = join(__dirname, '..', '..')
const FEATURES = join(ROOT, 'packages/test-specs/features')
const EXCLUDED = new Set(['@wip', '@fixme', '@requires-camera', '@requires-live-calls'])

type Client = 'desktop' | 'android'
interface Scenario {
  file: string
  name: string
  tags: Set<string>
}

function featureFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? featureFiles(path) : name.endsWith('.feature') ? [path] : []
  }).sort()
}

function scenarios(path: string): Scenario[] {
  let featureTags = new Set<string>()
  let pending = new Set<string>()
  const out: Scenario[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const text = line.trim()
    if (text.startsWith('@')) {
      pending = new Set([...pending, ...text.split(/\s+/).filter(tag => tag.startsWith('@'))])
    } else if (text.startsWith('Feature:')) {
      featureTags = pending
      pending = new Set()
    } else if (text.startsWith('Scenario:') || text.startsWith('Scenario Outline:')) {
      out.push({
        file: relative(FEATURES, path),
        name: text.replace(/^Scenario(?: Outline)?:\s*/, ''),
        tags: new Set([...featureTags, ...pending]),
      })
      pending = new Set()
    }
  }
  return out
}

const all = featureFiles(FEATURES).flatMap(scenarios)
const eligible = (client: Client) => all.filter(s => s.tags.has(`@${client}`) && ![...s.tags].some(tag => EXCLUDED.has(tag)))
const smoke = (client: Client) => eligible(client).filter(s => s.tags.has('@smoke') && !s.tags.has('@backend'))
const key = (s: Scenario) => `${s.file} :: ${s.name}`

const REQUIRED: Record<Client, string[]> = {
  desktop: [
    'core/auth-login.feature :: Valid device key login navigates to dashboard',
    'core/dashboard.feature :: Dashboard displays all status cards',
    'desktop/config/server-address.feature :: A good address reaches the login screen and requests actually land on it',
    'desktop/config/server-address.feature :: Changing the address from settings ends the session and reconnects to the new server',
    'platform/desktop/admin/multi-hub.feature :: Hub settings display',
    'platform/desktop/admin/test-tools.feature :: An admin simulates a call that an on-shift volunteer answers and takes a note on',
    'admin/shift-management.feature :: Create shift with name and times',
    'platform/desktop/auth/invite-redemption.feature :: Volunteer pastes an invite code and finishes onboarding',
    'admin/custom-fields.feature :: Admin can add a text custom field',
    'platform/desktop/cases/cms-case-management.feature :: Select a new status from the dropdown',
    'platform/desktop/cases/cms-case-management.feature :: Post a comment to the timeline',
  ],
  android: [
    'core/dashboard.feature :: Dashboard displays all status cards',
    'platform/mobile/hubs/hub-self-service.feature :: Channel toggle round-trip',
    'platform/mobile/calls/active-call.feature :: Hangup button ends the call',
    'core/note-encryption.feature :: Create note with custom field value shows badge',
    'admin/shift-management.feature :: Create shift with name and times',
    'platform/mobile/admin/invite-management.feature :: Admin can see pending invites and revoke them',
    'admin/custom-fields.feature :: Admin can add a text custom field',
    'platform/mobile/cases/cms-case-management.feature :: Changing status updates the case',
    'platform/mobile/cases/cms-case-management.feature :: Adding a comment to the timeline',
  ],
}

function classify(files: string[]): Record<string, string> {
  const stdout = execFileSync('bash', [join(ROOT, '.github/scripts/detect-changed-platforms.sh')], {
    input: `${files.join('\n')}\n`, encoding: 'utf8',
  })
  return Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=')))
}

describe('stage 2 smoke corpus (#3802)', () => {
  it('combines inherited feature platform tags with scenario smoke tags', () => {
    const dashboard = smoke('desktop').find(s => s.file === 'core/dashboard.feature' && s.name === 'Dashboard displays all status cards')
    expect(dashboard?.tags.has('@desktop')).toBe(true)
    expect(dashboard?.tags.has('@smoke')).toBe(true)
    expect(key(dashboard!)).toBe(REQUIRED.desktop[1])
  })

  it.each(['desktop', 'android'] as const)('%s retains every required server-contract scenario', client => {
    const selected = new Set(smoke(client).map(key))
    expect(REQUIRED[client].filter(required => !selected.has(required))).toEqual([])
  })

  it('keeps smoke bounded and excludes disabled or backend-only scenarios', () => {
    for (const client of ['desktop', 'android'] as const) {
      const selected = smoke(client)
      expect(selected.length).toBeGreaterThan(REQUIRED[client].length)
      expect(selected.length).toBeLessThan(eligible(client).length * 0.4)
      expect(selected.some(s => [...s.tags].some(tag => EXCLUDED.has(tag)))).toBe(false)
      expect(selected.some(s => s.tags.has('@backend'))).toBe(false)
    }
  })
})

describe('stage 2 change-based client routing (#3802)', () => {
  it.each([
    ['apps/android/app/src/main/java/org/llamenos/hotline/App.kt', 'full', 'none'],
    ['apps/desktop/src/lib.rs', 'none', 'full'],
    ['src/client/routes/index.tsx', 'none', 'full'],
    ['packages/shared/types.ts', 'full', 'full'],
    ['packages/protocol/schemas/note.ts', 'full', 'full'],
    ['apps/worker/routes/notes.ts', 'smoke', 'smoke'],
    ['src/server/index.ts', 'smoke', 'smoke'],
    ['docs/protocol/PROTOCOL.md', 'none', 'none'],
  ])('%s routes android=%s desktop=%s', (file, android, desktop) => {
    expect(classify([file])).toMatchObject({ android_tier: android, desktop_tier: desktop })
  })

  it('marks every feature file shipped into the Android test APK as a direct FULL input', () => {
    const gradle = readFileSync(join(ROOT, 'apps/android/app/build.gradle.kts'), 'utf8')
    const sources = [...gradle.matchAll(/from\("\$\{rootProject\.projectDir\}\/\.\.\/\.\.\/(packages\/test-specs\/features\/[^"]+)"\)/g)].map(m => join(ROOT, m[1]!))
    expect(sources.length).toBeGreaterThan(0)
    const shipped = sources.flatMap(path => statSync(path).isDirectory() ? featureFiles(path) : [path])
    expect(shipped.length).toBeGreaterThan(0)
    for (const path of shipped) {
      expect(classify([relative(ROOT, path)]).android_tier, relative(ROOT, path)).toBe('full')
    }
  })

  it('a direct input anywhere in a mixed diff wins over backend smoke eligibility', () => {
    expect(classify(['apps/worker/routes/notes.ts', 'apps/android/app/build.gradle.kts'])).toMatchObject({
      android_tier: 'full', desktop_tier: 'smoke',
    })
    expect(classify(['apps/worker/routes/notes.ts', 'src/client/lib/api.ts'])).toMatchObject({
      android_tier: 'smoke', desktop_tier: 'full',
    })
  })
})

describe('stage 2 workflow execution and wall-time ceiling (#3802)', () => {
  const ciText = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  const ci = parseYaml(ciText) as { jobs: Record<string, { 'timeout-minutes'?: unknown; steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }> }> }
  const playwright = readFileSync(join(ROOT, 'playwright.config.ts'), 'utf8')

  it('uses the existing required jobs, with explicit real full and smoke commands and attribution', () => {
    expect(ciText).toContain('check_job "android-e2e"')
    expect(ciText).toContain('check_job "e2e"')
    expect(ciText).toContain('check_job "desktop-e2e"')
    for (const [job, step, full, reduced] of [
      ['e2e', 'Run E2E tests', '--project=bootstrap --project=bdd ', '--project=bootstrap --project=bdd-smoke '],
      ['desktop-e2e', 'Run desktop E2E tests', '--project=bootstrap --project=chromium', 'bunx playwright test --project=chromium-smoke\n'],
    ] as const) {
      const run = ci.jobs[job]?.steps?.find(s => s.name === step)?.run ?? ''
      expect(run).toContain(full)
      expect(run).toContain(reduced)
      expect(run).toContain('DESKTOP_TIER')
      expect(run).toContain('GITHUB_STEP_SUMMARY')
    }
    expect(playwright).toContain('name: "bdd-smoke"')
    expect(playwright).toContain('name: "chromium-smoke"')
    expect(playwright).toContain('@desktop and @smoke')
  })

  it.each(['smoke', 'full', 'unexpected'])('executes both desktop command branches with tier=%s and falls back safely', tier => {
    for (const [job, step, project] of [
      ['e2e', 'Run E2E tests', tier === 'smoke' ? 'bdd-smoke' : 'bdd'],
      ['desktop-e2e', 'Run desktop E2E tests', tier === 'smoke' ? 'chromium-smoke' : 'chromium'],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'desktop-smoke-command-'))
      const calls = join(dir, 'calls')
      const summary = join(dir, 'summary')
      writeFileSync(calls, '')
      writeFileSync(summary, '')
      writeFileSync(join(dir, 'bunx'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$CALLS"\n')
      chmodSync(join(dir, 'bunx'), 0o755)
      const run = ci.jobs[job]?.steps?.find(s => s.name === step)?.run
        ?.replaceAll('${{ matrix.shard }}', '1')
        .replaceAll('${{ strategy.job-total }}', '4') ?? ''
      execFileSync('bash', ['-e', '-o', 'pipefail', '-c', run], {
        cwd: ROOT,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}`, CALLS: calls, GITHUB_STEP_SUMMARY: summary, DESKTOP_TIER: tier },
      })
      expect(readFileSync(calls, 'utf8')).toContain(`--project=${project}`)
      expect(readFileSync(summary, 'utf8')).toContain(`tier=${tier === 'smoke' ? 'smoke' : 'full'}`)
    }
  })

  it('retains the M1 probe gate and passes a real Cucumber smoke tag filter', () => {
    const android = ci.jobs['android-e2e']
    const collect = android?.steps?.find(s => s.name === 'Collect @android feature files for this shard')?.run ?? ''
    const write = android?.steps?.find(s => s.name === 'Write emulator test script')?.run ?? ''
    expect(collect).toContain('ANDROID_TIER')
    expect(collect).toContain('@smoke')
    expect(write).toContain('cucumberTags')
    expect(write).toContain('connectedDebugAndroidTest')
    const runner = readFileSync(join(ROOT, 'apps/android/app/src/androidTest/java/org/llamenos/hotline/CucumberHiltRunner.kt'), 'utf8')
    expect(runner).toContain('arguments.getString("cucumberTags")')
    expect(runner).toContain('arguments.getString("cucumber.filter.tags")')
    expect(runner).toContain('arguments.putString("cucumber.filter.tags", tags)')
    expect(readFileSync(join(ROOT, 'apps/android/app/build.gradle.kts'), 'utf8')).toContain('finalizedBy(m1ProbeGate)')
    const probes = readFileSync(join(ROOT, 'apps/android/app/src/androidTest/m1-probe-required.txt'), 'utf8')
    for (const flow of ['auth', 'hubs', 'notesCreate', '+notesAfterRestart', 'calls', 'shifts']) {
      expect(probes.split('\n').some(line => line === flow || line.startsWith(`${flow} `) || line === `+${flow}`)).toBe(true)
    }
  })

  it('runs the real Android selector on every shard, with no empty or unknown-tier narrowing', () => {
    const collect = ci.jobs['android-e2e']?.steps?.find(s => s.name === 'Collect @android feature files for this shard')?.run ?? ''
    const smokeFiles = new Set<string>()
    for (const tier of ['smoke', 'full', 'unexpected']) {
      for (let shard = 0; shard < 4; shard++) {
        const dir = mkdtempSync(join(tmpdir(), 'android-smoke-selector-'))
        const output = join(dir, 'output')
        const summary = join(dir, 'summary')
        writeFileSync(output, '')
        writeFileSync(summary, '')
        const script = collect.replaceAll('${{ matrix.shard }}', String(shard)).replaceAll('${{ strategy.job-total }}', '4')
        execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
          cwd: ROOT,
          env: { ...process.env, ANDROID_TIER: tier, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
        })
        const values = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
        const features = (values.features ?? '').split(',').filter(Boolean)
        expect(features.length).toBeGreaterThan(0)
        expect(values.tags ?? '').toBe(tier === 'smoke' ? '@android and @smoke and not @backend and not @wip and not @fixme and not @requires-camera and not @requires-live-calls' : '')
        if (tier === 'smoke') {
          features.forEach(file => smokeFiles.add(file))
          const selected = smoke('android').filter(s => features.includes(`features/${s.file}`))
          expect(selected.length).toBeGreaterThan(0)
        }
      }
    }
    for (const required of REQUIRED.android) {
      expect(smokeFiles).toContain(`features/${required.split(' :: ')[0]}`)
    }
  })

  it('caps each smoke job at 40 percent of its full-suite timeout and fails closed to FULL', () => {
    expect(ci.jobs.e2e?.['timeout-minutes']).toBe("${{ needs.changes.outputs.desktop_tier == 'smoke' && 12 || 30 }}")
    expect(ci.jobs['desktop-e2e']?.['timeout-minutes']).toBe("${{ needs.changes.outputs.desktop_tier == 'smoke' && 18 || 45 }}")
    expect(ci.jobs['android-e2e']?.['timeout-minutes']).toBe("${{ needs.changes.outputs.android_tier == 'smoke' && 18 || 45 }}")
  })
})
