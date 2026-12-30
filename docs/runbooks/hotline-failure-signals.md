# Hotline failure signals

## Purpose

`AppDown` only fires when the process cannot be scraped. Every failure on the
caller to volunteer path below can happen while `up == 1`, `/api/health` returns
200 and `AppDown` stays quiet. Before these alerts, each one left a log line, a
counter nobody read, or nothing at all, so a hotline could fail entirely with no
person ever told.

This runbook covers the seven Prometheus alerts that watch that path from outside
the app, one section each. They sit beside the webhook rejection alerts
(`WebhookAuthOutage`, `InboundButNoAnswers`; see
[provider-webhook-rejections.md](provider-webhook-rejections.md)) and the
scheduler alert (`WorkerStalled`; see `docs/operations/monitoring.md`).

The rules live in `deploy/ansible/roles/llamenos-prometheus/templates/alert-rules.yml.j2`
and are unit-tested by `deploy/ansible/roles/llamenos-prometheus/tests/check-alert-rules.sh`.
They reach whoever operates the deployment through the existing Alertmanager
receiver. **They do not notify hub members; the app cannot, when this is what broke.**

**There are no new deploy-time placeholders.** The only value to fill in is the
Alertmanager receiver the role already needs. The two windows below are generic
defaults in `deploy/ansible/roles/llamenos-prometheus/defaults/main.yml`; tune
them to your call volume.

| Variable | Default | Used by |
|---|---|---|
| `prometheus_failure_signal_window` | `15m` | `CallsUnroutable`, `TelephonyWebhookErrors`, `VoipPushCredentialsFailing`, `RelayEventsDropped`, `BackgroundTaskFailing`, `RetentionAuditFailing` |
| `prometheus_rate_limit_fail_open_for` | `5m` | `RateLimitFailingOpen` |

## What the app counts

Every series is instance-wide and carries only a value from a closed list: never
a hub, user, caller, provider id or address. Each is published at `0` from
process start, because Prometheus' `increase()` reports nothing for a series that
first appears already at `1`. They are declared in one registry in
`apps/worker/routes/metrics.ts`.

| Series | Counts |
|---|---|
| `llamenos_calls_unroutable_total{reason}` | A call reached the ringing path and could not be routed: `no-volunteers`, `no-available-volunteers`, `telephony-failure`, `ring-error` |
| `llamenos_telephony_webhook_errors_total` | An authenticated provider webhook answered with a 5xx |
| `llamenos_voip_push_sent_total{transport}` / `llamenos_voip_push_failed_total{transport,reason}` | A VoIP push (`apns`, `ntfy`) accepted, or failed as `credentials`, `device` or `other` |
| `llamenos_relay_events_dropped_total{reason,kindGroup}` | A relay event not delivered: `rate_limited`, `no_hub`, `seal_failed`, `no_connection_manager`, `outbox_enqueue_failed` |
| `llamenos_background_task_failures_total` | A fire-and-forget task that rejected after the request was answered |
| `llamenos_retention_audit_failures_total` | A retention audit append that was refused, or an audit-log purge skipped because its chain is faulted |
| `llamenos_rate_limit_fail_open_total{tier}` | A request admitted because the rate-limit store failed |

The `path` label of `llamenos_http_request_duration_seconds` is the **route
pattern** that answered (`/api/hubs/:hubId/calls/:callId`), never the concrete
path, and an unmatched request is `/api/*`. Dashboards keyed on a path with an
id in it need to use the pattern.

`llamenos_circuit_breaker_*` is exported once per breaker group
(`name="telephony:ringVolunteers"`), with the worst state across hubs and
`llamenos_circuit_breakers_open` counting how many hubs' breakers are open. Each
hub still has its own breaker, so one hub's provider outage does not open
another's; they are only grouped at export.

## What is deliberately not alerted

A rule on a count that anyone on the internet can drive is a way to wake the
operator at will, and a way to bury a real outage under noise. So there is **no
rule** on:

- the raw webhook rejection count (an anonymous sender causes a 403);
- `rate_limited` relay drops (a flooding client causes them);
- VoIP push `device` failures (an uninstalled app causes one);
- the `no-volunteers` and `no-available-volunteers` unroutable reasons. A shift
  that covers 09:00-17:00 with no fallback group answering at 03:00 is the
  schedule working as written, and only the hub knows what its schedule means to
  cover. The hub-level `routing/nobody_would_ring` incident knows it; the
  instance cannot.

## CallsUnroutable

**Means.** A genuine call reached the ringing path and one of two server-side
faults left nobody rung. `reason: telephony_failure` means the provider refused
every ring leg or its circuit breaker was already open. `reason: ring_error`
means a database or code fault was caught inside `startParallelRinging`, including
a failure to create the call record or resolve the ring set. Both are critical.

The ring task catches these faults and resolves normally, so
`BackgroundTaskFailing` cannot see them; `ring-error` is recorded at the catch.
If relay/VoIP volunteers were already notified, an inner dial error is not counted
as unroutable because somebody may still answer.

**Likely causes.** Provider outage; revoked or rotated provider credentials (an
auth failure on the outbound dial); a PBX that is down (self-hosted PBX
providers); an exhausted provider account balance. For `ring_error`, database
unavailability or migration, or an application fault in call creation, roster
resolution, token creation or ring-leg persistence.

**First checks.**

1. App logs for `startParallelRinging failed`, `All ring legs failed to dial` and
   `Telephony ringVolunteers circuit opened`.
2. For `telephony_failure`, the provider's status page and your account balance;
   whether `WebhookAuthOutage` is also firing (a rotated secret shows up there first).
3. For `ring_error`, `/api/health/ready`, the database and whether the alert began
   at a deploy.

```promql
increase(llamenos_calls_unroutable_total{reason=~"telephony-failure|ring-error"}[15m])
llamenos_circuit_breakers_open{name="telephony:ringVolunteers"}
```

**Tune.** `prometheus_failure_signal_window`.

## TelephonyWebhookErrors

**Means.** An authenticated provider webhook (its signature checked out) was
answered with a 5xx. The provider retries a few times and then gives up, so the
call is lost. This is the post-authentication counterpart of the 403 rules in
[provider-webhook-rejections.md](provider-webhook-rejections.md). Counted only
after `validateWebhook` passed, so unauthenticated traffic cannot raise it.
`HighErrorRate` cannot see it: webhook volume is dwarfed by admin traffic in an
instance-wide 5% ratio. Critical.

**Likely causes.** Database unavailable or migrating; a handler bug introduced by
a deploy; an upstream service a handler depends on.

**First checks.** App logs for `Unhandled error` with a `/api/telephony/...`
path; `/api/health/ready`; whether the alert began at a deploy.

```promql
increase(llamenos_telephony_webhook_errors_total[15m])
sum by (path) (rate(llamenos_http_request_duration_seconds_count{path=~"/api/telephony/.*",status=~"5.."}[15m]))
```

**Tune.** `prometheus_failure_signal_window`.

## VoipPushCredentialsFailing

**Means.** The push transport in the `transport` label (`apns` or `ntfy`)
refused **this deployment's own** credentials. No in-app volunteer is woken for
an incoming call until they are renewed. Phone legs still ring, so this is easy
to miss without the alert. Critical.

**Likely causes.** `apns`: the APNs signing key was revoked or its key id/team id
is wrong (`InvalidProviderToken`, `ExpiredProviderToken`, `MissingProviderToken`,
or a 403). `ntfy`: the access token expired or the broker's ACL changed (401/403).

`ntfy` 401/403 counts as `credentials` only when the request actually carried our
bearer token (the configured broker and its public origin). Additional approved
relays receive no token, so their refusal is `other` and does not page.

**First checks.** Renew the APNs key in the Apple developer account and update
`APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`; or reissue the ntfy token
(`NTFY_AUTH_TOKEN`). Then redeploy.

```promql
increase(llamenos_voip_push_failed_total{reason="credentials"}[15m])
increase(llamenos_voip_push_failed_total[15m])   # all reasons, for comparison
```

`device` failures (`BadDeviceToken`, `Unregistered`, `DeviceTokenNotForTopic`,
ntfy 404/410) mean one device's token is gone. They are ordinary and never page.

**Tune.** `prometheus_failure_signal_window`.

## RelayEventsDropped

**Means.** Realtime events (incoming-call rings, message and record updates)
were not delivered because of a server-side fault named in the `reason` label:
`no_hub` (an event with no owning hub), `seal_failed` (the frame could not be
sealed, e.g. `SERVER_SECRET` missing or invalid), `no_connection_manager` (the
WebSocket layer was never initialised), `outbox_enqueue_failed` (the durable
outbox write failed; the in-memory fan-out is still attempted). Warning.

`rate_limited` is **excluded**: a client flood can cause it.

**First checks.** App logs for `publishEvent`, `No connection manager`,
`Outbox enqueue failed`; the database for the last.

```promql
increase(llamenos_relay_events_dropped_total{reason!="rate_limited"}[15m])
```

**Tune.** `prometheus_failure_signal_window`.

## BackgroundTaskFailing

**Means.** A task the server started after answering the request (call-recording
or voicemail processing, ...) rejected. Nothing else reports it: the provider was
already answered. Warning. Ringing faults are handled inside the ring task and
page through `CallsUnroutable` with `reason: ring_error`.

**First checks.** App logs for `Background task failed`. The line carries the
error class and message, with any query parameters removed.

```promql
increase(llamenos_background_task_failures_total[15m])
```

**Tune.** `prometheus_failure_signal_window`.

## RetentionAuditFailing

**Means.** Either a retention job deleted or held expired rows but its
`retentionPurgeExecuted` audit append failed, or a chain's tip disagrees with
its recorded head, so the audit-log purge left every row of that chain in place.
Other hubs and categories continue to purge. A faulted chain refuses appends
until its integrity is restored. Critical.

**Recover the faulted chain.**

1. Preserve the database and app logs. Identify the hub and category in
   `Retention purge audit append failed`, whose counts and `retentionDays` are
   the only record of that job, and the chain fault in
   `audit chain lost its tip; refusing to append` or
   `Retention purge skipped a faulted audit chain`. A fault can also be found by
   the hourly `audit_chain_broken` security event.
2. Stop writers for the affected hub, or stop the app if the platform chain
   (`:platform` in `audit_chain_heads`) is affected. During a rolling upgrade,
   finish retiring the previous release before proceeding: its purge can remove
   the tip that the new release's head remembers.
3. Compare the chain's head with its current tip. The platform chain has
   `audit_log.hub_id IS NULL`; a hub chain has its literal hub id in both tables.

   ```sql
   SELECT chain_key, seq, entry_hash FROM audit_chain_heads
   WHERE chain_key = '<hub-id-or-:platform>';

   SELECT id, seq, entry_hash, previous_entry_hash FROM audit_log
   WHERE hub_id = '<hub-id>' ORDER BY seq DESC LIMIT 1;
   -- For the platform chain, use hub_id IS NULL instead of the hub predicate.
   ```

4. Restore the missing or replaced entries and their matching head from a
   trusted backup taken before the fault. Do not delete the head, renumber rows,
   or copy a different tip over the chain: that discards the evidence the guard
   is preserving. If rows exist without a head after an old release created the
   chain during a rolling upgrade, establish that provenance, stop old writers,
   and rebuild only that chain's missing head. Replace both placeholders with
   the hub id, or with `:platform` for the platform chain. An existing head is
   left as it is.

   ```sql
   INSERT INTO audit_chain_heads (chain_key, seq, entry_hash)
   SELECT '<hub-id-or-:platform>', seq, entry_hash FROM audit_log
   WHERE COALESCE(hub_id, ':platform') = '<hub-id-or-:platform>'
   ORDER BY seq DESC LIMIT 1
   ON CONFLICT (chain_key) DO NOTHING;
   ```

   Verify before resuming writes.
5. Verify the affected chain through `GET /api/hubs/:hubId/audit/verify` or, for
   the platform chain, `GET /api/admin/audit/verify`. Resume writers only after
   verification succeeds and a new append chains to the restored tip. If no
   trusted backup can reconstruct the chain, keep appends stopped and escalate
   under the incident-response runbook.

```promql
increase(llamenos_retention_audit_failures_total[15m])
```

**Tune.** `prometheus_failure_signal_window`.

## RateLimitFailingOpen

**Means.** The rate-limit store has been failing for the tier in the `tier`
label for longer than `prometheus_rate_limit_fail_open_for`, so requests are
admitted without a throttle. Warning. A single blip (a database failover) is
silent: the rule waits out `for`. The expression examines a fixed trailing 5m
range, so keep `prometheus_rate_limit_fail_open_for` at 5m or longer. On a quiet
tier, failures more than 5m apart may never keep the alert pending for that whole
duration, even if every request fails; tune the range and duration together for
that traffic level.

`tier` is one of `strict`, `write`, `read`, `webhook`, `poll` (the middleware
tiers), or `provisioning_room` (the per-room brute-force budget of device
linking). `webhook` also covers the per-caller inbound-call limit.

**First checks.** The database; app logs for `Rate limit check failed, allowing request`.

```promql
increase(llamenos_rate_limit_fail_open_total[5m])
```

### Decision: readiness is not degraded

When the store fails, the limiter fails **open**, and `/api/health/ready` stays
green. This is deliberate (#2927):

- A failing readiness probe takes the only replica out of rotation, or restarts
  it in a loop. That refuses callers, which is exactly what the fail-open exists
  to prevent.
- The machine-readable signal is the counter plus this alert.
- Hub members are not told in the app. The limiter is instance-wide (per-IP and
  per-pubkey API tiers), not per hub, so there is no hub to raise a hub incident
  in. A platform-scope surface would need a new incident category and locale
  strings, and is a separate change if it is ever wanted.

An inbound call whose per-caller limit check throws is also admitted (the caller
gets the greeting, not a 500) and counted under `tier="webhook"`.

## Verifying the alerts

```bash
deploy/ansible/roles/llamenos-prometheus/tests/check-alert-rules.sh
```

Needs Docker and `python3` with `jinja2` and `pyyaml`. Each rule has a case that
fires and one that stays silent on the noise it is deliberately blind to: one
`telephony-failure` fires while 50 `no-available-volunteers` stay silent; one
credentials failure fires while 20 `device` failures stay silent; one
`seal_failed` fires while 500 `rate_limited` stay silent; a rate-limit blip
stays silent while ten minutes of failures fire.
