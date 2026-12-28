/**
 * HTTP request metrics: duration and count per method / route pattern / status.
 *
 * The `path` label is the route PATTERN that handled the request
 * (`/api/hubs/:hubId/calls/:callId/...`), never the concrete path. A concrete
 * path carries whatever the sender typed: an Asterisk call id, a provider SID, a
 * hub id, a `"` that corrupts the exposition. Normalising those by shape (the
 * regex this replaced) cannot be made complete, and a metric label must never
 * carry a per-entity value (#2375).
 *
 * `routePath(c)` is read AFTER `next()`: `c.req.routeIndex` then points at the
 * handler that actually ran, and `routePath` returns its full mounted pattern.
 * A request no route matched reaches no handler, so it is recorded under this
 * middleware's own pattern, `/api/*`: one bounded value.
 */
import type { MiddlewareHandler } from 'hono'
import { routePath } from 'hono/route'
import type { AppEnv } from '../types'
import { recordHttpRequest } from '../routes/metrics'

/** Where the middleware is mounted (`api.use('*')` under `/api`): the label for an unmatched request. */
export const UNMATCHED_ROUTE_LABEL = '/api/*'

export const httpMetrics: MiddlewareHandler<AppEnv> = async (c, next) => {
  const t0 = performance.now()
  await next()
  const durationSec = (performance.now() - t0) / 1000
  recordHttpRequest(c.req.method, routePath(c) || UNMATCHED_ROUTE_LABEL, c.res.status, durationSec)
}
