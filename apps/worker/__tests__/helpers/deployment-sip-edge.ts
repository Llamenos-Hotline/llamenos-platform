/**
 * The SIP edge as a deployment declares it (lib/deployment-sip-edge.ts): the
 * trunk header secret, the edge's bearer token and its control URL. The two
 * secrets are generated per test run, never written down.
 */
import { randomBytes } from 'node:crypto'

export const TEST_SIP_EDGE = {
  SIP_TRUNK_HEADER_SECRET: randomBytes(32).toString('hex'),
  SIP_EDGE_TOKEN: randomBytes(32).toString('hex'),
  SIP_EDGE_CONTROL_URL: 'http://kamailio:5070',
} as const

type SipEdgeEnvVar = keyof typeof TEST_SIP_EDGE

/** Declare it on `process.env` (a var set to `undefined` is left undeclared); returns the restore function. */
export function declareDeploymentSipEdge(overrides: Partial<Record<SipEdgeEnvVar, string | undefined>> = {}): () => void {
  const declared = { ...TEST_SIP_EDGE, ...overrides }
  const previous = new Map<SipEdgeEnvVar, string | undefined>()
  for (const name of Object.keys(TEST_SIP_EDGE) as SipEdgeEnvVar[]) {
    previous.set(name, process.env[name])
    const value = declared[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}
