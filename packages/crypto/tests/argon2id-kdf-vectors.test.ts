// @suite: repo
/**
 * An independent check of `packages/crypto/tests/fixtures/argon2id-kdf-vectors.json` (#3281,
 * #4052). The crate wrote those keys and blobs and its own tests read them back, so a bug in the
 * crate's Argon2id call could pin itself and pass. Here a second implementation recomputes each
 * pinned key: @noble/hashes' `argon2id` (RFC 9106, version 0x13), written separately from
 * RustCrypto's argon2.
 *
 * The blobs sealed under each key are then opened with WebCrypto AES-256-GCM. This shows that
 * `pinBlob`, `deviceKeys` and the backup's PIN block are sealed under exactly that key, and that
 * the device inside is `deviceState`, its public keys recomputed with @noble/curves.
 *
 *   bun test packages/crypto/tests/argon2id-kdf-vectors.test.ts
 *
 * The production parameter set (64 MiB, 3 passes, 4 lanes) takes a few seconds in JavaScript.
 */
import { describe, expect, test } from 'bun:test'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { argon2id } from '@noble/hashes/argon2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { LABEL_BACKUP } from '@shared/crypto-labels'
import fixture from './fixtures/argon2id-kdf-vectors.json'

type Vector = {
  paramSet: 'production' | 'test-kdf' | 'backup-envelope'
  credential: string
  saltHex: string
  mCostKib: number
  tCost: number
  pCost: number
  outputLen: number
  keyHex: string
  pinBlob?: { salt: string; nonce: string; ciphertext: string }
  keyMaterial?: string
  deviceKeys?: { salt: string; nonce: string; ciphertext: string; argon2MCost: number; argon2TCost: number; argon2PCost: number }
  backupJson: string
  deviceState: { signingPubkeyHex: string; encryptionPubkeyHex: string; kemPubkeyHex: string }
}

const vectors = fixture.vectors as Vector[]
const ARGON2_SALT_LEN = 32
const DEVICE_SEEDS_LEN = 96
const SLOW = 120_000

/** AES-256-GCM open: `ciphertext` carries the 16-byte tag at its end, as the crate writes it. */
async function open(keyHex: string, nonceHex: string, ciphertextHex: string, aad?: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', hexToBytes(keyHex), 'AES-GCM', false, ['decrypt'])
  const params: AesGcmParams = { name: 'AES-GCM', iv: hexToBytes(nonceHex) }
  if (aad !== undefined) params.additionalData = new TextEncoder().encode(aad)
  return new Uint8Array(await crypto.subtle.decrypt(params, key, hexToBytes(ciphertextHex)))
}

/** The public keys of `signing_seed || encryption_seed || kem_seed`. X-Wing is checked by the crate only. */
function pubkeysOf(seeds: Uint8Array) {
  expect(seeds.length).toBe(DEVICE_SEEDS_LEN)
  return {
    signingPubkeyHex: bytesToHex(ed25519.getPublicKey(seeds.slice(0, 32))),
    encryptionPubkeyHex: bytesToHex(x25519.getPublicKey(seeds.slice(32, 64))),
  }
}

describe('argon2id-kdf-vectors.json against @noble/hashes', () => {
  test('covers both build parameter sets and a multi-lane backup set', () => {
    const sets = vectors.map((v) => `${v.paramSet} ${v.mCostKib}/${v.tCost}/${v.pCost}`)
    expect(sets).toContain('production 65536/3/4')
    expect(sets).toContain('test-kdf 1024/1/1')
    expect(vectors.some((v) => v.paramSet === 'backup-envelope' && v.pCost > 4)).toBe(true)
  })

  for (const [i, v] of vectors.entries()) {
    const name = `${i} ${v.paramSet} m=${v.mCostKib} t=${v.tCost} p=${v.pCost}`

    test(`${name}: @noble/hashes derives the pinned key`, () => {
      const salt = hexToBytes(v.saltHex)
      expect(salt.length).toBe(ARGON2_SALT_LEN)
      const key = argon2id(new TextEncoder().encode(v.credential), salt, {
        t: v.tCost,
        m: v.mCostKib,
        p: v.pCost,
        dkLen: v.outputLen,
        version: 0x13,
      })
      expect(bytesToHex(key)).toBe(v.keyHex)
    }, SLOW)

    test(`${name}: every blob opens under the pinned key, to the vector's device`, async () => {
      const want = { signingPubkeyHex: v.deviceState.signingPubkeyHex, encryptionPubkeyHex: v.deviceState.encryptionPubkeyHex }

      if (v.paramSet !== 'backup-envelope') {
        const { pinBlob: pin, keyMaterial, deviceKeys: dk } = v
        if (!pin || keyMaterial === undefined || !dk) throw new Error(`${name}: a build parameter set without its blobs`)
        expect(pin.salt).toBe(v.saltHex)
        expect(new TextDecoder().decode(await open(v.keyHex, pin.nonce, pin.ciphertext))).toBe(keyMaterial)

        expect(dk.salt).toBe(v.saltHex)
        expect([dk.argon2MCost, dk.argon2TCost, dk.argon2PCost]).toEqual([v.mCostKib, v.tCost, v.pCost])
        expect(pubkeysOf(await open(v.keyHex, dk.nonce, dk.ciphertext))).toEqual(want)
      } else {
        expect(v.deviceKeys).toBeUndefined()
      }

      const backup = JSON.parse(v.backupJson) as { d: { s: string; m: number; i: number; p: number; n: string; c: string } }
      expect(backup.d.s).toBe(v.saltHex)
      expect([backup.d.m, backup.d.i, backup.d.p]).toEqual([v.mCostKib, v.tCost, v.pCost])
      expect(pubkeysOf(await open(v.keyHex, backup.d.n, backup.d.c, LABEL_BACKUP))).toEqual(want)
    })
  }
})
