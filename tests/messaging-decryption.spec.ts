/**
 * A server-encrypted message is readable in the real client, by every reader —
 * including a volunteer who claimed the conversation AFTER the message arrived.
 *
 * Three defects made this impossible, and each one alone is enough to render
 * messages as `[Encrypted]`:
 *
 *  1. The desktop registered no device, so `devices.x25519_pubkey` was NULL for
 *     every desktop user and the server had no key to HPKE-wrap to. It now
 *     registers on unlock (`src/client/lib/device-registration.ts`), and the
 *     server resolves a user's recipients from that column
 *     (`apps/worker/lib/device-recipients.ts`) instead of sealing to their
 *     Ed25519 identity key.
 *
 *  2. The server and the desktop derived the envelope AAD independently and
 *     disagreed. Both now derive it from `@shared/envelope-aad`, per
 *     PROTOCOL.md §2.4.
 *
 *  3. A message that arrived before the claim was sealed to the admins alone,
 *     and nothing ever added the claimer (#1512, #2046). Messages are now
 *     sealed to the conversation's thread key (PROTOCOL.md §2.4.1, §2.7): a
 *     waiting conversation's generation is sealed to the channel's responders
 *     group and `admins`, so the claimer reads the pre-claim messages through
 *     its responders epoch. That epoch reaches the volunteer's device as a
 *     grant an admin's device makes — on the spot when an admin is online, and
 *     from the next admin client to connect when none is.
 *
 * This spec asserts the outcome — the claiming volunteer's client renders the
 * plaintext — rather than any envelope count, so it fails if any of the three
 * regresses. It also fails on any console error: a crypto failure that leaves
 * no trace is the specific shape being fixed here.
 */
import { test, expect, type APIRequestContext, type Browser, type ConsoleMessage, type Page } from '@playwright/test'
import {
  foundScenarioHubAs,
  loginAsVolunteer,
  inviteVolunteerAndJoin,
  signInScenarioHubAdmin,
  TestIds,
} from './helpers'
import {
  apiGet,
  enableMessagingViaApi,
  seedHexToPubkey,
  uniquePhone,
} from './api-helpers'
import { firstMemberRotationsFor } from './v2-keyring-helpers'
import { EXPECTED_CONSOLE_ERRORS } from './console-guard'
import { simulateIncomingMessage, uniqueCallerNumber } from './simulation-helpers'
import { conversationLabel } from './conversation-seeding'

interface DeviceRow {
  platform: string
  x25519Pubkey: string | null
  ed25519Pubkey: string | null
}

interface DeviceOverview {
  entries: Array<{ userPubkey: string; displayName: string | null; devices: DeviceRow[] }>
}

/** Collect console errors and uncaught page errors for the life of a page. */
function watchConsole(page: Page): string[] {
  const errors: string[] = []
  const record = (entry: string) => {
    errors.push(entry)
    // Surfaced immediately as well as asserted at the end: a crypto failure
    // mid-run is the thing this spec exists to catch, and a list printed only
    // on the final assertion arrives after the run has already failed elsewhere.
    if (process.env.DEBUG_PAGE_CONSOLE) console.log(`[page] ${entry}`)
  }
  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return
    // The same contract rows the suite's console guard tolerates (a 404 for a
    // hub key not shared yet): this spec reports errors itself, not through it.
    const expected = EXPECTED_CONSOLE_ERRORS.some(
      (row) => row.message.test(msg.text()) && row.source.test(msg.location().url),
    )
    if (!expected) record(`console: ${msg.text()}`)
  })
  page.on('pageerror', (err) => record(`pageerror: ${err.message}`))
  return errors
}

/**
 * Pin the client to `hubId` before its first render.
 *
 * `ConfigProvider` treats `window.__TEST_WORKER_HUB` as a pin that membership
 * resolution never overrides (`chooseActiveHub` in `src/client/lib/config.tsx`)
 * — it is the mechanism the BDD suite's per-worker hub uses, and it is what
 * lets this spec browse a hub the shared admin may not be a member of.
 */
async function pinHubBeforeLoad(page: Page, hubId: string): Promise<void> {
  await page.addInitScript((id) => {
    (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB = id
  }, hubId)
}

/** Confirm the client is browsing `hubId` after a login has completed. */
async function expectBrowsingHub(page: Page, hubId: string): Promise<void> {
  await page.waitForFunction(
    (id) => window.__TEST_GET_ACTIVE_HUB?.() === id,
    hubId,
    { timeout: 60_000 },
  )
}

/**
 * Open the conversation whose card shows `label`, navigating in-app.
 *
 * Never `page.goto()`: a hard navigation re-locks the Rust/mock CryptoState and
 * drops the client back to the PIN screen, so a full-page navigation cannot
 * test anything that needs the device key.
 */
async function openConversation(page: Page, label: string) {
  await page.getByTestId(TestIds.NAV_CONVERSATIONS).click()
  await expect(page.getByTestId(TestIds.PAGE_TITLE)).toBeVisible()
  const card = page.getByTestId(TestIds.CONVERSATION_ITEM).filter({ hasText: label })
  await expect(card.first()).toBeVisible()
  await card.first().click()
  await expect(page.getByTestId(TestIds.CONVERSATION_THREAD)).toBeVisible()
  return page.getByTestId(TestIds.CONVERSATION_THREAD)
}

/**
 * A hub of this test's own, founded by an admin of its own, with that admin
 * signed in in a browser context of its own, browsing it — and left running:
 * an admin client that stays online alongside the volunteer's, the way a
 * staffed hotline has one.
 *
 * Not the shared admin (#4069): a hub it founds is maintained by every client
 * of that admin in every worker at once, and the invite this test makes in it
 * lost three head races to them and failed (`signInScenarioHubAdmin`). The hub
 * is never deleted (#2524).
 */
async function openScenarioAdminClient(browser: Browser, request: APIRequestContext) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const consoleErrors = watchConsole(page)
  const admin = await signInScenarioHubAdmin(page, request)
  const hubId = await foundScenarioHubAs(request, admin, 'decrypt')
  await pinHubBeforeLoad(page, hubId)
  await loginAsVolunteer(page, admin.seedHex)
  await expectBrowsingHub(page, hubId)
  return { context, page, consoleErrors, hubId, adminSeed: admin.seedHex }
}

/** The same admin's device, back online in a browser context of its own, browsing `hubId`. */
async function reopenAdminClient(browser: Browser, adminSeed: string, hubId: string) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const consoleErrors = watchConsole(page)
  await pinHubBeforeLoad(page, hubId)
  await loginAsVolunteer(page, adminSeed)
  await expectBrowsingHub(page, hubId)
  return { context, page, consoleErrors }
}

/**
 * Everything up to the claim: messaging on, a volunteer created through the
 * admin UI and logged in on `page` (which registers their X25519 device key),
 * and one inbound message that arrives BEFORE anyone is assigned — so it is
 * sealed to the admin recipient only.
 */
async function volunteerWithUnclaimedMessage(
  page: Page,
  adminPage: Page,
  request: APIRequestContext,
  hubId: string,
  /** The hub's admin, who gives it the thread's reader groups. */
  adminSeed: string,
) {
  await enableMessagingViaApi(request, ['sms'])

  // Created through the admin UI so the volunteer lands in this hub with the
  // Volunteer role, exactly as a real invite would.
  const volunteerName = `DecryptVol-${Date.now()}`
  const volunteerSeed = await inviteVolunteerAndJoin(adminPage, volunteerName, uniquePhone(), 'role-volunteer', adminSeed)

  // #4077: the hub's own admin answers nothing, so the volunteer is the first
  // member of a reader group, and admission rotates it as the client's
  // `signMemberIn` does — not left to an admin client's `maintain-groups`
  // backstop, which the seal and the claim below would otherwise race.
  const rotations = firstMemberRotationsFor(hubId, seedHexToPubkey(volunteerSeed))
  expect(rotations.length, `admission made no first-member rotation: ${JSON.stringify(rotations)}`).toBeGreaterThan(0)

  await pinHubBeforeLoad(page, hubId)
  await loginAsVolunteer(page, volunteerSeed)
  await expectBrowsingHub(page, hubId)

  // Logging in registers this device as an HPKE recipient. Without it the
  // server has no X25519 key for the volunteer: nothing could be sealed to
  // them at write time, and no grant could be made to their device either.
  await expect.poll(async () => {
    const { data } = await apiGet<DeviceOverview>(request, '/admin/devices/overview')
    const entry = data?.entries?.find((e) => e.displayName === volunteerName)
    return entry?.devices?.find((d) => d.platform === 'desktop')?.x25519Pubkey ?? null
  }, {
    message: 'the volunteer desktop never registered an X25519 key',
    timeout: 10_000,
  }).toMatch(/^[0-9a-f]{64}$/i)

  const senderNumber = uniqueCallerNumber()
  const preClaimBody = `Before claim ${Date.now()}`
  const inbound = await simulateIncomingMessage(request, {
    senderNumber,
    body: preClaimBody,
    channel: 'sms',
    hubId,
    adminSeed,
  })
  expect(inbound.conversationId, 'inbound message produced no conversation').toBeTruthy()
  return { senderNumber, label: await conversationLabel(request, hubId, inbound.conversationId), preClaimBody }
}

/** Claim the open conversation from the volunteer's client. */
async function claimOpenConversation(page: Page) {
  await page.getByTestId(TestIds.CONV_ASSIGN_BTN).click()
  await expect(page.getByTestId(TestIds.CONV_ASSIGN_BTN)).toBeHidden()
}

/**
 * The claiming volunteer's client renders `body` as plaintext and has nothing
 * left it cannot open. Decryptability by the claimer is the property under
 * test, so this is asserted through their real client, never through an
 * envelope count.
 */
async function expectVolunteerReads(thread: ReturnType<Page['getByTestId']>, ...bodies: string[]) {
  for (const body of bodies) {
    await expect(thread.getByTestId(TestIds.MESSAGE_PLAINTEXT).filter({ hasText: body })).toHaveCount(1, { timeout: 30_000 })
  }
  await expect(thread.getByTestId(TestIds.MESSAGE_ENCRYPTED)).toHaveCount(0)
}

test.describe('server-written messages decrypt in the real client', () => {
  // Two concurrent clients, three UI logins (each a PBKDF2 device-key import),
  // inbound webhooks and a claim. The default 30s cannot hold it.
  test.slow()
  test.setTimeout(240_000)

  test('with an admin online, the claiming volunteer reads the messages from before the claim', async ({ browser, page, request }) => {
    const consoleErrors = watchConsole(page)

    // --- An admin client is online for the whole exchange ----------------
    const admin = await openScenarioAdminClient(browser, request)
    const { hubId, adminSeed } = admin
    try {
      const { senderNumber, label, preClaimBody } =
        await volunteerWithUnclaimedMessage(page, admin.page, request, hubId, adminSeed)

      // --- The volunteer claims ------------------------------------------
      // The pre-claim message is sealed to the waiting thread-key generation
      // (responders + admins); the online admin client has granted the
      // volunteer's device its responders epoch, so it opens in place. The
      // claim moves later messages to a generation sealed to the volunteer's
      // user group and admins.
      await openConversation(page, label)
      await claimOpenConversation(page)

      // A message after the claim is sealed to the volunteer at write time.
      const postClaimBody = `After claim ${Date.now()}`
      await simulateIncomingMessage(request, { senderNumber, body: postClaimBody, channel: 'sms', hubId, adminSeed })

      // --- Proof 1: the claimer reads BOTH, in the thread they claimed from
      // No navigation: the pre-claim message must open in place.
      await expectVolunteerReads(page.getByTestId(TestIds.CONVERSATION_THREAD), preClaimBody, postClaimBody)

      // --- Proof 2: the admin is still a reader of both -------------------
      // A claim moves the thread to a new generation; it must never cost an existing reader.
      const adminThread = await openConversation(admin.page, label)
      await expect(adminThread.getByTestId(TestIds.MESSAGE_PLAINTEXT).filter({ hasText: preClaimBody })).toHaveCount(1, { timeout: 20_000 })
      await expect(adminThread.getByTestId(TestIds.MESSAGE_PLAINTEXT).filter({ hasText: postClaimBody })).toHaveCount(1)
      await expect(adminThread.getByTestId(TestIds.MESSAGE_ENCRYPTED)).toHaveCount(0)

      // --- Proof 3: no silent crypto failure, on either client ------------
      expect(consoleErrors, `volunteer console was not clean:\n${consoleErrors.join('\n')}`).toEqual([])
      expect(admin.consoleErrors, `admin console was not clean:\n${admin.consoleErrors.join('\n')}`).toEqual([])
    } finally {
      await admin.context.close()
    }
  })

  test('a claim made while no admin client was online is readable once one connects', async ({ browser, page, request }) => {
    const consoleErrors = watchConsole(page)

    // The admin client exists only to create the volunteer, then goes away
    // before anything is claimed.
    const setupAdmin = await openScenarioAdminClient(browser, request)
    const { hubId, adminSeed } = setupAdmin
    let fixture: Awaited<ReturnType<typeof volunteerWithUnclaimedMessage>>
    try {
      fixture = await volunteerWithUnclaimedMessage(page, setupAdmin.page, request, hubId, adminSeed)
    } finally {
      await setupAdmin.context.close()
    }
    const { label, preClaimBody } = fixture

    await openConversation(page, label)
    await claimOpenConversation(page)

    // --- An admin client connects AFTER the claim -------------------------
    // The volunteer's device opens the pre-claim message once it holds a
    // responders epoch, and only an admin device makes that grant. Any grant
    // the setup admin did not make before closing, this client's sync makes
    // (PROTOCOL.md §2.7, "Grants").
    const lateAdmin = await reopenAdminClient(browser, adminSeed, hubId)
    try {
      // --- Proof: the claimer's open thread now reads the pre-claim message
      await expectVolunteerReads(page.getByTestId(TestIds.CONVERSATION_THREAD), preClaimBody)

      expect(consoleErrors, `volunteer console was not clean:\n${consoleErrors.join('\n')}`).toEqual([])
      expect(lateAdmin.consoleErrors, `admin console was not clean:\n${lateAdmin.consoleErrors.join('\n')}`).toEqual([])
    } finally {
      await lateAdmin.context.close()
    }
  })
})
