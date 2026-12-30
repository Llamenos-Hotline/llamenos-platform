// @suite: repo
// deploy/ansible/scripts/check-image-digests.py (#2149): every image a deploy option
// runs (Compose, Ansible, Helm) is pinned by digest, and one tag means one digest
// across all three (#3587). docker-compose.yml was pinned; the other two were not,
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
  compose(pg(D1))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function file(rel: string, body: string) {
  const path = join(dir, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const helm = (values: string) => file('deploy/helm/llamenos/values.yaml', values)
const compose = (body: string, name = 'docker-compose.yml') => file(`deploy/docker/${name}`, `services:\n${body}`)
const pg = (digest: string) => `  postgres:\n    image: postgres:17-alpine@${digest}\n`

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

  const OPTIONS = [
    ['Ansible', 'deploy/ansible'],
    ['Compose', 'deploy/docker'],
    ['Helm values', 'deploy/helm'],
  ] as const

  // The other two are still there and clean: only the one that was not read may decide this.
  test.each(OPTIONS)('reading zero %s files fails instead of passing', (kind, path) => {
    rmSync(join(dir, path), { recursive: true })
    const r = check()
    expect(r.code).toBe(2)
    expect(r.out).toContain(`no ${kind} files found`)
    expect(r.out).not.toContain('OK:')
  })

  test.each(OPTIONS)('--list over zero %s files fails instead of listing the rest', (kind, path) => {
    rmSync(join(dir, path), { recursive: true })
    const r = run('--root', dir, '--list')
    expect(r.code).toBe(2)
    expect(r.out).toContain(`no ${kind} files found`)
    expect(r.out).not.toContain('@sha256:')
  })

  // `-S` leaves out site-packages, so this interpreter has no PyYAML.
  test.each([[['--list']], [[]]])('without PyYAML the Helm values are unread, so %p exits 2', (args) => {
    const p = Bun.spawnSync(['python3', '-I', '-S', CHECK, '--root', dir, ...args], { cwd: REPO })
    expect(p.exitCode).toBe(2)
    expect(p.stderr.toString()).toContain('PyYAML is required')
    expect(p.stdout.toString()).not.toContain('@sha256:')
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

  test.each([
    ['Compose and Ansible', () => compose(pg(D2))],
    ['a Compose overlay and Ansible', () => compose(pg(D2), 'tests/docker-compose.carrier.yml')],
    ['Helm and Ansible', () => helm(`postgres:\n  image:\n    repository: postgres\n    tag: "17-alpine@${D2}"\n`)],
  ])('one tag pinned to two digests across %s fails and names both sites', (_options, plant) => {
    plant()
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('`postgres:17-alpine` is pinned to 2 different digests')
    expect(r.out).toContain('deploy/ansible/vars.yml:1')
    expect(r.out).toMatch(/deploy\/(docker|helm)\//)
  })

  test('the same digest in all three options passes', () => {
    compose(pg(D1))
    helm(`postgres:\n  image:\n    repository: postgres\n    tag: "17-alpine@${D1}"\n`)
    expect(check().code).toBe(0)
  })

  test('a Compose image without a digest fails', () => {
    compose('  c:\n    image: caddy:2.11.4-alpine\n')
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('deploy/docker/docker-compose.yml:3')
  })

  test('the images a Compose file builds itself are not pins', () => {
    compose('  a:\n    image: llamenos-static:local\n  b:\n    image: llamenos-ci/app:${CI_SOURCE_SHA:?set it}\n  c:\n    image: ${APP_IMAGE:-}\n')
    expect(check().code).toBe(0)
  })

  test('--list prints every pinned reference once, for the scheduled scan', () => {
    compose(`${pg(D1)}  c:\n    image: coturn/coturn:4@${D2}\n  x:\n    image: andrius/asterisk@${D2} # digest only\n`)
    helm(`whisper:\n  image:\n    repository: fedirz/faster-whisper-server\n    tag: "0.4.0-cpu@${D1}"\n`)
    const r = run('--root', dir, '--list')
    expect(r.code).toBe(0)
    expect(r.out.trim().split('\n')).toEqual([
      `andrius/asterisk@${D2}`,
      `coturn/coturn:4@${D2}`,
      `fedirz/faster-whisper-server:0.4.0-cpu@${D1}`,
      `postgres:17-alpine@${D1}`,
    ])
  })

  test('--list names one image once when a digest-only pin repeats a tagged one', () => {
    compose(`  a:\n    image: andrius/asterisk@${D2}\n  b:\n    image: andrius/asterisk:22.10.1@${D2}\n`)
    const listed = run('--root', dir, '--list').out.trim().split('\n')
    expect(listed.filter((ref) => ref.startsWith('andrius/'))).toEqual([`andrius/asterisk:22.10.1@${D2}`])
  })

  test('--list over a tree with no pins fails instead of listing nothing', () => {
    rmSync(join(dir, 'deploy'), { recursive: true })
    expect(run('--root', dir, '--list').code).toBe(2)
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
