// @suite: repo
// The scheduled scan of third-party image pins (#3587), with `trivy` stubbed. The pin list is
// the real one, read from the repo by the digest guard.
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'

const ROOT = join(import.meta.dir, '..', '..')
afterAll(cleanupTmpDirs)

/** Run the scan; `trivy` behaves per `cases`, a bash `case` body over the reference. */
function scan(cases: string): { status: number | null; out: string; scanned: string[] } {
  const dir = tmpDir('pin-scan-')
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
  const r = spawnSync('bash', [join(ROOT, 'scripts/ci/scan-pinned-images.sh')], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, FIX: dir },
  })
  return { status: r.status, out: r.stdout + r.stderr, scanned: readFileSync(join(dir, 'scanned'), 'utf8').trim().split('\n') }
}

describe('scan-pinned-images', () => {
  test('scans every deploy option’s pins by digest, and passes when nothing has a fix', () => {
    const r = scan('*) : ;;')
    expect(r.status).toBe(0)
    for (const image of ['postgres:17-alpine', 'grafana/loki:3.4.2', 'rustfs/rustfs:latest']) {
      expect(r.scanned.filter((ref) => ref.startsWith(`${image}@sha256:`))).toHaveLength(1)
    }
    expect(r.out).not.toContain('::error')
  })

  test('a fixable CRITICAL fails and names the image and the CVE', () => {
    const r = scan('postgres:*) vuln CRITICAL CVE-2099-1 ;;')
    expect(r.status).toBe(1)
    expect(r.out).toContain('::error title=pinned image with a fixable CRITICAL::postgres:17-alpine (CVE-2099-1)')
  })

  test('a fixable HIGH is listed and does not fail', () => {
    const r = scan('postgres:*) vuln HIGH CVE-2099-2 ;;')
    expect(r.status).toBe(0)
    expect(r.out).toContain('| `postgres:17-alpine` | none | 1 |')
  })

  test('an image that cannot be scanned fails, and the rest are still scanned', () => {
    const r = scan('alpine:*) exit 1 ;;')
    expect(r.status).toBe(1)
    expect(r.out).toContain('::error title=pinned image not scanned::alpine:3.22@sha256:')
    expect(r.scanned.some((ref) => ref.startsWith('postgres:'))).toBe(true)
  })
})
