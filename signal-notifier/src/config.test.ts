import { describe, expect, test } from 'vitest'
import { legacyNamesNotice, legacyNamesSet } from './config'

describe('legacy config names (#3514)', () => {
  test('reports NOTIFIER_API_KEY_PREVIOUS when the main token IS set — the case that was silent', () => {
    const env = {
      SIGNAL_NOTIFIER_BEARER_TOKEN: 'main-token',
      NOTIFIER_API_KEY_PREVIOUS: 'old-token',
    }
    const legacy = legacyNamesSet(env)
    expect(legacy).toEqual([
      { name: 'NOTIFIER_API_KEY_PREVIOUS', renameTo: 'SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS' },
    ])
    expect(legacyNamesNotice(legacy)).toBe(
      'NOTIFIER_API_KEY_PREVIOUS is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS',
    )
  })

  test('reports NOTIFIER_API_KEY alongside the main token', () => {
    const legacy = legacyNamesSet({ SIGNAL_NOTIFIER_BEARER_TOKEN: 'main', NOTIFIER_API_KEY: 'old' })
    expect(legacy.map((l) => l.name)).toEqual(['NOTIFIER_API_KEY'])
  })

  test('reports both when both are set, and names each rename', () => {
    const legacy = legacyNamesSet({ NOTIFIER_API_KEY: 'a', NOTIFIER_API_KEY_PREVIOUS: 'b' })
    expect(legacyNamesNotice(legacy)).toBe(
      'NOTIFIER_API_KEY is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN; ' +
        'NOTIFIER_API_KEY_PREVIOUS is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS',
    )
  })

  test('reports nothing for the current names or an empty legacy value', () => {
    expect(
      legacyNamesSet({
        SIGNAL_NOTIFIER_BEARER_TOKEN: 'main',
        SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS: 'prev',
        NOTIFIER_API_KEY_PREVIOUS: '',
      }),
    ).toEqual([])
  })
})
