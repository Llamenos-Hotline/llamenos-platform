/**
 * Pay a fresh test backend's first-dev-route cost once, and leave one hub
 * founded by the test admin behind.
 *
 *   bun tests/tools/warm-up-backend.ts [baseURL]
 *
 * The first dev-route request on a fresh database seeds the default roles and
 * settings, which took 49 s on a CI runner — past the iOS UI suite's 15 s
 * hub-creation timeout, so whichever test class ran first had no hub. The
 * request is `POST /api/test-create-hub`, which founds the hub with the test
 * admin's signed genesis (#3139): it takes the admin's SEED, not a pubkey,
 * because a hub with no signed genesis has no members any client recognises.
 * `apps/ios/scripts/native-backend.sh` runs it before
 * `ensure-test-admin-identity.ts`; the route gives the admin its user chain
 * itself, so that script finds one and leaves it alone.
 */
import { ADMIN_SIGNING_SEED } from '../crypto-helpers'

const baseURL = process.argv[2] ?? process.env.TEST_HUB_URL ?? 'http://localhost:3000'
const secret = process.env.DEV_RESET_SECRET ?? 'test-reset-secret'

const started = Date.now()
const res = await fetch(`${baseURL}/api/test-create-hub`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Test-Secret': secret },
  body: JSON.stringify({ name: 'native-backend-warmup', adminSeed: ADMIN_SIGNING_SEED }),
  signal: AbortSignal.timeout(300_000),
})
if (!res.ok) {
  console.error(`[warm-up-backend] ${baseURL}: POST /api/test-create-hub answered ${res.status}: ${await res.text()}`)
  process.exit(1)
}
console.log(`[warm-up-backend] ${baseURL}: warm-up hub created in ${Math.round((Date.now() - started) / 1000)}s`)
