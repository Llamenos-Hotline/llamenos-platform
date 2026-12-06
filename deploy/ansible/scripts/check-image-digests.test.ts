// @suite: repo
// deploy/ansible/scripts/check-image-digests.py (#2149): every image the Ansible and
// Helm deploy paths run is pinned by digest. docker-compose.yml was; these were not,
// so RustFS (every encrypted blob, the storage keys) ran as `rustfs/rustfs:latest`.
//
// The cases that matter are the ones that must FAIL: a guard that cannot fail is
// green on exactly the regression it exists for.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const REPO = resolve(import.meta.dir, '../../..')
const CHECK = join(REPO, 'deploy/ansible/scripts/check-image-digests.py')
const D1 = `sha256:${'a'.repeat(64)}`
const D2 = `sha256:${'b'.repeat(64)}`

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'image-digests-'))
  // A guard that finds nothing must not pass: give every case one clean file per half.
  file('deploy/ansible/vars.yml', `llamenos_postgres_image: postgres:17-alpine@${D1}\n`)
  helm(`rustfs:\n  image:\n    repository: rustfs/rustfs\n    tag: "latest@${D1}"\n`)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function file(rel: string, body: string) {
  const path = join(dir, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const helm = (values: string) => file('deploy/helm/llamenos/values.yaml', values)

function run(...args: string[]) {
  const p = Bun.spawnSync(['python3', '-I', CHECK, ...args], { cwd: REPO })
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
}
const check = () => run('--root', dir)

describe('check-image-digests', () => {
  test('the real repo passes', () => {
    const r = run()
    expect(r.out).toContain('OK: every image')
    expect(r.code).toBe(0)
  })

  test('the fixture baseline passes', () => {
    expect(check().code).toBe(0)
  })

  test('an empty tree fails instead of passing vacuously', () => {
    rmSync(join(dir, 'deploy'), { recursive: true })
    expect(check().code).toBe(2)
  })

  test('a *_image variable with a floating tag fails and names the line', () => {
    file('deploy/ansible/roles/r/defaults/main.yml', 'grafana_image: grafana/grafana-oss:11.5.2\n')
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('deploy/ansible/roles/r/defaults/main.yml:1')
    expect(r.out).toContain('grafana/grafana-oss:11.5.2')
  })

  test('a quoted value and a trailing comment are still judged', () => {
    file('deploy/ansible/vars.yml', 'llamenos_rustfs_image: "rustfs/rustfs:latest" # floating\n')
    expect(check().out).toContain('rustfs/rustfs:latest')
  })

  test('a truncated or non-hex digest is not a pin', () => {
    file('deploy/ansible/vars.yml', 'x_image: alpine:3.22@sha256:abc123\n')
    expect(check().code).toBe(1)
    file('deploy/ansible/vars.yml', `x_image: alpine:3.22@sha256:${'g'.repeat(64)}\n`)
    expect(check().code).toBe(1)
  })

  test('a compose image: default() fallback fails', () => {
    file('deploy/ansible/roles/r/templates/rustfs.j2', "    image: {{ llamenos_rustfs_image | default('rustfs/rustfs:latest') }}\n")
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('rustfs.j2:1')
  })

  test('a pinned default() fallback passes', () => {
    file('deploy/ansible/roles/r/templates/rustfs.j2', `    image: {{ llamenos_rustfs_image | default('rustfs/rustfs:latest@${D1}') }}\n`)
    expect(check().code).toBe(0)
  })

  test('a default() on a non-image line, and a pull policy, are not image references', () => {
    file('deploy/ansible/playbooks/p.yml', "pull: \"{{ llamenos_app_image_pull_policy | default('missing') }}\"\nport: \"{{ p | default('a:b') }}\"\n")
    expect(check().code).toBe(0)
  })

  test('the operator-built app image has no default and is skipped, the host-built one too', () => {
    file('deploy/ansible/vars.yml', 'llamenos_app_image: ""\nllamenos_sip_bridge_image: ""\n')
    file('deploy/ansible/roles/r/templates/a.j2', '    image: {{ llamenos_app_image }}\n    image: llamenos-asterisk:local\n')
    expect(check().code).toBe(0)
  })

  test('a bare reference to a tag the tree already pins fails wherever it hides', () => {
    file('deploy/ansible/playbooks/restore.yml', '              docker run -d --name t\n              postgres:17-alpine\n')
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('restore.yml:2')
  })

  test('a comment naming the bare tag is not a reference', () => {
    file('deploy/ansible/playbooks/restore.yml', '# postgres:17-alpine is pinned in vars.yml\nx: 1  # postgres:17-alpine\n')
    expect(check().code).toBe(0)
  })

  test('a host:port that shares a repository name is not an image', () => {
    file('deploy/ansible/vars.yml', `llamenos_caddy_image: caddy:2.9-alpine@${D1}\n`)
    file('deploy/ansible/p.j2', 'targets: ["caddy:9091"]\n')
    expect(check().code).toBe(0)
  })

  test('one tag pinned to two digests fails', () => {
    file('deploy/ansible/roles/r/defaults/main.yml', `llamenos_postgres_image: postgres:17-alpine@${D2}\n`)
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('postgres:17-alpine')
    expect(r.out).toContain('2 different digests')
  })

  test('a Helm image tag without a digest fails', () => {
    helm('rustfs:\n  image:\n    repository: rustfs/rustfs\n    tag: "latest"\n')
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('rustfs.image.tag')
  })

  test('a Helm image with no tag at all fails', () => {
    helm('whisper:\n  image:\n    repository: fedirz/faster-whisper-server\n')
    expect(check().out).toContain('no tag')
  })

  test('the Helm images the operator builds are exempt', () => {
    helm(`app:\n  image:\n    repository: ""\n    tag: ""\nsipBridge:\n  image:\n    repository: x/y\n    tag: ""\nrustfs:\n  image:\n    repository: rustfs/rustfs\n    tag: "latest@${D1}"\n`)
    expect(check().code).toBe(0)
  })

  test('a Helm template may not hard-code an image', () => {
    file('deploy/helm/llamenos/templates/d.yaml', '          image: "redis:7"\n')
    expect(check().code).toBe(1)
    file('deploy/helm/llamenos/templates/d.yaml', '          image: "{{ .Values.x.image.repository }}:{{ .Values.x.image.tag }}"\n')
    expect(check().code).toBe(0)
  })
})
