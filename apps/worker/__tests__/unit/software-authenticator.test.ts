/**
 * The test harness's software authenticator (tests/helpers/software-authenticator.ts)
 * against the W3C WebAuthn Level 3 test vectors, §16.2 "ES256 Credential with No
 * Attestation" (https://www.w3.org/TR/webauthn-3/#sctn-test-vectors-none-es256).
 *
 * The passkey BDD scenarios prove "the server accepts what a real authenticator
 * sends" only if the harness really sends that. The inputs are derived the way the
 * spec derives them; the expected outputs are the spec's own bytes.
 */
import { describe, it, expect } from 'vitest'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import {
  base64url,
  clientData,
  makeAttestationObject,
  signAssertion,
  type SoftwareCredential,
} from '../../../../tests/helpers/software-authenticator'

const derive = (salt: number, length: number): Uint8Array =>
  hkdf(sha256, utf8ToBytes('WebAuthn test vectors'), Uint8Array.of(salt), utf8ToBytes('none.ES256'), length)

const credential: SoftwareCredential = {
  privateKey: derive(0x01, 32),
  id: derive(0x05, 32),
  rpId: 'example.org',
  userHandle: derive(0x06, 32),
  signCount: 0,
}

describe('software authenticator vs the W3C WebAuthn ES256 vectors', () => {
  it('attests a new credential with the spec\'s bytes', () => {
    const attestationObject = makeAttestationObject(
      credential,
      { userVerified: false, backupEligible: true, backedUp: true },
      derive(0x04, 16),
    )
    expect(bytesToHex(attestationObject)).toBe(
      'a363666d74646e6f6e656761747453746d74a068617574684461746158a4bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b559000000008446ccb9ab1db374750b2367ff6f3a1f0020f91f391db4c9b2fde0ea70189cba3fb63f579ba6122b33ad94ff3ec330084be4a5010203262001215820afefa16f97ca9b2d23eb86ccb64098d20db90856062eb249c33a9b672f26df61225820930a56b87a2fca66334b03458abf879717c12cc68ed73290af2e2664796b9220',
    )
  })

  it('signs an assertion with the spec\'s bytes', () => {
    const clientDataJSON = clientData('webauthn.get', base64url(derive(0x07, 32)), 'https://example.org')
    expect(bytesToHex(clientDataJSON)).toBe(
      '7b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a224f63446e55685158756c5455506f334a5558543049393770767a7a59425039745a63685879617630314167222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73657d',
    )

    const { authenticatorData, signature } = signAssertion(
      credential,
      { userVerified: false, backupEligible: true, backedUp: true },
      clientDataJSON,
    )
    expect(bytesToHex(authenticatorData)).toBe('bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b51900000000')
    // RFC 6979 deterministic nonce, so the signature is reproducible too.
    expect(bytesToHex(signature)).toBe(
      '3046022100f50a4e2e4409249c4a853ba361282f09841df4dd4547a13a87780218deffcd380221008480ac0f0b93538174f575bf11a1dd5d78c6e486013f937295ea13653e331e87',
    )
  })
})
