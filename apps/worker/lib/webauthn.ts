import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type VerifiedRegistrationResponse,
  type VerifiedAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server'
import type { WebAuthnCredential } from '../types'
import { uint8ArrayToBase64URL } from './helpers'
import { proxyHeadersTrusted } from './client-ip'

/**
 * The origin the browser was on, which it signs into `clientDataJSON`.
 *
 * TLS ends at the reverse proxy and the server itself is reached over plain
 * HTTP, so `request.url` says `http:` for a site the browser loaded over
 * `https:`. The proxy reports the real scheme in `X-Forwarded-Proto`, believed
 * under the same condition as the other proxy headers (lib/client-ip.ts).
 */
export function webauthnOrigin(request: Request): string {
  const url = new URL(request.url)
  const forwardedProto = proxyHeadersTrusted(request) ? request.headers.get('X-Forwarded-Proto') : null
  return forwardedProto === 'https' ? `https://${url.host}` : url.origin
}

/**
 * A new WebAuthn user handle: 32 random bytes, base64url. Authenticators file a
 * member's passkeys under it and passkey providers keep a copy, so it is derived
 * from nothing and identifies nobody (WebAuthn §14.6.1).
 */
export function newUserHandle(): string {
  return uint8ArrayToBase64URL(crypto.getRandomValues(new Uint8Array(32)))
}

/**
 * The name an authenticator stores a passkey under, and lists before anyone is
 * verified, so it says nothing about the member: the hotline's name, and a
 * suffix from the random handle that tells two accounts apart.
 */
function passkeyName(rpName: string, userHandle: Uint8Array): string {
  const suffix = Array.from(userHandle.slice(0, 2), b => b.toString(16).padStart(2, '0')).join('')
  return `${rpName} (${suffix})`
}

export async function generateRegOptions(
  userHandle: string,
  existingCreds: WebAuthnCredential[],
  rpID: string,
  rpName: string,
) {
  const userID = new Uint8Array(base64URLToUint8Array(userHandle))
  const name = passkeyName(rpName, userID)
  return generateRegistrationOptions({
    rpName,
    rpID,
    userID,
    userName: name,
    userDisplayName: name,
    attestationType: 'none',
    authenticatorSelection: {
      // Discoverable: sign-in names no credential, so the authenticator must
      // be able to find this one by itself.
      residentKey: 'required',
      userVerification: 'required',
    },
    excludeCredentials: existingCreds.map(c => ({
      id: c.id,
      transports: c.transports as AuthenticatorTransport[],
    })),
  })
}

export async function verifyRegResponse(
  response: RegistrationResponseJSON,
  challenge: string,
  origin: string,
  rpID: string,
): Promise<VerifiedRegistrationResponse> {
  return verifyRegistrationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
  })
}

/**
 * Sign-in options are handed to anyone, so they list no credential: the
 * authenticator offers the passkeys it holds for this site (WebAuthn §5.5).
 */
export async function generateAuthOptions(rpID: string) {
  return generateAuthenticationOptions({
    rpID,
    userVerification: 'required',
    allowCredentials: [],
  })
}

export async function verifyAuthResponse(
  response: AuthenticationResponseJSON,
  credential: WebAuthnCredential,
  challenge: string,
  origin: string,
  rpID: string,
): Promise<VerifiedAuthenticationResponse> {
  return verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: {
      id: credential.id,
      publicKey: new Uint8Array(base64URLToUint8Array(credential.publicKey).buffer) as Uint8Array<ArrayBuffer>,
      counter: credential.counter,
      transports: credential.transports as AuthenticatorTransport[],
    },
  })
}

function base64URLToUint8Array(base64url: string): Uint8Array {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/')
  const padding = '='.repeat((4 - base64.length % 4) % 4)
  const binary = atob(base64 + padding)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}
