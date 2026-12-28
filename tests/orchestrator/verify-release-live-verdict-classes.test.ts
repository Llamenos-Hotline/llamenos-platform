import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { parse as parseYaml } from 'yaml'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'

afterAll(cleanupTmpDirs)

/**
 * Rail for verify-release-live keeping "the check could not run" apart from
 * "the release is broken".
 *
 * Three runs in a row went red with an unusable Play credential, reported as
 * `SURFACE BROKEN: Play internal track` — the same words a genuinely missing
 * build gets. A bad credential says nothing about the release, and a broken
 * release is not fixed by changing a credential, so each needs its own
 * verdict. Both still FAIL: an unchecked surface is never green.
 *
 * The Summary and Play query scripts are executed for real, so this checks
 * shell behaviour rather than YAML text.
 */

const WORKFLOWS = join(process.cwd(), '.github', 'workflows')
const VERIFY_YML = join(WORKFLOWS, 'verify-release-live.yml')
const SURFACES_JSON = join(WORKFLOWS, 'verify-release-live.surfaces.json')

interface Step {
  id?: string
  name?: string
  if?: string
  uses?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
  run?: string
}
interface Job {
  permissions?: Record<string, string>
  outputs?: Record<string, string>
  steps: Step[]
}
const text = readFileSync(VERIFY_YML, 'utf8')
const doc = parseYaml(text) as {
  on: { workflow_dispatch: { inputs: Record<string, unknown> } }
  permissions: Record<string, string>
  jobs: Record<string, Job>
}

function step(jobId: string, stepId: string): Step {
  const s = job(jobId).steps.find((st) => st.id === stepId)
  if (!s) throw new Error(`no step "${stepId}" in job "${jobId}" — the rail must not pass vacuously`)
  return s
}

function job(id: string): Job {
  const j = doc.jobs[id]
  if (!j) throw new Error(`no "${id}" job in verify-release-live.yml — the rail must not pass vacuously`)
  return j
}

function reportScript(): string {
  const s = job('report').steps.find((st) => st.run?.includes('Internal Availability'))
  if (!s?.run) throw new Error('no Summary step that reports Internal Availability — the rail must not pass vacuously')
  return s.run
}

type Result = 'success' | 'failure' | 'skipped'
interface SurfaceNeed {
  result: Result
  outputs?: Record<string, string>
}

/** Runs the real Summary script against `needs` built from `surfaces`. */
function runSummary(surfaces: Record<string, SurfaceNeed>): { status: number | null; out: string } {
  const dir = tmpDir('vrl-summary-')
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
  copyFileSync(SURFACES_JSON, join(dir, '.github', 'workflows', 'verify-release-live.surfaces.json'))
  const script = join(dir, 'report.sh')
  writeFileSync(script, reportScript())

  const ids = ['desktop-installer', 'play-track', 'testflight', 'desktop-updater', 'container-image']
  const needs: Record<string, unknown> = {
    config: {
      result: 'success',
      outputs: Object.fromEntries(ids.map((id) => [id, id in surfaces ? 'true' : 'false'])),
    },
  }
  for (const id of ids) needs[id] = surfaces[id] ?? { result: 'skipped', outputs: {} }

  const r = spawnSync('bash', [script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      NEEDS_JSON: JSON.stringify(needs),
      OVERRIDE: '',
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
    },
  })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}

describe('verify-release-live: a malformed credential is UNVERIFIED, never "broken", and never green', () => {
  it('play-track exposes its failure class to the Summary', () => {
    expect(job('play-track').outputs?.['failure-class']).toBe('${{ steps.query.outputs.failure-class }}')
    const query = job('play-track').steps.find((s) => s.id === 'query')
    expect(query?.run).toContain('failure-class=credential')
  })

  it('a credential failure fails the aggregate as NOT VERIFIED, not as BROKEN', () => {
    const r = runSummary({
      'desktop-installer': { result: 'success' },
      'play-track': { result: 'failure', outputs: { 'failure-class': 'credential' } },
    })
    expect(r.status).toBe(1)
    expect(r.out).toContain('NOT VERIFIED')
    expect(r.out).toContain('play-track')
    expect(r.out).not.toContain('BROKEN')
  })

  it('any other failure is still BROKEN', () => {
    const r = runSummary({
      'desktop-installer': { result: 'success' },
      'play-track': { result: 'failure', outputs: {} },
    })
    expect(r.status).toBe(1)
    expect(r.out).toContain('BROKEN: play-track=failure')
    expect(r.out).not.toContain('NOT VERIFIED')
  })

  it('both classes are reported side by side when both happen', () => {
    const r = runSummary({
      'play-track': { result: 'failure', outputs: { 'failure-class': 'credential' } },
      'container-image': { result: 'failure', outputs: {} },
    })
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/NOT VERIFIED[^\n]*play-track/)
    expect(r.out).toContain('BROKEN: container-image=failure')
  })

  // MUTATION: the class only downgrades the LABEL. A `credential` class on a
  // job that did not fail (it cannot happen, but a broken wiring could make it
  // look that way) must not turn a cancelled run into anything but a failure.
  it('MUTATION: a cancelled surface carrying the credential class is still BROKEN', () => {
    const r = runSummary({
      'play-track': { result: 'skipped', outputs: { 'failure-class': 'credential' } },
    })
    expect(r.status).toBe(1)
    expect(r.out).toContain('BROKEN: play-track=skipped')
  })

  it('all required surfaces green is the only way to exit 0', () => {
    const r = runSummary({
      'desktop-installer': { result: 'success' },
      'play-track': { result: 'success' },
      'container-image': { result: 'success' },
    })
    expect(r.status).toBe(0)
    expect(r.out).toContain('3 required surface(s) verified live')
  })
})

describe('verify-release-live container-image surface: one list of addresses, and private told apart from missing', () => {
  const run = job('container-image').steps.map((s) => s.run ?? '').join('\n')
  const checker = readFileSync(join(process.cwd(), '.github', 'scripts', 'verify-image-registries.sh'), 'utf8')

  // The list is surfaces.json's; that it equals what the site advertises, and
  // that its first entry is what docker-stable pushes to, is asserted in
  // release-ghcr-publish.test.ts. Reading the site's config from here instead
  // would be a second copy of the address.
  it('probes the registries surfaces.json lists — not a second copy read from the site', () => {
    expect(run).toContain('.surfaces["container-image"].registries[]')
    expect(run).not.toContain('site/src/config.ts')
  })

  it('names "private" and "never published" as different causes', () => {
    expect(checker).toMatch(/UNAUTHORIZED\)[\s\S]*PRIVATE/)
    expect(checker).toMatch(/DENIED\)[\s\S]*never published/)
  })
})

describe('local Play publishing reads no key file', () => {
  it.each(['Appfile', 'Fastfile'])('apps/android/fastlane/%s configures no json_key', (name) => {
    const code = readFileSync(join(process.cwd(), 'apps', 'android', 'fastlane', name), 'utf8').replace(/^\s*#.*$/gm, '')
    expect(code).not.toMatch(/json_key/)
  })
})

describe('verify-release-live play-track: a federated token, never a key', () => {
  it('only play-track may mint an OIDC token', () => {
    expect(doc.permissions).toEqual({ contents: 'read' })
    expect(job('play-track').permissions).toEqual({ contents: 'read', 'id-token': 'write' })
    const others = Object.entries(doc.jobs).filter(([id]) => id !== 'play-track')
    for (const [id, j] of others) expect(j.permissions?.['id-token'], id).toBeUndefined()
  })

  it('reads no stored Play key, and no dispatch input accepts a credential', () => {
    expect(text).not.toMatch(/secrets\.PLAY_|credentials_json|inputs\.[a-z_]*(key|service_account|secret|token)/)
    expect(Object.keys(doc.on.workflow_dispatch.inputs).filter((k) => /key|service_account|secret|token/.test(k))).toEqual([])
  })

  it('asks for a token from the two repository variables, writing no credential file', () => {
    const auth = step('play-track', 'auth')
    expect(auth.uses).toMatch(/^google-github-actions\/auth@[0-9a-f]{40}$/)
    expect(auth.with).toEqual({
      workload_identity_provider: '${{ vars.PLAY_WIF_PROVIDER }}',
      service_account: '${{ vars.PLAY_SERVICE_ACCOUNT_EMAIL }}',
      token_format: 'access_token',
      access_token_scopes: 'https://www.googleapis.com/auth/androidpublisher',
      create_credentials_file: false,
      export_environment_variables: false,
    })
  })

  it('never sends a real token to an overridden API base URL', () => {
    expect(step('play-track', 'auth').if).toContain("inputs.play_api_base_url == ''")
    expect(step('play-track', 'query').env?.['PLAY_ACCESS_TOKEN']).toBe(
      "${{ inputs.play_api_base_url != '' && 'fixture-token' || steps.auth.outputs.access_token }}",
    )
  })
})

describe('verify-release-live play-track query: the real script against a fixture Play API', () => {
  let answer: { status: number; body: unknown } = { status: 200, body: {} }
  let seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    res.writeHead(answer.status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(answer.body))
  })
  let base = ''
  beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => {
    server.close()
  })

  const releases = (...codes: number[]) => ({
    releases: codes.map((versionCode) => ({ activeArtifacts: [{ versionCode }] })),
  })

  async function query(env: Record<string, string> = {}) {
    seen = []
    const dir = tmpDir('vrl-play-')
    const script = join(dir, 'query.sh')
    const output = join(dir, 'output')
    writeFileSync(script, step('play-track', 'query').run ?? '')
    writeFileSync(output, '')
    const child = spawn('bash', [script], {
      cwd: process.cwd(),
      env: {
        PATH: process.env['PATH'] ?? '',
        TMPDIR: dir,
        GITHUB_OUTPUT: output,
        PLAY_API_BASE: base,
        PLAY_ACCESS_TOKEN: 'test-token',
        PLAY_WIF_PROVIDER: 'projects/1/locations/global/workloadIdentityPools/p/providers/p',
        PLAY_SERVICE_ACCOUNT_EMAIL: 'checker@example.iam.gserviceaccount.com',
        EXPECTED_VC: '42',
        EXPECTED_TAG: 'v1.2.3-android',
        ...env,
      },
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const status = await new Promise<number | null>((done) => child.on('close', done))
    return { status, out, unverified: readFileSync(output, 'utf8').includes('failure-class=credential') }
  }

  it('is green when the highest versionCode on the track matches, with one read and no edit', async () => {
    answer = { status: 200, body: releases(41, 42) }
    const r = await query()
    expect(r.out).toContain('OK: Play internal track versionCode matches')
    expect(r.status).toBe(0)
    expect(seen).toEqual([
      'GET /androidpublisher/v3/applications/org.llamenos.hotline/tracks/internal/releases Bearer test-token',
    ])
  })

  it.each([
    ['a different versionCode', releases(41), 'live versionCode 41 != expected 42'],
    ['an empty track', {}, 'no releases/versionCodes on the internal track'],
  ])('reports %s as a broken release', async (_, body, message) => {
    answer = { status: 200, body }
    const r = await query()
    expect(r.status).toBe(1)
    expect(r.out).toContain(`SURFACE BROKEN: Play internal track — ${message}`)
    expect(r.unverified).toBe(false)
  })

  it.each([
    ['PLAY_WIF_PROVIDER', { PLAY_WIF_PROVIDER: '' }, 'variable PLAY_WIF_PROVIDER is unset'],
    ['PLAY_SERVICE_ACCOUNT_EMAIL', { PLAY_SERVICE_ACCOUNT_EMAIL: '' }, 'variable PLAY_SERVICE_ACCOUNT_EMAIL is unset'],
    ['a refused exchange', {}, 'Google issued no access token'],
  ])('is UNVERIFIED without a token (%s), and asks Play nothing', async (_, env, message) => {
    answer = { status: 200, body: releases(42) }
    const r = await query({ ...env, PLAY_ACCESS_TOKEN: '' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('UNVERIFIED (credential)')
    expect(r.out).toContain(message)
    expect(r.unverified).toBe(true)
    expect(seen).toEqual([])
  })

  it.each([401, 403])('is UNVERIFIED when Play answers %i', async (status) => {
    answer = { status, body: { error: { message: 'The caller does not have permission' } } }
    const r = await query()
    expect(r.status).toBe(1)
    expect(r.out).toContain(`HTTP ${status}`)
    expect(r.out).toContain('The caller does not have permission')
    expect(r.unverified).toBe(true)
  })

  it.each([404, 500])('fails, without blaming the credential, when Play answers %i', async (status) => {
    answer = { status, body: {} }
    const r = await query()
    expect(r.status).toBe(1)
    expect(r.out).toContain('CHECK FAILED')
    expect(r.unverified).toBe(false)
  })
})
