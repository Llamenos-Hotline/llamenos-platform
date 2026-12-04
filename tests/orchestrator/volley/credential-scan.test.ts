import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { credentialLeak } from '../../../orchestrator/src/volley/credential-scan.js'
import { fakeJwt } from '../fake-credentials.js'
import { throwawayPrivateKeyPem, throwawayPublicKeyPem } from '../pem-fixtures.js'

/**
 * Fixture tokens: the right shapes, never real, and assembled at runtime
 * (`fake-credentials.ts`: gitleaks scans commits, so a literal in the right
 * shape is a finding whatever it is worth). The private key is generated
 * per run (`pem-fixtures.ts`), never a committed literal: gitleaks scans
 * commits, and a PEM header in a fixture is a secret finding.
 */
const T = {
  anthropic: 'sk-ant-oat01-FIXTUREfixtureFIXTUREfixture0123456789',
  github: `ghp_${'A1b2C3d4E5'.repeat(4)}`,
  githubPat: `github_pat_${'11ABCDEFG0'.repeat(4)}`,
  stripe: `${'sk'}_live_FIXTUREfixture0123456789`,
  stripeRestricted: `${'rk'}_live_FIXTUREfixture0123456789`,
  jwt: fakeJwt(),
  privateKey: throwawayPrivateKeyPem(),
}

describe('credentialLeak', () => {
  it.each(Object.entries(T))('FIXTURE: refuses %s', (_n, token) => {
    expect(credentialLeak(`The config leaks ${token} here.`)).toMatch(/^it contains/)
  })

  it('refuses every private-key PEM label a real key is written under, and passes a public key', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'sec1', format: 'pem' }).toString()
    for (const pem of [rsa, ec, throwawayPrivateKeyPem()]) expect(credentialLeak(`see:\n${pem}`)).toBe('it contains a private key')
    expect(credentialLeak(`see:\n${throwawayPublicKeyPem()}`)).toBeUndefined()
  })

  it('refuses a high-entropy value labelled as a secret, and an exact live login value in any shape', () => {
    const labelled = ['Zq8Kp2LmX9vB', '4nR7tY1wE6sD3fG5hJ0c'].join('')
    expect(credentialLeak(`refresh_token: "${labelled}"`)).toMatch(/labelled as a secret/)
    const live = 'opaque-live-token-7Qx2Lm9Vb4'
    expect(credentialLeak(`summary: ${live}`, [live])).toMatch(/login token the volley holds/)
  })

  it('sees through the poster\'s escaping and JSON encoding (backslashes, zero-width joiners, entities)', () => {
    const escaped = JSON.stringify({ body: `x ${T.anthropic.replace('oat01', 'oat\\_01').split('').join('‍')}` })
    expect(credentialLeak(escaped)).toMatch(/Anthropic/)
    expect(credentialLeak(JSON.stringify({ body: T.github.replace(/(.)/g, '$1​') }))).toMatch(/GitHub/)
  })

  it('passes ordinary review text: shas, paths, words like token and key, short exact values', () => {
    for (const text of [
      'resolved: fixed in 3f9a1c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f3a',
      'issue (security): the session token is compared with === in apps/worker/lib/auth.ts; use timingSafeEqual.',
      `key: ${'0123456789abcdef'.repeat(2)}01234567`,
      'The API key rotation path in `crypto-keys.ts` never zeroizes the old key.',
    ]) expect(credentialLeak(text, ['short'])).toBeUndefined()
  })
})
