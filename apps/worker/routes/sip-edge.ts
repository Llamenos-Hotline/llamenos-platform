/**
 * What the SIP edge pulls from the app (#3240). Internal network only: the
 * public reverse proxy answers 404 for everything under /internal, and the
 * route takes the edge's own bearer token (SIP_EDGE_TOKEN) and no session.
 *
 * It answers addresses and a trunk id, nothing about any hub, user or caller.
 */
import { Hono } from 'hono'
import type { AppEnv } from '../types'
import { sipEdgeToken } from '../lib/deployment-sip-edge'
import { constantTimeEqual } from '../messaging/webhook-secret'
import { recordSipEdgePull } from '../metrics/sip-edge'

const sipEdge = new Hono<AppEnv>()

sipEdge.get('/carrier-sources', async (c) => {
  const token = sipEdgeToken()
  // A deployment with no SIP edge has no such route.
  if (!token) return c.json({ error: 'Not Found' }, 404)
  const presented = c.req.header('Authorization')?.match(/^Bearer (.+)$/)?.[1] ?? ''
  if (!constantTimeEqual(presented, token)) return c.json({ error: 'Unauthorized' }, 401)

  const sources = await c.get('services').providerSetup.sipEdgeCarrierSources()
  recordSipEdgePull()
  return c.json(sources)
})

export default sipEdge
