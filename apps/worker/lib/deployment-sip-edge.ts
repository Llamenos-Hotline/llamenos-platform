/**
 * The SIP edge (Kamailio), as the DEPLOYMENT declares it (#3579, #3240).
 *
 * - `SIP_TRUNK_HEADER_SECRET`: the unguessable half of the value the edge stamps
 *   on a carrier's requests (`X-Llamenos-Trunk: <trunk id>.<secret>`). The PBX
 *   takes a request as the trunk only when it carries that exact value, so
 *   reaching the PBX's SIP listeners is not by itself enough to be the carrier.
 *   The app writes it into the trunk's `identify` object; the edge reads the
 *   same variable.
 * - `SIP_EDGE_TOKEN`: the bearer token between the app and the edge, for this
 *   purpose alone — the edge presents it to pull the carrier allowlist, and the
 *   app presents it to ask the edge to pull now.
 * - `SIP_EDGE_CONTROL_URL`: where that "pull now" goes. Optional: without it the
 *   edge picks a change up on its own timer.
 */

export interface DeploymentSipEdge {
  trunkHeaderSecret: string
  token: string
  controlUrl: string | null
}

/**
 * What either secret may look like. The header secret is written into a SIP
 * header and into an Asterisk `match_header`, where a value wrapped in slashes
 * is a regular expression — so it is a plain token, and long enough to be one.
 */
const SECRET_RE = /^[A-Za-z0-9_-]{32,}$/

/** Each var read by name, so scripts/check-consumed-env.py sees the worker consume it. */
function declaredEnv(): Record<string, string | undefined> {
  return {
    SIP_TRUNK_HEADER_SECRET: process.env.SIP_TRUNK_HEADER_SECRET,
    SIP_EDGE_TOKEN: process.env.SIP_EDGE_TOKEN,
    SIP_EDGE_CONTROL_URL: process.env.SIP_EDGE_CONTROL_URL,
  }
}

function secret(env: Record<string, string | undefined>, name: string): string | null {
  const value = env[name]?.trim()
  return value && SECRET_RE.test(value) ? value : null
}

/** The edge's bearer token, or null when this deployment declares none (no SIP edge). */
export function sipEdgeToken(env: Record<string, string | undefined> = declaredEnv()): string | null {
  return secret(env, 'SIP_EDGE_TOKEN')
}

/** The whole declaration, for writing a trunk, which cannot proceed without it. */
export function requireDeploymentSipEdge(env: Record<string, string | undefined> = declaredEnv()): DeploymentSipEdge {
  const required = (name: string): string => {
    const value = secret(env, name)
    if (!value) {
      throw new Error(
        `This deployment's SIP edge is not declared: set ${name} on the app and the edge ` +
          '(at least 32 characters of A-Z a-z 0-9 _ -; openssl rand -hex 32)',
      )
    }
    return value
  }
  return {
    trunkHeaderSecret: required('SIP_TRUNK_HEADER_SECRET'),
    token: required('SIP_EDGE_TOKEN'),
    controlUrl: env.SIP_EDGE_CONTROL_URL?.trim().replace(/\/+$/, '') || null,
  }
}
