import { describe, it, expect, afterAll } from 'vitest'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadWorkflow, getJob, getStep, runShellStep,
  type WorkflowJob, type WorkflowStep,
} from './helpers/workflow-shell.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

/**
 * Rail for #3602: the image `docker-stable` publishes is the image it tested.
 *
 * What it replaced: one build was smoked and scanned, then a SECOND build was
 * pushed, with a comment saying a shared cache made them the same image. A
 * cache hit is never guaranteed, and the Dockerfile re-fetches Debian's release
 * files on every build, so the second build could ship layers nothing had run.
 *
 * Now: one build into a job-local candidate registry; the gates run its digest;
 * the same digest is copied to GHCR. The shape half reads the real YAML. The
 * behaviour half executes the real `run:` blocks against a stub `docker`, so a
 * publish step that stopped comparing digests fails here.
 */

const BUILD = 'Build the release image'
const LOAD = 'Load the built digest for the gates'
const PUBLISH = 'Publish the gated digest to GHCR'
const ATTEST = 'Attest image build provenance'
const SIGN = 'Sign container image (keyless)'
const BUILT_DIGEST = '${{ steps.build.outputs.digest }}'

const dockerStable = (): WorkflowJob => getJob(loadWorkflow('release.yml'), 'docker-stable')

const builds = (s: WorkflowStep) =>
  /^docker\/(build-push|bake)-action@/.test(s.uses ?? '') ||
  /\bdocker\s+(buildx\s+)?(build|bake)\b/.test(s.run ?? '')
const writesToARegistry = (s: WorkflowStep) =>
  /\bimagetools\s+create\b|\bdocker\s+push\b|\bcrane\s+(copy|cp|push|tag)\b|\bskopeo\s+copy\b/.test(s.run ?? '')
const isGate = (s: WorkflowStep) =>
  (s.uses ?? '').startsWith('aquasecurity/trivy-action@') || (s.run ?? '').includes('scripts/image-smoke.sh')

/** Every way the job could publish something it did not test; empty means none. */
function defects(job: WorkflowJob): string[] {
  const out: string[] = []
  const buildSteps = job.steps.filter(builds)
  if (buildSteps.length !== 1) out.push(`builds the image ${buildSteps.length} times, not once`)

  if (!job.env?.['CANDIDATE']?.startsWith('localhost:')) out.push('the candidate registry is not job-local')
  const build = getStep(job, BUILD)
  if (!String(build.with?.['tags']).startsWith('${{ env.CANDIDATE }}')) {
    out.push('the build pushes somewhere other than the candidate registry')
  }

  const publishers = job.steps.filter(writesToARegistry)
  if (publishers.length !== 1 || publishers[0]?.name !== PUBLISH) {
    out.push(`"${PUBLISH}" is not the one step that writes an image to a registry`)
  }
  const publishAt = job.steps.findIndex((s) => s.name === PUBLISH)
  const gates = job.steps.filter(isGate)
  if (gates.length !== 3) out.push(`expected two smokes and one scan, found ${gates.length} gates`)
  const gated = getStep(job, LOAD).env?.['IMAGE']
  for (const gate of gates) {
    if (job.steps.indexOf(gate) > publishAt) out.push(`gate "${gate.name}" runs after the publish`)
    if (job.steps.indexOf(gate) < job.steps.findIndex((s) => s.name === LOAD)) {
      out.push(`gate "${gate.name}" runs before the built digest is loaded`)
    }
    const judged = gate.env?.['IMAGE'] ?? gate.with?.['image-ref']
    if (!gated || judged !== gated) out.push(`gate "${gate.name}" judges ${judged}, not the built digest's name`)
  }

  const digests = {
    [LOAD]: getStep(job, LOAD).env?.['DIGEST'],
    [PUBLISH]: getStep(job, PUBLISH).env?.['DIGEST'],
    [ATTEST]: getStep(job, ATTEST).with?.['subject-digest'],
    [SIGN]: getStep(job, SIGN).env?.['DIGEST'],
  }
  for (const [name, digest] of Object.entries(digests)) {
    if (digest !== BUILT_DIGEST) out.push(`"${name}" names ${digest}, not the digest that was built`)
  }
  return out
}

const DIGEST = `sha256:${'a'.repeat(64)}`
const OTHER = `sha256:${'b'.repeat(64)}`
const CANDIDATE = 'localhost:5000/llamenos-release-candidate'
const TAGS = ['ghcr.io/o/r:1.2.3', 'ghcr.io/o/r:1.2', 'ghcr.io/o/r:latest']

/**
 * Runs a real `run:` block with a `docker` that records its arguments and
 * answers `imagetools inspect <tag>` with DIGEST, or OTHER for `driftedTag`.
 */
function runWithStubDocker(script: string, driftedTag = '') {
  const dir = tmpDir('stub-docker-')
  const log = join(dir, 'calls')
  writeFileSync(log, '')
  writeFileSync(
    join(dir, 'docker'),
    `#!/usr/bin/env bash
echo "$*" >> "${log}"
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  if [ "$4" = "${driftedTag}" ]; then echo "${OTHER}"; else echo "${DIGEST}"; fi
fi
`,
  )
  chmodSync(join(dir, 'docker'), 0o755)
  const r = runShellStep(script, {
    PATH: `${dir}:${process.env['PATH'] ?? ''}`,
    CANDIDATE,
    DIGEST,
    IMAGE: 'llamenos-release-smoke:abc',
    RELEASE_TAGS: TAGS.join('\n'),
  })
  return { ...r, calls: readFileSync(log, 'utf8').trim().split('\n') }
}

const runOf = (name: string): string => {
  const { run } = getStep(dockerStable(), name)
  if (!run) throw new Error(`"${name}" has no run block — the parser must not pass vacuously`)
  return run
}

describe('rail: docker-stable publishes the image it tested (#3602)', () => {
  it('holds no defect', () => {
    expect(defects(dockerStable())).toEqual([])
  })

  it('gates the built digest itself: pulls it by digest and names that', () => {
    const r = runWithStubDocker(runOf(LOAD))
    expect(r.status, r.stderr).toBe(0)
    expect(r.calls).toEqual([
      `pull ${CANDIDATE}@${DIGEST}`,
      `tag ${CANDIDATE}@${DIGEST} llamenos-release-smoke:abc`,
    ])
  })

  it('copies that digest byte-for-byte to every release tag', () => {
    const r = runWithStubDocker(runOf(PUBLISH))
    expect(r.status, r.stderr + r.stdout).toBe(0)
    expect(r.calls[0]).toBe(
      `buildx imagetools create --prefer-index=false ${TAGS.map((t) => `--tag ${t}`).join(' ')} ${CANDIDATE}@${DIGEST}`,
    )
    expect(r.calls.slice(1).map((c) => c.split(' ')[3])).toEqual(TAGS)
  })

  it.each(TAGS)('fails the release when %s resolves to another digest', (tag) => {
    const r = runWithStubDocker(runOf(PUBLISH), tag)
    expect(r.status).not.toBe(0)
    expect(r.stdout).toContain(`::error::${tag} resolves to ${OTHER}`)
  })

  it('MUTATION: a second build is caught', () => {
    const job = dockerStable()
    job.steps.push({ uses: 'docker/build-push-action@deadbeef', with: {} })
    expect(defects(job).join('\n')).toMatch(/builds the image 2 times/)
  })

  it('MUTATION: publishing before the gates is caught', () => {
    const job = dockerStable()
    const [publish] = job.steps.splice(job.steps.findIndex((s) => s.name === PUBLISH), 1)
    job.steps.splice(job.steps.findIndex(isGate), 0, publish!)
    expect(defects(job).join('\n')).toMatch(/runs after the publish/)
  })

  it('MUTATION: a gate pointed at some other image is caught', () => {
    const job = dockerStable()
    job.steps.find(isGate)!.env = { IMAGE: 'llamenos-other:latest' }
    expect(defects(job).join('\n')).toMatch(/not the built digest's name/)
  })

  it('MUTATION: signing a digest other than the built one is caught', () => {
    const job = dockerStable()
    getStep(job, SIGN).env = { DIGEST: '${{ steps.other.outputs.digest }}' }
    expect(defects(job).join('\n')).toMatch(/not the digest that was built/)
  })
})
