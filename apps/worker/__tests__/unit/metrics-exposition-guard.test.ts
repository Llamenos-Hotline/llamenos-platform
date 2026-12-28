/**
 * The cross-cutting negative proof for #2330 / #2375: no exported label value is
 * a per-entity value, every alerting series exists at 0 from boot, and the
 * exposition stays parseable whatever a sender puts in a path.
 *
 * A metric label is the one place an id leaks to everyone who can read a scrape,
 * and it grows a series per entity. So this does not check the labels somebody
 * thought of: it exercises every recorder, registers breakers for two hubs, scrapes,
 * and asserts every label value is either in its family's closed union or a
 * route pattern.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import '@worker/__tests__/mocks/llamenos-crypto-ffi'
import {
  ALERTING_COUNTER_SERIES,
  recordBackgroundTaskFailure,
  recordCallUnroutable,
  recordHttpRequest,
  recordRateLimitFailOpen,
  recordRelayDrop,
  recordRetentionAuditFailure,
  recordTelephonyWebhookError,
  recordVoipPush,
  recordWebhookRejected,
} from '@worker/routes/metrics'
import { getCircuitBreaker } from '@worker/lib/circuit-breaker'
import { parseSeries, scrapeText } from '../helpers/metrics-scrape'

const HUB_A = '4f1c2e9a-7b3d-4c58-9a21-0d6e8b5f3a17'
const HUB_B = '9b8e7d6c-5a4f-4e3d-8c2b-1a0f9e8d7c6b'

/** The closed unions every alerting label may take. */
const CLOSED: Record<string, readonly string[]> = {
  reason: [
    // webhook rejected
    'no_provider', 'ip_not_allowed', 'signature_invalid',
    // calls unroutable
    'no-volunteers', 'no-available-volunteers', 'telephony-failure', 'ring-error',
    // voip push failed
    'credentials', 'device', 'other',
    // relay dropped
    'rate_limited', 'no_hub', 'seal_failed', 'no_connection_manager', 'outbox_enqueue_failed',
  ],
  attribution: ['own_account', 'unattributed'],
  transport: ['apns', 'ntfy'],
  kindGroup: ['calls', 'messages', 'records', 'blast', 'unknown'],
  tier: ['strict', 'write', 'read', 'webhook', 'poll', 'provisioning_room'],
}

/** Labels whose value is a route pattern, a status or a bounded literal rather than a closed union. */
const OPEN_BUT_BOUNDED = new Set(['path', 'method', 'status', 'status_class', 'le', 'name', 'category', 'worker', 'hub_id'])

const PER_ENTITY_VALUE = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, // a UUID
  /[0-9a-f]{8,}/i, // a hex run of 8 or more
  /^\d{9,}\.\d+$/, // an Asterisk unique id
  /\b(CA|RE|SM|PN|AC)[0-9a-f]{32}\b/i, // a provider SID
]

function labelsOf(key: string): Array<[string, string]> {
  const open = key.indexOf('{')
  if (open === -1) return []
  const body = key.slice(open + 1, key.lastIndexOf('}'))
  // name="value" pairs; a value may contain an escaped quote.
  return [...body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[2]])
}

describe('exposition guard', () => {
  let text: string

  beforeAll(async () => {
    // Every recorder, with each of its closed values.
    recordWebhookRejected('no_provider', 'unattributed')
    recordWebhookRejected('signature_invalid', 'own_account')
    for (const reason of ['no-volunteers', 'no-available-volunteers', 'telephony-failure', 'ring-error'] as const) recordCallUnroutable(reason)
    recordTelephonyWebhookError()
    recordVoipPush('apns', 'sent')
    recordVoipPush('ntfy', 'credentials')
    recordVoipPush('apns', 'device')
    recordRelayDrop('seal_failed', 'calls')
    recordRelayDrop('rate_limited', 'unknown')
    recordBackgroundTaskFailure()
    recordRetentionAuditFailure()
    for (const tier of ['strict', 'write', 'read', 'webhook', 'poll', 'provisioning_room'] as const) recordRateLimitFailOpen(tier)

    // Two hubs' telephony breakers, one open: the per-hub key must not reach the scrape.
    for (const hub of [HUB_A, HUB_B]) {
      const breaker = getCircuitBreaker({
        name: `telephony:ringVolunteers:${hub}`,
        metricsName: 'telephony:ringVolunteers',
        failureThreshold: 1,
      })
      await breaker.execute(async () => 'ok')
    }
    await getCircuitBreaker({ name: `telephony:ringVolunteers:${HUB_A}`, metricsName: 'telephony:ringVolunteers' })
      .execute(async () => { throw new Error('provider down') }).catch(() => {})

    recordHttpRequest('GET', '/api/hubs/:hubId/calls/:callId', 200, 0.01)
    text = await scrapeText()
  })

  it('every label value of every series is in its closed union, or a bounded literal', () => {
    for (const key of parseSeries(text).keys()) {
      for (const [label, value] of labelsOf(key)) {
        if (label in CLOSED) {
          expect(CLOSED[label], `${key}: ${label}="${value}"`).toContain(value)
        } else {
          expect(OPEN_BUT_BOUNDED.has(label), `${key}: unexpected label "${label}"`).toBe(true)
        }
      }
    }
  })

  it('no exported label value is a per-entity id', () => {
    for (const key of parseSeries(text).keys()) {
      for (const [label, value] of labelsOf(key)) {
        if (label === 'le') continue // histogram bucket bounds are numbers, not ids
        for (const pattern of PER_ENTITY_VALUE) {
          expect(value, `${key}: ${label}="${value}" matches ${pattern}`).not.toMatch(pattern)
        }
      }
    }
    expect(text).not.toContain(HUB_A)
    expect(text).not.toContain(HUB_B)
  })

  it('exports the per-hub telephony breakers once, as one group, with the worst state', () => {
    const series = parseSeries(text)
    const states = [...series.keys()].filter((k) => k.startsWith('llamenos_circuit_breaker_state{'))
    expect(states).toEqual(['llamenos_circuit_breaker_state{name="telephony:ringVolunteers"}'])
    expect(series.get('llamenos_circuit_breaker_state{name="telephony:ringVolunteers"}')).toBe(1) // open > closed
    expect(series.get('llamenos_circuit_breakers_open{name="telephony:ringVolunteers"}')).toBe(1)
    // One hub's open circuit leaves the other's execute working (isolation is unchanged).
    return getCircuitBreaker({ name: `telephony:ringVolunteers:${HUB_B}`, metricsName: 'telephony:ringVolunteers' })
      .execute(async () => 'still works')
      .then((v) => expect(v).toBe('still works'))
  })

  it('every non-comment line is valid Prometheus text', () => {
    const sample = /^[A-Za-z_:][A-Za-z0-9_:]*(\{([A-Za-z_][A-Za-z0-9_]*="(?:[^"\\]|\\.)*"(,|(?=\})))*\})? (-?\d+(\.\d+)?([eE][+-]?\d+)?|NaN|[+-]Inf)$/
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue
      expect(line).toMatch(sample)
    }
  })

  it('a quote, backslash or newline in a label value is escaped, not exposed raw', () => {
    recordHttpRequest('GET', '/x"}\\\ninjected 1', 200, 0.001)
    return scrapeText().then((body) => {
      expect(body).toContain('path="/x\\"}\\\\\\ninjected 1"')
      expect(body).not.toMatch(/^injected 1/m)
    })
  })
})

describe('alerting counters are zero from boot', () => {
  it('publishes every declared series at 0 in a fresh module instance', async () => {
    vi.resetModules()
    const fresh = await import('@worker/routes/metrics')
    const res = await fresh.default.request(
      '/prometheus',
      { headers: { Authorization: 'Bearer t' } },
      { METRICS_SCRAPE_TOKEN: 't' },
    )
    const series = parseSeries(await res.text())
    expect(fresh.ALERTING_COUNTER_SERIES.length).toBeGreaterThan(30)
    for (const key of fresh.ALERTING_COUNTER_SERIES) {
      expect(series.get(key), `${key} must be present at 0 before its first event`).toBe(0)
    }
    expect(ALERTING_COUNTER_SERIES).toEqual(fresh.ALERTING_COUNTER_SERIES)
  })

  it('declares every series the alert rules select on', () => {
    const declared = new Set(ALERTING_COUNTER_SERIES)
    for (const series of [
      'llamenos_calls_unroutable_total{reason="telephony-failure"}',
      'llamenos_calls_unroutable_total{reason="ring-error"}',
      'llamenos_telephony_webhook_errors_total',
      'llamenos_voip_push_failed_total{transport="apns",reason="credentials"}',
      'llamenos_voip_push_failed_total{transport="ntfy",reason="credentials"}',
      'llamenos_relay_events_dropped_total{reason="seal_failed",kindGroup="calls"}',
      'llamenos_background_task_failures_total',
      'llamenos_retention_audit_failures_total',
      'llamenos_rate_limit_fail_open_total{tier="strict"}',
      'llamenos_rate_limit_fail_open_total{tier="provisioning_room"}',
    ]) {
      expect(declared.has(series), series).toBe(true)
    }
  })
})
