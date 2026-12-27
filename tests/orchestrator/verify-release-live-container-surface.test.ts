import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'

/**
 * Rail for verify-release-live's container-image surface (Surface 6).
 *
 * v0.19.19's `docker-stable` job went green while the image it pushed was
 * unpullable by anyone without a token (GHCR creates a package private), and
 * the download page still advertised a namespace frozen at 0.19.18. Nothing
 * checked distribution of the image, so a release that shipped no usable
 * image read as success. The surface closes that; this rail keeps it wired
 * into every place a surface must be listed (config validation, the Summary
 * loop and its `needs`), because a surface that is defined but not aggregated
 * can never turn the run red.
 *
 * Since #4106 the surface checks EVERY registry in the surfaces.json list, and
 * each must serve the release anonymously, as the one signed digest, with a
 * signature that verifies there. The mutation tests below drive the real script
 * against fake registries and show each of the four ways a registry can be
 * wrong turns the surface red:
 *
 *   private registry · missing tag · different digest · failed signature check
 *
 * The control case (every registry correct, exit 0) is what makes each mutation
 * attributable to its own defect rather than to a broken harness.
 *
 * What is faked, and what is not. The registries are an in-process HTTP server
 * speaking the registry bearer-token handshake the script uses; `cosign` and
 * `gh` are stubs, so these tests prove how the SCRIPT reacts to a verifier's
 * verdict, not that Sigstore verification works. That half was checked against
 * the real tools instead: the real v0.23.2 release image was copied with
 * `oras cp --recursive` into a local `registry:3`, `cosign verify` and
 * `gh attestation verify --bundle-from-oci` both passed against the copy, and
 * both failed against a copy made without `--recursive` and against a wrong
 * `--repo`. release.yml's image-mirror-proof job repeats that proof on every release.
 */

const WORKFLOWS = join(process.cwd(), '.github', 'workflows')
const SCRIPT = join(process.cwd(), '.github', 'scripts', 'verify-image-registries.sh')
const verifyYml = readFileSync(join(WORKFLOWS, 'verify-release-live.yml'), 'utf8')
const surfacesPath = join(WORKFLOWS, 'verify-release-live.surfaces.json')
const surfaces = JSON.parse(readFileSync(surfacesPath, 'utf8'))
const verify = parseYaml(verifyYml)

describe('verify-release-live container-image surface: wiring', () => {
  it('is a required surface in surfaces.json', () => {
    expect(surfaces.surfaces['container-image'].required).toBe(true)
  })

  it('is validated, aggregated and listed in the Summary needs', () => {
    expect(verifyYml).toMatch(/KNOWN="[^"]*\bcontainer-image\b[^"]*"/)
    expect(verifyYml).toMatch(/for ID in [^;]*\bcontainer-image\b[^;]*; do/)
    expect(verify.jobs.report.needs).toContain('container-image')
    expect(verify.jobs.config.outputs['container-image']).toBeDefined()
  })

  it('pulls anonymously: no registry login anywhere, and the runner token never reaches a registry', () => {
    const steps = verify.jobs['container-image'].steps as Array<{ run?: string; uses?: string }>
    const script = steps.map((s) => s.run ?? '').join('\n')
    const checker = readFileSync(SCRIPT, 'utf8')
    for (const text of [script, checker]) {
      expect(text).not.toMatch(/docker\/login|docker login|oras login|cosign login|-u\s+["$]|--user/)
      expect(text).not.toMatch(/Bearer \$GH_TOKEN|Bearer \$\{GH_TOKEN/)
    }
    expect(steps.some((s) => (s.uses ?? '').includes('login-action'))).toBe(false)
    // The only bearer token the checker sends is the one a registry's own
    // token endpoint issued to an unauthenticated request.
    expect(checker).toContain('scope=repository:${path}:pull')
    expect(checker).not.toContain('GH_TOKEN')
  })

  it('reads the registry list from surfaces.json and hands every entry to the checker', () => {
    const steps = verify.jobs['container-image'].steps as Array<{ run?: string }>
    const script = steps.map((s) => s.run ?? '').join('\n')
    expect(script).toContain('.surfaces["container-image"].registries[]')
    expect(script).toContain('.github/scripts/verify-image-registries.sh "$VERSION" "${REGISTRIES[@]}"')
  })

  it('installs the same cosign the release signed with, pinned', () => {
    const steps = verify.jobs['container-image'].steps as Array<{ uses?: string; with?: Record<string, string> }>
    const cosign = steps.find((s) => (s.uses ?? '').startsWith('sigstore/cosign-installer@'))
    expect(cosign, 'no cosign-installer step').toBeDefined()
    expect(cosign!.uses).toMatch(/@[0-9a-f]{40}\b/)
    const release = parseYaml(readFileSync(join(WORKFLOWS, 'release.yml'), 'utf8'))
    const signer = (release.jobs['docker-stable'].steps as Array<{ uses?: string; with?: Record<string, string> }>).find(
      (s) => (s.uses ?? '').startsWith('sigstore/cosign-installer@'),
    )
    expect(cosign!.with?.['cosign-release']).toBe(signer!.with?.['cosign-release'])
  })

  it('config rejects a registries list that is empty, malformed or not GHCR-first', () => {
    const expr = /jq -e '(\.surfaces\["container-image"\]\.registries \| type[^']*)'/.exec(verifyYml)?.[1]
    expect(expr, 'the config job no longer validates .registries').toBeDefined()
    const check = (cfg: unknown): boolean => {
      try {
        execFileSync('jq', ['-e', expr!], { input: JSON.stringify(cfg), stdio: ['pipe', 'ignore', 'ignore'] })
        return true
      } catch {
        return false
      }
    }
    const withRegistries = (registries: unknown) => ({ surfaces: { 'container-image': { registries } } })
    expect(check(surfaces)).toBe(true)
    expect(check(withRegistries(['ghcr.io/o/r', 'registry.example.org:5000/o/r']))).toBe(true)
    expect(check(withRegistries([]))).toBe(false)
    expect(check(withRegistries(['registry.example.org/o/r']))).toBe(false) // not GHCR first
    expect(check(withRegistries(['ghcr.io/o/r:1.2.3']))).toBe(false) // a tag is not a repository
    expect(check(withRegistries(['ghcr.io/o/r', 7]))).toBe(false)
    expect(check({ surfaces: { 'container-image': {} } })).toBe(false)
  })
})

// ───────────────────────── mutation tests ─────────────────────────

const run = promisify(execFile)

const DIGEST = `sha256:${'a'.repeat(64)}`
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`

type Mode = 'ok' | 'private-token' | 'private-manifest' | 'missing-tag' | 'other-digest'

interface FakeRegistry {
  server: Server
  address: string
  /** Every path requested, in order. */
  requests: string[]
}

/** A registry that speaks the bearer-token handshake and answers one image. */
function fakeRegistry(
  mode: Mode,
  path = 'owner/llamenos-platform',
  realm = (port: number) => `http://127.0.0.1:${port}/token`,
): Promise<FakeRegistry> {
  return new Promise((resolve) => {
    const requests: string[] = []
    const server = createServer((req, res) => {
      const url = req.url ?? ''
      requests.push(url)
      const { port } = server.address() as AddressInfo
      const json = (code: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(code, { 'content-type': 'application/json', ...headers })
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body))
      }
      if (url === '/v2/') {
        return json(
          401,
          { errors: [{ code: 'UNAUTHORIZED' }] },
          { 'www-authenticate': `Bearer realm="${realm(port)}",service="fake-registry"` },
        )
      }
      if (url.startsWith('/token')) {
        if (mode === 'private-token') return json(401, { errors: [{ code: 'UNAUTHORIZED', message: 'authentication required' }] })
        return json(200, { token: 'anon-token' })
      }
      const manifest = new RegExp(`^/v2/${path}/manifests/([^/?]+)$`).exec(url)
      if (manifest) {
        if (req.headers['authorization'] !== 'Bearer anon-token') return json(401, { errors: [{ code: 'UNAUTHORIZED' }] })
        if (mode === 'private-manifest') return json(401, { errors: [{ code: 'DENIED' }] })
        if (mode === 'missing-tag') return json(404, { errors: [{ code: 'MANIFEST_UNKNOWN' }] })
        return json(200, {}, { 'docker-content-digest': mode === 'other-digest' ? OTHER_DIGEST : DIGEST })
      }
      return json(404, {})
    })
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ server, address: `127.0.0.1:${port}/${path}`, requests })
    })
  })
}

let stubs: string
const open: Server[] = []

beforeAll(() => {
  stubs = tmpDir('surface6-stubs-')
  // The verdict of each stub is set per test through env. They log every call so
  // a test can show which references were (and were not) verified.
  writeFileSync(
    join(stubs, 'cosign'),
    '#!/bin/bash\n' +
      'echo "cosign $*" >> "$STUB_LOG"\n' +
      'case "$*" in *"$FAIL_COSIGN_FOR"*) [ -n "${FAIL_COSIGN_FOR:-}" ] && exit 1 ;; esac\n' +
      'exit 0\n',
  )
  writeFileSync(
    join(stubs, 'gh'),
    '#!/bin/bash\n' +
      'echo "gh $*" >> "$STUB_LOG"\n' +
      'case "$*" in *"$FAIL_GH_FOR"*) [ -n "${FAIL_GH_FOR:-}" ] && exit 1 ;; esac\n' +
      'exit 0\n',
  )
  chmodSync(join(stubs, 'cosign'), 0o755)
  chmodSync(join(stubs, 'gh'), 0o755)
})

afterAll(() => {
  for (const s of open) s.close()
})

afterAll(cleanupTmpDirs)

async function registry(mode: Mode, path?: string): Promise<string> {
  const r = await fakeRegistry(mode, path)
  open.push(r.server)
  return r.address
}

interface Outcome {
  code: number
  out: string
  calls: string[]
}

async function surface6(registries: string[], extra: Record<string, string> = {}): Promise<Outcome> {
  const log = join(stubs, `calls-${Math.random().toString(36).slice(2)}.log`)
  writeFileSync(log, '')
  const env = { ...process.env, PATH: `${stubs}:${process.env['PATH']}`, STUB_LOG: log, GITHUB_STEP_SUMMARY: '/dev/null', ...extra }
  try {
    const { stdout, stderr } = await run('bash', [SCRIPT, '1.2.3', ...registries], { env })
    return { code: 0, out: stdout + stderr, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) }
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string }
    return {
      code: err.code ?? -1,
      out: (err.stdout ?? '') + (err.stderr ?? ''),
      calls: readFileSync(log, 'utf8').split('\n').filter(Boolean),
    }
  }
}

describe('Surface 6 mutations: each way a listed registry can be wrong turns the surface red', () => {
  it('CONTROL: a signing source and a mirror that are public, identical and verify pass — and are both verified', async () => {
    const ghcr = await registry('ok')
    const mirror = await registry('ok', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror])
    expect(r.out).not.toContain('SURFACE BROKEN')
    expect(r.code).toBe(0)
    // each registry is verified at the digest, by cosign and by gh
    for (const addr of [ghcr, mirror]) {
      expect(r.calls.some((c) => c.startsWith('cosign verify') && c.includes(`${addr}@${DIGEST}`)), `${addr} not cosign-verified`).toBe(true)
      expect(r.calls.some((c) => c.startsWith('gh attestation verify') && c.includes(`oci://${addr}@${DIGEST}`)), `${addr} not attestation-verified`).toBe(true)
    }
  })

  it('MUTATION: a registry that is private (token refused) fails', async () => {
    const ghcr = await registry('ok')
    const mirror = await registry('private-token', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror])
    expect(r.code).toBe(1)
    expect(r.out).toContain('SURFACE BROKEN')
    expect(r.out).toContain('PRIVATE')
    expect(r.out).toContain(mirror)
  })

  it('MUTATION: a registry that is private (manifest refused after a token) fails', async () => {
    const ghcr = await registry('ok')
    const mirror = await registry('private-manifest', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror])
    expect(r.code).toBe(1)
    expect(r.out).toContain('PRIVATE')
    expect(r.out).toContain(mirror)
  })

  it('MUTATION: a private signing source fails too, not only a mirror', async () => {
    const ghcr = await registry('private-token')
    const r = await surface6([ghcr])
    expect(r.code).toBe(1)
    expect(r.out).toContain('PRIVATE')
  })

  it('MUTATION: a registry that is missing the release tag fails', async () => {
    const ghcr = await registry('ok')
    const mirror = await registry('missing-tag', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror])
    expect(r.code).toBe(1)
    expect(r.out).toContain('has no tag 1.2.3')
    expect(r.out).toContain(mirror)
  })

  it('MUTATION: a registry that serves a different digest fails, and that digest is never verified as the release', async () => {
    const ghcr = await registry('ok')
    const mirror = await registry('other-digest', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror])
    expect(r.code).toBe(1)
    expect(r.out).toContain(OTHER_DIGEST)
    expect(r.out).toContain(DIGEST)
    expect(r.out).toContain('must serve the image the release signed')
    expect(r.calls.some((c) => c.includes(OTHER_DIGEST))).toBe(false)
  })

  it('MUTATION: a registry whose signature does not verify fails (cosign)', async () => {
    const ghcr = await registry('ok')
    const mirror = await registry('ok', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror], { FAIL_COSIGN_FOR: 'mirror/llamenos-platform' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('fails signature or provenance verification')
    expect(r.out).toContain(mirror)
    // the registry that was fine is not blamed
    expect(r.out).not.toMatch(new RegExp(`SURFACE BROKEN[^\\n]*${ghcr.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}@`))
  })

  it('MUTATION: a registry whose build-provenance attestation does not verify fails (gh)', async () => {
    const ghcr = await registry('ok')
    const mirror = await registry('ok', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror], { FAIL_GH_FOR: 'mirror/llamenos-platform' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('fails signature or provenance verification')
  })

  it('MUTATION: a registry nobody can reach fails', async () => {
    const ghcr = await registry('ok')
    const r = await surface6([ghcr, '127.0.0.1:1/mirror/llamenos-platform'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('could not reach')
  })

  it('a failing registry does not stop the others being checked: one run names every defect', async () => {
    const ghcr = await registry('private-token')
    const mirror = await registry('missing-tag', 'mirror/llamenos-platform')
    const r = await surface6([ghcr, mirror])
    expect(r.code).toBe(1)
    expect(r.out).toContain('PRIVATE')
    expect(r.out).toContain('has no tag 1.2.3')
  })

  it('MUTATION: the environment cannot replace the signature verifier', async () => {
    const ghcr = await registry('ok')
    const r = await surface6([ghcr], { VERIFY_IMAGE: '/bin/true', FAIL_COSIGN_FOR: 'llamenos-platform' })
    expect(r.calls.some((c) => c.startsWith('cosign verify'))).toBe(true)
    expect(r.code).toBe(1)
    expect(r.out).toContain('fails signature or provenance verification')
  })

  // The registry chooses the token URL. The first three would reach the
  // fake registry's own token endpoint if it were followed, so "never requested" is observed.
  it.each([
    ['localhost only as the user part of another host', (port: number) => `http://127.0.0.1:80@127.0.0.1:${port}/token`],
    ['a name that merely starts with a local address', (port: number) => `http://127.0.0.1.:${port}/token`],
    ['no scheme', (port: number) => `127.0.0.1:${port}/token`],
    ['plain HTTP on another host', () => 'http://registry.example.org/token'],
    ['a local file', () => 'file:///etc/hostname'],
  ])('MUTATION: a token endpoint that is not HTTPS is not contacted: %s', async (_label, realm) => {
    const r = await fakeRegistry('ok', undefined, realm)
    open.push(r.server)
    const result = await surface6([r.address])
    expect(result.code).toBe(1)
    expect(result.out).toContain('names a token endpoint that is not HTTPS')
    expect(r.requests).toEqual(['/v2/'])
  })

  it.each([
    ['http://127.0.0.1:9/token', false],
    ['https://auth.example.org/token', true],
  ])('a remote registry naming %s as its token endpoint: contacted = %s', async (realm, contacted) => {
    // No network: this curl answers /v2/ with the challenge, and fails any other request.
    const bin = tmpDir('surface6-curl-')
    writeFileSync(
      join(bin, 'curl'),
      '#!/bin/bash\n' +
        'echo "curl $*" >> "$STUB_LOG"\n' +
        'out=; url=; while [ $# -gt 0 ]; do case "$1" in -D) out="$2"; shift ;; *://*) url="$1" ;; esac; shift; done\n' +
        '[ "$url" = https://registry.example.org/v2/ ] || exit 7\n' +
        `printf 'HTTP/1.1 401 Unauthorized\\r\\nWWW-Authenticate: Bearer realm="%s",service="s"\\r\\n' "$REALM" > "$out"\n`,
    )
    chmodSync(join(bin, 'curl'), 0o755)
    const r = await surface6(['registry.example.org/o/llamenos-platform'], {
      PATH: `${bin}:${stubs}:${process.env['PATH']}`,
      REALM: realm,
    })
    expect(r.code).toBe(1)
    expect(r.calls.some((c) => c.includes(realm))).toBe(contacted)
    expect(r.out).toContain(contacted ? 'could not reach the token endpoint' : 'names a token endpoint that is not HTTPS')
  })

  it('a bare invocation is a usage error, never a pass', async () => {
    try {
      await run('bash', [SCRIPT], {})
      expect.unreachable('the checker passed with nothing to check')
    } catch (e) {
      expect((e as { code?: number }).code).toBe(2)
    }
  })
})
