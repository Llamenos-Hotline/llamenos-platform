/**
 * The self-hosted PBX's ARI endpoint, as the DEPLOYMENT declares it (#1332).
 *
 * `ARI_REST_URL`, `ARI_USERNAME` and `ARI_PASSWORD` come from the worker's
 * environment, the way the sip-bridge reads the same three. They are not
 * provider-config fields and no admin types them: the PBX is part of the stack,
 * not a tenant's account, and two things follow.
 *
 * - There is no SSRF question. The worker talks to exactly the ARI endpoint the
 *   deploy handed it, so a private host (`http://10.0.0.5:8088/ari`, the
 *   multi-host Ansible layout) and a compose name (`http://asterisk:8088/ari`)
 *   are both ordinary, and a request body can steer neither.
 * - The SIP trunk and the volunteer endpoints live on one PBX, so the object
 *   that provisions them is one too. Whoever may write the trunk decides where
 *   every volunteer's phone number is sent, which is why the trunk route needs
 *   a platform permission rather than a hub's `telephony:manage-providers`.
 */

/** Where ARI lives, and what to present to it */
export interface DeploymentAri {
  /** The ARI root, ending in `/ari` — `/asterisk/...` and `/endpoints/...` hang off it */
  ariUrl: string
  ariUsername: string
  ariPassword: string
}

/** The env vars a deploy sets; named in every error so the operator knows what to fix. */
export const ARI_ENV_VARS = ['ARI_REST_URL', 'ARI_USERNAME', 'ARI_PASSWORD'] as const

/**
 * Each var read by name, so scripts/check-consumed-env.py sees the worker consume
 * it and fails until a deploy template renders it.
 */
function declaredEnv(): Record<string, string | undefined> {
  return {
    ARI_REST_URL: process.env.ARI_REST_URL,
    ARI_USERNAME: process.env.ARI_USERNAME,
    ARI_PASSWORD: process.env.ARI_PASSWORD,
  }
}

/**
 * The ARI endpoint this deployment declared, or null when it declared none (a
 * deploy without a self-hosted PBX, or one that has not been given ARI access).
 * A value that is present but unusable throws: a malformed declaration is a
 * deploy defect to surface, not a PBX to quietly treat as absent.
 */
export function deploymentAri(env: Record<string, string | undefined> = declaredEnv()): DeploymentAri | null {
  const url = env.ARI_REST_URL?.trim()
  const username = env.ARI_USERNAME?.trim()
  const password = env.ARI_PASSWORD
  if (!url || !username || !password) return null

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('ARI_REST_URL is not a URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('ARI_REST_URL must use HTTP or HTTPS (it is ARI\'s REST root, not its websocket)')
  }
  // `http://asterisk:8088` and `http://asterisk:8088/ari/` both name the one root.
  const root = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
  return { ariUrl: root.endsWith('/ari') ? root : `${root}/ari`, ariUsername: username, ariPassword: password }
}

/** {@link deploymentAri}, for the paths that cannot proceed without a PBX. */
export function requireDeploymentAri(env: Record<string, string | undefined> = declaredEnv()): DeploymentAri {
  const ari = deploymentAri(env)
  if (!ari) {
    throw new Error(`This deployment declares no Asterisk ARI endpoint: set ${ARI_ENV_VARS.join(', ')} on the app`)
  }
  return ari
}

/** The Authorization header for ARI's HTTP API */
export function ariAuthorization(ari: DeploymentAri): string {
  return `Basic ${btoa(`${ari.ariUsername}:${ari.ariPassword}`)}`
}
