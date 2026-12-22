import { afterEach, expect, it, vi } from 'vitest'

const { safeFetch } = vi.hoisted(() => ({ safeFetch: vi.fn() }))
vi.mock('../../lib/safe-fetch', async (original) => ({ ...(await original<object>()), safeFetch }))

import { twilioProvider } from '../../services/provider-setup/providers/twilio'

afterEach(() => vi.clearAllMocks())

it('asks Twilio to send an SMS again when the server fails to take it', async () => {
  safeFetch.mockResolvedValue(new Response('{}', { status: 200 }))
  const sms = 'https://hotline.example/api/messaging/sms/webhook?hub=h1'

  await twilioProvider.configureWebhooks(
    { accountSid: 'AC-real-looking', authToken: 'token' }, 'PN1',
    { voiceIncoming: 'https://hotline.example/in', voiceStatus: 'https://hotline.example/status', sms },
  )

  const [, init] = safeFetch.mock.calls[0] as [string, { body: string }]
  const registered = new URL(new URLSearchParams(init.body).get('SmsUrl')!)
  expect(registered.href.replace(registered.hash, '')).toBe(sms)
  const overrides = new URLSearchParams(registered.hash.slice(1))
  expect(Number(overrides.get('rc'))).toBeGreaterThan(0)
  expect(overrides.get('rp')!.split(',')).toContain('5xx')
})
