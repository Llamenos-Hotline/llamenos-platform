import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = join(process.cwd(), 'scripts', 'check-image-trust-sources.sh')
const source = readFileSync(SCRIPT, 'utf8')

describe('Bun image trust-source probe', () => {
  it('accepts only issuer-verification failures as refusal evidence', () => {
    const stdout = execFileSync('bash', [SCRIPT, '--self-test'], { encoding: 'utf8' })
    expect(stdout.trim()).toBe('certificate-failure classification: OK')
  })

  it('uses a public compiled-in-root chain with only the throwaway file selected', () => {
    expect(source).toContain("public_url='https://www.swisssign.com/'")
    expect(source).toContain(
      'environment=(-e SSL_CERT_FILE=/probe/ca.pem -e "TRUST_PROBE_URL=$public_url")',
    )
    expect(source).toMatch(/expect refused "public SwissSign Gold CA - G2 chain .*" public/)
    expect(source).not.toMatch(/(?:-e|--env)(?:=|\s+)BUN_OPTIONS/)
  })
})
