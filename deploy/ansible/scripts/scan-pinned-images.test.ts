// @suite: repo
// The scheduled scan of third-party image pins (scripts/ci/scan-pinned-images.sh, #3587), with
// `trivy` stubbed. The scan and the guard that lists the pins are copied into a tree with its
// own pins, so bumping an image the repo deploys never has to touch this file.
//
// It lives here, not in scripts/ci/: that tier is skipped on a change confined to deploy/,
// and what this runs is half in deploy/.
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../../../tests/helpers/tmp'

const REPO = resolve(import.meta.dir, '../../..')
const SCAN = 'scripts/ci/scan-pinned-images.sh'
const GUARD = 'deploy/ansible/scripts/check-image-digests.py'

const ref = (name: string, hex: string) => `fixture/${name}:1@sha256:${hex.repeat(64)}`
const ANSIBLE = ref('ansible', 'a')
const COMPOSE = ref('compose', 'b')
const HELM = ref('helm', 'c')
const PINS: Record<string, string> = {
  'deploy/ansible/vars.yml': `x_image: ${ANSIBLE}\n`,
  'deploy/docker/docker-compose.yml': `services:\n  x:\n    image: ${COMPOSE}\n`,
  'deploy/helm/x/values.yaml': `x:\n  image:\n    repository: fixture/helm\n    tag: "1@sha256:${'c'.repeat(64)}"\n`,
}

afterAll(cleanupTmpDirs)

/** Run the scan over `pins`; `trivy` behaves per `cases`, a bash `case` body over the reference. */
function scan(cases: string, pins = PINS): { status: number | null; out: string; scanned: string[] } {
  const dir = tmpDir('pin-scan-')
  for (const [path, body] of Object.entries(pins)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  for (const path of [SCAN, GUARD]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(REPO, path), join(dir, path))
  }
  writeFileSync(
    join(dir, 'trivy'),
    `#!/usr/bin/env bash
ref="\${@: -1}"
echo "$ref" >> "$FIX/scanned"
while [ $# -gt 1 ]; do [ "$1" = --output ] && out="$2"; shift; done
vuln() { printf '{"Results":[{"Vulnerabilities":[{"Severity":"%s","VulnerabilityID":"%s"}]}]}' "$1" "$2" > "$out"; }
echo '{}' > "$out"
case "$ref" in
${cases}
esac
`,
  )
  chmodSync(join(dir, 'trivy'), 0o755)
  const r = spawnSync('bash', [join(dir, SCAN)], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, FIX: dir },
  })
  const log = join(dir, 'scanned')
  return { status: r.status, out: r.stdout + r.stderr, scanned: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] }
}

describe('scan-pinned-images', () => {
  test('scans every deploy option’s pins by digest, and passes when nothing has a fix', () => {
    const r = scan('*) : ;;')
    expect(r.status).toBe(0)
    expect(r.scanned).toEqual([ANSIBLE, COMPOSE, HELM])
    expect(r.out).not.toContain('::error')
  })

  test('a fixable CRITICAL fails and names the image and the CVE', () => {
    const r = scan('fixture/ansible:*) vuln CRITICAL CVE-2099-1 ;;')
    expect(r.status).toBe(1)
    expect(r.out).toContain('::error title=pinned image with a fixable CRITICAL::fixture/ansible:1 (CVE-2099-1)')
  })

  test('a fixable HIGH is listed and does not fail', () => {
    const r = scan('fixture/ansible:*) vuln HIGH CVE-2099-2 ;;')
    expect(r.status).toBe(0)
    expect(r.out).toContain('| `fixture/ansible:1` | none | 1 |')
  })

  test('an image that cannot be scanned fails, and the rest are still scanned', () => {
    const r = scan('fixture/compose:*) exit 1 ;;')
    expect(r.status).toBe(1)
    expect(r.out).toContain(`::error title=pinned image not scanned::${COMPOSE}`)
    expect(r.scanned).toContain(HELM)
  })

  test('a deploy option that cannot be read fails the scan before it reports a partial list', () => {
    const { 'deploy/docker/docker-compose.yml': _dropped, ...rest } = PINS
    const r = scan('*) : ;;', rest)
    expect(r.status).toBe(2)
    expect(r.out).toContain('no Compose files found')
    expect(r.scanned).toEqual([])
  })
})
