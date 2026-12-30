/**
 * Metrics endpoints.
 *
 * Two formats:
 * - GET /api/metrics              — JSON summary (admin-only, for dashboards)
 * - GET /api/metrics/prometheus   — Prometheus text exposition (for scrapers)
 *
 * Metrics are collected in-memory and reset on process restart.
 */
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import type { AppEnv } from '../types'
import { getErrorSummary } from '../lib/error-counter'
import { auth } from '../middleware/auth'
import { requirePermission } from '../middleware/permission-guard'
import { getAllCircuitBreakerMetrics, type CircuitBreakerMetrics } from '../lib/circuit-breaker'
import { timingSafeCompareDigest } from '../lib/timing-safe'
import { renderWorkerLivenessMetrics } from '../metrics/worker-liveness'
import { renderSipEdgeMetrics } from '../metrics/sip-edge'
import { metricsResponseSchema } from '@protocol/schemas/metrics'
import { authErrors } from '../openapi/helpers'

const metrics = new Hono<AppEnv>()

// ---------------------------------------------------------------------------
// In-memory metric stores
// ---------------------------------------------------------------------------

const counters: Map<string, number> = new Map()
const gauges: Map<string, number> = new Map()

// Histogram: name → { buckets: [le, count][], sum, count }
const HISTOGRAM_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

interface HistogramData {
  buckets: Map<number, number>  // le → cumulative count
  sum: number
  count: number
}

const histograms: Map<string, HistogramData> = new Map()

const startTime = Date.now()

// ---------------------------------------------------------------------------
// Public API for middleware / services to record metrics
// ---------------------------------------------------------------------------

function metricName(key: string): string {
  return key.split('{')[0]
}

/**
 * Escape a label value for the Prometheus text format (backslash, double quote,
 * newline). A value that carries a `"` (a request path is attacker-chosen)
 * would otherwise close the label early and corrupt the whole scrape.
 */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function labelStr(labels?: Record<string, string>): string {
  if (!labels || Object.keys(labels).length === 0) return ''
  return `{${Object.entries(labels).map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`
}

/** Increment a counter metric */
export function incCounter(name: string, labels?: Record<string, string>): void {
  const key = name + labelStr(labels)
  counters.set(key, (counters.get(key) ?? 0) + 1)
}

/** Set a gauge metric to an absolute value */
export function setGauge(name: string, value: number, labels?: Record<string, string>): void {
  const key = name + labelStr(labels)
  gauges.set(key, value)
}

/** Increment a gauge */
export function incGauge(name: string, labels?: Record<string, string>): void {
  const key = name + labelStr(labels)
  gauges.set(key, (gauges.get(key) ?? 0) + 1)
}

/** Decrement a gauge */
export function decGauge(name: string, labels?: Record<string, string>): void {
  const key = name + labelStr(labels)
  gauges.set(key, (gauges.get(key) ?? 0) - 1)
}

/** Record a histogram observation (value in seconds) */
export function observeHistogram(name: string, value: number, labels?: Record<string, string>): void {
  const key = name + labelStr(labels)
  let data = histograms.get(key)
  if (!data) {
    data = { buckets: new Map(HISTOGRAM_BUCKETS.map(le => [le, 0])), sum: 0, count: 0 }
    histograms.set(key, data)
  }
  for (const le of HISTOGRAM_BUCKETS) {
    if (value <= le) data.buckets.set(le, (data.buckets.get(le) ?? 0) + 1)
  }
  data.sum += value
  data.count += 1
}

// ---------------------------------------------------------------------------
// Domain-specific metric helpers (called by routes / services)
// ---------------------------------------------------------------------------

/** Record an HTTP request (called by metrics middleware in app.ts) */
export function recordHttpRequest(method: string, path: string, status: number, durationSec: number): void {
  const statusClass = `${Math.floor(status / 100)}xx`
  incCounter('llamenos_http_requests_total', { method, status: String(status), status_class: statusClass })
  observeHistogram('llamenos_http_request_duration_seconds', durationSec, { method, path, status: String(status) })
}

/** Update active call count */
export function setActiveCalls(count: number): void {
  setGauge('llamenos_active_calls', count)
}

/** Update active conversation count */
export function setActiveConversations(count: number): void {
  setGauge('llamenos_active_conversations', count)
}

/** Update SIP bridge status per hub (1=up, 0=down) */
export function setSipBridgeStatus(hubId: string, up: boolean): void {
  setGauge('llamenos_sip_bridge_status', up ? 1 : 0, { hub_id: hubId })
}

// ---------------------------------------------------------------------------
// Alerting counters (instance-level, #2330)
//
// ONE declared registry of the counter families an alert rule reads. Every
// label is a CLOSED union, so a hub, user, caller, provider id or address can
// not be passed to a recorder, and nothing downstream can grow a per-entity
// series. The rules judge the whole instance from outside the app, so they
// still work when hub-level alerting is itself what broke.
//
// Every series is published as 0 from process start: Prometheus' increase()
// reports nothing for a series that first appears already at 1, so a counter
// born on its first event would make the very first failure invisible.
// ---------------------------------------------------------------------------

/** Why a provider webhook was refused before reaching a handler. */
export type WebhookRejectReason = 'no_provider' | 'ip_not_allowed' | 'signature_invalid'

/**
 * Whether the refused request carried our own provider account. `own_account`
 * is reserved for the conjunction "provider egress address AND our account id
 * AND a bad signature" (see telephony/webhook-rejection.ts); everything else,
 * including every request an anonymous caller can forge, is `unattributed`.
 */
export type WebhookAttribution = 'own_account' | 'unattributed'

/** Why a call that reached the ringing path could not be routed. */
export type CallUnroutableReason = 'no-volunteers' | 'no-available-volunteers' | 'telephony-failure' | 'ring-error'

export type VoipPushTransport = 'apns' | 'ntfy'
/** `credentials`: our APNs key / ntfy token was refused. `device`: that device's token is gone. */
export type VoipPushFailureReason = 'credentials' | 'device' | 'other'
export type VoipPushOutcome = 'sent' | VoipPushFailureReason

/** The relay's rate-limited kind groups (ws-manager `kindGroup()`), plus `unknown` for ephemeral kinds. */
export type RelayKindGroup = 'calls' | 'messages' | 'records' | 'blast' | 'unknown'
export type RelayDropReason =
  | 'rate_limited'
  | 'no_hub'
  | 'seal_failed'
  | 'no_connection_manager'
  | 'outbox_enqueue_failed'

export type RateLimitFailOpenTier = 'strict' | 'write' | 'read' | 'webhook' | 'poll' | 'provisioning_room'

interface CounterFamily {
  readonly name: string
  readonly help: string
  /** Every label set the family can take. `[{}]` for an unlabelled counter. */
  readonly series: readonly Record<string, string>[]
}

function product<K extends string>(key: K, values: readonly string[]): Record<K, string>[] {
  return values.map((v) => ({ [key]: v }) as Record<K, string>)
}

function cross(
  a: readonly Record<string, string>[],
  b: readonly Record<string, string>[],
): Record<string, string>[] {
  return a.flatMap((x) => b.map((y) => ({ ...x, ...y })))
}

const CALL_UNROUTABLE_REASONS: readonly CallUnroutableReason[] = [
  'no-volunteers',
  'no-available-volunteers',
  'telephony-failure',
  'ring-error',
]
const VOIP_TRANSPORTS: readonly VoipPushTransport[] = ['apns', 'ntfy']
const VOIP_FAILURE_REASONS: readonly VoipPushFailureReason[] = ['credentials', 'device', 'other']
const RELAY_DROP_REASONS: readonly RelayDropReason[] = [
  'rate_limited',
  'no_hub',
  'seal_failed',
  'no_connection_manager',
  'outbox_enqueue_failed',
]
const RELAY_KIND_GROUPS: readonly RelayKindGroup[] = ['calls', 'messages', 'records', 'blast', 'unknown']
const RATE_LIMIT_FAIL_OPEN_TIERS: readonly RateLimitFailOpenTier[] = [
  'strict',
  'write',
  'read',
  'webhook',
  'poll',
  'provisioning_room',
]

/**
 * The declared alerting counter families. Label order inside each series is the
 * order the recorders pass them, which is the order the exposition prints.
 */
const ALERTING_COUNTER_FAMILIES: readonly CounterFamily[] = [
  {
    name: 'llamenos_telephony_webhook_rejected_total',
    help: 'Provider webhooks refused before reaching a handler, by reason and attribution (never by hub or address)',
    series: [
      { reason: 'no_provider', attribution: 'unattributed' },
      { reason: 'ip_not_allowed', attribution: 'unattributed' },
      { reason: 'signature_invalid', attribution: 'own_account' },
      { reason: 'signature_invalid', attribution: 'unattributed' },
    ],
  },
  {
    name: 'llamenos_calls_inbound_total',
    help: 'Inbound calls that entered the ringing queue (instance-wide, no hub label)',
    series: [{}],
  },
  {
    name: 'llamenos_calls_answered_total',
    help: 'Inbound calls a volunteer answered (instance-wide, no hub label)',
    series: [{}],
  },
  {
    name: 'llamenos_calls_unroutable_total',
    help: 'Calls that reached the ringing path and could not be routed, by reason (instance-wide, no hub label)',
    series: product('reason', CALL_UNROUTABLE_REASONS),
  },
  {
    name: 'llamenos_telephony_webhook_errors_total',
    help: 'Authenticated provider webhooks the server answered with a 5xx (counted after validation, so unauthenticated traffic cannot drive it)',
    series: [{}],
  },
  {
    name: 'llamenos_voip_push_sent_total',
    help: 'VoIP pushes accepted by the push transport, by transport',
    series: product('transport', VOIP_TRANSPORTS),
  },
  {
    name: 'llamenos_voip_push_failed_total',
    help: 'VoIP pushes that failed, by transport and reason (credentials = our key or token was refused; device = that device token is gone)',
    series: cross(product('transport', VOIP_TRANSPORTS), product('reason', VOIP_FAILURE_REASONS)),
  },
  {
    name: 'llamenos_relay_events_dropped_total',
    help: 'Relay events dropped instead of delivered, by reason and kind group (never by hub)',
    series: cross(product('reason', RELAY_DROP_REASONS), product('kindGroup', RELAY_KIND_GROUPS)),
  },
  {
    name: 'llamenos_background_task_failures_total',
    help: 'Fire-and-forget background tasks that rejected after the request had already been answered',
    series: [{}],
  },
  {
    name: 'llamenos_retention_audit_failures_total',
    help: 'Retention audit appends refused, and audit purges skipped for a faulted chain (instance-wide, no hub label)',
    series: [{}],
  },
  {
    name: 'llamenos_rate_limit_fail_open_total',
    help: 'Requests admitted because the rate-limit store failed (fail-open), by tier',
    series: product('tier', RATE_LIMIT_FAIL_OPEN_TIERS),
  },
]

const COUNTER_HELP: Record<string, string> = Object.fromEntries(
  ALERTING_COUNTER_FAMILIES.map((f) => [f.name, f.help]),
)

/**
 * Every declared series, zero-initialised at module load. Exported so the
 * "alerting counters are zero from boot" test walks the registry rather than a
 * copy of it.
 */
export const ALERTING_COUNTER_SERIES: readonly string[] = ALERTING_COUNTER_FAMILIES.flatMap((f) =>
  f.series.map((labels) => f.name + labelStr(labels)),
)
for (const series of ALERTING_COUNTER_SERIES) counters.set(series, 0)

/** Count one refused provider webhook. */
export function recordWebhookRejected(reason: WebhookRejectReason, attribution: WebhookAttribution): void {
  incCounter('llamenos_telephony_webhook_rejected_total', { reason, attribution })
}

/** Count one inbound call that entered the ringing queue. */
export function recordCallInbound(): void {
  incCounter('llamenos_calls_inbound_total')
}

/** Count one inbound call a volunteer answered. */
export function recordCallAnswered(): void {
  incCounter('llamenos_calls_answered_total')
}

/** Count one call that reached the ringing path and could not be routed. */
export function recordCallUnroutable(reason: CallUnroutableReason): void {
  incCounter('llamenos_calls_unroutable_total', { reason })
}

/** Count one authenticated provider webhook that the server answered with a 5xx. */
export function recordTelephonyWebhookError(): void {
  incCounter('llamenos_telephony_webhook_errors_total')
}

/** Count one VoIP push attempt by its outcome. */
export function recordVoipPush(transport: VoipPushTransport, outcome: VoipPushOutcome): void {
  if (outcome === 'sent') incCounter('llamenos_voip_push_sent_total', { transport })
  else incCounter('llamenos_voip_push_failed_total', { transport, reason: outcome })
}

/** Count one relay event dropped instead of delivered. */
export function recordRelayDrop(reason: RelayDropReason, kindGroup: RelayKindGroup): void {
  incCounter('llamenos_relay_events_dropped_total', { reason, kindGroup })
}

/** Count one fire-and-forget background task that rejected. */
export function recordBackgroundTaskFailure(): void {
  incCounter('llamenos_background_task_failures_total')
}

/** Count one refused retention audit append, or one faulted chain left unpurged; the purge continues. */
export function recordRetentionAuditFailure(): void {
  incCounter('llamenos_retention_audit_failures_total')
}

/** Count one request admitted because the rate-limit store failed. */
export function recordRateLimitFailOpen(tier: RateLimitFailOpenTier): void {
  incCounter('llamenos_rate_limit_fail_open_total', { tier })
}

/** Update backup age in seconds (from last successful backup timestamp) */
export function setBackupAge(seconds: number): void {
  setGauge('llamenos_backup_age_seconds', seconds)
}

// ---------------------------------------------------------------------------
// Circuit breaker grouping
// ---------------------------------------------------------------------------

interface CircuitBreakerGroup {
  name: string
  /** Worst state in the group, as the exported value: 0 closed, 1 open, 2 half_open. */
  state: 0 | 1 | 2
  open: number
  requests: number
  failures: number
  rejections: number
}

/** open > half_open > closed. */
const CIRCUIT_STATE_SEVERITY = { closed: 0, half_open: 1, open: 2 } as const
const CIRCUIT_STATE_VALUE = { closed: 0, open: 1, half_open: 2 } as const

function groupCircuitBreakers(breakers: readonly CircuitBreakerMetrics[]): CircuitBreakerGroup[] {
  const groups = new Map<string, CircuitBreakerGroup & { severity: number }>()
  for (const cb of breakers) {
    const name = cb.metricsName
    let group = groups.get(name)
    if (!group) {
      group = { name, state: 0, severity: 0, open: 0, requests: 0, failures: 0, rejections: 0 }
      groups.set(name, group)
    }
    if (CIRCUIT_STATE_SEVERITY[cb.state] > group.severity) {
      group.severity = CIRCUIT_STATE_SEVERITY[cb.state]
      group.state = CIRCUIT_STATE_VALUE[cb.state]
    }
    if (cb.state === 'open') group.open++
    group.requests += cb.totalRequests
    group.failures += cb.totalFailures
    group.rejections += cb.totalRejections
  }
  return [...groups.values()]
}

// ---------------------------------------------------------------------------
// Prometheus text format renderer
// ---------------------------------------------------------------------------

function formatPrometheusMetrics(): string {
  const lines: string[] = []

  // Process uptime
  const uptimeSeconds = (Date.now() - startTime) / 1000
  lines.push('# HELP llamenos_uptime_seconds Process uptime in seconds')
  lines.push('# TYPE llamenos_uptime_seconds gauge')
  lines.push(`llamenos_uptime_seconds ${uptimeSeconds.toFixed(1)}`)

  // Error counters
  const summary = getErrorSummary()
  lines.push('# HELP llamenos_errors_total Total errors by category')
  lines.push('# TYPE llamenos_errors_total counter')
  for (const [category, count] of Object.entries(summary.errors)) {
    lines.push(`llamenos_errors_total{category="${category}"} ${count}`)
  }

  // HTTP request counters
  lines.push('# HELP llamenos_http_requests_total Total HTTP requests by method and status')
  lines.push('# TYPE llamenos_http_requests_total counter')
  for (const [key, value] of counters) {
    if (key.startsWith('llamenos_http_requests_total')) {
      lines.push(`${key} ${value}`)
    }
  }

  // HTTP request duration histograms
  lines.push('# HELP llamenos_http_request_duration_seconds HTTP request duration in seconds')
  lines.push('# TYPE llamenos_http_request_duration_seconds histogram')
  for (const [key, data] of histograms) {
    if (!key.startsWith('llamenos_http_request_duration_seconds')) continue
    // The key is name + labelStr, so everything from the first `{` is the label
    // set. (A route pattern may itself contain `}`, e.g. `/:id{[0-9]+}`.)
    const labelPart = key.includes('{') ? key.slice(key.indexOf('{')) : ''
    const baseName = key.split('{')[0]
    // Buckets are already cumulative (each le stores count of observations ≤ le)
    for (const le of HISTOGRAM_BUCKETS) {
      const cumulativeCount = data.buckets.get(le) ?? 0
      const lePart = labelPart
        ? labelPart.slice(0, -1) + `,le="${le}"}`
        : `{le="${le}"}`
      lines.push(`${baseName}_bucket${lePart} ${cumulativeCount}`)
    }
    const infPart = labelPart
      ? labelPart.slice(0, -1) + ',le="+Inf"}'
      : '{le="+Inf"}'
    lines.push(`${baseName}_bucket${infPart} ${data.count}`)
    lines.push(`${baseName}_sum${labelPart} ${data.sum.toFixed(6)}`)
    lines.push(`${baseName}_count${labelPart} ${data.count}`)
  }

  // Active calls gauge
  lines.push('# HELP llamenos_active_calls Number of currently active calls')
  lines.push('# TYPE llamenos_active_calls gauge')
  lines.push(`llamenos_active_calls ${gauges.get('llamenos_active_calls') ?? 0}`)

  // Active conversations gauge
  lines.push('# HELP llamenos_active_conversations Number of currently active conversations')
  lines.push('# TYPE llamenos_active_conversations gauge')
  lines.push(`llamenos_active_conversations ${gauges.get('llamenos_active_conversations') ?? 0}`)

  // SIP bridge status (per hub)
  const sipEntries = [...gauges.entries()].filter(([k]) => k.startsWith('llamenos_sip_bridge_status'))
  if (sipEntries.length > 0) {
    lines.push('# HELP llamenos_sip_bridge_status SIP bridge connectivity status per hub (1=up, 0=down)')
    lines.push('# TYPE llamenos_sip_bridge_status gauge')
    for (const [key, value] of sipEntries) {
      lines.push(`${key} ${value}`)
    }
  }

  // Backup age
  const backupAge = gauges.get('llamenos_backup_age_seconds')
  if (backupAge !== undefined) {
    lines.push('# HELP llamenos_backup_age_seconds Seconds since last successful backup')
    lines.push('# TYPE llamenos_backup_age_seconds gauge')
    lines.push(`llamenos_backup_age_seconds ${backupAge}`)
  }

  // Scheduler worker liveness — judged out of process by the WorkerStalled
  // alert rule, since a worker cannot report its own absence (#2323).
  lines.push(...renderWorkerLivenessMetrics())

  // Judged out of process too: an edge that stopped pulling says nothing here.
  lines.push(...renderSipEdgeMetrics())

  // Circuit breaker metrics, grouped by `metricsName`. A breaker keyed per hub
  // (isolation: one hub's outage must not open another's circuit) is exported
  // once, under its group name — a hub id never reaches a label.
  const cbGroups = groupCircuitBreakers(getAllCircuitBreakerMetrics())
  if (cbGroups.length > 0) {
    lines.push('# HELP llamenos_circuit_breaker_state Circuit breaker state, worst across the group (0=closed, 1=open, 2=half_open)')
    lines.push('# TYPE llamenos_circuit_breaker_state gauge')
    lines.push('# HELP llamenos_circuit_breakers_open Number of open circuit breakers in the group')
    lines.push('# TYPE llamenos_circuit_breakers_open gauge')
    lines.push('# HELP llamenos_circuit_breaker_requests_total Total requests through circuit breaker')
    lines.push('# TYPE llamenos_circuit_breaker_requests_total counter')
    lines.push('# HELP llamenos_circuit_breaker_failures_total Total failures recorded by circuit breaker')
    lines.push('# TYPE llamenos_circuit_breaker_failures_total counter')
    lines.push('# HELP llamenos_circuit_breaker_rejections_total Requests rejected by open circuit')
    lines.push('# TYPE llamenos_circuit_breaker_rejections_total counter')

    for (const group of cbGroups) {
      const labels = labelStr({ name: group.name })
      lines.push(`llamenos_circuit_breaker_state${labels} ${group.state}`)
      lines.push(`llamenos_circuit_breakers_open${labels} ${group.open}`)
      lines.push(`llamenos_circuit_breaker_requests_total${labels} ${group.requests}`)
      lines.push(`llamenos_circuit_breaker_failures_total${labels} ${group.failures}`)
      lines.push(`llamenos_circuit_breaker_rejections_total${labels} ${group.rejections}`)
    }
  }

  // Alerting counters — HELP/TYPE once per family, every series (the
  // zero-initialised ones included) below it.
  for (const [name, help] of Object.entries(COUNTER_HELP)) {
    lines.push(`# HELP ${name} ${help}`)
    lines.push(`# TYPE ${name} counter`)
    for (const [key, value] of counters) {
      if (metricName(key) === name) lines.push(`${key} ${value}`)
    }
  }

  // Any additional custom counters
  for (const [key, value] of counters) {
    if (key.startsWith('llamenos_http_requests_total')) continue  // already emitted
    if (metricName(key) in COUNTER_HELP) continue  // already emitted
    const name = key.split('{')[0]
    if (!lines.some(l => l.includes(`# TYPE ${name}`))) {
      lines.push(`# TYPE ${name} counter`)
    }
    lines.push(`${key} ${value}`)
  }

  return lines.join('\n') + '\n'
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

// Prometheus text format — requires bearer token (METRICS_SCRAPE_TOKEN) or authenticated admin
metrics.get('/prometheus',
  describeRoute({
    tags: ['Metrics'],
    summary: 'Prometheus text exposition metrics',
    responses: {
      200: {
        description: 'Prometheus text format metrics',
        content: {
          'text/plain': { schema: { type: 'string' } },
        },
      },
      401: { description: 'Missing or invalid scrape token' },
    },
  }),
  (c) => {
    const authHeader = c.req.header('Authorization') ?? ''
    const scrapeToken = c.env.METRICS_SCRAPE_TOKEN
    if (scrapeToken) {
      const bearerToken = authHeader.replace(/^Bearer\s+/i, '')
      if (!timingSafeCompareDigest(bearerToken, scrapeToken)) {
        return c.json({ error: 'Authentication failed' }, 401)
      }
    } else {
      const pubkey = c.get('pubkey')
      if (!pubkey) return c.json({ error: 'Authentication failed' }, 401)
      const permissions = c.get('permissions')
      if (!permissions?.includes('metrics:read') && !permissions?.includes('*')) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }
    return new Response(formatPrometheusMetrics(), {
      headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' },
    })
  },
)

// JSON summary — admin-only
metrics.get('/',
  describeRoute({
    tags: ['Metrics'],
    summary: 'JSON metrics summary for admin dashboards',
    responses: {
      200: {
        description: 'JSON metrics including uptime, request counts, and errors',
        content: {
          'application/json': {
            schema: resolver(metricsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  auth, requirePermission('metrics:read'), (c) => {
    const summary = getErrorSummary()
    const uptimeSeconds = (Date.now() - startTime) / 1000

    return c.json({
      uptime: {
        seconds: Math.floor(uptimeSeconds),
        formatted: formatUptime(uptimeSeconds),
      },
      requests: {
        total: summary.totalRequests,
      },
      errors: {
        total: summary.totalErrors,
        byCategory: summary.errors,
      },
      gauges: Object.fromEntries(gauges),
      counters: Object.fromEntries(counters),
    })
  },
)

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const parts: string[] = []
  if (d > 0) parts.push(`${d}d`)
  if (h > 0) parts.push(`${h}h`)
  parts.push(`${m}m`)
  return parts.join(' ')
}

export default metrics
