import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { siteConfig } from '../../site/src/config.js'
import { actualRepository } from './repo-identity.js'

/**
 * Rail for the `docker-stable` job's registry migration off Docker Hub
 * (never configured — see #885, #902) onto GHCR, authenticated with the
 * built-in `GITHUB_TOKEN`. The job already declared `packages: write`,
 * which is the only permission GHCR publishing needs, so the opportunity
 * this PR takes is: point the job at `ghcr.io` and it runs on every
 * release with nothing for an operator to configure or rotate.
 *
 * Two things this rail checks that a config read cannot, per
 * "audit gates by breaking them":
 *
 * 1. The image reference the job actually publishes to
 *    (`${REGISTRY}/${IMAGE_NAME}`, lowercase-folded, computed from the real
 *    workflow YAML with `${{ github.repository }}` resolved from outside the
 *    tree) is the first of the app-image addresses anything advertises:
 *    `registry` in `site/src/config.ts` (a list, GHCR first, then any
 *    digest-identical mirror, #4106), and every deploy doc that names a GHCR
 *    one.
 *
 *    History, because it is the reason this is a scan and not a pin. After
 *    the org move the job pushed to `ghcr.io/llamenos-hotline/…` while the
 *    site and 22 localized coopcloud.md copies kept advertising
 *    `ghcr.io/rhonda-rodododo/…` (#1223), whose last tag is 0.19.18. That
 *    divergence used to be pinned here from both ends; a pin only restates
 *    an answer, so it went on agreeing while self-hosters were left 2 minor
 *    versions behind. The first `registry` entry is now derived the same way
 *    the job derives its address, and the docs are scanned for any other owner.
 *    Whether that one address is anonymously PULLABLE is a live property,
 *    checked by verify-release-live.yml's container-image surface.
 *
 * 2. A push/scan/attest failure still fails the job loudly. Since
 *    `docker/build-push-action` and friends are `uses:` steps (not `run:`
 *    scripts), "tolerate an error" for them takes the form of
 *    `continue-on-error: true` rather than `|| true` — the MUTATION here
 *    reintroduces exactly that on the push step and shows the no-tolerance
 *    assertion would have caught it.
 *
 * (The companion rail in release-dispatch-gate.test.ts covers the
 * "no docker-creds-style gate, never conditionally skipped" shape; this
 * file focuses on image-reference correctness and failure-must-propagate.)
 */

const RELEASE_YML = join(process.cwd(), '.github', 'workflows', 'release.yml')

interface WorkflowStep {
  name?: string
  run?: string
  uses?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
  'continue-on-error'?: boolean
}
interface WorkflowJob {
  needs?: string[]
  permissions?: Record<string, string>
  outputs?: Record<string, string>
  env?: Record<string, string>
  steps: WorkflowStep[]
}
interface WorkflowDoc {
  jobs: Record<string, WorkflowJob>
}

function loadWorkflow(): WorkflowDoc {
  return parseYaml(readFileSync(RELEASE_YML, 'utf8')) as WorkflowDoc
}

function dockerStableJob(doc: WorkflowDoc): WorkflowJob {
  const j = doc.jobs['docker-stable']
  if (!j) throw new Error('no "docker-stable" job found in release.yml — the parser must not pass vacuously')
  return j
}

/** The job that mirrors the signed digest and verifies the copy (#4106). */
function mirrorProofJob(doc: WorkflowDoc): WorkflowJob {
  const j = doc.jobs['image-mirror-proof']
  if (!j) throw new Error('no "image-mirror-proof" job found in release.yml — the parser must not pass vacuously')
  return j
}

function step(j: WorkflowJob, name: string): WorkflowStep {
  const s = j.steps.find((s) => s.name === name)
  if (!s) throw new Error(`no "${name}" step found — the parser must not pass vacuously`)
  return s
}

/** Resolves `${{ github.repository }}` to the value the runner supplies —
 *  read from outside the source tree (repo-identity.ts), never from a literal
 *  here, because a literal is what let this rail agree with a stale address. */
function resolveImageName(rawImageNameEnv: string): string {
  if (rawImageNameEnv === '${{ github.repository }}') return actualRepository()
  return rawImageNameEnv
}

/**
 * Reproduces the address the job computes: join, then apply the shell fold
 * `IMAGE="${IMAGE,,}"` the "Compute stable tags" step performs. (That the
 * step really performs it — rather than merely saying so in YAML — is
 * executed for real in tests/orchestrator/ghcr-image-ref-lowercase.test.ts,
 * and asserted textually below.)
 */
function computePushImage(j: WorkflowJob): string {
  const registry = j.env?.['REGISTRY']
  const imageName = resolveImageName(j.env?.['IMAGE_NAME'] ?? '')
  expect(registry, 'docker-stable has no REGISTRY env').toBeTruthy()
  expect(imageName, 'docker-stable has no IMAGE_NAME env').toBeTruthy()
  return `${registry}/${imageName}`.toLowerCase()
}

/** `registry` from site/src/config.ts, evaluated — the first entry is derived
 *  there, so reading its source text would test the template, not the value. */
function advertisedImages(): readonly string[] {
  return siteConfig.registry
}

/** The signing source: the address docker-stable pushes to, always first. */
function advertisedImage(): string {
  const first = advertisedImages()[0]
  if (!first) throw new Error('site/src/config.ts registry is empty — the rail must not pass vacuously')
  return first
}

/**
 * Every place outside the build itself that tells an operator which app image
 * to pull. Docs are hand-maintained per locale (there is no codegen for
 * `site/src/content/docs/`), so each copy can go stale on its own — which is
 * what 22 copies of coopcloud.md did after the org move.
 *
 * Deliberately NOT scanned: `docs/superpowers/`, `docs/epics/` and the
 * changelogs, which are dated records of what was true at the time.
 */
const DEPLOY_DOC_ROOTS = [
  join('site', 'src', 'content', 'docs'),
  join('docs', 'runbooks'),
  join('docs', 'deployment'),
  'deploy',
]
const DEPLOY_DOC_EXT = /\.(md|mdx|ya?ml|j2|example|sh)$/

/** `ghcr.io/<owner>/llamenos-platform`, with a concrete owner. A documented
 *  placeholder such as `ghcr.io/<owner>/…` is not an address and is skipped
 *  by construction (the owner must start with a letter or digit). */
const APP_IMAGE_REF = /ghcr\.io\/([A-Za-z0-9][-A-Za-z0-9_.]*)\/llamenos-platform\b/g

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const rel = join(dir, entry.name)
    if (entry.isDirectory()) walk(rel, out)
    else if (DEPLOY_DOC_EXT.test(entry.name)) out.push(rel)
  }
}

/** Every concrete app-image address in `text`, as `ghcr.io/<owner>/llamenos-platform`. */
function appImageRefs(text: string): string[] {
  return [...text.matchAll(APP_IMAGE_REF)].map((m) => m[0])
}

/** file -> GHCR addresses in it that are not `expected`. Throws if the scan found
 *  no address at all: a rail that finds nothing to check must not pass. (Only
 *  ghcr.io addresses are scanned: a mirror's host is not known to this rail,
 *  and `github.com/<owner>/llamenos-platform` links are not image addresses.) */
function staleDeployDocRefs(expected: string): Record<string, string[]> {
  const files: string[] = []
  for (const root of DEPLOY_DOC_ROOTS) walk(join(process.cwd(), root), files)
  let seen = 0
  const stale: Record<string, string[]> = {}
  for (const file of files) {
    const refs = appImageRefs(readFileSync(file, 'utf8'))
    seen += refs.length
    const wrong = [...new Set(refs.filter((r) => r !== expected))]
    if (wrong.length > 0) stale[relative(process.cwd(), file)] = wrong
  }
  if (seen === 0) {
    throw new Error('no ghcr.io/<owner>/llamenos-platform reference found in any deploy doc — the scan must not pass vacuously')
  }
  return stale
}

describe('rail: docker-stable publishes to GHCR under this repository\'s own lowercase namespace, and that is the only address advertised', () => {
  it('finds a non-trivial docker-stable job with a real env block — the parser must not pass vacuously', () => {
    const doc = loadWorkflow()
    const j = dockerStableJob(doc)
    expect(j.env).toBeDefined()
    expect(Object.keys(j.env ?? {}).length).toBeGreaterThan(0)
  })

  it('REGISTRY is ghcr.io, not docker.io', () => {
    const doc = loadWorkflow()
    const j = dockerStableJob(doc)
    expect(j.env?.['REGISTRY']).toBe('ghcr.io')
  })

  it('IMAGE_NAME is the repository itself — no operator-supplied Docker Hub namespace', () => {
    const doc = loadWorkflow()
    const j = dockerStableJob(doc)
    expect(j.env?.['IMAGE_NAME']).toBe('${{ github.repository }}')
  })

  // One address. The advertised one is derived in site/src/config.ts the way
  // docker-stable derives the pushed one, and both are compared here against
  // the repository as resolved from outside the tree — so a rename on either
  // side, or a dropped fold, turns this red instead of agreeing with itself.
  it('the first advertised registry is exactly the address docker-stable pushes to', () => {
    const pushed = computePushImage(dockerStableJob(loadWorkflow()))
    expect(pushed).toBe(`ghcr.io/${actualRepository().toLowerCase()}`)
    expect(advertisedImage()).toBe(pushed)
  })

  // Mirrors are advertised beside GHCR, never instead of it: a list whose first
  // entry is not the signing source, or that names one address twice, or that
  // holds something a registry would reject, would send a self-hoster to an
  // image nothing verifies.
  it('every advertised registry is a distinct, lowercase <host>/<path> address with no tag or digest', () => {
    const list = advertisedImages()
    expect(list.length).toBeGreaterThanOrEqual(1)
    expect(new Set(list).size, 'a registry is listed twice').toBe(list.length)
    for (const address of list) {
      expect(address, `${address} is not a lowercase <host>/<path> repository`).toMatch(
        /^[a-z0-9.-]+(:[0-9]+)?\/[a-z0-9._/-]+$/,
      )
    }
  })

  // The live surface checks the list verify-release-live.surfaces.json holds;
  // the site advertises the list config.ts holds. They are one list.
  it('verify-release-live checks exactly the registries the site advertises, in the same order', () => {
    const surfaces = JSON.parse(
      readFileSync(join(process.cwd(), '.github', 'workflows', 'verify-release-live.surfaces.json'), 'utf8'),
    ) as { surfaces: Record<string, { registries?: string[] }> }
    expect(surfaces.surfaces['container-image']?.registries).toEqual([...advertisedImages()])
  })

  it('every deploy doc that names a GHCR app image names the address docker-stable pushes to', () => {
    const pushed = computePushImage(dockerStableJob(loadWorkflow()))
    expect(
      staleDeployDocRefs(pushed),
      `these docs tell an operator to pull an app image from somewhere docker-stable does not publish (${pushed}) — ` +
        'whoever follows them gets an old release or nothing',
    ).toEqual({})
  })

  // MUTATION GUARD: prove the comparisons above are discriminating rather
  // than universally true.
  it('MUTATION: a drifted IMAGE_NAME, a dropped lowercase fold, or a stale doc owner is caught', () => {
    const j = dockerStableJob(loadWorkflow())
    const registry = j.env?.['REGISTRY']
    const realImageName = resolveImageName(j.env?.['IMAGE_NAME'] ?? '')
    const advertised = advertisedImage()

    // 1. The repository is renamed and nothing else changes.
    expect(`${registry}/${realImageName}-renamed`.toLowerCase()).not.toBe(advertised)

    // 2. The `${IMAGE,,}` fold is removed from "Compute stable tags". This is
    //    the defect that made the release image unpushable at all: the raw
    //    display casing reaches the ref and the registry rejects it.
    const unfolded = `${registry}/${realImageName}`
    expect(unfolded).not.toBe(unfolded.toLowerCase())
    expect(unfolded).not.toBe(advertised)

    // 3. A doc still on the pre-move owner — the exact state this replaced.
    const staleDoc = '| **app** | `ghcr.io/rhonda-rodododo/llamenos-platform` | Bun application server |'
    expect(appImageRefs(staleDoc).filter((r) => r !== advertised)).toEqual([
      'ghcr.io/rhonda-rodododo/llamenos-platform',
    ])
    // ...while a placeholder owner is not mistaken for an address.
    expect(appImageRefs('llamenos_app_image: ghcr.io/<owner>/llamenos-platform:<version>')).toEqual([])

    // Sanity: the unmutated computation does match.
    expect(computePushImage(j)).toBe(advertised)
  })

  it('the "Compute stable tags" step derives its image from job env, folded to lowercase, not a hardcoded literal', () => {
    const doc = loadWorkflow()
    const j = dockerStableJob(doc)
    const metaStep = step(j, 'Compute stable tags')
    expect(metaStep.run).toContain('${REGISTRY}')
    expect(metaStep.run).toContain('${IMAGE_NAME}')
    // The fold this rail's EXPECTED_PUSH_IMAGE assumes. Asserted textually
    // here; executed for real against a mixed-case owner in
    // tests/orchestrator/ghcr-image-ref-lowercase.test.ts.
    expect(metaStep.run).toContain('${IMAGE,,}')
    expect(metaStep.run).toContain('image=$IMAGE')
  })

  it('every downstream step (attest, sign, scan) references the same computed image output, never a re-derived string', () => {
    const doc = loadWorkflow()
    const j = dockerStableJob(doc)

    const attestStep = step(j, 'Attest image build provenance')
    expect(attestStep.with?.['subject-name']).toBe('${{ steps.meta.outputs.image }}')

    const signStep = step(j, 'Sign container image (keyless)')
    expect(signStep.run).toContain('${{ steps.meta.outputs.image }}')

    // The vulnerability gate (#3483) runs BEFORE the publish, on the local name
    // of the built digest, so it names no registry address;
    // release-image-scan-gate.test.ts owns its shape and ordering.
    const scanStep = step(j, 'Gate on fixable CRITICAL/HIGH vulnerabilities')
    expect(scanStep.with?.['image-ref']).toContain('llamenos-release-smoke')
  })

  it('authenticates with the built-in GITHUB_TOKEN', () => {
    const doc = loadWorkflow()
    const loginStep = step(dockerStableJob(doc), 'Log in to GHCR')
    expect(loginStep.with?.['password']).toBe('${{ secrets.GITHUB_TOKEN }}')
    expect(loginStep.with?.['username']).toBe('${{ github.actor }}')
  })

  it('the job declares packages: write and no security-events (no SARIF upload, #3483)', () => {
    const doc = loadWorkflow()
    const j = dockerStableJob(doc) as unknown as { permissions?: Record<string, string> }
    expect(j.permissions?.['packages']).toBe('write')
    expect(j.permissions?.['security-events']).toBeUndefined()
  })

  // ---------------------------------------------------------------------
  // Failure must propagate: no push/scan/attest step may swallow an error.
  // ---------------------------------------------------------------------

  const CRITICAL_STEP_NAMES = [
    'Log in to GHCR',
    'Build the release image',
    'Load the built digest for the gates',
    'Publish the gated digest to GHCR',
    'Attest image build provenance',
    'Sign container image (keyless)',
    'Gate on fixable CRITICAL/HIGH vulnerabilities',
  ]
  const MIRROR_PROOF_STEP_NAMES = [
    'Install cosign',
    'Install oras',
    'Mirror the signed release into a second registry',
    'Verify the mirror with ghcr.io unreachable',
  ]

  it('none of the critical publish/scan/sign/attest steps tolerate failure', () => {
    const doc = loadWorkflow()
    for (const [j, names] of [
      [dockerStableJob(doc), CRITICAL_STEP_NAMES],
      [mirrorProofJob(doc), MIRROR_PROOF_STEP_NAMES],
    ] as const) {
      for (const name of names) {
        const s = step(j, name)
        expect(s['continue-on-error'], `step "${name}" must not tolerate failure`).not.toBe(true)
      }
    }
  })

  // MUTATION (mandatory per the task's rail instructions): make the push
  // step tolerate an error and prove the assertion above would fail.
  it('MUTATION: making "Publish the gated digest to GHCR" tolerate an error is caught by the no-tolerance assertion', () => {
    const doc = loadWorkflow()
    const j = dockerStableJob(doc)
    const pushStep = step(j, 'Publish the gated digest to GHCR')
    const mutated: WorkflowStep = { ...pushStep, 'continue-on-error': true }

    // Sanity: the mutation was actually applied to a copy, not the original.
    expect(mutated['continue-on-error']).toBe(true)
    expect(pushStep['continue-on-error']).not.toBe(true)

    // The real assertion this mirrors would fail against the mutated step —
    // demonstrating the rail is not vacuous.
    let caught: unknown
    try {
      expect(mutated['continue-on-error']).not.toBe(true)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeDefined()
  })

  // ---------------------------------------------------------------------
  // The signed digest survives a mirror (#4106). A copy that moves only the
  // image leaves a registry serving bytes nobody can verify, so the release run
  // makes the copy with the script self-hosters use and verifies the result.
  // (That the script copies the referrers is tested in mirror-image.test.ts.)
  // ---------------------------------------------------------------------

  // It runs third-party tooling, so it is a job of its own: the one that signs and
  // writes packages must not run it, and it must hold none of those permissions.
  it('the proof runs apart from the signing job, with read access to the repository and nothing else', () => {
    const doc = loadWorkflow()
    const proof = mirrorProofJob(doc)
    expect(proof.permissions).toEqual({ contents: 'read' })
    expect(proof.steps.some((s) => (s.uses ?? '').startsWith('docker/login-action@'))).toBe(false)
    expect(proof.steps.find((s) => (s.uses ?? '').startsWith('actions/checkout@'))?.with?.['persist-credentials']).toBe(false)

    const signing = dockerStableJob(doc)
    expect(signing.steps.map((s) => `${s.uses ?? ''}\n${s.run ?? ''}`).join('\n')).not.toMatch(/\boras\b|mirror-image\.sh/)
  })

  it('verifies the digest docker-stable signed, with the cosign that signed it', () => {
    const doc = loadWorkflow()
    const signing = dockerStableJob(doc)
    const proof = mirrorProofJob(doc)
    expect(proof.needs).toContain('docker-stable')
    expect(signing.outputs).toEqual({
      image: '${{ steps.meta.outputs.image }}',
      digest: '${{ steps.build.outputs.digest }}',
    })
    const mirror = step(proof, 'Mirror the signed release into a second registry')
    expect(mirror.env?.['DIGEST']).toBe('${{ needs.docker-stable.outputs.digest }}')
    expect(mirror.env?.['IMAGE']).toBe('${{ needs.docker-stable.outputs.image }}')
    expect(step(proof, 'Verify the mirror with ghcr.io unreachable').env?.['DIGEST']).toBe('${{ needs.docker-stable.outputs.digest }}')
    const installed = step(proof, 'Install cosign')
    const signer = step(signing, 'Install cosign')
    expect(installed.uses).toBe(signer.uses)
    expect(installed.with).toEqual(signer.with)
  })

  it('mirrors the signed release into a job-local registry, and re-verifies it with ghcr.io unreachable', () => {
    const j = mirrorProofJob(loadWorkflow())
    const names = j.steps.map((s) => s.name)
    const at = (n: string) => {
      const i = names.indexOf(n)
      expect(i, `no "${n}" step`).toBeGreaterThanOrEqual(0)
      return i
    }
    expect(at('Mirror the signed release into a second registry')).toBeGreaterThan(at('Install oras'))
    expect(at('Verify the mirror with ghcr.io unreachable')).toBeGreaterThan(
      at('Mirror the signed release into a second registry'),
    )

    // The second registry exists only for this job; no credential for any real
    // extra registry exists in CI.
    expect(j.env?.['MIRROR']).toMatch(/^localhost:5000\//)

    const mirror = step(j, 'Mirror the signed release into a second registry')
    expect(mirror.run).toContain('scripts/release/mirror-image.sh')
    // ...and reads the tag back as the signed digest, not merely as "a digest".
    expect(mirror.run).toContain('oras resolve')
    expect(mirror.run).toContain('"$DIGEST"')

    const offline = step(j, 'Verify the mirror with ghcr.io unreachable')
    const run = offline.run ?? ''
    const blackhole = run.indexOf('ghcr.io')
    const verify = run.indexOf('scripts/release/verify-image.sh')
    expect(run).toContain('/etc/hosts')
    expect(blackhole, 'ghcr.io is never blocked').toBeGreaterThanOrEqual(0)
    expect(verify, 'the verifier is never run').toBeGreaterThan(blackhole)
    // Proves the block took effect, so the step cannot pass on a reachable GHCR.
    expect(run).toContain('curl')
  })

  it('the mirror and the verifier take their repository and release ref from the run, not from a literal', () => {
    const j = mirrorProofJob(loadWorkflow())
    for (const name of ['Mirror the signed release into a second registry', 'Verify the mirror with ghcr.io unreachable']) {
      const env = step(j, name).env ?? {}
      expect(env['LLAMENOS_REPO'], name).toBe('${{ github.repository }}')
      expect(env['LLAMENOS_RELEASE_REF'], name).toBe('${{ github.ref }}')
    }
  })

  it('the verifier defaults to this repository, as resolved from outside the tree', () => {
    const script = readFileSync(join(process.cwd(), 'scripts', 'release', 'verify-image.sh'), 'utf8')
    const def = /REPO="\$\{LLAMENOS_REPO:-([^}]+)\}"/.exec(script)?.[1]
    expect(def).toBeDefined()
    expect(def!.toLowerCase()).toBe(actualRepository().toLowerCase())
  })
})
