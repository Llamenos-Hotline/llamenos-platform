/**
 * Unit tests for apps/worker/lib/webauthn.ts
 *
 * Tests the WebAuthn utility functions: generation and verification wrappers.
 * Since these delegate to @simplewebauthn/server, we mock the underlying lib
 * and test our wrappers' parameter mapping.
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { fromProxy, TEST_PROXY_PEER } from '@worker/__tests__/helpers/trusted-proxy'

const mockGenerateRegistrationOptions = vi.fn()
const mockVerifyRegistrationResponse = vi.fn()
const mockGenerateAuthenticationOptions = vi.fn()
const mockVerifyAuthenticationResponse = vi.fn()

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: (...args: unknown[]) => mockGenerateRegistrationOptions(...args),
  verifyRegistrationResponse: (...args: unknown[]) => mockVerifyRegistrationResponse(...args),
  generateAuthenticationOptions: (...args: unknown[]) => mockGenerateAuthenticationOptions(...args),
  verifyAuthenticationResponse: (...args: unknown[]) => mockVerifyAuthenticationResponse(...args),
}))

import { generateRegOptions, verifyRegResponse, generateAuthOptions, verifyAuthResponse, webauthnOrigin, newUserHandle } from '@worker/lib/webauthn'

describe('webauthnOrigin', () => {
  afterEach(() => vi.unstubAllEnvs())

  const behindProxy = (proto?: string, peer = TEST_PROXY_PEER) =>
    fromProxy(new Request('http://hotline.example/api/webauthn/login/verify', { headers: proto ? { 'X-Forwarded-Proto': proto } : {} }), peer)

  it('is https when a trusted proxy says the browser used https', () => {
    vi.stubEnv('TRUST_PROXY_HEADERS', 'true')
    vi.stubEnv('TRUSTED_PROXY_ADDRESSES', TEST_PROXY_PEER)
    expect(webauthnOrigin(behindProxy('https'))).toBe('https://hotline.example')
  })

  it('ignores the header from a peer that is not a trusted proxy (#4148)', () => {
    vi.stubEnv('TRUST_PROXY_HEADERS', 'true')
    vi.stubEnv('TRUSTED_PROXY_ADDRESSES', TEST_PROXY_PEER)
    expect(webauthnOrigin(behindProxy('https', '203.0.113.9'))).toBe('http://hotline.example')
  })

  it('ignores the header when no proxy is trusted', () => {
    vi.stubEnv('TRUST_PROXY_HEADERS', 'false')
    expect(webauthnOrigin(behindProxy('https'))).toBe('http://hotline.example')
  })

  it.each([undefined, 'http', 'javascript'])('falls back to the request\'s own origin for %s', (proto) => {
    vi.stubEnv('TRUST_PROXY_HEADERS', 'true')
    vi.stubEnv('TRUSTED_PROXY_ADDRESSES', TEST_PROXY_PEER)
    expect(webauthnOrigin(behindProxy(proto))).toBe('http://hotline.example')
  })
})

describe('webauthn lib', () => {
  describe('newUserHandle', () => {
    it('is 32 random bytes, new every time', () => {
      const handles = Array.from({ length: 64 }, () => Buffer.from(newUserHandle(), 'base64url'))

      expect(new Set(handles.map(h => h.length))).toEqual(new Set([32]))
      expect(new Set(handles.map(h => h.toString('hex'))).size).toBe(64)
      // No position is fixed, so no part of a handle is a prefix, version or padding.
      for (let i = 0; i < 32; i++) expect(new Set(handles.map(h => h[i])).size).toBeGreaterThan(1)
    })
  })

  describe('generateRegOptions', () => {
    // 32 bytes beginning a3 f9.
    const handle = Buffer.from([0xa3, 0xf9, ...new Array<number>(30).fill(7)]).toString('base64url')

    it('passes correct params to @simplewebauthn/server', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({ challenge: 'ch' })

      const result = await generateRegOptions(
        handle,
        [{ id: 'cred-1', transports: ['internal'] }] as never,
        'example.com',
        'My App',
      )

      expect(result.challenge).toBe('ch')
      expect(mockGenerateRegistrationOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          rpName: 'My App',
          rpID: 'example.com',
          attestationType: 'none',
          authenticatorSelection: {
            residentKey: 'required',
            userVerification: 'required',
          },
        }),
      )
    })

    it('gives the authenticator the stored user handle as user.id', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({ challenge: 'ch' })

      await generateRegOptions(handle, [], 'example.com', 'App')

      const [{ userID }] = mockGenerateRegistrationOptions.mock.lastCall ?? []
      expect(Buffer.from(userID).toString('base64url')).toBe(handle)
    })

    it('names the passkey after the hotline, with a suffix that tells accounts apart', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({ challenge: 'ch' })

      await generateRegOptions(handle, [], 'example.com', 'Night Line')

      expect(mockGenerateRegistrationOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          userName: 'Night Line (a3f9)',
          userDisplayName: 'Night Line (a3f9)',
        }),
      )
    })

    it('excludes existing credentials', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({ challenge: 'ch' })

      await generateRegOptions(
        handle,
        [
          { id: 'cred-1', transports: ['internal'] },
          { id: 'cred-2', transports: ['hybrid', 'usb'] },
        ] as never,
        'example.com',
        'App',
      )

      expect(mockGenerateRegistrationOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          excludeCredentials: [
            { id: 'cred-1', transports: ['internal'] },
            { id: 'cred-2', transports: ['hybrid', 'usb'] },
          ],
        }),
      )
    })
  })

  describe('verifyRegResponse', () => {
    it('passes params correctly', async () => {
      mockVerifyRegistrationResponse.mockResolvedValue({ verified: true })

      const result = await verifyRegResponse(
        { id: 'resp' } as never,
        'challenge-str',
        'https://example.com',
        'example.com',
      )

      expect(result.verified).toBe(true)
      expect(mockVerifyRegistrationResponse).toHaveBeenCalledWith({
        response: { id: 'resp' },
        expectedChallenge: 'challenge-str',
        expectedOrigin: 'https://example.com',
        expectedRPID: 'example.com',
      })
    })
  })

  describe('generateAuthOptions', () => {
    it('lists no credential and requires the owner to be verified', async () => {
      mockGenerateAuthenticationOptions.mockResolvedValue({ challenge: 'auth-ch' })

      const result = await generateAuthOptions('example.com')

      expect(result.challenge).toBe('auth-ch')
      expect(mockGenerateAuthenticationOptions).toHaveBeenCalledWith({
        rpID: 'example.com',
        userVerification: 'required',
        allowCredentials: [],
      })
    })
  })

  describe('verifyAuthResponse', () => {
    it('converts base64url public key to Uint8Array', async () => {
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: { newCounter: 1 },
      })

      const cred = {
        id: 'cred-1',
        publicKey: 'AQID', // base64url for [1, 2, 3]
        counter: 5,
        transports: ['internal'],
      }

      await verifyAuthResponse(
        { id: 'resp' } as never,
        cred as never,
        'challenge',
        'https://example.com',
        'example.com',
      )

      const call = mockVerifyAuthenticationResponse.mock.calls[0][0]
      expect(call.credential.id).toBe('cred-1')
      expect(call.credential.counter).toBe(5)
      // Public key should be a Uint8Array
      expect(call.credential.publicKey).toBeInstanceOf(Uint8Array)
      expect(Array.from(call.credential.publicKey)).toEqual([1, 2, 3])
    })
  })
})
