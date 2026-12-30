/**
 * #4186: the erased-actor marker has a label of its own, separate from HMAC_KEYID_PREFIX,
 * the crate's key-fingerprint label.
 */
import { createHmac } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { erasedActorMarker } from '../../lib/crypto'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const SECRET = '1a'.repeat(32)
const PUBKEY = 'e1'.repeat(32)

describe('erasedActorMarker', () => {
  it('is HMAC-SHA256(HMAC_SECRET, "llamenos:erased-actor:v1:" || pubkey)', () => {
    const expected = createHmac('sha256', Buffer.from(SECRET, 'hex'))
      .update(`llamenos:erased-actor:v1:${PUBKEY}`)
      .digest('hex')
    expect(erasedActorMarker(PUBKEY, SECRET)).toBe(expected)
  })
})

/**
 * Every place shipping code uses the two labels, by file and number of uses. A new use of
 * either is a new purpose for it until shown otherwise: give the purpose its own label.
 */
describe('one purpose per label', () => {
  const root = path.resolve(import.meta.dirname, '../../../..')
  const sources = globSync('{apps,packages,src,sip-bridge,signal-notifier}/**/*.{ts,tsx,rs,swift,kt}', {
    cwd: root,
    exclude: ['**/node_modules', '**/target', '**/build', '**/dist', '**/generated', '**/Generated', '**/__tests__', '**/tests', '**/Tests', '**/test', '**/androidTest', '**/*.test.ts'],
  })
    // The two files that define the labels.
    .filter(f => f !== 'packages/crypto/src/labels.rs' && f !== 'packages/shared/crypto-labels.ts')

  /** Source without comments and import/use statements, which name a label without using it. */
  const code = (file: string): string =>
    readFileSync(path.join(root, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '')
      .replace(/^\s*import\s[\s\S]*?from\s+['"][^'"]+['"]|^\s*(?:pub\s+)?use\s[^;]+;/gm, '')

  function uses(label: string): Record<string, number> {
    const found: Record<string, number> = {}
    for (const file of sources) {
      const count = code(file).match(new RegExp(`\\b${label}\\b`, 'g'))?.length
      if (count) found[file] = count
    }
    return found
  }

  it('HMAC_ERASED_ACTOR_PREFIX marks erased actors and nothing else', () => {
    expect(uses('HMAC_ERASED_ACTOR_PREFIX')).toEqual({ 'apps/worker/lib/crypto.ts': 1 })
  })

  it('HMAC_KEYID_PREFIX is the key fingerprint and nothing else', () => {
    expect(uses('HMAC_KEYID_PREFIX')).toEqual({
      'packages/crypto/src/encryption.rs': 1,
      // The KDF vector generator building that same fingerprint.
      'packages/crypto/src/kdf_params.rs': 1,
    })
  })
})
