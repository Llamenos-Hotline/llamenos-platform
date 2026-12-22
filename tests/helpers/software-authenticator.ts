/**
 * A software WebAuthn authenticator, plus the browser half that builds
 * `clientDataJSON`: it answers the options the server hands out with what
 * `navigator.credentials.create()` / `.get()` would return.
 *
 * Written from the W3C WebAuthn Level 3 text, not from the library the server
 * verifies with, so a ceremony that passes pins the format from both sides:
 *
 *   - authenticator data: §6.1; attested credential data: §6.5.1
 *   - COSE_Key for ES256, in CTAP2 canonical order: §6.5.1.1
 *   - `none` attestation object: §6.5.4, §8.7
 *   - assertion signature over authData || SHA-256(clientDataJSON): §6.3.3,
 *     DER-encoded ECDSA: §6.5.5
 *   - clientDataJSON serialization: §5.8.1.1
 *   - a discoverable credential stores the user handle and returns it with
 *     every assertion: §4 ("User Handle")
 *
 * `apps/worker/__tests__/unit/software-authenticator.test.ts` checks it byte for
 * byte against the spec's own ES256 test vectors (§16.2).
 */
import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'

const FLAG_USER_PRESENT = 0x01
const FLAG_USER_VERIFIED = 0x04
const FLAG_BACKUP_ELIGIBLE = 0x08
const FLAG_BACKED_UP = 0x10
const FLAG_ATTESTED_CREDENTIAL_DATA = 0x40

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

/** A credential as the authenticator stores it. The private key never leaves the harness. */
export interface SoftwareCredential {
  id: Uint8Array
  privateKey: Uint8Array
  rpId: string
  /** `user.id` from registration, kept by the authenticator with the key. */
  userHandle: Uint8Array
  signCount: number
}

export interface AuthenticatorFlags {
  userVerified: boolean
  backupEligible?: boolean
  backedUp?: boolean
}

function flagByte(flags: AuthenticatorFlags): number {
  return FLAG_USER_PRESENT
    | (flags.userVerified ? FLAG_USER_VERIFIED : 0)
    | (flags.backupEligible ? FLAG_BACKUP_ELIGIBLE : 0)
    | (flags.backedUp ? FLAG_BACKED_UP : 0)
}

function uint32be(value: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value, false)
  return out
}

/** CBOR byte string (major type 2) of up to 65535 bytes. */
function cborBytes(bytes: Uint8Array): Uint8Array {
  const n = bytes.length
  const head = n < 24 ? [0x40 | n] : n < 256 ? [0x58, n] : [0x59, n >> 8, n & 0xff]
  return concatBytes(Uint8Array.from(head), bytes)
}

/** CBOR text string (major type 3) of up to 23 bytes. */
function cborText(text: string): Uint8Array {
  const bytes = utf8ToBytes(text)
  return concatBytes(Uint8Array.of(0x60 | bytes.length), bytes)
}

/** `{1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}` */
function cosePublicKey(privateKey: Uint8Array): Uint8Array {
  const point = p256.getPublicKey(privateKey, false) // 0x04 || x || y
  return concatBytes(
    Uint8Array.of(0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21),
    cborBytes(point.subarray(1, 33)),
    Uint8Array.of(0x22),
    cborBytes(point.subarray(33, 65)),
  )
}

/** The authenticator's answer to a registration: `none` attestation, AAGUID included. */
export function makeAttestationObject(
  credential: SoftwareCredential,
  flags: AuthenticatorFlags,
  aaguid: Uint8Array = new Uint8Array(16),
): Uint8Array {
  const authData = concatBytes(
    sha256(utf8ToBytes(credential.rpId)),
    Uint8Array.of(flagByte(flags) | FLAG_ATTESTED_CREDENTIAL_DATA),
    uint32be(credential.signCount),
    aaguid,
    Uint8Array.of(credential.id.length >> 8, credential.id.length & 0xff),
    credential.id,
    cosePublicKey(credential.privateKey),
  )
  return concatBytes(
    Uint8Array.of(0xa3),
    cborText('fmt'), cborText('none'),
    cborText('attStmt'), Uint8Array.of(0xa0),
    cborText('authData'), cborBytes(authData),
  )
}

/** The authenticator's answer to a sign-in: its data, and the signature over it. */
export function signAssertion(
  credential: SoftwareCredential,
  flags: AuthenticatorFlags,
  clientDataJSON: Uint8Array,
): { authenticatorData: Uint8Array; signature: Uint8Array } {
  const authenticatorData = concatBytes(
    sha256(utf8ToBytes(credential.rpId)),
    Uint8Array.of(flagByte(flags)),
    uint32be(credential.signCount),
  )
  const signature = p256.sign(
    concatBytes(authenticatorData, sha256(clientDataJSON)),
    credential.privateKey,
    { format: 'der', lowS: false, prehash: true },
  )
  return { authenticatorData, signature }
}

/** The browser's half. `challenge` is the base64url string from the server's options. */
export function clientData(
  type: 'webauthn.create' | 'webauthn.get',
  challenge: string,
  origin: string,
): Uint8Array {
  return utf8ToBytes(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
}

/** `navigator.credentials.create()`: makes a new credential for `rpId` and attests it. */
export function createPasskey(
  options: { challenge: string; rp: { id?: string }; user: { id: string } },
  origin: string,
): { credential: SoftwareCredential; response: RegistrationResponseJSON } {
  const credential: SoftwareCredential = {
    id: crypto.getRandomValues(new Uint8Array(32)),
    privateKey: p256.utils.randomSecretKey(),
    rpId: options.rp.id ?? new URL(origin).hostname,
    userHandle: Buffer.from(options.user.id, 'base64url'),
    signCount: 0,
  }
  return { credential, response: attestPasskey(credential, options.challenge, origin) }
}

/** The registration response for a credential the authenticator already holds. */
export function attestPasskey(
  credential: SoftwareCredential,
  challenge: string,
  origin: string,
): RegistrationResponseJSON {
  const id = base64url(credential.id)
  return {
    id,
    rawId: id,
    type: 'public-key',
    clientExtensionResults: {},
    authenticatorAttachment: 'platform',
    response: {
      clientDataJSON: base64url(clientData('webauthn.create', challenge, origin)),
      attestationObject: base64url(makeAttestationObject(credential, { userVerified: true })),
      transports: ['internal'],
    },
  }
}

/** `navigator.credentials.get()`: counts the use, then signs the challenge. */
export function assertPasskey(
  credential: SoftwareCredential,
  challenge: string,
  origin: string,
  flags: AuthenticatorFlags = { userVerified: true },
): AuthenticationResponseJSON {
  credential.signCount += 1
  const clientDataJSON = clientData('webauthn.get', challenge, origin)
  const { authenticatorData, signature } = signAssertion(credential, flags, clientDataJSON)
  const id = base64url(credential.id)
  return {
    id,
    rawId: id,
    type: 'public-key',
    clientExtensionResults: {},
    authenticatorAttachment: 'platform',
    response: {
      clientDataJSON: base64url(clientDataJSON),
      authenticatorData: base64url(authenticatorData),
      signature: base64url(signature),
      userHandle: base64url(credential.userHandle),
    },
  }
}
