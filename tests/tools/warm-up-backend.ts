/**
 * Pay a fresh test backend's first-route cost once, and leave one hub founded
 * by the test admin behind.
 *
 *   bun tests/tools/warm-up-backend.ts [baseURL]
 *
 * The first request on a fresh database seeds the default roles and settings,
 * which took 49 s on a CI runner — past the iOS UI suite's 15 s hub-creation
 * timeout, so whichever test class ran first had no hub. The tool uses the same
 * signed founder flow as a real client: it initialises the admin's identity if
 * needed, signs a genesis for `POST /api/hubs`, then commits the founder
 * bundle-policy links. No development-only route or reset secret is involved.
 */
import { request } from '@playwright/test'
import { createHubViaApi } from '../api-helpers'

const baseURL = process.argv[2] ?? process.env.TEST_HUB_URL ?? 'http://localhost:3000'
const started = Date.now()
const ctx = await request.newContext({ baseURL, timeout: 300_000 })
try {
  const hubId = await createHubViaApi(ctx, 'native-backend-warmup')
  console.log(`[warm-up-backend] ${baseURL}: warm-up hub ${hubId} created in ${Math.round((Date.now() - started) / 1000)}s`)
} catch (err) {
  console.error(`[warm-up-backend] ${baseURL}: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
} finally {
  await ctx.dispose()
}
