/**
 * The PBX's ARI endpoint as a deployment declares it (lib/deployment-ari.ts):
 * three env vars on the app, never a field of the provider config.
 */
export const TEST_DEPLOYMENT_ARI = {
  ARI_REST_URL: 'http://asterisk:8088/ari',
  ARI_USERNAME: 'llamenos',
  ARI_PASSWORD: 'ari-pass',
} as const

type AriEnvVar = keyof typeof TEST_DEPLOYMENT_ARI

/**
 * Declare the deployment's ARI endpoint on `process.env` (a var set to
 * `undefined` is left undeclared) and return the function that restores what
 * was there. Pair it with `afterEach` so one test's PBX is never the next one's.
 */
export function declareDeploymentAri(overrides: Partial<Record<AriEnvVar, string | undefined>> = {}): () => void {
  const declared = { ...TEST_DEPLOYMENT_ARI, ...overrides }
  const previous = new Map<AriEnvVar, string | undefined>()
  for (const name of Object.keys(TEST_DEPLOYMENT_ARI) as AriEnvVar[]) {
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
