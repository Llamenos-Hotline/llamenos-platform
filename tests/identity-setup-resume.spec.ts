/**
 * #4083: a signed-in device always finishes its identity setup.
 *
 * A user created by an admin has no sigchain until their identity device first
 * signs in; that sign-in writes the genesis, the PUK envelope and the
 * `puk_epoch` claim (docs/protocol/PROTOCOL.md §2.11). The setup must never
 * halt part-way: a failure leaves the chain genesis-only, the app tells the user
 * (IdentitySetupBanner) and finishes from the server's head on the next attempt
 * — never a second genesis.
 *
 * Every assertion reads the chain back from the server as the user, not from the
 * client's own objects.
 */
import type { APIRequestContext } from '@playwright/test'
import { test, expect } from './console-guard'
import { createHubViaApi, createUserViaApi } from './api-helpers'
import { loginAsVolunteer } from './helpers'
import { expectInitialisedIdentity, getSigchainViaApi } from './identity-helpers'

/** How long a fresh sign-in may take to finish setup before it counts as a stall. */
const SETUP_DEADLINE_MS = 20_000

async function chainShape(request: APIRequestContext, pubkey: string, seedHex: string): Promise<string[]> {
  const links = await getSigchainViaApi(request, pubkey, seedHex)
  return links.map((l) => `${l.seqNo}:${l.linkType}`)
}

test.describe('identity setup never halts (#4083)', () => {
  // A user with no hub has nothing to sign in to; each user is a volunteer of
  // this worker's own hub (the suite runs alongside specs that create hubs).
  let hubId: string
  test.beforeAll(async ({ request }) => {
    hubId = await createHubViaApi(request, `identity-setup-${Date.now()}-${test.info().workerIndex}`)
  })

  test('a fresh identity signs in and finishes its setup', async ({ page, request }) => {
    const user = await createUserViaApi(request, { hubId, roleIds: ['role-volunteer'] })
    expect(await chainShape(request, user.pubkey, user.seedHex), 'an admin-created user starts with no chain').toEqual([])

    await loginAsVolunteer(page, user.seedHex)
    const signedInAt = Date.now()

    await expect
      .poll(() => chainShape(request, user.pubkey, user.seedHex), {
        message: `identity setup stalled: no genesis + puk_epoch within ${SETUP_DEADLINE_MS}ms of sign-in`,
        timeout: SETUP_DEADLINE_MS,
      })
      .toEqual(['1:genesis', '2:puk_epoch'])
    test.info().annotations.push({ type: 'setup-ms', description: String(Date.now() - signedInAt) })

    // The page's own CryptoState verifies the chain and opens the envelope the
    // chain's PUK claim is sealed under.
    await expectInitialisedIdentity(page)
    await expect(page.getByTestId('identity-setup-alert')).toHaveCount(0)
  })

  test('a PUK envelope write that fails once is retried from the banner and finishes with one genesis', async ({ page, request, consoleWatch }) => {
    consoleWatch.expect({
      message: /^Failed to load resource: the server responded with a status of 500 \(Internal Server Error\)$/,
      source: /\/api\/puk\/envelopes$/,
      reason: 'the test fails the first PUK envelope write',
    })
    consoleWatch.expect({
      message: /^\[auth\] device identity verification failed/,
      source: /\/assets\//,
      reason: 'the app reports the setup attempt the injected envelope failure stopped',
    })

    const user = await createUserViaApi(request, { hubId, roleIds: ['role-volunteer'] })

    // The first envelope write is refused. Every later one waits until the test
    // has pressed Retry, so the banner's retry — not the background retry that
    // may also be in flight — is what the test drives, whatever the timing.
    let envelopeWrites = 0
    let releaseWrites!: () => void
    const writesReleased = new Promise<void>((resolve) => { releaseWrites = resolve })
    await page.route('**/api/puk/envelopes', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      envelopeWrites += 1
      if (envelopeWrites === 1) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'injected failure' }) })
      }
      await writesReleased
      return route.fallback()
    })

    await loginAsVolunteer(page, user.seedHex)

    const alert = page.getByTestId('identity-setup-alert')
    await expect(alert).toBeVisible()
    await expect(alert).toHaveAttribute('data-alert-kind', 'unfinished')
    // Stopped after the genesis, before the PUK was claimed.
    expect(await chainShape(request, user.pubkey, user.seedHex)).toEqual(['1:genesis'])

    await page.getByTestId('identity-setup-retry').click()
    releaseWrites()

    await expect(alert).toBeHidden({ timeout: SETUP_DEADLINE_MS })
    // Finished from the server's head: the one genesis, then the PUK claim.
    expect(await chainShape(request, user.pubkey, user.seedHex)).toEqual(['1:genesis', '2:puk_epoch'])
    // The refused write and the one that finished; a finished chain sends no more.
    expect(envelopeWrites).toBe(2)
    await expectInitialisedIdentity(page)
  })
})
