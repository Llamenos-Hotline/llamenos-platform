import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/**
 * Rail for #3483: `docker-stable` gates the release on the image's fixable
 * vulnerabilities BEFORE anything is published, and tracks nothing in code
 * scanning.
 *
 * What it replaced: Trivy ran after the image was pushed, attested and
 * signed, with exit code 0, so a release with a fixable critical CVE shipped;
 * its SARIF upload was a frozen per-release snapshot that never re-ran,
 * double-counted the `app` image security-audit.yml's `image-scan` leg
 * already tracks, and was the only reason the job held `security-events:
 * write` next to `packages: write` and `id-token: write`.
 *
 * Both halves are order/shape properties of the workflow, so the rail reads
 * the real YAML. The MUTATION tests apply the exact regression to a copy of
 * the parsed job ("audit gates by breaking them") and assert the same
 * predicate rejects it.
 */

interface Step {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
  'continue-on-error'?: boolean
}
interface Job {
  permissions?: Record<string, string>
  steps: Step[]
}

function load(file: string): { jobs: Record<string, Job> } {
  return parseYaml(readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8'))
}

const trivy = (s: Step) => (s.uses ?? '').startsWith('aquasecurity/trivy-action@')
/** The step that puts the release on GHCR. The build's own push goes to a
 *  job-local registry (release-tested-image.test.ts owns that). */
const publishes = (s: Step) => (s.run ?? '').includes('imagetools create')

/** Returns every defect of a docker-stable job; empty means the rail holds. */
function defects(job: Job): string[] {
  const out: string[] = []
  if (job.steps.some((s) => (s.uses ?? '').startsWith('github/codeql-action/upload-sarif@'))) {
    out.push('has an upload-sarif step')
  }
  if (job.permissions?.['security-events'] !== undefined) {
    out.push('holds a security-events permission')
  }
  const publish = job.steps.findIndex(publishes)
  const gates = job.steps.map((s, i) => (trivy(s) ? i : -1)).filter((i) => i >= 0)
  if (publish < 0) out.push('has no publishing step')
  if (gates.length === 0) out.push('has no Trivy step')
  for (const i of gates) {
    const s = job.steps[i]!
    if (publish >= 0 && i > publish) out.push(`Trivy step "${s.name}" runs after the publish`)
    if (String(s.with?.['exit-code']) !== '1') out.push(`Trivy step "${s.name}" does not fail the job`)
    if (s.with?.['ignore-unfixed'] !== true) out.push(`Trivy step "${s.name}" does not ignore unfixed CVEs`)
    if (s.with?.severity !== 'CRITICAL,HIGH') out.push(`Trivy step "${s.name}" is not CRITICAL,HIGH`)
    if (s['continue-on-error'] === true) out.push(`Trivy step "${s.name}" tolerates failure`)
  }
  return out
}

const dockerStable = (): Job => load('release.yml').jobs['docker-stable']!

describe('rail: docker-stable gates before publish and uploads nothing to code scanning (#3483)', () => {
  it('holds no defect', () => {
    expect(defects(dockerStable())).toEqual([])
  })

  it('scans the smoke image, which is the one that was just tested', () => {
    const job = dockerStable()
    const gate = job.steps.find(trivy)!
    expect(String(gate.with?.['image-ref'])).toContain('llamenos-release-smoke')
  })

  it('MUTATION: moving the Trivy step after the publish is caught', () => {
    const job = dockerStable()
    const idx = job.steps.findIndex(trivy)
    const [gate] = job.steps.splice(idx, 1)
    job.steps.push(gate!)
    expect(defects(job).join('\n')).toMatch(/runs after the publish/)
  })

  it('MUTATION: reintroducing upload-sarif or security-events is caught', () => {
    const job = dockerStable()
    job.steps.push({ uses: 'github/codeql-action/upload-sarif@deadbeef' })
    job.permissions = { ...job.permissions, 'security-events': 'write' }
    const found = defects(job).join('\n')
    expect(found).toMatch(/upload-sarif/)
    expect(found).toMatch(/security-events/)
  })

  it('MUTATION: a gate that no longer fails the job is caught', () => {
    const job = dockerStable()
    job.steps.find(trivy)!.with!['exit-code'] = '0'
    expect(defects(job).join('\n')).toMatch(/does not fail the job/)
  })
})

describe('rail: security-audit image scan uploads only actionable CVEs (#3483)', () => {
  const sarifStep = () =>
    load('security-audit.yml').jobs['image-scan']!.steps.find(
      (s) => trivy(s) && s.with?.format === 'sarif',
    )!

  it('limits the SARIF to fixable MEDIUM and above', () => {
    const w = sarifStep().with!
    expect(w.severity).toBe('CRITICAL,HIGH,MEDIUM')
    expect(w['limit-severities-for-sarif']).toBe(true)
    expect(w['ignore-unfixed']).toBe(true)
    expect(String(w['exit-code'])).toBe('0')
  })

  it('keeps the fixable-CRITICAL and fixable-HIGH OS gates', () => {
    const gates = load('security-audit.yml').jobs['image-scan']!.steps.filter(
      (s) => trivy(s) && String(s.with?.['exit-code']) === '1',
    )
    expect(gates.map((g) => g.with?.severity)).toEqual(['CRITICAL', 'CRITICAL,HIGH'])
    expect(gates.every((g) => g.with?.['ignore-unfixed'] === true)).toBe(true)
  })

  it('publishes the unfixed table to the job summary and a short-retention artifact', () => {
    const steps = load('security-audit.yml').jobs['image-scan']!.steps
    const raw = readFileSync(join(process.cwd(), '.github', 'workflows', 'security-audit.yml'), 'utf8')
    expect(raw).toContain('GITHUB_STEP_SUMMARY')
    const art = steps.find((s) => (s.uses ?? '').startsWith('actions/upload-artifact@'))!
    expect(art.with?.['retention-days']).toBeLessThanOrEqual(14)
  })
})
