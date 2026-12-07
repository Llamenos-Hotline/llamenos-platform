/**
 * The provider-WebRTC settings are gone (#3441): in-app audio runs over our own
 * SIP edge (#1147), so a Twilio/SignalWire API key secret, key SID, TwiML App SID
 * or a `webrtcEnabled` switch is a provider secret stored at rest for nothing.
 * The contract refuses all four, whichever way a client sends them.
 */
import { describe, expect, it } from 'vitest'
import {
  RETIRED_PROVIDER_FIELDS,
  telephonyProviderSchema,
} from '@protocol/schemas/settings'
import { configureProviderRequestSchema } from '@protocol/schemas/provider-setup/api'
import { templateManifestSchema } from '@protocol/template-types'

const TWILIO = {
  type: 'twilio' as const,
  accountSid: `AC${'0'.repeat(32)}`,
  authToken: 'token',
  phoneNumber: '+15551234567',
}

const RETIRED_VALUES: Record<(typeof RETIRED_PROVIDER_FIELDS)[number], unknown> = {
  webrtcEnabled: true,
  apiKeySid: 'SK123',
  apiKeySecret: 'secret',
  twimlAppSid: 'AP123',
}

describe('retired provider-WebRTC fields (#3441)', () => {
  it('names exactly the four settings the removal covers', () => {
    expect([...RETIRED_PROVIDER_FIELDS].sort()).toEqual(
      ['apiKeySecret', 'apiKeySid', 'twimlAppSid', 'webrtcEnabled'],
    )
  })

  it('accepts a provider config that carries none of them', () => {
    expect(telephonyProviderSchema.safeParse(TWILIO).success).toBe(true)
  })

  for (const field of RETIRED_PROVIDER_FIELDS) {
    it(`the provider settings schema rejects ${field}`, () => {
      const result = telephonyProviderSchema.safeParse({ ...TWILIO, [field]: RETIRED_VALUES[field] })
      expect(result.success).toBe(false)
    })

    it(`provider-setup/configure rejects ${field} among the credentials`, () => {
      const result = configureProviderRequestSchema.safeParse({
        provider: 'twilio',
        credentials: { accountSid: TWILIO.accountSid, authToken: 'token', [field]: String(RETIRED_VALUES[field]) },
      })
      expect(result.success).toBe(false)
    })
  }

  it('provider-setup/configure still accepts ordinary credentials', () => {
    const result = configureProviderRequestSchema.safeParse({
      provider: 'twilio',
      credentials: { accountSid: TWILIO.accountSid, authToken: 'token' },
    })
    expect(result.success).toBe(true)
  })

  it('a template no longer declares webrtcEnabled in its provider defaults', () => {
    expect(Object.keys(templateManifestSchema.shape.providerDefaults.parse(undefined))).not.toContain('webrtcEnabled')
  })
})
