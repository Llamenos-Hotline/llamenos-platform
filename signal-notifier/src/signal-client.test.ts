import { describe, expect, test } from 'vitest'
import { classifyBridgeFailure } from './signal-client'

describe('classifyBridgeFailure', () => {
  const PHONE = '+15551234567'

  test.each([
    [400, `Unregistered user ${PHONE}`, 'unregistered'],
    [404, `{"error":"User ${PHONE} is not registered"}`, 'unregistered'],
    [429, 'slow down', 'rate_limited'],
    [400, `Rate Limit Exceeded for ${PHONE}`, 'rate_limited'],
    [400, `Untrusted Identity for ${PHONE}`, 'untrusted_identity'],
    [503, `anything naming ${PHONE}`, 'http_503'],
  ])('%i %s -> %s', (status, body, code) => {
    const got = classifyBridgeFailure(status, body)
    expect(got).toBe(code)
    expect(got).not.toContain('555')
  })
})
