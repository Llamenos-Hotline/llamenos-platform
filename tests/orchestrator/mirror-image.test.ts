import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'

/**
 * Behaviour of scripts/release/mirror-image.sh (#4106), the script a self-hoster
 * uses to serve a release from their own registry.
 *
 * `oras`, `cosign` and `gh` are stubs: these tests prove the ORDER and the
 * REFUSALS of the script (verify the source before anything is copied; copy
 * recursively so referrers travel; read the copy back as the same digest;
 * verify the copy), not that the real tools verify anything. The real tools were
 * run against the real v0.23.2 release image into a local `registry:3` when the
 * script was written: `oras cp --recursive` copied the image with both referrers
 * under the unchanged digest, and `cosign verify` and
 * `gh attestation verify --bundle-from-oci` passed on the copy (and failed on a
 * copy made without `--recursive`). release.yml repeats that on every release.
 */

const SCRIPT = join(process.cwd(), 'scripts', 'release', 'mirror-image.sh')
const SRC = `sha256:${'a'.repeat(64)}`
const OTHER = `sha256:${'b'.repeat(64)}`

let dir: string

beforeAll(() => {
  dir = tmpDir('mirror-image-')
  // `resolve` answers per registry host so a test can make source and copy differ.
  writeFileSync(
    join(dir, 'oras'),
    '#!/bin/bash\n' +
      'echo "oras $*" >> "$STUB_LOG"\n' +
      'case "$1" in\n' +
      '  resolve) case "${@: -1}" in ghcr.io/*) echo "$SRC_DIGEST" ;; *) echo "${DST_DIGEST:-$SRC_DIGEST}" ;; esac ;;\n' +
      // As the real one does, `cp` carries the signature and provenance only when recursive.
      '  cp) case " $* " in *" --recursive "* | *" -r "*) touch "$STUB_LOG.referrers" ;; esac; exit "${CP_EXIT:-0}" ;;\n' +
      'esac\n',
  )
  writeFileSync(
    join(dir, 'cosign'),
    '#!/bin/bash\necho "cosign $*" >> "$STUB_LOG"\ncase "$*" in *"$FAIL_COSIGN_FOR"*) [ -n "${FAIL_COSIGN_FOR:-}" ] && exit 1 ;; esac\n' +
      // Anywhere but the source, there is a signature to find only if the copy brought it.
      'case "${@: -1}" in ghcr.io/*) exit 0 ;; *) [ -e "$STUB_LOG.referrers" ] ;; esac\n',
  )
  writeFileSync(join(dir, 'gh'), '#!/bin/bash\necho "gh $*" >> "$STUB_LOG"\nexit 0\n')
  for (const f of ['oras', 'cosign', 'gh']) chmodSync(join(dir, f), 0o755)
})

afterAll(cleanupTmpDirs)

function mirror(args: string[], env: Record<string, string> = {}, script = SCRIPT) {
  const log = join(dir, `log-${Math.random().toString(36).slice(2)}`)
  writeFileSync(log, '')
  const r = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env['PATH']}`, STUB_LOG: log, SRC_DIGEST: SRC, ...env },
  })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

const DEST = 'registry.example.org/mirror/llamenos-platform'

describe('mirror-image.sh', () => {
  it('CONTROL: verifies the source, copies recursively by digest, reads the copy back, verifies the copy, prints the pin', () => {
    const r = mirror(['1.2.3', DEST])
    expect(r.code).toBe(0)
    const cp = r.calls.findIndex((c) => c.startsWith('oras cp'))
    const verifies = r.calls.map((c, i) => [c, i] as const).filter(([c]) => c.startsWith('cosign verify'))
    expect(verifies).toHaveLength(2)
    // source verified BEFORE the copy, destination AFTER it
    expect(verifies[0]![1]).toBeLessThan(cp)
    expect(verifies[0]![0]).toContain(`ghcr.io/llamenos-hotline/llamenos-platform@${SRC}`)
    expect(verifies[1]![1]).toBeGreaterThan(cp)
    expect(verifies[1]![0]).toContain(`${DEST}@${SRC}`)
    expect(r.calls[cp]).toContain('--recursive')
    expect(r.calls[cp]).toContain(`ghcr.io/llamenos-hotline/llamenos-platform@${SRC} ${DEST}:1.2.3`)
    expect(r.out).toContain(`${DEST}@${SRC}`)
  })

  it('MUTATION: a source that does not verify is never copied', () => {
    const r = mirror(['1.2.3', DEST], { FAIL_COSIGN_FOR: 'ghcr.io' })
    expect(r.code).toBe(1)
    expect(r.calls.some((c) => c.startsWith('oras cp'))).toBe(false)
    expect(r.out).toContain('nothing was copied')
  })

  it('MUTATION: a destination that resolves to another digest after the copy fails', () => {
    const r = mirror(['1.2.3', DEST], { DST_DIGEST: OTHER })
    expect(r.code).toBe(1)
    expect(r.out).toContain(OTHER)
    // and the copy is not then verified as if it were the release
    expect(r.calls.filter((c) => c.startsWith('cosign verify'))).toHaveLength(1)
  })

  it('MUTATION: a copy that does not verify (referrers missing) fails', () => {
    const r = mirror(['1.2.3', DEST], { FAIL_COSIGN_FOR: DEST })
    expect(r.code).toBe(1)
    expect(r.out).toContain('does not verify')
    expect(r.out).not.toContain('done. Pin')
  })

  it('MUTATION: the script without --recursive leaves the signature behind, and its own check of the copy fails', () => {
    const release = tmpDir('mirror-image-mutant-')
    const mutant = join(release, 'mirror-image.sh')
    const source = readFileSync(SCRIPT, 'utf8')
    expect(source.split('CP_FLAGS=(--recursive)')).toHaveLength(2)
    writeFileSync(mutant, source.replace('CP_FLAGS=(--recursive)', 'CP_FLAGS=()'))
    const verifier = join(release, 'verify-image.sh')
    copyFileSync(join(process.cwd(), 'scripts', 'release', 'verify-image.sh'), verifier)
    chmodSync(verifier, 0o755)

    const r = mirror(['1.2.3', DEST], {}, mutant)
    expect(r.calls.some((c) => c.startsWith('oras cp'))).toBe(true)
    expect(r.code).toBe(1)
    expect(r.out).toContain('were the referrers copied?')
    expect(r.out).not.toContain('done. Pin')
  })

  it('MUTATION: a failed copy fails', () => {
    const r = mirror(['1.2.3', DEST], { CP_EXIT: '1' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('copy to')
  })

  it('--digest refuses a tag that resolves to anything else, before copying', () => {
    const r = mirror(['--digest', OTHER, '1.2.3', DEST])
    expect(r.code).toBe(1)
    expect(r.calls.some((c) => c.startsWith('oras cp'))).toBe(false)
    expect(mirror(['--digest', SRC, '1.2.3', DEST]).code).toBe(0)
    // an empty or malformed pin is a usage error, never a silently skipped check
    for (const bad of ['', 'sha256:abc', `sha256:${'A'.repeat(64)}`, SRC.replace('sha256:', '')]) {
      const r2 = mirror(['--digest', bad, '1.2.3', DEST])
      expect(r2.code, `--digest '${bad}'`).toBe(2)
      expect(r2.calls.some((c) => c.startsWith('oras cp'))).toBe(false)
    }
  })

  it('refuses a v-prefixed version, a tagged destination and a missing argument', () => {
    expect(mirror(['v1.2.3', DEST]).code).toBe(2)
    expect(mirror(['1.2.3', `${DEST}:latest`]).code).toBe(2)
    expect(mirror(['1.2.3', `${DEST}@${SRC}`]).code).toBe(2)
    expect(mirror(['1.2.3']).code).toBe(2)
  })

  it('talks plain HTTP only to localhost', () => {
    const local = mirror(['1.2.3', 'localhost:5000/mirror/llamenos-platform'])
    expect(local.code).toBe(0)
    expect(local.calls.find((c) => c.startsWith('oras cp'))).toContain('--to-plain-http')
    expect(local.calls.find((c) => c.startsWith('oras cp'))).not.toContain('--from-plain-http')
    const remote = mirror(['1.2.3', DEST])
    expect(remote.calls.find((c) => c.startsWith('oras cp'))).not.toContain('plain-http')
  })
})
