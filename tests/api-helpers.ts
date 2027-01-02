/* eslint-disable @typescript-eslint/no-unused-vars */
/**
 * Authenticated API test helpers.
 *
 * All helpers create proper Ed25519 auth tokens matching the server's auth
 * middleware. The admin seed is used by default; pass a different seedHex for
 * role-specific testing (volunteer, reporter, custom).
 *
 * Use these in step definitions for:
 * - Fast test setup (create volunteers/shifts/bans without UI)
 * - Behavioral verification (check API state after UI actions)
 * - Permission enforcement (verify 403s for restricted roles)
 */

import { type APIRequestContext } from '@playwright/test'
import { devSurfaceSecret, devSurfaceHeaders, harnessClientHeaders } from './dev-surface-secret'
import { commitFounding, setHubMemberBundlesViaChain, signFounding } from './hub-chain-helpers'
import { sealHubValueViaApi } from './v2-keyring-helpers'
import { HUB_VALUE_TYPE } from '@protocol/schemas/sealed'
import type { CustomFieldDefinition, CustomFieldsBodyField } from '@protocol/schemas/settings'
import { simulateCallForNote } from './simulation-helpers'
import { ed25519 } from '@noble/curves/ed25519.js'
import { hexToBytes, bytesToHex, utf8ToBytes } from '@shared/encoding'
import { sha256 } from '@noble/hashes/sha2.js'
import type { FileOwner, UpdateShiftBody, UploadCompleteResponse } from '@protocol/schemas'
import { LABEL_NOTE_KEY, LABEL_FILE_KEY, LABEL_FILE_METADATA, LABEL_BAN_REASON } from '@shared/crypto-labels'
import { buildAuthMessage, randomAuthNonce } from '@shared/auth-message'
import { openCaseMock, sealCaseMock, type CasePurposeMock } from './mocks/case-record-mock'
import type { SeedResultBody } from '@worker/lib/test-seed-result'
import {
  ADMIN_SIGNING_SEED,
  generateContentKey,
  encryptContent,
  wrapKeyForRecipient,
  hpkeRecipientForSeed,
  unwrapKey,
  decryptContent,
  importedDeviceHpkeRecipient,
  encryptMessageForDesktop,
  type DesktopReaderEnvelope,
} from './crypto-helpers'

/**
 * Admin Ed25519 signing seed (32 bytes hex) — deterministic test credential.
 * The corresponding pubkey is derived at runtime via ed25519PubkeyFromSeed.
 *
 * Defined in `./crypto-helpers` and re-exported here: the admin's HPKE
 * recipient key is derived from it (`adminHpkeRecipient`), and that module has
 * to recognise the seed to refuse it where an X25519 secret belongs.
 */
export const ADMIN_SEED = ADMIN_SIGNING_SEED

/** @deprecated Use ADMIN_SEED instead */
export const ADMIN_NSEC = ADMIN_SEED

// ── Ed25519 Authentication ───────────────────────────────────────

export function seedHexToPubkey(seedHex: string): string {
  return bytesToHex(ed25519.getPublicKey(hexToBytes(seedHex)))
}

/**
 * Create an Ed25519 auth token for API calls.
 * Matches the format expected by apps/worker/lib/auth.ts.
 * Includes a random nonce to prevent replay collisions in parallel test workers.
 */
function createEd25519AuthToken(
  seedHex: string,
  method: string,
  path: string,
): { pubkey: string; timestamp: number; token: string; nonce: string } {
  const pubkey = seedHexToPubkey(seedHex)
  const timestamp = Date.now()
  const nonce = randomAuthNonce()
  const message = buildAuthMessage(pubkey, timestamp, method, path, nonce)
  const sig = ed25519.sign(message, hexToBytes(seedHex))
  return { pubkey, timestamp, token: bytesToHex(sig), nonce }
}

/** Signed request headers for `path` (the full `/api/...` path) — for requests the JSON helpers cannot make. */
export function authHeaders(seedHex: string, method: string, path: string): Record<string, string> {
  // Strip query params — server verifies against url.pathname (no query string)
  const pathWithoutQuery = path.split('?')[0]
  const token = createEd25519AuthToken(seedHex, method, pathWithoutQuery)
  return {
    'Authorization': `Bearer ${JSON.stringify(token)}`,
    'Content-Type': 'application/json',
    // Marks this as the harness's own request so the API rate limiter exempts
    // it on a deployed target — see ./dev-surface-secret.ts for why every
    // request needs it and why only the secret-holder is exempt.
    ...devSurfaceHeaders(),
  }
}

// ── Safe JSON parsing (handles HTML error pages) ─────────────────

async function safeJson(res: import('@playwright/test').APIResponse): Promise<unknown> {
  const contentType = res.headers()['content-type'] ?? ''
  if (!contentType.includes('application/json')) return null
  try {
    return await res.json()
  } catch {
    return null
  }
}

/**
 * The status and parsed body of a response that must be JSON or empty — for steps that make a
 * raw `request.*` call (an unauthenticated one, say) which `apiGet`/`apiPost` cannot sign.
 *
 * A body that is present but not JSON (a proxy's HTML error page, a crashed handler's plain
 * text) THROWS, naming the status. The `.json().catch(() => null)` it replaces turned exactly
 * that into `data: null`, so a step carried on and a later `Then` on the status alone could
 * pass against a server that never answered in the API's own format.
 */
export async function readJsonResponse<T = unknown>(
  res: import('@playwright/test').APIResponse,
): Promise<{ status: number; data: T | null }> {
  const text = await res.text()
  if (text === '') return { status: res.status(), data: null }
  let data: T
  try {
    data = JSON.parse(text) as T
  } catch {
    throw new Error(`HTTP ${res.status()} ${res.url()} returned a non-JSON body: ${text.slice(0, 200)}`)
  }
  return { status: res.status(), data }
}

// ── Dev Route Request Primitives ─────────────────────────────────
// Dev routes (/api/test-*) require X-Test-Secret header instead of Bearer auth.
// These are gated by ENVIRONMENT=development + DEV_ROUTES_ENABLED=true + secret.

const DEV_TEST_SECRET = devSurfaceSecret()

function devHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', 'X-Test-Secret': DEV_TEST_SECRET }
}

export async function devPost<T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.post(fullPath, {
    headers: devHeaders(),
    data: body,
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

export async function devGet<T = unknown>(
  request: APIRequestContext,
  path: string,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.get(fullPath, {
    headers: devHeaders(),
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

export async function devDelete<T = unknown>(
  request: APIRequestContext,
  path: string,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.delete(fullPath, {
    headers: devHeaders(),
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

// ── Authenticated Request Primitives ──────────────────────────────

export async function apiGet<T = unknown>(
  request: APIRequestContext,
  path: string,
  seedHex: string = ADMIN_SEED,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.get(fullPath, {
    headers: authHeaders(seedHex, 'GET', fullPath),
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

export async function apiPost<T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Record<string, unknown>,
  seedHex: string = ADMIN_SEED,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.post(fullPath, {
    headers: authHeaders(seedHex, 'POST', fullPath),
    data: body,
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

export async function apiPatch<T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Record<string, unknown>,
  seedHex: string = ADMIN_SEED,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.patch(fullPath, {
    headers: authHeaders(seedHex, 'PATCH', fullPath),
    data: body,
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

export async function apiPut<T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Record<string, unknown>,
  seedHex: string = ADMIN_SEED,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.put(fullPath, {
    headers: authHeaders(seedHex, 'PUT', fullPath),
    data: body,
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

export async function apiDelete<T = unknown>(
  request: APIRequestContext,
  path: string,
  seedHex: string = ADMIN_SEED,
  body?: Record<string, unknown>,
): Promise<{ status: number; data: T }> {
  const fullPath = `/api${path}`
  const res = await request.delete(fullPath, {
    headers: authHeaders(seedHex, 'DELETE', fullPath),
    ...(body !== undefined ? { data: body } : {}),
  })
  const data = await safeJson(res)
  return { status: res.status(), data: data as T }
}

/**
 * Create a hub through the route an operator uses.
 *
 * This called /api/test-create-hub, on the stated grounds that "the
 * authenticated /api/hubs POST requires system:manage-hubs which the bootstrap
 * admin may not have". That is not so: `role-super-admin` carries
 * `permissions: ['*']` (packages/shared/permissions.ts DEFAULT_ROLES), and the
 * bootstrap admin holds that role — global-setup verifies it before any test
 * runs. The dev route was never needed here.
 *
 * It was, however, actively harmful: `devGuard` (apps/worker/app.ts) answers
 * 404 for every /api/test-* outside a development server, so every suite built
 * on this helper — 15 files — could only ever run against a dev box. See #1423.
 *
 * `POST /api/hubs` makes the founder a member through the genesis they sign
 * (#2963), so the admin ends up a member of the hub exactly as the dev route
 * arranged via `adminPubkey`.
 */
export async function createHubViaApi(
  request: APIRequestContext,
  name: string,
  /** IANA zone the hub's shift schedules are written in; the server's default (UTC) when omitted. */
  timezone?: string,
  /** The founder: the shared test admin unless a scenario has a hub admin of its own ({@link createScenarioHubAdminViaApi}). */
  founderSeed: string = ADMIN_SEED,
): Promise<string> {
  const { status, data } = await foundHubViaApi<{ hub?: { id: string } }>(request, {
    name,
    ...(timezone ? { timezone } : {}),
  }, founderSeed)
  if (status !== 201 && status !== 200) {
    throw new Error(`Failed to create hub "${name}": POST /api/hubs returned ${status} ${JSON.stringify(data)}`)
  }
  const id = data?.hub?.id
  if (!id) {
    throw new Error(`POST /api/hubs returned ${status} but no hub id: ${JSON.stringify(data)}`)
  }
  return id
}

/**
 * Found a hub as a client does (#2963) and return the server's answer as-is:
 * `seedHex`'s device signs the genesis, `POST /hubs` creates the hub with it,
 * and — only if it was created — the founder commits each founder bundle's
 * policy. For a step that asserts on the response (status, slug, a refusal);
 * {@link createHubViaApi} when only the id matters.
 */
export async function foundHubViaApi<T = { hub?: { id: string } }>(
  request: APIRequestContext,
  body: Record<string, unknown>,
  seedHex: string = ADMIN_SEED,
): Promise<{ status: number; data: T }> {
  const founding = await signFounding(request, seedHex)
  const res = await apiPost<T>(request, '/hubs', { id: founding.id, genesis: founding.genesis, ...body }, seedHex)
  if (res.status === 201 || res.status === 200) await commitFounding(request, founding)
  return res
}

/**
 * Create a hub that ONE browser spec owns for its lifetime — and leave it.
 *
 * The name is unique per call (a millisecond clock alone collides: two workers
 * starting together both asked for `decrypt-<same ms>` and one got a 409).
 *
 * There is deliberately no matching "delete". The `chromium` project runs four
 * workers against one backend and one admin identity, and creating a hub makes
 * that admin a member of it — so every admin client in every worker polls it.
 * Deleting it makes each of those clients log a `404 Hub not found`, failing
 * whichever spec happens to be running (#2524). The hub is cleaned up by the
 * database reset every run begins with. `tests/hub-lifecycle-guard.test.ts`
 * fails any browser spec that deletes a hub or adopts `hubs[0]`.
 */
export async function createOwnHubViaApi(
  request: APIRequestContext,
  namePrefix: string,
): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  return createHubViaApi(request, `${namePrefix}-${suffix}`)
}

/**
 * A hub admin of one scenario's own (#4069): a fresh identity, promoted to
 * super-admin through the dev surface, that founds the scenario's hub through
 * the API — and, with `browser`, that a page signs in as.
 *
 * Every hub the shared test admin founds makes it a chain member, and every
 * admin client of that user, in every worker, runs the admin jobs of each such
 * hub after unlock (#4056): a new hub's dozen reader groups are created by all
 * of them at once, racing for its head. A user's append in that hub (an
 * invite's bundle policy) then loses those races too, and gives up after three
 * (`APPEND_ATTEMPTS`, hub-chain.ts). A scenario that only needs a hub for a user of
 * its own — not the shared admin in it — founds it with this admin instead, so
 * the shared admin's clients only check that hub's chain: no job applies to a
 * non-member.
 *
 * It does NOT keep the hub off the shared admin's list. `GET /api/hubs` lists
 * every active hub to a super-admin (`resolveHubPermissions` grants a
 * super-admin every hub), and the shared admin is one, as is this admin: each
 * lists, polls and checks every hub the suite founds, whoever founded it.
 */
export async function createScenarioHubAdminViaApi(
  request: APIRequestContext,
  /**
   * `browser`: a page signs in as this admin (`signInScenarioHubAdmin` in
   * helpers.ts), so the key registered is the one the webview's device holds
   * (see {@link createBrowserVolunteerViaApi}); otherwise the raw key test
   * code unwraps with.
   */
  opts: { browser?: boolean } = {},
): Promise<{ seedHex: string; pubkey: string }> {
  const { seedHex, pubkey } = generateTestKeypair()
  const { status, data } = await devPost(request, '/test-promote-admin', { pubkey })
  if (status !== 200) throw new Error(`POST /api/test-promote-admin for a scenario hub admin returned ${status} ${JSON.stringify(data)}`)
  // A hub's admins read what the server seals for them through a registered
  // device key (#1034), as the shared admin's is registered by global-setup.
  await registerDeviceKeyViaApi(request, seedHex, opts.browser ? importedDeviceHpkeRecipient(seedHex).pubkeyHex : undefined)
  return { seedHex, pubkey }
}

/**
 * Make a user a member of a hub holding exactly `roleIds` — as the admin's
 * device does it (#3133): signed role links on the hub's chain, signed by the
 * test admin. There is no unsigned member route.
 */
export async function addHubMemberViaApi(
  request: APIRequestContext,
  hubId: string,
  pubkey: string,
  roleIds: string[] = ['role-volunteer'],
): Promise<void> {
  await setHubMemberBundlesViaChain(request, hubId, ADMIN_SEED, pubkey, roleIds)
}

export async function deleteHubViaApi(
  request: APIRequestContext,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(request, `/hubs/${hubId}`)
  if (status !== 200 && status !== 204) {
    // Loud on purpose (#1502). This used to console.warn, which made a hub
    // that would not delete indistinguishable from one that did — no suite
    // could observe the broken files.conversation_id cascade, for two
    // releases. Teardown that genuinely may race a delete should use
    // deleteHubViaApiIfPresent, which tolerates 404 and nothing else.
    throw new Error(`Failed to delete hub ${hubId}: ${status}`)
  }
}

/**
 * Teardown for a hub the scenario itself may already have deleted.
 *
 * Tolerates 404 and NOTHING else: a hub that is gone is fine, a hub the server
 * refuses to delete is still a failure. Prefer `deleteHubViaApi` whenever the
 * hub is certain to exist.
 */
export async function deleteHubViaApiIfPresent(
  request: APIRequestContext,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(request, `/hubs/${hubId}`)
  if (status !== 200 && status !== 204 && status !== 404) {
    throw new Error(`Failed to delete hub ${hubId}: ${status}`)
  }
}

/**
 * Read the admin's current global roles via the authenticated /auth/me route.
 * Returns null when the call does not succeed (e.g. the user row is momentarily
 * absent during a database reset), which callers treat as "not yet admin".
 */
async function readAdminRoles(request: APIRequestContext): Promise<string[] | null> {
  const { status, data } = await apiGet<{ roles?: string[] }>(request, '/auth/me')
  if (status !== 200) return null
  return data?.roles ?? null
}

/**
 * Ensure the admin user has the correct global role (role-super-admin), and
 * verify it actually took effect.
 *
 * A test-reset deletes every user row; a request that lands inside that window
 * can recreate the admin with the default role-volunteer. Promotion alone is
 * not enough — it can itself race a concurrent reset — so this polls /auth/me
 * until the role is really in place. Failing loudly here beats letting a whole
 * shard fail later with unrelated-looking 403s.
 */
export async function ensureAdminRole(
  request: APIRequestContext,
): Promise<void> {
  const pubkey = seedHexToPubkey(ADMIN_SEED)

  // Already correct — the normal case, and the ONLY reachable case on a
  // deployment. The promotion below exists for a dev-only race (a concurrent
  // /api/test-reset wiping the users table mid-run, recreating the admin as
  // role-volunteer). A deployed server has no test-reset, so nothing can
  // downgrade the admin, and /api/test-promote-admin is 404 there anyway.
  // Checking first means this helper is a no-op rather than a hard failure
  // against a real server (#1423).
  const current = await readAdminRoles(request)
  if (current?.includes('role-super-admin')) return

  let lastRoles: string[] | null = current
  let lastStatus = 0
  for (let attempt = 0; attempt < 5; attempt++) {
    const { status } = await devPost(request, '/test-promote-admin', { pubkey })
    lastStatus = status
    if (status === 200) {
      lastRoles = await readAdminRoles(request)
      if (lastRoles?.includes('role-super-admin')) return
    }
    // Back off — a concurrent reset takes a moment to finish re-seeding.
    await new Promise(r => setTimeout(r, 200 * (attempt + 1)))
  }
  throw new Error(
    `[ensureAdminRole] admin ${pubkey.slice(0, 8)} never reached role-super-admin ` +
    `(test-promote-admin returned ${lastStatus}, /auth/me roles: ${JSON.stringify(lastRoles)})`,
  )
}

/**
 * Verify that the admin user has membership in the given hub.
 * Makes an authenticated API call to a hub-scoped endpoint and checks
 * the response is not 403 (Access denied). If membership is missing,
 * retries by signing the admin back in on the hub's chain.
 *
 * Also ensures the admin has the correct global role (role-super-admin)
 * before checking hub access — a downgraded global role causes 403s on
 * permission-guarded routes even when hub membership is correct.
 */
export async function verifyHubMembership(
  request: APIRequestContext,
  hubId: string,
): Promise<void> {
  // First ensure admin has role-super-admin globally — without this,
  // even correct hub membership won't grant admin-level permissions.
  await ensureAdminRole(request)

  // Try a hub-scoped endpoint that requires any permission
  const { status, data } = await apiGet<unknown>(request, `/hubs/${hubId}/notes?limit=1`)
  if (status === 200) return // Admin has access

  if (status === 403) {
    // The dev backend embeds `debug: { roles, permCount, hubPermCount }` in 403
    // bodies, and hubContext denials say "Access denied". Surfacing the body is
    // the only way to tell a hub-membership denial apart from a permission or
    // WebAuthn-enforcement denial when this only reproduces in CI.
    console.warn(
      `[verifyHubMembership] Admin denied on hub ${hubId} — body: ${JSON.stringify(data)}`,
    )
    // A hub role is a signed link on the hub's chain (#3133), written through the
    // authenticated route every client uses, which works on a deployment as well
    // as a development server (#1423). There is no unsigned dev route to fall back
    // to (#3139).
    const addStatus = await setHubMemberBundlesViaChain(request, hubId, ADMIN_SEED, seedHexToPubkey(ADMIN_SEED), ['role-hub-admin'])
      .then(() => 201, (err: unknown) => {
        console.warn(`[verifyHubMembership] signing the admin into ${hubId} failed: ${err instanceof Error ? err.message : String(err)}`)
        return 0
      })
    // Brief delay for DB commit propagation, then verify
    await new Promise(r => setTimeout(r, 100))
    const { status: retryStatus } = await apiGet<unknown>(request, `/hubs/${hubId}/notes?limit=1`)
    if (retryStatus === 403) {
      // One more attempt: re-ensure admin role and retry
      await ensureAdminRole(request)
      await new Promise(r => setTimeout(r, 200))
      const { status: finalStatus, data: finalData } = await apiGet<unknown>(request, `/hubs/${hubId}/notes?limit=1`)
      if (finalStatus === 403) {
        // A 403 that survives both a hub-role re-add and a global-role re-promote
        // points at the role definitions themselves rather than at membership.
        // Dump what the server currently thinks role-super-admin can do.
        const { status: rolesStatus, data: rolesData } = await apiGet<{
          roles?: { id: string; permissions: string[] }[]
        }>(request, '/settings/roles')
        const superAdmin = rolesData?.roles?.find(r => r.id === 'role-super-admin')
        console.warn(
          `[verifyHubMembership] roles snapshot (status ${rolesStatus}): ` +
          `roleCount=${rolesData?.roles?.length}, ` +
          `role-super-admin permissions=${JSON.stringify(superAdmin?.permissions)}`,
        )
        throw new Error(
          `Admin still lacks hub membership after re-add for hub ${hubId} ` +
          `(status: ${finalStatus}, add-member: ${addStatus}, body: ${JSON.stringify(finalData)})`
        )
      }
    }
  }
  // 401 or other errors during verification are non-fatal — the test itself will catch them
}

// ── Unique Test Data Generators ───────────────────────────────────

// Unique across the whole run, not just this process: the counter is
// per-process, so it is prefixed with the Playwright worker's index. Without
// the prefix every worker produced +12120000001 first, and a scenario asserting
// that a phone number is ABSENT from a response matched another worker's user
// who happened to be listed there (a super-admin reaches every hub's list).
let _phoneSeq = 0
const PHONE_WORKER = String(Number(process.env.TEST_WORKER_INDEX ?? 0) % 100).padStart(2, '0')
export function uniquePhone(): string {
  const seq = ++_phoneSeq
  if (seq > 99_999) throw new Error('uniquePhone: this worker exhausted its 100000 numbers')
  return `+1212${PHONE_WORKER}${String(seq).padStart(5, '0')}`
}

/**
 * A name no other parallel test worker can produce — for anything that hits a
 * uniqueness constraint: hub names (the server derives the slug from them),
 * slugs, entity and report type names (#1632).
 *
 * `Date.now()` alone is millisecond-resolution, so two workers reaching the
 * same step in the same millisecond asked for the same hub and the second got
 * a 409. The random suffix is the uniqueness; the timestamp only keeps names
 * sortable by creation time when reading a database or a log.
 *
 * `separator` joins all three parts, so the result is valid wherever the
 * prefix is: `-` (default) for hub and role slugs, which reject `_`; `_` for
 * entity and report type names, which reject `-`.
 *
 * Enforced by `scripts/check-unique-test-names.ts`.
 */
export function uniqueName(prefix: string, separator: '-' | '_' = '-'): string {
  return [prefix, Date.now(), Math.random().toString(36).slice(2)].join(separator)
}

// ── Keypair Generation ────────────────────────────────────────────

export function generateTestKeypair(): { seedHex: string; pubkey: string } {
  const seedBytes = crypto.getRandomValues(new Uint8Array(32))
  const seedHex = bytesToHex(seedBytes)
  const pubkey = seedHexToPubkey(seedHex)
  return { seedHex, pubkey }
}

// ── Invite Redemption ─────────────────────────────────────────────

/**
 * A distinct simulated client address, for endpoints rate limited per client.
 *
 * The dev and CI servers run with `TRUST_PROXY_HEADERS=true` and have nothing
 * in front of them, so the suite can present itself as many clients rather
 * than one. Without an `X-Forwarded-For` every request in every Playwright
 * worker falls into the single bucket for 127.0.0.1, so the suite's own
 * parallelism — not the behaviour under test — decides who gets a 429.
 *
 * `X-Forwarded-For` alone only works against a directly-reachable server. A
 * deployed instance sits behind Caddy, which overwrites it with the real remote
 * address and strips every other forwarded-for header (#1606) — deliberately,
 * so that no caller can choose its own bucket. Against such a target the whole
 * suite was one client sharing one 5/min bucket per endpoint, which is 18 of
 * the 27 deployed-target failures in #1625.
 *
 * So the address is now presented through `harnessClientHeaders()`, which sends
 * it in `X-Test-Client-Address` as well — a channel the proxy does not rewrite,
 * honoured only for a request carrying the dev surface's shared secret
 * (`apps/worker/lib/route-rate-limit.ts`). The limiter still enforces its
 * production threshold inside the bucket the harness names; nothing is exempt.
 */
export function simulatedClientIp(): string {
  const octet = () => 1 + Math.floor(Math.random() * 254)
  return `10.${octet()}.${octet()}.${octet()}`
}

/**
 * Redeem an invite as ONE client, distinct from every other redeemer.
 *
 * `POST /api/invites/redeem` is rate limited to 5 per minute per client
 * (`apps/worker/routes/invites.ts`) — an anti-enumeration control, and not
 * something any scenario here is asserting. Sharing one bucket across the
 * suite made that control answer 429 to whichever redemption happened to be
 * sixth, which is how "two users simultaneously redeem the same invite code"
 * came to observe ZERO successes instead of one (#1480).
 *
 * Each redeemer is a different person, so each gets its own address. Pass
 * `clientIp` explicitly when a scenario needs two redemptions to come from the
 * same client.
 */
export async function redeemInviteViaApi<T = unknown>(
  request: APIRequestContext,
  code: string,
  seedHex: string,
  clientIp: string = simulatedClientIp(),
): Promise<{ status: number; data: T }> {
  const path = '/api/invites/redeem'
  const pubkey = seedHexToPubkey(seedHex)
  const timestamp = Date.now()
  const token = bytesToHex(
    ed25519.sign(buildAuthMessage(pubkey, timestamp, 'POST', path), hexToBytes(seedHex)),
  )
  const res = await request.post(path, {
    headers: { 'Content-Type': 'application/json', ...harnessClientHeaders(clientIp) },
    data: { code, pubkey, timestamp, token },
  })
  return { status: res.status(), data: (await safeJson(res)) as T }
}

// ── User CRUD ─────────────────────────────────────────────────────

export interface CreateUserResult {
  pubkey: string
  seedHex: string
  /** @deprecated Use seedHex */
  nsec: string
  /** @deprecated Use seedHex */
  deviceKey: string
  name: string
  phone: string
}

/** @deprecated Use CreateUserResult instead */
export type CreateVolunteerResult = CreateUserResult

/**
 * Create a user as the admin.
 *
 * With `hubId`, the user is created under that hub (`POST /hubs/:hubId/users`) and
 * made a MEMBER holding `roleIds` there by signed role links on its chain (#3133). Without it, `roleIds` are GLOBAL roles only,
 * which carry no authority inside any hub unless one of them is super-admin (#1037) —
 * use `hubId` for any actor that acts in a hub.
 */
export async function createUserViaApi(
  request: APIRequestContext,
  options?: {
    name?: string
    phone?: string
    roleIds?: string[]
    hubId?: string
    /** Who creates the account and signs the hub role: the shared test admin unless the hub has an admin of its own ({@link createScenarioHubAdminViaApi}). */
    hubAdminSeed?: string
  },
): Promise<CreateUserResult> {
  const name = options?.name ?? uniqueName('TestUser')
  const phone = options?.phone ?? uniquePhone()
  const roleIds = options?.roleIds ?? ['role-volunteer']

  const { seedHex, pubkey } = generateTestKeypair()

  const path = options?.hubId ? `/hubs/${options.hubId}/users` : '/users'
  // Under a hub the route creates the account only; the hub role is a signed
  // role_grant on the hub's chain, which the admin's device appends (#3133).
  const adminSeed = options?.hubAdminSeed ?? ADMIN_SEED
  const { status } = await apiPost(request, path, {
    name, phone, roleIds: options?.hubId ? [] : roleIds, pubkey,
  }, adminSeed)

  if (status !== 200 && status !== 201) {
    throw new Error(`Failed to create user: ${status}`)
  }
  if (options?.hubId && roleIds.length > 0) await setHubMemberBundlesViaChain(request, options.hubId, adminSeed, pubkey, roleIds)

  return { pubkey, seedHex, nsec: seedHex, deviceKey: seedHex, name, phone }
}

/**
 * Register a device carrying this identity's X25519 encryption key.
 *
 * Uses the real `POST /devices/register` route — no test-only backdoor. The
 * X25519 key comes from `hpkeRecipientForSeed`, the one place that knows how an
 * identity is addressed, so the key registered here is the key tests unwrap
 * with.
 *
 * `x25519Pubkey` overrides that default for an identity that a BROWSER signs in
 * as: the device the webview imports holds the HKDF-derived key, not the seed
 * as a raw scalar (see `createBrowserVolunteerViaApi`).
 */
export async function registerDeviceKeyViaApi(
  request: APIRequestContext,
  seedHex: string,
  x25519Pubkey: string = hpkeRecipientForSeed(seedHex).pubkeyHex,
): Promise<string> {
  const { status, data } = await apiPost(
    request,
    '/devices/register',
    {
      platform: 'ios',
      // Opaque per-identity token: `registerDevice` keys devices by pushToken,
      // so a unique one keeps repeat registrations idempotent per identity.
      pushToken: `test-device-${seedHex.slice(0, 16)}`,
      wakeKeyPublic: x25519Pubkey,
      ed25519Pubkey: seedHexToPubkey(seedHex),
      x25519Pubkey,
      deviceName: 'backend-bdd',
    },
    seedHex,
  )

  if (status !== 204 && status !== 200) {
    throw new Error(
      `Failed to register device encryption key: ${status} ${JSON.stringify(data)}`,
    )
  }

  return x25519Pubkey
}

/**
 * Create a user who can actually READ their own encrypted data.
 *
 * `createUserViaApi` registers an identity: `pubkey` is the Ed25519 AUTH key,
 * which is NOT an HPKE recipient and which the server must never seal to
 * (#1021). Server-sealed records — inbound/outbound messages, transcriptions —
 * resolve their readers through `devices.x25519Pubkey`, so a user with no
 * device key on file gets no envelope at all.
 *
 * This helper adds that missing half, the way a real client does at device
 * registration. Use it for any role that reads encrypted content (volunteers,
 * assignees, message authors). Use plain `createUserViaApi` when the scenario
 * is ABOUT devices and asserts exact device counts — device-lifecycle, PUK
 * envelope distribution, MLS key packages, the device-cap race.
 */
export async function createVolunteerViaApi(
  request: APIRequestContext,
  options?: { name?: string; phone?: string; roleIds?: string[]; hubId?: string },
): Promise<CreateUserResult> {
  const user = await createUserViaApi(request, options)
  await registerDeviceKeyViaApi(request, user.seedHex)
  return user
}

export async function deleteUserViaApi(
  request: APIRequestContext,
  pubkey: string,
): Promise<void> {
  const { status } = await apiDelete(request, `/users/${pubkey}`)
  if (status !== 200) {
    throw new Error(`Failed to delete user: ${status}`)
  }
}

/**
 * Create a user a BROWSER signs in as (`loginAsVolunteer`) who is also a
 * registered hub-key recipient (#3445).
 *
 * `createVolunteerViaApi` registers the seed as a raw X25519 scalar — the key
 * the tests that unwrap IN TEST CODE hold. The webview instead imports the seed
 * as a device (`device_import_and_load`), whose encryption key is
 * HKDF(signingSeed, LABEL_DEVICE_ENCRYPTION_SEED). A hub key an admin device
 * wraps for the registered key then opens for nobody: the volunteer's
 * `useHubKeys` fails with `decryption_failed: HPKE open failed` as soon as any
 * admin client distributes the key — a crypto error the registry, not the
 * client, caused. A real device registers the key it holds, so this is the
 * registry a real device would have written.
 */
export async function createBrowserVolunteerViaApi(
  request: APIRequestContext,
  options?: Parameters<typeof createUserViaApi>[1],
): Promise<CreateUserResult> {
  const user = await createUserViaApi(request, options)
  await registerDeviceKeyViaApi(request, user.seedHex, importedDeviceHpkeRecipient(user.seedHex).pubkeyHex)
  return user
}

/** @deprecated Use deleteUserViaApi instead */
export const deleteVolunteerViaApi = deleteUserViaApi

export async function listUsersViaApi(
  request: APIRequestContext,
): Promise<Array<{ pubkey: string; name: string; phone: string; roles: string[]; active: boolean }>> {
  const { status, data } = await apiGet<{ users: Array<{ pubkey: string; name: string; phone: string; roles: string[]; active: boolean }> }>(request, '/users')
  if (status !== 200) throw new Error(`Failed to list users: ${status}`)
  return data.users
}

/** @deprecated Use listUsersViaApi instead */
export const listVolunteersViaApi = listUsersViaApi

export async function getUserViaApi(
  request: APIRequestContext,
  pubkey: string,
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiGet<Record<string, unknown>>(request, `/users/${pubkey}`, seedHex)
  if (status !== 200) throw new Error(`Failed to get user: ${status}`)
  return data
}

/** @deprecated Use getUserViaApi instead */
export const getVolunteerViaApi = getUserViaApi

export async function updateUserViaApi(
  request: APIRequestContext,
  pubkey: string,
  updates: Record<string, unknown>,
): Promise<void> {
  const { status } = await apiPatch(request, `/users/${pubkey}`, updates)
  if (status !== 200) throw new Error(`Failed to update user: ${status}`)
}

/** @deprecated Use updateUserViaApi instead */
export const updateVolunteerViaApi = updateUserViaApi

// ── Ban CRUD ──────────────────────────────────────────────────────

export interface CreateBanResult {
  phone: string
  phoneHash: string
  reason: string
}

/** A ban's reason as the server stores and returns it: sealed to the hub's admins (#2191). */
export type SealedBanReasonBody = { encryptedContent: string; envelopes: Array<{ pubkey: string; ct: string; enc: string }> }

/**
 * A hub ban's reason the way a client sends it: sealed under `LABEL_BAN_REASON` to the hub
 * admin's device key (`ADMIN_SEED`). The server refuses a ban reason in any other form.
 */
export async function sealBanReasonForTest(reason: string, readerSeeds: string[] = [ADMIN_SEED]): Promise<SealedBanReasonBody> {
  return encryptForTest(reason, readerSeeds, LABEL_BAN_REASON)
}

/** Open a ban's sealed reason as the hub admin; `null` for a ban with none. */
export async function openBanReasonForTest(sealed: SealedBanReasonBody | null): Promise<string | null> {
  if (!sealed) return null
  const admin = hpkeRecipientForSeed(ADMIN_SEED)
  const mine = sealed.envelopes.find(e => e.pubkey === admin.pubkeyHex)
  if (!mine) throw new Error('ban reason carries no envelope addressed to the hub admin')
  const contentKey = await unwrapKey(mine.ct, mine.enc, admin.skHex, LABEL_BAN_REASON)
  return decryptContent(sealed.encryptedContent, contentKey, LABEL_BAN_REASON)
}

export async function createBanViaApi(
  request: APIRequestContext,
  options: { phone?: string; reason?: string; hubId: string },
): Promise<CreateBanResult> {
  const phone = options.phone ?? uniquePhone()
  const reason = options.reason ?? 'E2E test ban'

  const encryptedReason = await sealBanReasonForTest(reason)
  const { status, data } = await apiPost<{ ban: { phoneHash: string } }>(request, hubOwnedPath('/bans', options.hubId), { phone, encryptedReason })
  if (status !== 200 && status !== 201) {
    throw new Error(`Failed to create ban: ${status}`)
  }
  return { phone, phoneHash: data.ban.phoneHash, reason }
}

/** Unban by the opaque handle the ban list returns (`phoneHash`); the server takes no number here. */
export async function removeBanViaApi(
  request: APIRequestContext,
  phoneHash: string,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(request, hubOwnedPath(`/bans/${phoneHash}`, hubId))
  if (status !== 200) throw new Error(`Failed to remove ban: ${status}`)
}

export interface ListedBan {
  phoneHash: string
  /** The reason as the server returns it: sealed, or `null` for a ban with none. */
  encryptedReason: SealedBanReasonBody | null
  /** `encryptedReason` opened as the hub admin — what the admin's own client shows. */
  reason: string | null
  bannedBy: string
  bannedAt: string
}

export async function listBansViaApi(
  request: APIRequestContext,
  hubId: string,
): Promise<ListedBan[]> {
  const { status, data } = await apiGet<{ bans: Array<Omit<ListedBan, 'reason'>> }>(request, hubOwnedPath('/bans', hubId))
  if (status !== 200) throw new Error(`Failed to list bans: ${status}`)
  return Promise.all(data.bans.map(async (ban) => ({ ...ban, reason: await openBanReasonForTest(ban.encryptedReason) })))
}

export async function bulkAddBansViaApi(
  request: APIRequestContext,
  phones: string[],
  reason: string,
  hubId: string,
): Promise<{ count: number }> {
  const encryptedReason = await sealBanReasonForTest(reason)
  const { status, data } = await apiPost<{ count: number }>(request, hubOwnedPath('/bans/bulk', hubId), { phones, encryptedReason })
  if (status !== 200) throw new Error(`Failed to bulk add bans: ${status}`)
  return data
}

// ── Shift CRUD ────────────────────────────────────────────────────

export interface CreateShiftResult {
  id: string
  encryptedName: string
}

/**
 * The path of a hub-owned resource: `/hubs/:hubId<base>`. The ONLY way a helper
 * in this file builds a hub path (#2465).
 *
 * Records, events, evidence, calls, shifts and ring groups have no unscoped route
 * (#2461) — the unscoped mount used to write them into hub '' — so a helper asked
 * for one without a hub is a broken test, not a request to send. The same holds
 * for every other hub-owned resource here (bans, notes, reports, contacts, CMS
 * schema): there used to be a second, optional-hub `hubPath` that returned the
 * bare path when the hub was omitted, so a caller that forgot its hub silently
 * addressed the unscoped mount and a scenario could pass with its subject in no
 * hub at all. A platform resource has its own helper with its own path; it is
 * never reached by leaving the hub out. Fails loudly instead of falling back.
 */
export function hubOwnedPath(base: string, hubId: string): string {
  if (!hubId) throw new Error(`${base} belongs to a hub (#2461): pass the hub id`)
  return `/hubs/${hubId}${base}`
}

export async function createShiftViaApi(
  request: APIRequestContext,
  options: {
    encryptedName?: string
    /** @deprecated use encryptedName */
    name?: string
    startTime?: string
    endTime?: string
    days?: number[]
    userPubkeys?: string[]
    hubId: string
  },
): Promise<CreateShiftResult> {
  const id = crypto.randomUUID()
  const encryptedName = options?.encryptedName ?? options?.name ?? uniqueName('TestShift')
  const startTime = options?.startTime ?? '09:00'
  const endTime = options?.endTime ?? '17:00'
  const days = options?.days ?? [1, 2, 3, 4, 5]
  const userPubkeys = options?.userPubkeys ?? []

  const { status, data } = await apiPost<{ id: string }>(request, hubOwnedPath('/shifts', options.hubId), {
    id, encryptedName, startTime, endTime, days, userPubkeys,
  })
  if (status !== 200 && status !== 201) {
    throw new Error(`Failed to create shift: ${status}`)
  }
  return { id: data.id, encryptedName }
}

/**
 * Clock a volunteer in to a hub, as themselves, through the real route.
 *
 * Ringing requires BOTH consents (apps/worker/services/ringing.ts
 * `resolveRingableVolunteers`): an admin put the volunteer on a shift covering
 * now, AND the volunteer clocked in. A scenario that only creates a shift has
 * established half the precondition, and the hub would fall through to its
 * fallback group — so "on shift" setup steps must call this too.
 *
 * `seedHex` is the VOLUNTEER's seed, not the admin's: clocking somebody else in
 * is not a thing the API permits, and it is the volunteer's own consent.
 */
export async function clockInViaApi(
  request: APIRequestContext,
  hubId: string,
  seedHex: string,
): Promise<void> {
  const { status } = await apiPost(request, hubOwnedPath('/shifts/clock-in', hubId), {}, seedHex)
  if (status !== 200) {
    throw new Error(`Failed to clock in: ${status}`)
  }
}

export async function deleteShiftViaApi(
  request: APIRequestContext,
  id: string,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(request, hubOwnedPath(`/shifts/${id}`, hubId))
  if (status !== 200) throw new Error(`Failed to delete shift: ${status}`)
}

export async function listShiftsViaApi(
  request: APIRequestContext,
  hubId: string,
): Promise<Array<{ id: string; encryptedName: string; startTime: string; endTime: string; days: number[]; userPubkeys: string[] }>> {
  const { status, data } = await apiGet<{ shifts: Array<{ id: string; encryptedName: string; startTime: string; endTime: string; days: number[]; userPubkeys: string[] }> }>(request, hubOwnedPath('/shifts', hubId))
  if (status !== 200) throw new Error(`Failed to list shifts: ${status}`)
  return data.shifts
}

export async function updateShiftViaApi(
  request: APIRequestContext,
  id: string,
  updates: UpdateShiftBody,
  hubId: string,
): Promise<void> {
  const { status } = await apiPatch(request, hubOwnedPath(`/shifts/${id}`, hubId), updates)
  if (status !== 200) throw new Error(`Failed to update shift: ${status}`)
}

export async function getFallbackGroupViaApi(
  request: APIRequestContext,
  hubId: string,
): Promise<{ volunteers: string[] }> {
  const { status, data } = await apiGet<{ userPubkeys: string[] }>(request, hubOwnedPath('/shifts/fallback', hubId))
  if (status !== 200) throw new Error(`Failed to get fallback group: ${status}`)
  return { volunteers: data.userPubkeys ?? [] }
}

/** A hub's fallback group. Per hub only: there is no instance-wide one (#2460). */
export async function setFallbackGroupViaApi(
  request: APIRequestContext,
  volunteers: string[],
  hubId: string,
): Promise<void> {
  const { status } = await apiPut(request, hubOwnedPath('/shifts/fallback', hubId), { userPubkeys: volunteers })
  if (status !== 200) throw new Error(`Failed to set fallback group: ${status}`)
}

/**
 * Select the mock telephony provider for a hub (admin, `settings:manage-telephony`).
 *
 * `POST /calls/:id/answer` only claims a call on a hub that can actually connect the
 * volunteer — an in-app leg on our PBX, or the mock provider (#2168). A test hub has no
 * telephony provider at all, so a scenario that answers a call from the app must put the
 * hub on the mock, exactly as a tester does. Throws if the mock is not selectable here
 * (the host is not a test target) rather than letting the answer 422 later.
 */
export async function enableMockTelephonyViaApi(
  request: APIRequestContext,
  hubId: string,
): Promise<void> {
  await setMockTelephonyViaApi(request, hubId, true)
}

/** Take the mock provider off a hub again; a real provider's config is never touched. */
export async function disableMockTelephonyViaApi(
  request: APIRequestContext,
  hubId: string,
): Promise<void> {
  await setMockTelephonyViaApi(request, hubId, false)
}

async function setMockTelephonyViaApi(request: APIRequestContext, hubId: string, enabled: boolean): Promise<void> {
  const { status, data } = await apiPut(request, hubOwnedPath('/simulated-telephony/mock', hubId), { enabled })
  if (status !== 200) throw new Error(`Failed to set mock telephony to ${enabled} on hub ${hubId}: ${status} ${JSON.stringify(data)}`)
}

// ── Roles CRUD ────────────────────────────────────────────────────

/** `roleResponseSchema` as the tests read it. `name` is null for every custom role (#2780). */
export interface RoleDefinition {
  id: string
  name: string | null
  hubId?: string | null
  slug: string
  permissions: string[]
  isDefault: boolean
  isSystem: boolean
  description: string
  encryptedName?: string | null
  encryptedDescription?: string | null
}

/** A role whose name is in the clear — only ever a seeded default (#2780). */
export type NamedRole = RoleDefinition & { name: string }

/** The seeded default role named `name` ("Reviewer", "Volunteer"), if listed. */
export function findNamedRole(roles: readonly RoleDefinition[], name: string): NamedRole | undefined {
  return roles.find((r): r is NamedRole => r.name === name)
}

export async function listRolesViaApi(
  request: APIRequestContext,
): Promise<RoleDefinition[]> {
  const { status, data } = await apiGet<{ roles: RoleDefinition[] }>(request, '/settings/roles')
  if (status !== 200) throw new Error(`Failed to list roles: ${status}`)
  return data.roles
}

/**
 * Create a custom role in `hubId`, as an admin's device does (#2961): custom
 * roles exist only inside a hub, and a role's `{ name, description }` is a
 * `hub`-tier document sealed to that hub's `members` group through the real
 * crate keyring (tests/v2-keyring-helpers.ts). Most tests need only the
 * permission bundle, so `name` defaults to a unique one. Assign it in that hub
 * ({@link addHubMemberViaApi}, or `createUserViaApi({ hubId, roleIds })`).
 */
export async function createRoleViaApi(
  request: APIRequestContext,
  opts: { hubId: string; permissions: string[]; name?: string; description?: string; seedHex?: string },
): Promise<RoleDefinition> {
  const { status, role } = await createHubRoleViaApi(request, opts.hubId, opts)
  if (status !== 201) {
    throw new Error(`Failed to create role in hub ${opts.hubId}: ${status} ${JSON.stringify(role)}`)
  }
  return role
}

/**
 * The narrowest SEEDED deployment-wide role granting `permission`. A platform
 * permission (`isInstanceLevel`) is granted only by a seeded platform role
 * (#2961, #2177) — there is no custom platform role to make for a test.
 */
export async function seededRoleGranting(request: APIRequestContext, permission: string): Promise<RoleDefinition> {
  const grants = (p: string) => p === permission || p === '*' || (p.endsWith(':*') && permission.startsWith(p.slice(0, -1)))
  const role = (await listRolesViaApi(request))
    .filter(r => !r.hubId && r.permissions.some(grants))
    .sort((a, b) => a.permissions.length - b.permissions.length)[0]
  if (!role) throw new Error(`no seeded platform role grants ${permission}`)
  return role
}

/**
 * POST a custom role to `hubId` and return the server's answer as-is — for a
 * step that asserts on a refusal. The id is minted here (`role-<uuid>`, the
 * seal binds it) unless the step names one.
 */
export async function createHubRoleViaApi(
  request: APIRequestContext,
  hubId: string,
  opts: {
    permissions: string[]; id?: string; name?: string; description?: string
    /** Who defines the role: the shared test admin unless the hub has an admin of its own ({@link createScenarioHubAdminViaApi}). */
    seedHex?: string
  },
): Promise<{ status: number; role: RoleDefinition }> {
  const id = opts.id ?? `role-${crypto.randomUUID()}`
  const seedHex = opts.seedHex ?? ADMIN_SEED
  const sealed = await sealHubValueViaApi(request, hubId, HUB_VALUE_TYPE.role, id, {
    name: opts.name ?? `Custom ${id.slice(5, 13)}`,
    description: opts.description ?? '',
  }, seedHex)
  const { status, data } = await apiPost<RoleDefinition>(request, `/hubs/${hubId}/settings/roles`, { id, permissions: opts.permissions, sealed }, seedHex)
  return { status, role: data }
}

export async function listHubRolesViaApi(
  request: APIRequestContext,
  hubId: string,
): Promise<RoleDefinition[]> {
  const { status, data } = await apiGet<{ roles: RoleDefinition[] }>(request, `/hubs/${hubId}/settings/roles`)
  if (status !== 200) throw new Error(`Failed to list hub roles: ${status}`)
  return data.roles
}

export async function updateRoleViaApi(
  request: APIRequestContext,
  hubId: string,
  id: string,
  updates: { permissions?: string[] },
): Promise<void> {
  const { status } = await apiPatch(request, `/hubs/${hubId}/settings/roles/${id}`, updates)
  if (status !== 200) throw new Error(`Failed to update role: ${status}`)
}

export async function deleteRoleViaApi(
  request: APIRequestContext,
  hubId: string,
  id: string,
): Promise<{ status: number; data: unknown }> {
  // Returns status and body so callers can assert 403 for system roles and
  // surface the server's reason when a delete is refused
  return apiDelete(request, `/hubs/${hubId}/settings/roles/${id}`)
}

export async function getPermissionsCatalogViaApi(
  request: APIRequestContext,
): Promise<{ permissions: Record<string, string>; byDomain: Record<string, Array<{ key: string; label: string }>> }> {
  const { status, data } = await apiGet<{ permissions: Record<string, string>; byDomain: Record<string, Array<{ key: string; label: string }>> }>(request, '/settings/permissions')
  if (status !== 200) throw new Error(`Failed to get permissions catalog: ${status}`)
  return data
}

// ── Notes (list/verify — creation requires encryption) ────────────

export interface NoteRecord {
  id: string
  callId?: string
  conversationId?: string
  contactHash?: string
  authorPubkey: string
  encryptedContent: string
  createdAt: string
  updatedAt: string
  replyCount?: number
}

export async function listNotesViaApi(
  request: APIRequestContext,
  // Notes have no unscoped route (#2395): the hub is required.
  params: { callId?: string; conversationId?: string; page?: number; limit?: number; hubId: string },
): Promise<{ notes: NoteRecord[]; total: number }> {
  const qs = new URLSearchParams()
  if (params?.callId) qs.set('callId', params.callId)
  if (params?.conversationId) qs.set('conversationId', params.conversationId)
  if (params?.page) qs.set('page', String(params.page))
  if (params?.limit) qs.set('limit', String(params.limit))
  const qsStr = qs.toString()
  const path = hubOwnedPath('/notes', params.hubId) + (qsStr ? `?${qsStr}` : '')
  const { status, data } = await apiGet<{ notes: NoteRecord[]; total: number }>(request, path)
  if (status !== 200) throw new Error(`Failed to list notes: ${status}`)
  return data
}

// ── Audit Log ─────────────────────────────────────────────────────

export interface AuditEntry {
  id: string
  action: string
  actorPubkey: string
  details: Record<string, unknown>
  createdAt: string
  entryHash?: string
  previousEntryHash?: string
}

export async function listAuditLogViaApi(
  request: APIRequestContext,
  // A hub's chain; the platform chain is /admin/audit (#2395).
  params: { eventType?: string; search?: string; page?: number; limit?: number; hubId: string },
): Promise<{ entries: AuditEntry[]; total: number }> {
  const qs = new URLSearchParams()
  if (params?.eventType) qs.set('eventType', params.eventType)
  if (params?.search) qs.set('search', params.search)
  if (params?.page) qs.set('page', String(params.page))
  if (params?.limit) qs.set('limit', String(params.limit))
  const qsStr = qs.toString()
  const path = hubOwnedPath('/audit', params.hubId) + (qsStr ? `?${qsStr}` : '')
  const { status, data } = await apiGet<{ entries: AuditEntry[]; total: number }>(request, path)
  if (status !== 200) throw new Error(`Failed to list audit log: ${status}`)
  return data
}

/**
 * The platform chain: deployment-level actions (users created outside a hub,
 * deployment messaging setup, …). Its own route and permission (#2395).
 */
export async function listPlatformAuditLogViaApi(
  request: APIRequestContext,
  params?: { eventType?: string; limit?: number },
): Promise<{ entries: AuditEntry[]; total: number }> {
  const qs = new URLSearchParams()
  if (params?.eventType) qs.set('eventType', params.eventType)
  if (params?.limit) qs.set('limit', String(params.limit))
  const qsStr = qs.toString()
  const { status, data } = await apiGet<{ entries: AuditEntry[]; total: number }>(request, `/admin/audit${qsStr ? `?${qsStr}` : ''}`)
  if (status !== 200) throw new Error(`Failed to list platform audit log: ${status}`)
  return data
}

export interface ChainVerificationResult {
  valid: boolean
  totalEntries: number
  checkedEntries: number
  firstBrokenEntry?: {
    id: string
    seqIndex: number
    expected: string | null
    actual: string | null
    reason: string
  }
}

export async function verifyAuditChainViaApi(
  request: APIRequestContext,
  params: { hubId: string; limit?: number; offset?: number },
): Promise<ChainVerificationResult> {
  const qs = new URLSearchParams()
  if (params.limit != null) qs.set('limit', String(params.limit))
  if (params.offset != null) qs.set('offset', String(params.offset))
  const qsStr = qs.toString()
  const path = hubOwnedPath('/audit/verify', params.hubId) + (qsStr ? `?${qsStr}` : '')
  const { status, data } = await apiGet<ChainVerificationResult>(request, path)
  if (status !== 200) throw new Error(`Failed to verify audit chain: ${status}`)
  return data
}

// ── Reports ───────────────────────────────────────────────────────

export interface ReportRecord {
  id: string
  channelType: string
  status: string
  assignedTo?: string
  createdAt: string
  metadata?: {
    type?: string
    reportTitle?: string
    reportCategory?: string
  }
}

export async function listReportsViaApi(
  request: APIRequestContext,
  params: { status?: string; hubId: string },
): Promise<{ conversations: ReportRecord[]; total: number }> {
  const qs = new URLSearchParams()
  if (params.status) qs.set('status', params.status)
  const qsStr = qs.toString()
  const basePath = hubOwnedPath('/reports', params.hubId)
  const path = basePath + (qsStr ? `?${qsStr}` : '')
  const { status, data } = await apiGet<{ conversations: ReportRecord[]; total: number }>(request, path)
  if (status !== 200) throw new Error(`Failed to list reports: ${status}`)
  return data
}

/**
 * Create a report via API with dummy encrypted content.
 * Uses placeholder encryption values — suitable for test data seeding only.
 */
export async function createReportViaApi(
  request: APIRequestContext,
  // Reports have no unscoped route (#2395): the hub is required.
  options: { title?: string; category?: string; status?: string; reportTypeId?: string; seedHex?: string; hubId: string },
): Promise<ReportRecord> {
  const seedHex = options.seedHex ?? ADMIN_SEED

  const title = options?.title ?? `Test Report ${Date.now()}`
  // The reporter AND the admin, as the real ReportForm seals it: the server
  // refuses a report no admin can open (#2113).
  const { encryptedContent, envelopes } = await encryptForTest(
    `report content: ${title}`,
    [...new Set([seedHex, ADMIN_SEED])],
  )

  const body: Record<string, unknown> = {
    title,
    category: options?.category ?? 'test',
    encryptedContent,
    readerEnvelopes: envelopes,
  }
  if (options?.reportTypeId) body.reportTypeId = options.reportTypeId

  const { status, data } = await apiPost<ReportRecord>(request, hubOwnedPath('/reports', options.hubId), body, seedHex)
  if (status !== 201 && status !== 200) {
    throw new Error(`Failed to create report: ${status} ${JSON.stringify(data)}`)
  }

  const report = data as ReportRecord
  // If caller wants a specific status, update it
  if (options?.status && options.status !== 'waiting') {
    const assigneePubkey = seedHexToPubkey(seedHex)
    if (options.status === 'active') {
      await assignReportViaApi(request, report.id, assigneePubkey, options.hubId)
    } else if (options.status === 'closed') {
      await assignReportViaApi(request, report.id, assigneePubkey, options.hubId)
      await updateReportStatusViaApi(request, report.id, 'closed', options.hubId)
    }
  }
  return report
}

export async function assignReportViaApi(
  request: APIRequestContext,
  reportId: string,
  pubkey: string,
  hubId: string,
): Promise<void> {
  const path = hubOwnedPath(`/reports/${reportId}/assign`, hubId)
  const { status } = await apiPost(request, path, { assignedTo: pubkey })
  if (status !== 200) throw new Error(`Failed to assign report: ${status}`)
}

export async function updateReportStatusViaApi(
  request: APIRequestContext,
  reportId: string,
  newStatus: string,
  hubId: string,
): Promise<void> {
  const path = hubOwnedPath(`/reports/${reportId}`, hubId)
  const { status } = await apiPatch(request, path, { status: newStatus })
  if (status !== 200) throw new Error(`Failed to update report status: ${status}`)
}

// ── Custom Fields ─────────────────────────────────────────────────

/**
 * A new custom field with every setting the write requires: a plain text field
 * everyone can see and fill in, on every record type.
 */
export function newCustomField(
  name: string,
  label: string,
  settings: Partial<CustomFieldsBodyField> = {},
): CustomFieldsBodyField {
  return {
    name,
    label,
    type: 'text',
    required: false,
    visibleToUsers: true,
    editableByUsers: true,
    context: 'all',
    ...settings,
  }
}

export async function getCustomFieldsViaApi(
  request: APIRequestContext,
): Promise<CustomFieldDefinition[]> {
  const { status, data } = await apiGet<{ fields: CustomFieldDefinition[] }>(request, '/settings/custom-fields')
  if (status !== 200) throw new Error(`Failed to get custom fields: ${status}`)
  return data.fields
}

export async function updateCustomFieldsViaApi(
  request: APIRequestContext,
  fields: CustomFieldsBodyField[],
): Promise<CustomFieldDefinition[]> {
  const { status, data } = await apiPut<{ fields: CustomFieldDefinition[] }>(request, '/settings/custom-fields', { fields })
  if (status !== 200) throw new Error(`Failed to update custom fields: ${status}`)
  return data.fields
}

// ── Settings ──────────────────────────────────────────────────────

export async function getSpamSettingsViaApi(
  request: APIRequestContext,
  hubId?: string,
): Promise<{ voiceCaptchaEnabled: boolean; rateLimitEnabled: boolean; maxCallsPerMinute: number; blockDurationMinutes: number }> {
  // Hub-owned since #1137: with a hubId this reads that hub's effective settings
  // (its overrides over the platform values); without, the platform values.
  const { status, data } = await apiGet(request, hubId ? `/hubs/${hubId}/settings/spam` : '/settings/spam')
  if (status !== 200) throw new Error(`Failed to get spam settings: ${status}`)
  return data as { voiceCaptchaEnabled: boolean; rateLimitEnabled: boolean; maxCallsPerMinute: number; blockDurationMinutes: number }
}

export async function getTranscriptionSettingsViaApi(
  request: APIRequestContext,
): Promise<{ globalEnabled: boolean; allowUserOptOut: boolean }> {
  const { status, data } = await apiGet(request, '/settings/transcription')
  if (status !== 200) throw new Error(`Failed to get transcription settings: ${status}`)
  return data as { globalEnabled: boolean; allowUserOptOut: boolean }
}

// ── Auth Verification ─────────────────────────────────────────────

export async function getMeViaApi(
  request: APIRequestContext,
  seedHex: string,
): Promise<{ status: number; data: { pubkey: string; roles: string[]; permissions: string[]; name: string } | null }> {
  return apiGet(request, '/auth/me', seedHex)
}

/**
 * Test endpoint access with a specific seed.
 * Returns just the status code — useful for permission enforcement tests.
 */
export async function testEndpointAccess(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  seedHex: string,
  body?: Record<string, unknown>,
): Promise<number> {
  switch (method) {
    case 'GET':
      return (await apiGet(request, path, seedHex)).status
    case 'POST':
      return (await apiPost(request, path, body ?? {}, seedHex)).status
    case 'PATCH':
      return (await apiPatch(request, path, body ?? {}, seedHex)).status
    case 'PUT':
      return (await apiPut(request, path, body ?? {}, seedHex)).status
    case 'DELETE':
      return (await apiDelete(request, path, seedHex)).status
  }
}

// ── Case Management: Entity Schema (Epic 315) ──────────────────────

export async function enableCaseManagementViaApi(
  request: APIRequestContext,
  enabled = true,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ enabled: boolean }> {
  const { status, data } = await apiPut<{ enabled: boolean }>(request, hubOwnedPath('/settings/cms/case-management', hubId), { enabled }, seedHex)
  if (status !== 200) throw new Error(`Failed to toggle case management: ${status}`)
  return data
}

export async function getCaseManagementEnabledViaApi(
  request: APIRequestContext,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ enabled: boolean }> {
  const { data } = await apiGet<{ enabled: boolean }>(request, hubOwnedPath('/settings/cms/case-management', hubId), seedHex)
  return data
}

export async function createEntityTypeViaApi(
  request: APIRequestContext,
  options: {
    name?: string
    label?: string
    category?: string
    color?: string
    hubId: string
    statuses?: Array<{ value: string; label: string; order: number; isClosed?: boolean }>
    fields?: Array<{ name: string; label: string; type: string; required?: boolean; order: number }>
    numberPrefix?: string
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const name = options.name ?? uniqueName('test_type', '_')
  const defaultStatuses = [
    { value: 'open', label: 'Open', order: 0 },
    { value: 'closed', label: 'Closed', order: 1, isClosed: true },
  ]
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath('/settings/cms/entity-types', options.hubId),
    {
      name,
      label: options.label ?? name.replace(/_/g, ' '),
      labelPlural: options.label ? `${options.label}s` : `${name.replace(/_/g, ' ')}s`,
      description: `Test entity type ${name}`,
      category: options.category ?? 'case',
      color: options.color,
      hubId: options.hubId,
      statuses: options.statuses ?? defaultStatuses,
      defaultStatus: (options.statuses ?? defaultStatuses)[0].value,
      closedStatuses: (options.statuses ?? defaultStatuses).filter(s => (s as Record<string, unknown>).isClosed).map(s => s.value),
      fields: (options.fields ?? []).map((f, i) => ({
        ...f,
        label: f.label ?? f.name,
        required: f.required ?? false,
        order: f.order ?? i,
        indexable: false,
        indexType: 'none',
        accessLevel: 'all',
        visibleToUsers: true,
        editableByUsers: true,
        hubEditable: true,
      })),
      numberPrefix: options.numberPrefix,
      numberingEnabled: !!options.numberPrefix,
    },
    seedHex,
  )
  // 409 = entity type already exists (TOCTOU race in parallel test workers).
  // The concurrent create may still be mid-commit; retry the list with backoff.
  if (status === 409) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 200 * attempt))
      const types = await listEntityTypesViaApi(request, options.hubId, seedHex)
      const existing = types.find(t => t.name === name)
      if (existing) return existing
    }
    throw new Error(`Entity type '${name}' returned 409 but not found after retries (hubId=${options.hubId})`)
  }
  if (status !== 201 && status !== 200) throw new Error(`Failed to create entity type: ${status}`)
  return data
}

export async function listEntityTypesViaApi(
  request: APIRequestContext,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>[]> {
  const path = hubOwnedPath('/settings/cms/entity-types', hubId)
  const { data } = await apiGet<{ entityTypes: Record<string, unknown>[] }>(request, path, seedHex)
  return data?.entityTypes ?? []
}

export async function updateEntityTypeViaApi(
  request: APIRequestContext,
  id: string,
  updates: Record<string, unknown>,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiPatch<Record<string, unknown>>(request, hubOwnedPath(`/settings/cms/entity-types/${id}`, hubId), updates, seedHex)
  if (status !== 200) throw new Error(`Failed to update entity type: ${status}`)
  return data
}

export async function deleteEntityTypeViaApi(
  request: APIRequestContext,
  id: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(request, hubOwnedPath(`/settings/cms/entity-types/${id}`, hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to delete entity type: ${status}`)
}

export async function createRelationshipTypeViaApi(
  request: APIRequestContext,
  options: {
    sourceEntityTypeId: string
    targetEntityTypeId: string
    cardinality?: string
    label?: string
    reverseLabel?: string
    hubId: string
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath('/settings/cms/relationship-types', options.hubId),
    {
      sourceEntityTypeId: options.sourceEntityTypeId,
      targetEntityTypeId: options.targetEntityTypeId,
      cardinality: options.cardinality ?? 'M:N',
      label: options.label ?? 'Related',
      reverseLabel: options.reverseLabel ?? 'Related',
      sourceLabel: 'has',
      targetLabel: 'belongs to',
      hubId: options.hubId,
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create relationship type: ${status}`)
  return data
}

export async function generateCaseNumberViaApi(
  request: APIRequestContext,
  prefix: string,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<{ number: string; prefix: string }> {
  const { status, data } = await apiPost<{ number: string; prefix: string }>(
    request,
    '/settings/cms/case-number',
    { prefix, hubId },
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to generate case number: ${status}`)
  return data
}

// ── Case Management: Templates (Epic 317) ──────────────────────────

export interface TemplateSummary {
  id: string
  version: string
  name: string
  description: string
  tags: string[]
  entityTypeCount: number
  extends: string[]
}

export async function listTemplatesViaApi(
  request: APIRequestContext,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<TemplateSummary[]> {
  const { status, data } = await apiGet<{ templates: TemplateSummary[] }>(request, hubOwnedPath('/settings/cms/templates', hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to list templates: ${status}`)
  return data.templates
}

export async function getTemplateViaApi(
  request: APIRequestContext,
  templateId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiGet<Record<string, unknown>>(request, hubOwnedPath(`/settings/cms/templates/${templateId}`, hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to get template: ${status}`)
  return data
}

export async function applyTemplateViaApi(
  request: APIRequestContext,
  templateId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const body: Record<string, unknown> = { templateId }
  if (hubId) body.hubId = hubId
  return apiPost<Record<string, unknown>>(request, hubOwnedPath('/settings/cms/templates/apply', hubId), body, seedHex)
}

// ── Case Management: CMS Report Types (Epic 343) ────────────────

export async function listCmsReportTypesViaApi(
  request: APIRequestContext,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>[]> {
  const path = hubOwnedPath('/settings/cms/report-types', hubId)
  const { data } = await apiGet<{ reportTypes: Record<string, unknown>[] }>(request, path, seedHex)
  return data?.reportTypes ?? []
}

export async function getCmsReportTypeViaApi(
  request: APIRequestContext,
  id: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiGet<Record<string, unknown>>(request, hubOwnedPath(`/settings/cms/report-types/${id}`, hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to get CMS report type: ${status}`)
  return data
}

export async function createCmsReportTypeViaApi(
  request: APIRequestContext,
  options: {
    name?: string
    label?: string
    labelPlural?: string
    description?: string
    hubId: string
    fields?: Array<Record<string, unknown>>
    statuses?: Array<{ value: string; label: string; order: number; isClosed?: boolean }>
    allowCaseConversion?: boolean
    mobileOptimized?: boolean
    allowFileAttachments?: boolean
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const name = options.name ?? uniqueName('test_report_type', '_')
  const defaultStatuses = [
    { value: 'submitted', label: 'Submitted', order: 0 },
    { value: 'closed', label: 'Closed', order: 1, isClosed: true },
  ]
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    '/settings/cms/report-types',
    {
      name,
      label: options.label ?? name.replace(/_/g, ' '),
      labelPlural: options.labelPlural ?? `${name.replace(/_/g, ' ')}s`,
      description: options.description ?? `Test report type ${name}`,
      hubId: options.hubId,
      statuses: options.statuses ?? defaultStatuses,
      defaultStatus: (options.statuses ?? defaultStatuses)[0].value,
      closedStatuses: (options.statuses ?? defaultStatuses).filter(s => (s as Record<string, unknown>).isClosed).map(s => s.value),
      fields: (options.fields ?? []).map((f, i) => ({
        ...f,
        label: f.label ?? f.name,
        required: f.required ?? false,
        order: f.order ?? i,
        indexable: false,
        indexType: 'none',
        accessLevel: 'all',
        visibleToUsers: true,
        editableByUsers: true,
        hubEditable: true,
        supportAudioInput: f.supportAudioInput ?? false,
      })),
      allowCaseConversion: options.allowCaseConversion ?? false,
      mobileOptimized: options.mobileOptimized ?? false,
      allowFileAttachments: options.allowFileAttachments ?? true,
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create CMS report type: ${status}`)
  return data
}

export async function updateCmsReportTypeViaApi(
  request: APIRequestContext,
  id: string,
  updates: Record<string, unknown>,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiPatch<Record<string, unknown>>(request, hubOwnedPath(`/settings/cms/report-types/${id}`, hubId), updates, seedHex)
  if (status !== 200) throw new Error(`Failed to update CMS report type: ${status}`)
  return data
}

export async function deleteCmsReportTypeViaApi(
  request: APIRequestContext,
  id: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(request, hubOwnedPath(`/settings/cms/report-types/${id}`, hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to archive CMS report type: ${status}`)
}

// ── Case Management: Contacts (Epic 318) ──────────────────────────

/**
 * Convenience wrapper: create a contact by display name.
 * Encrypts the contact summary (matching the E2EE format) and sends
 * to POST /directory with proper blind indexes and trigram tokens for search.
 */
export async function createContactByNameViaApi(
  request: APIRequestContext,
  displayName: string,
  extraOptions: { contactType?: string; hubId: string },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const contactType = extraOptions.contactType ?? 'individual'
  // Build trigram tokens for name search
  const normalized = displayName.toLowerCase()
  const trigrams: string[] = []
  for (let i = 0; i <= normalized.length - 3; i++) {
    trigrams.push(normalized.slice(i, i + 3))
  }
  const nameHash = bytesToHex(utf8ToBytes(normalized)).slice(0, 32)

  // Encrypt the summary the way the desktop client's encryptMessage does, for
  // the admin reader, so the directory renders the contact instead of the
  // "Restricted" placeholder (issue #796).
  const { encryptedContent: encryptedSummary, readerEnvelopes } = await encryptMessageForDesktop(
    JSON.stringify({ displayName, contactType, tags: [] }),
    writerAndAdminSeeds(seedHex),
  )

  return createContactViaApi(request, {
    encryptedSummary,
    summaryEnvelopes: readerEnvelopes,
    identifierHashes: [`name_${Date.now()}_${Math.random().toString(36).slice(2)}`],
    nameHash,
    trigramTokens: trigrams,
    hubId: extraOptions.hubId,
  }, seedHex)
}

/**
 * Create a real HPKE envelope wrapping a content key for a recipient.
 * Uses the same DHKEM(X25519, HKDF-SHA256) + AES-256-GCM as production code.
 */
async function realEnvelope(
  contentKey: Uint8Array,
  seedHex = ADMIN_SEED,
  label = LABEL_NOTE_KEY,
): Promise<{ pubkey: string; ct: string; enc: string }> {
  const recipient = hpkeRecipientForSeed(seedHex)
  const envelope = await wrapKeyForRecipient(contentKey, recipient.pubkeyHex, recipient.skHex, label)
  return { pubkey: recipient.pubkeyHex, ...envelope }
}

/**
 * The seeds a client-sealed write is wrapped for: the writer, and always the
 * admin. The server refuses (422) a record, event, contact, file or evidence
 * description whose envelopes name no admin reader (#2174), because it can never
 * re-wrap a client-sealed key — so a fixture that seals only to its own writer
 * is exactly what the guard rejects.
 */
function writerAndAdminSeeds(seedHex: string): string[] {
  return seedHex === ADMIN_SEED ? [ADMIN_SEED] : [seedHex, ADMIN_SEED]
}

/**
 * The admin's HPKE device encryption key — the recipient a write must name
 * (#2174). NOT the admin's Ed25519 identity key: sealing to that succeeds and
 * opens for nobody, and the guard refuses it for the same reason.
 */
export function adminDeviceKey(): string {
  return hpkeRecipientForSeed(ADMIN_SEED).pubkeyHex
}

/**
 * Placeholder key envelopes addressed to the admin, for a write whose scenario
 * never opens what it seals (a size limit, a hub boundary, a merge or import
 * that asserts on the directory, not on the ciphertext). The server refuses a
 * sealed write whose key no admin can unwrap (#2174), so a body without them
 * never reaches the check the scenario is about. They are stored verbatim, so
 * they have the full `{ pubkey, enc, ct }` shape every reader of the column
 * expects. A scenario that reads the content back wraps a real key instead
 * ({@link uploadFileViaApi}, {@link createContactViaApi}).
 */
export function adminPlaceholderEnvelopes(): Array<{ pubkey: string; enc: string; ct: string }> {
  return [{ pubkey: adminDeviceKey(), enc: 'b'.repeat(64), ct: 'c'.repeat(96) }]
}

/** {@link realEnvelope} for the writer and the admin. */
export async function realEnvelopesForWriterAndAdmin(
  contentKey: Uint8Array,
  seedHex: string,
  label = LABEL_NOTE_KEY,
): Promise<Array<{ pubkey: string; ct: string; enc: string }>> {
  return Promise.all(writerAndAdminSeeds(seedHex).map(seed => realEnvelope(contentKey, seed, label)))
}

/**
 * Seal a case summary, fields payload or comment for the seed's HPKE recipient
 * in the case-record format (PROTOCOL.md §2.18) — the construction pinned to the
 * server-persisted vectors by tests/crypto-interop.spec.ts — so seeded case
 * records and comments open in the desktop UI like any client-written one.
 */
export async function sealCaseForSeed(
  purpose: CasePurposeMock,
  plaintext: string,
  seedHex = ADMIN_SEED,
): Promise<{ encryptedContent: string; envelopes: Array<{ pubkey: string; ct: string; enc: string }> }> {
  const recipient = hpkeRecipientForSeed(seedHex)
  const adminReaders = seedHex === ADMIN_SEED ? [] : [hpkeRecipientForSeed(ADMIN_SEED).pubkeyHex]
  const sealed = await sealCaseMock(purpose, plaintext, adminReaders, { encryptionPubkeyHex: recipient.pubkeyHex, signingPubkeyHex: '' })
  return { encryptedContent: sealed.encryptedContent, envelopes: sealed.readerEnvelopes }
}

/**
 * Encrypt content with real AES-256-GCM and produce HPKE envelopes for recipients.
 * Returns the hex ciphertext and an array of recipient envelopes.
 * This replaces all fake base64 "encryption" in test helpers.
 */
export async function encryptForTest(
  plaintext: string,
  recipientSeedHexes: string[] = [ADMIN_SEED],
  label = LABEL_NOTE_KEY,
): Promise<{ encryptedContent: string; envelopes: Array<{ pubkey: string; ct: string; enc: string }> }> {
  const contentKey = generateContentKey()
  const encryptedContent = encryptContent(plaintext, contentKey, label)
  const envelopes = await Promise.all(
    recipientSeedHexes.map(seed => realEnvelope(contentKey, seed, label)),
  )
  return { encryptedContent, envelopes }
}

/**
 * The sealed half of a note the server accepts: real AES-256-GCM content, an
 * author envelope for `authorSeedHex`, and an admin envelope for the admin key.
 *
 * The admin envelope is not optional. The server cannot re-wrap a client-sealed
 * content key, so it refuses (422) a note no admin can open (#2113) — a fixture
 * that "doesn't care about the envelopes" is exactly what that guard rejects.
 */
export async function sealedNoteFields(
  authorSeedHex: string = ADMIN_SEED,
  plaintext = 'test note',
): Promise<{
  encryptedContent: string
  authorEnvelope: { ct: string; enc: string }
  adminEnvelopes: Array<{ pubkey: string; ct: string; enc: string }>
}> {
  const contentKey = generateContentKey()
  const author = await realEnvelope(contentKey, authorSeedHex)
  const admin = await realEnvelope(contentKey, ADMIN_SEED)
  return {
    encryptedContent: encryptContent(plaintext, contentKey, LABEL_NOTE_KEY),
    authorEnvelope: { ct: author.ct, enc: author.enc },
    adminEnvelopes: [admin],
  }
}

/**
 * A complete `POST /hubs/:hubId/notes` body the server accepts:
 * {@link sealedNoteFields} filed under a REAL call of `hubId` (#2112 refuses an
 * id that is not a call of the note's hub; notes exist only in a hub, #2395).
 */
export async function validNoteBody(
  request: APIRequestContext,
  authorSeedHex: string,
  options: { plaintext?: string; hubId: string },
): Promise<Record<string, unknown>> {
  return {
    callId: await simulateCallForNote(request, options.hubId),
    ...(await sealedNoteFields(authorSeedHex, options.plaintext)),
  }
}

export async function createContactViaApi(
  request: APIRequestContext,
  options: {
    identifierHashes?: string[]
    nameHash?: string
    trigramTokens?: string[]
    encryptedSummary?: string
    /**
     * Reader envelopes for `encryptedSummary`, when the caller encrypted it
     * itself (e.g. createContactByNameViaApi via encryptMessageForDesktop, so
     * the desktop UI can decrypt it — issue #796). When omitted, the envelope
     * wraps an unrelated fresh key: fine for backend-only scenarios that never
     * decrypt the summary, but the contact is then permanently undecryptable.
     */
    summaryEnvelopes?: DesktopReaderEnvelope[]
    hubId: string
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  let encryptedSummary = options.encryptedSummary
  let summaryEnvelopes = options.summaryEnvelopes
  if (!summaryEnvelopes) {
    const contentKey = generateContentKey()
    encryptedSummary ??= encryptContent('test contact summary', contentKey, LABEL_NOTE_KEY)
    summaryEnvelopes = await realEnvelopesForWriterAndAdmin(contentKey, seedHex)
  }
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath('/directory', options.hubId),
    {
      hubId: options.hubId,
      identifierHashes: options.identifierHashes ?? [`idhash_${Date.now()}_${Math.random().toString(36).slice(2)}`],
      nameHash: options.nameHash,
      trigramTokens: options.trigramTokens,
      encryptedSummary,
      summaryEnvelopes,
      tagHashes: [],
      blindIndexes: {},
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create contact: ${status}`)
  return data
}

export async function listContactsViaApi(
  request: APIRequestContext,
  params: { page?: number; limit?: number; hubId: string },
  seedHex = ADMIN_SEED,
): Promise<{ contacts: Record<string, unknown>[]; total: number; hasMore: boolean }> {
  const qs = new URLSearchParams()
  if (params.page) qs.set('page', String(params.page))
  if (params.limit) qs.set('limit', String(params.limit))
  const qsStr = qs.toString()
  const path = `${hubOwnedPath('/directory', params.hubId)}${qsStr ? `?${qsStr}` : ''}`
  const { status, data } = await apiGet<{ contacts: Record<string, unknown>[]; total: number; hasMore: boolean }>(request, path, seedHex)
  if (status !== 200) throw new Error(`Failed to list contacts: ${status}`)
  return data
}

export async function lookupContactViaApi(
  request: APIRequestContext,
  identifierHash: string,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<{ contact: Record<string, unknown> | null }> {
  const { status, data } = await apiGet<{ contact: Record<string, unknown> | null }>(request, `${hubOwnedPath('/directory', hubId)}/lookup/${identifierHash}`, seedHex)
  if (status !== 200) throw new Error(`Failed to lookup contact: ${status}`)
  return data
}

export async function updateContactViaApi(
  request: APIRequestContext,
  contactId: string,
  updates: Record<string, unknown>,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiPatch<Record<string, unknown>>(request, `${hubOwnedPath('/directory', hubId)}/${contactId}`, updates, seedHex)
  if (status !== 200) throw new Error(`Failed to update contact: ${status}`)
  return data
}

export async function deleteContactViaApi(
  request: APIRequestContext,
  contactId: string,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<void> {
  const { status } = await apiDelete(request, `${hubOwnedPath('/directory', hubId)}/${contactId}`, seedHex)
  if (status !== 200) throw new Error(`Failed to delete contact: ${status}`)
}

// ── Case Management: Records (Epic 319) ──────────────────────────

export async function createRecordViaApi(
  request: APIRequestContext,
  entityTypeId: string,
  options: {
    /** Sealed into the summary — the server never sees it. */
    status?: string
    severity?: string
    assignedTo?: string[]
    blindIndexes?: Record<string, string>
    parentRecordId?: string
    hubId: string
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const summary = await sealCaseForSeed(
    'summary',
    JSON.stringify({ title: 'test record', status: options.status, severity: options.severity }),
    seedHex,
  )
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath('/records', options.hubId),
    {
      entityTypeId,
      assignedTo: options?.assignedTo ?? [],
      blindIndexes: options?.blindIndexes ?? {},
      encryptedSummary: summary.encryptedContent,
      summaryEnvelopes: summary.envelopes,
      parentRecordId: options?.parentRecordId,
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create record: ${status}`)
  return data
}

export async function listRecordsViaApi(
  request: APIRequestContext,
  params: { entityTypeId?: string; assignedTo?: string; parentRecordId?: string; page?: number; limit?: number; hubId: string },
  seedHex = ADMIN_SEED,
): Promise<{ records: Record<string, unknown>[]; total: number; hasMore: boolean }> {
  const qs = new URLSearchParams()
  if (params?.page) qs.set('page', String(params.page))
  if (params?.limit) qs.set('limit', String(params.limit))
  if (params?.entityTypeId) qs.set('entityTypeId', params.entityTypeId)
  if (params?.assignedTo) qs.set('assignedTo', params.assignedTo)
  if (params?.parentRecordId) qs.set('parentRecordId', params.parentRecordId)
  const qsStr = qs.toString()
  const path = `${hubOwnedPath('/records', params.hubId)}${qsStr ? `?${qsStr}` : ''}`
  const { status, data } = await apiGet<{ records: Record<string, unknown>[]; total: number; hasMore: boolean }>(request, path, seedHex)
  if (status !== 200) throw new Error(`Failed to list records: ${status}`)
  return data
}

export async function getRecordViaApi(
  request: APIRequestContext,
  recordId: string,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiGet<Record<string, unknown>>(request, `${hubOwnedPath('/records', hubId)}/${recordId}`, seedHex)
  if (status !== 200) throw new Error(`Failed to get record: ${status}`)
  return data
}

/**
 * A record's sealed summary, opened as `seedHex`'s device. The server holds no
 * status or severity, so a test that needs to know what a record says reads it
 * where the clients do.
 */
export async function readRecordSummaryViaApi(
  request: APIRequestContext,
  recordId: string,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<{ title?: string; description?: string; status?: string; severity?: string; category?: string }> {
  const record = await getRecordViaApi(request, recordId, hubId, seedHex)
  const recipient = hpkeRecipientForSeed(seedHex)
  const plaintext = await openCaseMock(
    'summary',
    {
      encryptedContent: record.encryptedSummary as string,
      readerEnvelopes: record.summaryEnvelopes as Array<{ pubkey: string; enc: string; ct: string }>,
    },
    { encryptionPubkeyHex: recipient.pubkeyHex },
    recipient.skHex,
  )
  return JSON.parse(plaintext)
}

export async function updateRecordViaApi(
  request: APIRequestContext,
  recordId: string,
  updates: Record<string, unknown>,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiPatch<Record<string, unknown>>(request, `${hubOwnedPath('/records', hubId)}/${recordId}`, updates, seedHex)
  if (status !== 200) throw new Error(`Failed to update record: ${status}`)
  return data
}

export async function linkContactToRecordViaApi(
  request: APIRequestContext,
  recordId: string,
  contactId: string,
  role: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath(`/records/${recordId}/contacts`, hubId),
    { contactId, role },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to link contact to record: ${status}`)
  return data
}

export async function listRecordContactsViaApi(
  request: APIRequestContext,
  recordId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ contacts: Record<string, unknown>[] }> {
  const { status, data } = await apiGet<{ contacts: Record<string, unknown>[] }>(request, hubOwnedPath(`/records/${recordId}/contacts`, hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to list record contacts: ${status}`)
  return data
}

export async function assignRecordViaApi(
  request: APIRequestContext,
  recordId: string,
  pubkeys: string[],
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<void> {
  const { status } = await apiPost(request, hubOwnedPath(`/records/${recordId}/assign`, hubId), { pubkeys }, seedHex)
  if (status !== 200) throw new Error(`Failed to assign record: ${status}`)
}

// ── Case Management: Events (Epic 320) ──────────────────────────

export async function createEventViaApi(
  request: APIRequestContext,
  entityTypeId: string,
  options: {
    startDate?: string
    endDate?: string
    eventTypeHash?: string
    parentEventId?: string
    hubId: string
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const contentKey = generateContentKey()
  const encryptedDetails = encryptContent('test event', contentKey, LABEL_NOTE_KEY)
  const envelopes = await realEnvelopesForWriterAndAdmin(contentKey, seedHex)
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath('/events', options.hubId),
    {
      entityTypeId,
      startDate: options?.startDate ?? new Date().toISOString(),
      endDate: options?.endDate,
      parentEventId: options?.parentEventId,
      eventTypeHash: options?.eventTypeHash ?? 'event_type_hash',
      blindIndexes: {},
      encryptedDetails,
      detailEnvelopes: envelopes,
      locationPrecision: 'neighborhood',
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create event: ${status}`)
  return data
}

export async function linkRecordToEventViaApi(
  request: APIRequestContext,
  eventId: string,
  recordId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<void> {
  const { status } = await apiPost(request, hubOwnedPath(`/events/${eventId}/records`, hubId), { recordId }, seedHex)
  if (status !== 201 && status !== 200) throw new Error(`Failed to link record to event: ${status}`)
}

export async function linkReportToEventViaApi(
  request: APIRequestContext,
  eventId: string,
  reportId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<void> {
  const { status } = await apiPost(request, hubOwnedPath(`/events/${eventId}/reports`, hubId), { reportId }, seedHex)
  if (status !== 201 && status !== 200) throw new Error(`Failed to link report to event: ${status}`)
}

export async function listEventRecordsViaApi(
  request: APIRequestContext,
  eventId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ links: Record<string, unknown>[] }> {
  const { status, data } = await apiGet<{ links: Record<string, unknown>[] }>(request, hubOwnedPath(`/events/${eventId}/records`, hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to list event records: ${status}`)
  return data
}

export async function listEventReportsViaApi(
  request: APIRequestContext,
  eventId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ links: Record<string, unknown>[] }> {
  const { status, data } = await apiGet<{ links: Record<string, unknown>[] }>(request, hubOwnedPath(`/events/${eventId}/reports`, hubId), seedHex)
  if (status !== 200) throw new Error(`Failed to list event reports: ${status}`)
  return data
}

// ── Case Management: Interactions (Epic 323) ──────────────────────

export async function createInteractionViaApi(
  request: APIRequestContext,
  caseId: string,
  options: {
    interactionType: string
    sourceId?: string
    encryptedContent?: string
    interactionTypeHash?: string
    hubId: string
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const contentKey = generateContentKey()
  const body: Record<string, unknown> = {
    interactionType: options.interactionType,
    interactionTypeHash: options.interactionTypeHash ?? `${options.interactionType}_hash`,
  }
  // Schema requires sourceId for note/call/message; encryptedContent for comment
  if (options.interactionType === 'comment' && !options.encryptedContent) {
    const comment = await sealCaseForSeed('comment', 'test comment', seedHex)
    body.encryptedContent = comment.encryptedContent
    body.contentEnvelopes = comment.envelopes
  }
  if (['note', 'call', 'message'].includes(options.interactionType) && !options.sourceId) {
    body.sourceId = crypto.randomUUID()
  }
  if (options.sourceId) body.sourceId = options.sourceId
  if (options.encryptedContent) {
    body.encryptedContent = options.encryptedContent
    body.contentEnvelopes = await realEnvelopesForWriterAndAdmin(contentKey, seedHex)
  }

  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath(`/records/${caseId}/interactions`, options.hubId),
    body,
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create interaction: ${status}`)
  return data
}

export async function listInteractionsViaApi(
  request: APIRequestContext,
  caseId: string,
  params: { page?: number; limit?: number; interactionTypeHash?: string; hubId: string },
  seedHex = ADMIN_SEED,
): Promise<{ interactions: Record<string, unknown>[]; total: number }> {
  const qs = new URLSearchParams()
  if (params?.page) qs.set('page', String(params.page))
  if (params?.limit) qs.set('limit', String(params.limit))
  if (params?.interactionTypeHash) qs.set('interactionTypeHash', params.interactionTypeHash)
  const qsStr = qs.toString()
  const path = `${hubOwnedPath(`/records/${caseId}/interactions`, params.hubId)}${qsStr ? `?${qsStr}` : ''}`
  const { status, data } = await apiGet<{ interactions: Record<string, unknown>[]; total: number }>(request, path, seedHex)
  if (status !== 200) throw new Error(`Failed to list interactions: ${status}`)
  return data
}

// ── Files (#2462) ──────────────────────────────────────────────────

export interface UploadedTestFile extends UploadCompleteResponse {
  /** The ciphertext as stored — what the server hashes and serves back. */
  ciphertext: Uint8Array
  /** The plaintext the ciphertext opens to under `contentKey`. */
  plaintext: string
  contentKey: Uint8Array
}

/**
 * Upload a REAL encrypted file through the chunked path a client uses:
 * `POST /hubs/:hubId/uploads/init` → `PUT …/chunks/0` → `POST …/complete`.
 *
 * The content is AES-256-GCM under a fresh key, HPKE-wrapped (LABEL_FILE_KEY)
 * to the uploader and to the admin — the same envelope set the desktop sends —
 * with an encrypted metadata entry per recipient. There is no way to get a file
 * id out of this module without uploading one: a fixture that can name a file
 * that does not exist is how evidence stayed green with its subject absent.
 */
export async function uploadFileViaApi(
  request: APIRequestContext,
  options: { hubId: string; owner: FileOwner; plaintextBytes?: number },
  seedHex: string = ADMIN_SEED,
): Promise<UploadedTestFile> {
  const plaintext = 'f'.repeat(options.plaintextBytes ?? 1024)
  const contentKey = generateContentKey()
  const ciphertext = hexToBytes(encryptContent(plaintext, contentKey, LABEL_FILE_KEY))
  const recipientSeeds = writerAndAdminSeeds(seedHex)
  const recipientEnvelopes = await Promise.all(
    recipientSeeds.map(seed => realEnvelope(contentKey, seed, LABEL_FILE_KEY)),
  )
  const encryptedMetadata = await Promise.all(recipientSeeds.map(async seed => {
    const metaKey = generateContentKey()
    const envelope = await realEnvelope(metaKey, seed, LABEL_FILE_METADATA)
    return {
      ...envelope,
      encryptedContent: encryptContent(
        JSON.stringify({ originalName: 'fixture.bin', mimeType: 'application/octet-stream', size: plaintext.length, checksum: '' }),
        metaKey,
        LABEL_FILE_METADATA,
      ),
    }
  }))

  const base = `/hubs/${options.hubId}/uploads`
  const init = await apiPost<{ uploadId?: string }>(request, `${base}/init`, {
    totalSize: ciphertext.length,
    totalChunks: 1,
    owner: options.owner,
    recipientEnvelopes,
    encryptedMetadata,
  }, seedHex)
  if (init.status !== 200 || !init.data?.uploadId) {
    throw new Error(`uploadFileViaApi: init returned ${init.status} ${JSON.stringify(init.data)}`)
  }
  const uploadId = init.data.uploadId

  const chunkPath = `/api${base}/${uploadId}/chunks/0`
  const chunk = await request.put(chunkPath, {
    headers: { ...authHeaders(seedHex, 'PUT', chunkPath), 'Content-Type': 'application/octet-stream' },
    data: Buffer.from(ciphertext),
  })
  if (chunk.status() !== 200) {
    throw new Error(`uploadFileViaApi: chunk returned ${chunk.status()} ${await chunk.text()}`)
  }

  const done = await apiPost<UploadCompleteResponse>(request, `${base}/${uploadId}/complete`, {}, seedHex)
  if (done.status !== 200) {
    throw new Error(`uploadFileViaApi: complete returned ${done.status} ${JSON.stringify(done.data)}`)
  }
  return { ...done.data, ciphertext, plaintext, contentKey }
}

/** `GET /hubs/:hubId/files/:id/content` as `seedHex`: the status and the stored bytes. */
export async function downloadFileViaApi(
  request: APIRequestContext,
  hubId: string,
  fileId: string,
  seedHex: string = ADMIN_SEED,
): Promise<{ status: number; bytes: Uint8Array }> {
  const path = `/api/hubs/${hubId}/files/${fileId}/content`
  const res = await request.get(path, { headers: authHeaders(seedHex, 'GET', path) })
  return { status: res.status(), bytes: new Uint8Array(await res.body()) }
}

// ── Case Management: Evidence (Epic 325) ──────────────────────────

/**
 * Upload a real file to the case record, then register it as evidence.
 *
 * `hubId` is the RECORD's hub: a file belongs to the hub of the record it is
 * attached to (#2462). The size and integrity hash are those of the stored
 * ciphertext, as the desktop computes them.
 */
export async function uploadEvidenceViaApi(
  request: APIRequestContext,
  caseId: string,
  options: {
    hubId: string
    filename?: string
    mimeType?: string
    classification?: string
  },
  seedHex = ADMIN_SEED,
): Promise<Record<string, unknown>> {
  const file = await uploadFileViaApi(
    request,
    { hubId: options.hubId, owner: { kind: 'case_record', caseRecordId: caseId } },
    seedHex,
  )
  const { status, data } = await apiPost<Record<string, unknown>>(
    request,
    hubOwnedPath(`/records/${caseId}/evidence`, options.hubId),
    {
      fileId: file.fileId,
      filename: options.filename ?? `test_evidence_${Date.now()}.jpg`,
      mimeType: options.mimeType ?? 'image/jpeg',
      sizeBytes: file.ciphertext.length,
      classification: options.classification ?? 'photo',
      integrityHash: bytesToHex(sha256(file.ciphertext)),
      source: 'volunteer_upload',
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to upload evidence: ${status} ${JSON.stringify(data)}`)
  return data
}

export async function getEvidenceCustodyViaApi(
  request: APIRequestContext,
  evidenceId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ custodyChain: Record<string, unknown>[]; total: number }> {
  const { status, data } = await apiGet<{ custodyChain: Record<string, unknown>[]; total: number }>(
    request,
    hubOwnedPath(`/evidence/${evidenceId}/custody`, hubId),
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to get custody chain: ${status}`)
  return data
}

export async function verifyEvidenceIntegrityViaApi(
  request: APIRequestContext,
  evidenceId: string,
  currentHash: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ valid: boolean; originalHash: string; currentHash: string }> {
  const { status, data } = await apiPost<{ valid: boolean; originalHash: string; currentHash: string }>(
    request,
    hubOwnedPath(`/evidence/${evidenceId}/verify`, hubId),
    { currentHash },
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to verify evidence integrity: ${status}`)
  return data
}

// ── Telephony-CRM: Caller Identification (Epic 326) ──────────────────

export interface CallerIdentificationResult {
  contact: Record<string, unknown> | null
  activeCaseCount: number
  recentCases: Array<{ id: string; caseNumber?: string; status: string }>
}

export async function identifyCallerViaApi(
  request: APIRequestContext,
  identifierHash: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<CallerIdentificationResult> {
  const path = hubOwnedPath(`/calls/identify/${identifierHash}`, hubId)
  const { status, data } = await apiGet<CallerIdentificationResult>(
    request,
    path,
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to identify caller: ${status}`)
  return data
}

export async function listRecordsByContactViaApi(
  request: APIRequestContext,
  contactId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ records: Record<string, unknown>[]; total: number }> {
  const path = hubOwnedPath(`/records/by-contact/${contactId}`, hubId)
  const { status, data } = await apiGet<{ records: Record<string, unknown>[]; total: number }>(
    request,
    path,
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to list records by contact: ${status}`)
  return data
}

// ── Case Management: Cross-Hub Sharing (Epic 328) ──────────────────

/**
 * Cross-hub sharing is a DEPLOYMENT setting: it is mounted only at
 * `/settings/cms/cross-hub` (entity-schema.ts `deployment`), never under a hub,
 * so this helper takes no hub.
 */
export async function enableCrossHubSharingViaApi(
  request: APIRequestContext,
  enabled: boolean,
  seedHex = ADMIN_SEED,
): Promise<{ enabled: boolean }> {
  const { status, data } = await apiPut<{ enabled: boolean }>(
    request,
    '/settings/cms/cross-hub',
    { enabled },
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to toggle cross-hub sharing: ${status}`)
  return data
}

export async function getCrossHubSharingViaApi(
  request: APIRequestContext,
  seedHex = ADMIN_SEED,
): Promise<{ enabled: boolean }> {
  const { data } = await apiGet<{ enabled: boolean }>(
    request,
    '/settings/cms/cross-hub',
    seedHex,
  )
  return data
}

// ── Case Management: Notifications (Epic 327) ──────────────────

export interface NotifyContactsResult {
  recordId: string
  notified: number
  skipped: number
  results: Array<{
    identifier: string
    channel: string
    success: boolean
    error?: string
  }>
}

/**
 * Send notifications to support contacts for a record.
 * The client pre-renders messages (E2EE constraint).
 */
export async function notifyContactsViaApi(
  request: APIRequestContext,
  recordId: string,
  recipients: Array<{
    identifier: string
    channel: 'sms' | 'signal' | 'whatsapp'
    message: string
  }>,
  hubId: string,
  statusLabel = 'released',
  seedHex = ADMIN_SEED,
): Promise<{ status: number; data: NotifyContactsResult | null }> {
  return apiPost<NotifyContactsResult>(
    request,
    hubOwnedPath(`/records/${recordId}/notify-contacts`, hubId),
    {
      statusLabel,
      recipients,
    },
    seedHex,
  )
}

/**
 * Attempt to send notifications with raw body (for validation testing).
 * Does not throw on error -- returns status + data for assertion.
 */
export async function notifyContactsRawViaApi(
  request: APIRequestContext,
  recordId: string,
  body: Record<string, unknown>,
  hubId: string,
  seedHex = ADMIN_SEED,
): Promise<{ status: number; data: unknown }> {
  return apiPost(
    request,
    hubOwnedPath(`/records/${recordId}/notify-contacts`, hubId),
    body,
    seedHex,
  )
}

// ── Case Management: Relationships & Affinity Groups (Epic 322) ────

export interface RelationshipResult {
  id: string
  contactIdA: string
  contactIdB: string
  relationshipType: string
  direction: string
  createdAt: string
  createdBy: string
}

export interface RelationshipListResult {
  relationships: RelationshipResult[]
}

export interface GroupResult {
  id: string
  encryptedDetails: string
  memberCount: number
  createdAt: string
  updatedAt: string
  createdBy: string
}

export interface GroupMemberResult {
  contactId: string
  role?: string
  isPrimary: boolean
}

export async function createRelationshipViaApi(
  request: APIRequestContext,
  contactIdA: string,
  contactIdB: string,
  relationshipType: string,
  direction: 'a_to_b' | 'b_to_a' | 'bidirectional' = 'bidirectional',
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<RelationshipResult> {
  const { status, data } = await apiPost<RelationshipResult>(
    request,
    hubOwnedPath(`/directory/${contactIdA}/relationships`, hubId),
    { contactIdB, relationshipType, direction },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create relationship: ${status}`)
  return data
}

export async function listRelationshipsViaApi(
  request: APIRequestContext,
  contactId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<RelationshipListResult> {
  const { status, data } = await apiGet<RelationshipListResult>(
    request,
    hubOwnedPath(`/directory/${contactId}/relationships`, hubId),
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to list relationships: ${status}`)
  return data
}

export async function deleteRelationshipViaApi(
  request: APIRequestContext,
  contactId: string,
  relId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(
    request,
    hubOwnedPath(`/directory/${contactId}/relationships/${relId}`, hubId),
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to delete relationship: ${status}`)
}

export async function createAffinityGroupViaApi(
  request: APIRequestContext,
  name: string,
  initialMembers: Array<{ contactId: string; role?: string; isPrimary?: boolean }> = [],
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<GroupResult> {
  const contentKey = generateContentKey()
  const encryptedDetails = encryptContent(JSON.stringify({ name }), contentKey, LABEL_NOTE_KEY)
  const envelopes = await realEnvelopesForWriterAndAdmin(contentKey, seedHex)
  // The group body requires at least one member. If none provided, the caller
  // must supply initialMembers. The encryptedDetails is encrypted with real AES-256-GCM.
  const members = initialMembers.map(m => ({
    contactId: m.contactId,
    role: m.role,
    isPrimary: m.isPrimary ?? false,
  }))
  const { status, data } = await apiPost<GroupResult>(
    request,
    hubOwnedPath('/directory/groups', hubId),
    {
      encryptedDetails,
      detailEnvelopes: envelopes,
      members,
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to create affinity group: ${status}`)
  return data
}

export async function addGroupMemberViaApi(
  request: APIRequestContext,
  groupId: string,
  contactId: string,
  role: string | undefined,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<GroupMemberResult> {
  const { status, data } = await apiPost<GroupMemberResult>(
    request,
    hubOwnedPath(`/directory/groups/${groupId}/members`, hubId),
    { contactId, role, isPrimary: false },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to add group member: ${status}`)
  return data
}

export async function removeGroupMemberViaApi(
  request: APIRequestContext,
  groupId: string,
  contactId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<void> {
  const { status } = await apiDelete(
    request,
    hubOwnedPath(`/directory/groups/${groupId}/members/${contactId}`, hubId),
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to remove group member: ${status}`)
}

export async function listGroupMembersViaApi(
  request: APIRequestContext,
  groupId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<{ members: GroupMemberResult[] }> {
  const { status, data } = await apiGet<{ members: GroupMemberResult[] }>(
    request,
    hubOwnedPath(`/directory/groups/${groupId}/members`, hubId),
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to list group members: ${status}`)
  return data
}

export async function getAffinityGroupViaApi(
  request: APIRequestContext,
  groupId: string,
  seedHex = ADMIN_SEED,
  hubId: string,
): Promise<GroupResult & { members: GroupMemberResult[] }> {
  const { status, data } = await apiGet<GroupResult & { members: GroupMemberResult[] }>(
    request,
    hubOwnedPath(`/directory/groups/${groupId}`, hubId),
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to get affinity group: ${status}`)
  return data
}

// ── Triage Queue (Epic 342) ──────────────────────────────────────

export async function listTriageQueueViaApi(
  request: APIRequestContext,
  params: { conversionStatus?: string; hubId: string },
  seedHex = ADMIN_SEED,
): Promise<{ conversations: Record<string, unknown>[]; total: number }> {
  const qs = new URLSearchParams({ conversionEnabled: 'true' })
  if (params.conversionStatus) qs.set('conversionStatus', params.conversionStatus)
  const path = `${hubOwnedPath('/reports', params.hubId)}?${qs}`
  const { status, data } = await apiGet<{ conversations: Record<string, unknown>[]; total: number }>(request, path, seedHex)
  if (status !== 200) throw new Error(`Failed to list triage queue: ${status}`)
  return data
}

export async function updateReportConversionStatusViaApi(
  request: APIRequestContext,
  reportId: string,
  conversionStatus: string,
  seedHex: string,
  hubId: string,
): Promise<Record<string, unknown>> {
  const { status, data } = await apiPatch<Record<string, unknown>>(
    request,
    hubOwnedPath(`/reports/${reportId}`, hubId),
    { conversionStatus },
    seedHex,
  )
  if (status !== 200) throw new Error(`Failed to update conversion status: ${status}`)
  return data
}

export async function createCaseFromReportViaApi(
  request: APIRequestContext,
  reportId: string,
  entityTypeId: string,
  seedHex: string,
  hubId: string,
): Promise<{ recordId: string; linkId: string }> {
  // Create the record first
  const record = await createRecordViaApi(request, entityTypeId, {
    hubId,
  }, seedHex)
  const recordId = (record as { id: string }).id

  // Link it to the report with real encryption
  const contentKey = generateContentKey()
  const encryptedNotes = encryptContent('test link', contentKey, LABEL_NOTE_KEY)
  const envelope = await realEnvelope(contentKey, seedHex)
  const { status } = await apiPost<{ ok: boolean }>(
    request,
    hubOwnedPath(`/reports/${reportId}/records`, hubId),
    {
      caseId: recordId,
      encryptedNotes,
      notesEnvelopes: [envelope],
    },
    seedHex,
  )
  if (status !== 201 && status !== 200) throw new Error(`Failed to link case to report: ${status}`)
  // The route answers `{ ok: true }` and names no link: the link's identity is its composite
  // PK (reportId + caseId), so the id the caller needs to unlink it is the caseId it sent.
  return { recordId, linkId: recordId }
}

/**
 * Enable messaging channels (SMS by default) via the settings API.
 * This is needed so the conversations page renders the conversation list
 * instead of the "No messaging channels enabled" empty state.
 */
export async function enableMessagingViaApi(
  request: APIRequestContext,
  channels: string[] = ['sms'],
  nsec = ADMIN_NSEC,
): Promise<void> {
  const { status } = await apiPatch(request, '/settings/messaging', {
    enabledChannels: channels,
  }, nsec)
  if (status !== 200) {
    throw new Error(`Failed to enable messaging channels: ${status}`)
  }
}

// ── Declarative Test Seeding ─────────────────────────────────────

export interface SeedSpec {
  hubId: string
  adminSeed: string
  /** Hub-scoped switches only — test-seed never edits a deployment-wide role. */
  permissions?: {
    enableCaseManagement?: boolean
  }
  entityTypes?: Array<{
    template: 'arrest_case' | 'protest_event'
    records?: number
    assignTo?: string[]
  }>
  reportTypes?: Array<{
    template: 'general_report'
    triageReports?: number
  }>
  shifts?: Array<{
    pubkey: string
  }>
  members?: Array<{
    pubkey: string
    roleIds?: string[]
  }>
  contacts?: Array<{
    displayName: string
    contactType?: string
  }>
}

/** The `POST /api/test-seed` response — derived from the server's own schema, never hand-written. */
export type SeedResult = SeedResultBody

export async function seedViaApi(
  request: APIRequestContext,
  spec: SeedSpec,
): Promise<SeedResult> {
  // test-seed is a dev route — requires X-Test-Secret, not Bearer auth
  const { status, data } = await devPost<SeedResult>(
    request,
    '/test-seed',
    spec as unknown as Record<string, unknown>,
  )
  if (status !== 200) throw new Error(`test-seed failed: HTTP ${status}`)
  // A seed that did not do everything it was asked is a failed seed (#3088).
  if (!data.ok) throw new Error(`test-seed failed: ${data.failures.join('; ')}`)
  return data
}
