/**
 * Give the fixed test admin (ADMIN_SEED, CI's TEST_ADMIN_PUBKEY) its user
 * sigchain on a test backend, if it has none, and print the chain head.
 *
 *   bun tests/tools/ensure-test-admin-identity.ts [baseURL]
 *
 * Why it exists (#3133): a hub is founded by a signed genesis that names the
 * founder's user-chain head, and the crate refuses a genesis whose signing
 * device is not active in that chain. The desktop suite gets the chain from the
 * admin's own device (tests/bootstrap.spec.ts). The Android and iOS E2E
 * harnesses found every scenario hub as this admin, signing through the crate
 * (SimulationClient / TestAdminAPI), but neither can create a user chain from a
 * raw seed: the crate makes `user_init` only for the device it holds. This
 * initialises the chain through the real API — the genesis and PUK epoch
 * signed by tests/mocks (pinned to the crate), validated by the server — the
 * same `initializeIdentityViaApi` the backend BDD suite uses.
 *
 * Idempotent: an admin that already has a chain is left alone.
 */
import { request } from '@playwright/test'
import { ADMIN_SEED } from '../api-helpers'
import { founderHead } from '../hub-chain-helpers'

const baseURL = process.argv[2] ?? process.env.TEST_HUB_URL ?? 'http://localhost:3000'
const ctx = await request.newContext({ baseURL })
try {
  const head = await founderHead(ctx, ADMIN_SEED)
  console.log(`[ensure-test-admin-identity] ${baseURL}: test admin sigchain head seq=${head.seq} hash=${head.hash}`)
} finally {
  await ctx.dispose()
}
