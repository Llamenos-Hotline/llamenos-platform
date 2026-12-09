/**
 * The stage 2 gate (#2974 stage 2; #2961 build brief, "Gate"), on the desktop
 * client: what a hub seals after a member leaves is closed to that member's
 * device, and a remaining member's device reads everything — old epochs and
 * new — without signing in again.
 *
 * Scope is what stage 2 converts to format 2: the `members` group (hub tags,
 * teams and roles, `hub` tier) and conversation messages (thread keys, and the
 * `responders` / `admins` groups they fall back to). Transcripts and voicemail
 * are NOTES and stay format 1 until #1597 (planning ruling on #2961), so
 * nothing here asserts on them.
 *
 * Every open below runs in the app — the desktop client's own keyring, which
 * its own code (`lib/group-keys.ts`, `lib/hub-chain.ts`) loaded and keeps
 * current — through the real crate (the test build's `v2_call` forwards to
 * `group_keys::call`, never a JS re-implementation). The admin's device is
 * played over the API with the same crate (tests/v2-keyring-helpers.ts).
 *
 * No step signs in again or reloads: each epoch is adopted on the hub-keys
 * doorbell (`KIND_HUB_KEYS`), mid-session (#2831).
 *
 * The second test holds the property that admission is the chain's: a device
 * key the hub chain never admitted is refused, and gets no grant, no header
 * and no epoch — even on an app that holds its user's identity key, which the
 * server authenticates as that user. Linking (K-E, #2975) admits a device
 * THROUGH the chain, so this never flips. Planning ruling on #2961
 * (comment 7332900441).
 *
 * Not covered here, and why: a remaining member's LINKED second device opening
 * every epoch. No client links a device yet (K-E, #2975, spec 2026-11-25
 * L1–L2); that positive case is a #2975 acceptance criterion, and runs at the
 * crate and server tier in group-key-lifecycle.feature until then.
 */
import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { loginAsVolunteer } from './helpers'
import {
  ADMIN_SEED,
  apiGet,
  apiPost,
  createOwnHubViaApi,
  createUserViaApi,
  enableMessagingViaApi,
} from './api-helpers'
import { setHubMemberBundlesViaChain } from './hub-chain-helpers'
import { ensureHubGroupsViaApi, rotateDepartedGroupsViaApi, sealHubValueViaApi } from './v2-keyring-helpers'
import { simulateIncomingMessage, uniqueCallerNumber } from './simulation-helpers'
import { expectInitialisedIdentity, getSigchainViaApi, readIdentityFromPage } from './identity-helpers'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  HUB_VALUE_SCHEMA_VERSION,
  HUB_VALUE_TYPE,
  MEMBERS_GROUP,
  messageDocRef,
  type CurrentEpochsResponse,
  type DocRef,
  type GroupGrant,
  type GroupGrantIndexResponse,
  type GroupGrantsResponse,
  type HostOpenableTierName,
  type SealedHeader,
  type ThreadGenerationsResponse,
} from '@protocol/schemas/sealed'

/** A sealed document as the server stores and serves it, with the reference it was sealed under. */
interface Sealed {
  label: string
  doc: DocRef
  /** Every document here is one a reader opens: a thread key's secret is opened only by adopting its generation. */
  tier: HostOpenableTierName
  format: number
  blob: string
  headers: SealedHeader[]
  plaintext: string
}

/** What a client app answered for one open: the plaintext, or the error its binding raised. */
type OpenResult = { ok: true; plaintext: string } | { ok: false; error: string }

/** Pin the client to `hubId` before its first render (see messaging-decryption.spec.ts). */
async function pinHubBeforeLoad(page: Page, hubId: string): Promise<void> {
  await page.addInitScript((id) => {
    (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB = id
  }, hubId)
}

/** A member's desktop app, signed in and holding its own identity (genesis naming the app's X-Wing key). */
async function openApp(browser: Browser, hubId: string, seedHex: string): Promise<Page> {
  const context = await browser.newContext()
  const page = await context.newPage()
  await pinHubBeforeLoad(page, hubId)
  await loginAsVolunteer(page, seedHex)
  // The signed-in start writes the identity (genesis, then the PUK epoch) on
  // its own; the grants below need its X-Wing key on the chain.
  await expect.poll(async () => (await readIdentityFromPage(page)).links.length, {
    message: 'the app initialises its own identity on sign-in',
    timeout: 30_000,
  }).toBe(2)
  await expectInitialisedIdentity(page)
  return page
}

/**
 * A device of `seedHex`'s user that the chain never admitted: the app signs in
 * with the user's identity key — so the server authenticates it as that user —
 * on a NEW device, whose X-Wing key is drawn fresh and named by no link of the
 * user's chain. Its own identity check reports the mismatch and carries on
 * (src/client/lib/auth.tsx: loud, not fatal), so its keyring is the app's own.
 */
async function openUnadmittedDevice(browser: Browser, hubId: string, seedHex: string): Promise<Page> {
  const context = await browser.newContext()
  const page = await context.newPage()
  await pinHubBeforeLoad(page, hubId)
  await loginAsVolunteer(page, seedHex, { newDevice: true })
  return page
}

/** A grant's recipient key id for an X-Wing key: SHA-256 of the key (packages/crypto grants::rkey_id). */
function rkeyIdOf(kemPubkeyHex: string): string {
  return bytesToHex(sha256(hexToBytes(kemPubkeyHex)))
}

/** The grants the server serves the app, fetched with the app's own signed token. */
async function grantsServedToApp(page: Page, hubId: string): Promise<{ status: number; grants: GroupGrant[] }> {
  return page.evaluate(async (hubId) => {
    const platform = window.__TEST_PLATFORM
    if (!platform) throw new Error('__TEST_PLATFORM not available')
    const path = `/api/hubs/${hubId}/keys/grants`
    const token = await platform.createAuthToken(Date.now(), 'GET', path)
    const res = await fetch(path, { headers: { Authorization: `Bearer ${token}` } })
    return { status: res.status, grants: res.ok ? ((await res.json()) as { grants: GroupGrant[] }).grants : [] }
  }, hubId)
}

/** What the app's keyring makes of `grants`: what it adopted, and the grants it refused. */
async function adoptInApp(page: Page, user: string, hubId: string, grants: GroupGrant[]) {
  return page.evaluate(async ({ user, hubId, grants }) => {
    const platform = window.__TEST_PLATFORM
    if (!platform) throw new Error('__TEST_PLATFORM not available')
    const { adopted, alerts } = await platform.v2Call(user, 'adoptGrants', { hub: hubId, grants })
    return { adopted, alerts: alerts.map(a => a.code) }
  }, { user, hubId, grants })
}

/** The `(group, epoch)` pairs the app's keyring holds in `hubId` right now. */
async function heldInApp(page: Page, user: string, hubId: string): Promise<{ group: string; epoch: number }[]> {
  return page.evaluate(async ({ user, hubId }) => {
    const platform = window.__TEST_PLATFORM
    if (!platform) throw new Error('__TEST_PLATFORM not available')
    return (await platform.v2Call(user, 'heldEpochs', { hub: hubId })).held
  }, { user, hubId })
}

/** Wait — on the app's own keyring, no reload — until it holds `group` at `epoch`. */
async function expectAppHolds(page: Page, user: string, hubId: string, want: { group: string; epoch: number }): Promise<void> {
  await expect.poll(() => heldInApp(page, user, hubId), {
    message: `the app adopts ${want.group} epoch ${want.epoch} on the hub-keys doorbell`,
    timeout: 30_000,
  }).toContainEqual(want)
}

/**
 * Open `sealed` with the app's keyring. A message first adopts the thread's
 * generations the app's groups open (the conversations screen's own order), so
 * a message sealed to a generation is judged on what the app holds.
 */
async function openInApp(page: Page, user: string, hubId: string, sealed: Sealed, generations: ThreadGenerationsResponse['generations']): Promise<OpenResult> {
  return page.evaluate(async ({ user, hubId, sealed, generations }) => {
    const platform = window.__TEST_PLATFORM
    if (!platform) throw new Error('__TEST_PLATFORM not available')
    try {
      if (sealed.tier === 'message') {
        for (const generation of generations) {
          await platform.v2Call(user, 'adoptThread', { hub: hubId, generation }).catch((err: unknown) => {
            if (!String(err).includes('no_held_epoch')) throw err
          })
        }
      }
      const { plaintextHex } = await platform.v2Call(user, 'openTier', {
        format: sealed.format, doc: sealed.doc, tier: sealed.tier, blob: sealed.blob, headers: sealed.headers,
      })
      const bytes = new Uint8Array(plaintextHex.match(/../g)!.map(h => parseInt(h, 16)))
      return { ok: true as const, plaintext: new TextDecoder().decode(bytes) }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
    }
  }, { user, hubId, sealed, generations })
}

/** The sealed fields a reader opens, as the server serves them (its numeric `tier` is not the tier's name). */
function stored(s: { format: number; blob: string; headers: SealedHeader[] }): Pick<Sealed, 'format' | 'blob' | 'headers'> {
  return { format: s.format, blob: s.blob, headers: s.headers }
}

/** The group's current epoch, as the chain names it. */
async function currentEpoch(request: APIRequestContext, hubId: string, ref: { kind: string; subject: string }): Promise<{ group: string; epoch: number }> {
  const res = await apiGet<CurrentEpochsResponse>(request, `/hubs/${hubId}/keys/epochs`)
  expect(res.status).toBe(200)
  const g = res.data.groups.find(x => x.kind === ref.kind && x.subject === ref.subject)
  if (!g) throw new Error(`hub ${hubId} has no ${ref.kind}:${ref.subject} group`)
  return { group: g.group, epoch: g.epoch }
}

/**
 * Write one of each `members`-group type as the admin's device does: a tag, a
 * team and a hub role, each its `hub` tier sealed to the members group's
 * current epoch, stored through its real route (behind the write guard), then
 * read back as the server serves it.
 */
async function writeHubVocabulary(request: APIRequestContext, hubId: string, tag: string): Promise<Sealed[]> {
  const out: Sealed[] = []
  const hubDoc = (typeRef: string, doc: string): DocRef => ({ hub: hubId, typeRef, doc, schemaVersion: HUB_VALUE_SCHEMA_VERSION })

  const tagId = crypto.randomUUID()
  const tagValue = { label: `Gate tag ${tag}`, category: null }
  const tagSealed = await sealHubValueViaApi(request, hubId, HUB_VALUE_TYPE.tag, tagId, tagValue)
  const tagRes = await apiPost(request, `/hubs/${hubId}/tags`, { id: tagId, name: `gate-${tag}-${tagId.slice(0, 8)}`, sealed: tagSealed })
  expect([200, 201], `POST tag: ${tagRes.status}`).toContain(tagRes.status)
  const tags = await apiGet<{ tags: Array<{ id: string; sealed: { format: number; blob: string; headers: SealedHeader[] } }> }>(request, `/hubs/${hubId}/tags`)
  const servedTag = tags.data.tags.find(t => t.id === tagId)!
  out.push({ label: `tag ${tag}`, doc: hubDoc(HUB_VALUE_TYPE.tag, tagId), tier: 'hub', ...stored(servedTag.sealed), plaintext: JSON.stringify(tagValue) })

  const teamId = crypto.randomUUID()
  const teamValue = { name: `Gate team ${tag}`, description: null }
  const teamSealed = await sealHubValueViaApi(request, hubId, HUB_VALUE_TYPE.team, teamId, teamValue)
  const teamRes = await apiPost(request, `/hubs/${hubId}/teams`, { id: teamId, sealed: teamSealed })
  expect([200, 201], `POST team: ${teamRes.status} ${JSON.stringify(teamRes.data)}`).toContain(teamRes.status)
  const teams = await apiGet<{ teams: Array<{ id: string; sealed: { format: number; blob: string; headers: SealedHeader[] } }> }>(request, `/hubs/${hubId}/teams`)
  const servedTeam = teams.data.teams.find(t => t.id === teamId)!
  out.push({ label: `team ${tag}`, doc: hubDoc(HUB_VALUE_TYPE.team, teamId), tier: 'hub', ...stored(servedTeam.sealed), plaintext: JSON.stringify(teamValue) })

  const roleId = `role-${crypto.randomUUID()}`
  const roleValue = { name: `Gate role ${tag}`, description: '' }
  const roleSealed = await sealHubValueViaApi(request, hubId, HUB_VALUE_TYPE.role, roleId, roleValue)
  const roleRes = await apiPost(request, `/hubs/${hubId}/settings/roles`, { id: roleId, permissions: ['notes:read-own'], sealed: roleSealed })
  expect([200, 201], `POST role: ${roleRes.status} ${JSON.stringify(roleRes.data)}`).toContain(roleRes.status)
  const roles = await apiGet<{ roles: Array<{ id: string; sealed?: { format: number; blob: string; headers: SealedHeader[] } }> }>(request, `/hubs/${hubId}/settings/roles`)
  const servedRole = roles.data.roles.find(r => r.id === roleId)
  if (!servedRole?.sealed) throw new Error(`role ${roleId} is not served sealed: ${JSON.stringify(servedRole)}`)
  out.push({ label: `role ${tag}`, doc: hubDoc(HUB_VALUE_TYPE.role, roleId), tier: 'hub', ...stored(servedRole.sealed), plaintext: JSON.stringify(roleValue) })

  return out
}

/** An inbound SMS, sealed by the server on receipt (`sealToThread`), read back as stored. */
async function receiveMessage(request: APIRequestContext, hubId: string, sender: string, body: string): Promise<{ conversationId: string; sealed: Sealed }> {
  // The reader groups exist already (ensureHubGroupsViaApi made them).
  const inbound = await simulateIncomingMessage(request, { senderNumber: sender, body, channel: 'sms', hubId, readerGroups: false })
  const res = await apiGet<{ messages: Array<{ id: string; cryptoFormat: number; encryptedContent: string; headers: SealedHeader[] }> }>(
    request, `/hubs/${hubId}/conversations/${inbound.conversationId}/messages`,
  )
  expect(res.status).toBe(200)
  const m = res.data.messages.find(x => x.id === inbound.messageId)
  if (!m) throw new Error(`message ${inbound.messageId} is not listed`)
  return {
    conversationId: inbound.conversationId,
    sealed: { label: `message "${body}"`, doc: messageDocRef(hubId, inbound.conversationId, m.id), tier: 'message', format: m.cryptoFormat, blob: m.encryptedContent, headers: m.headers, plaintext: body },
  }
}

async function threadGenerations(request: APIRequestContext, hubId: string, conversationId: string) {
  const res = await apiGet<ThreadGenerationsResponse>(request, `/hubs/${hubId}/conversations/${conversationId}/thread-keys`)
  expect(res.status).toBe(200)
  return res.data.generations
}

test.describe('Stage 2 gate on the desktop client (#2961)', () => {
  // Two apps, an admin playing its jobs, a rotation: one long story, told once.
  test.describe.configure({ timeout: 240_000 })

  test('a removed member opens nothing sealed after the removal; a remaining member opens every epoch', async ({ browser, request }) => {
    await enableMessagingViaApi(request, ['sms'])
    const hubId = await createOwnHubViaApi(request, 'gate-2961')
    const alice = await createUserViaApi(request, { hubId, roleIds: ['role-volunteer'] })
    const carol = await createUserViaApi(request, { hubId, roleIds: ['role-volunteer'] })

    // Each app makes its own identity: its genesis names the X-Wing key the
    // app drew, which the grants below are sealed to.
    const aliceApp = await openApp(browser, hubId, alice.seedHex)
    const carolApp = await openApp(browser, hubId, carol.seedHex)

    // ── Before: the admin's device creates the groups and grants their epochs ──
    await ensureHubGroupsViaApi(request, hubId)
    const members1 = await currentEpoch(request, hubId, MEMBERS_GROUP)
    const responders1 = await currentEpoch(request, hubId, { kind: 'purpose', subject: 'perm:conversations:claim-sms' })
    for (const [app, user] of [[aliceApp, alice.pubkey], [carolApp, carol.pubkey]] as const) {
      await expectAppHolds(app, user, hubId, members1)
      await expectAppHolds(app, user, hubId, responders1)
    }

    const sender = uniqueCallerNumber()
    const before = await writeHubVocabulary(request, hubId, 'before')
    const m1 = await receiveMessage(request, hubId, sender, `before the removal ${Date.now()}`)
    before.push(m1.sealed)

    // Both members open what was sealed while both were members.
    let generations = await threadGenerations(request, hubId, m1.conversationId)
    for (const sealed of before) {
      expect(await openInApp(aliceApp, alice.pubkey, hubId, sealed, generations), `Alice opens ${sealed.label}`).toEqual({ ok: true, plaintext: sealed.plaintext })
      expect(await openInApp(carolApp, carol.pubkey, hubId, sealed, generations), `Carol opens ${sealed.label}`).toEqual({ ok: true, plaintext: sealed.plaintext })
    }

    // ── The removal: a signed role_revoke, then the rotation of every group Carol was in ──
    await setHubMemberBundlesViaChain(request, hubId, ADMIN_SEED, carol.pubkey, [])
    const rotated = await rotateDepartedGroupsViaApi(request, hubId)
    const members2 = rotated.find(r => r.group === members1.group)
    const responders2 = rotated.find(r => r.group === responders1.group)
    expect(members2?.epoch, 'the members group rotated').toBeGreaterThan(members1.epoch)
    expect(responders2?.epoch, 'the sms responders group rotated').toBeGreaterThan(responders1.epoch)

    // Alice's open app adopts the new epochs on the doorbell — no sign-in, no reload.
    await expectAppHolds(aliceApp, alice.pubkey, hubId, members2!)
    await expectAppHolds(aliceApp, alice.pubkey, hubId, responders2!)

    // ── After: the hub seals more, to the new epochs ──
    const after = await writeHubVocabulary(request, hubId, 'after')
    const m2 = await receiveMessage(request, hubId, sender, `after the removal ${Date.now()}`)
    expect(m2.conversationId).toBe(m1.conversationId)
    after.push(m2.sealed)
    for (const sealed of after) {
      expect(sealed.headers.every(h => h.rk !== 1 || rotated.every(r => h.rid !== r.group || h.epoch === r.epoch)),
        `${sealed.label} is sealed to the rotated groups' new epochs`).toBe(true)
    }
    generations = await threadGenerations(request, hubId, m1.conversationId)

    // A remaining member's device reads everything, old epochs included.
    for (const sealed of [...before, ...after]) {
      expect(await openInApp(aliceApp, alice.pubkey, hubId, sealed, generations), `Alice opens ${sealed.label}`).toEqual({ ok: true, plaintext: sealed.plaintext })
    }

    // The removed member's device — its keyring exactly as it kept it — holds
    // no new epoch and opens nothing written after the removal.
    const carolHeld = await heldInApp(carolApp, carol.pubkey, hubId)
    for (const r of rotated) expect(carolHeld, `Carol holds no new epoch of ${r.group}`).not.toContainEqual(r)
    for (const sealed of after) {
      const result = await openInApp(carolApp, carol.pubkey, hubId, sealed, generations)
      expect(result.ok, `Carol cannot open ${sealed.label}`).toBe(false)
    }

    await aliceApp.context().close()
    await carolApp.context().close()
  })

  /*
   * Admission is the chain's, and this test holds that. Device linking (K-E,
   * #2975) admits a device THROUGH the chain, so nothing here flips when it
   * lands: #2975 adds its linked-device positive case BESIDE this test. It must
   * not replace, weaken or delete it.
   */
  test('a device key the hub chain never admitted is refused, and gets no grant, no header and no epoch', async ({ browser, request }) => {
    await enableMessagingViaApi(request, ['sms'])
    const hubId = await createOwnHubViaApi(request, 'gate-2961-admission')
    const alice = await createUserViaApi(request, { hubId, roleIds: ['role-volunteer'] })

    // Alice's device: its genesis admits the X-Wing key it drew.
    const aliceApp = await openApp(browser, hubId, alice.seedHex)
    const admitted = await readIdentityFromPage(aliceApp)

    // The device the chain never admitted: Alice's identity key, its own X-Wing key.
    const unadmittedApp = await openUnadmittedDevice(browser, hubId, alice.seedHex)
    const unadmitted = await readIdentityFromPage(unadmittedApp)
    expect(unadmitted.pubkey, 'the device holds the identity key the server authenticates as Alice').toBe(alice.pubkey)
    expect(unadmitted.kemPubkeyHex).not.toBe(admitted.kemPubkeyHex)
    const chain = JSON.stringify(await getSigchainViaApi(request, alice.pubkey, alice.seedHex))
    expect(chain.includes(admitted.kemPubkeyHex), "Alice's chain names her device's X-Wing key").toBe(true)
    expect(chain.includes(unadmitted.kemPubkeyHex), "no link of Alice's chain names the unadmitted key").toBe(false)
    const admittedRkey = rkeyIdOf(admitted.kemPubkeyHex)
    const unadmittedRkey = rkeyIdOf(unadmitted.kemPubkeyHex)

    // The admin's device creates the groups and runs its pending-grant job,
    // with the unadmitted device already signed in.
    await ensureHubGroupsViaApi(request, hubId)
    const members = await currentEpoch(request, hubId, MEMBERS_GROUP)
    const responders = await currentEpoch(request, hubId, { kind: 'purpose', subject: 'perm:conversations:claim-sms' })
    await expectAppHolds(aliceApp, alice.pubkey, hubId, members)
    await expectAppHolds(aliceApp, alice.pubkey, hubId, responders)

    // ── Refused: a grant naming the unadmitted key is not stored ──
    const index = await apiGet<GroupGrantIndexResponse>(request, `/hubs/${hubId}/keys/grants/index`)
    expect(index.status).toBe(200)
    expect(index.data.existing.some(g => g.rkeyId === admittedRkey), "the job granted Alice's admitted device").toBe(true)
    expect(index.data.existing.some(g => g.rkeyId === unadmittedRkey), 'the job granted the unadmitted key nothing').toBe(false)

    // A granter that addresses it anyway — one of Alice's genuine grants,
    // re-addressed to the unadmitted key — is refused by check 1 (the
    // recipient is no active device of its owner per her chain), by name.
    const aliceGrants = await apiGet<GroupGrantsResponse>(request, `/hubs/${hubId}/keys/grants`, alice.seedHex)
    expect(aliceGrants.status).toBe(200)
    const genuine = aliceGrants.data.grants.find(g => g.rkeyId === admittedRkey && g.group === members.group && g.epoch === members.epoch)
    if (!genuine) throw new Error(`no grant of members epoch ${members.epoch} to Alice's device`)
    const readdressed = await apiPost<{ code?: string }>(request, `/hubs/${hubId}/keys/grants`, { grants: [{ ...genuine, rkeyId: unadmittedRkey }] })
    expect({ status: readdressed.status, code: readdressed.data.code }, 'the server refuses a grant to a key the chain never admitted')
      .toEqual({ status: 400, code: 'grant_rkey_inactive' })

    // ── No grant: the server serves the device, authenticated as Alice, none addressed to it ──
    const sender = uniqueCallerNumber()
    const sealedDocs = await writeHubVocabulary(request, hubId, 'admission')
    const m = await receiveMessage(request, hubId, sender, `to the admitted devices ${Date.now()}`)
    sealedDocs.push(m.sealed)
    await unadmittedApp.evaluate(() => (window as unknown as { __TEST_KEYRING_SETTLED: () => Promise<void> }).__TEST_KEYRING_SETTLED())
    const served = await grantsServedToApp(unadmittedApp, hubId)
    expect(served.status, 'the server authenticates the device as Alice').toBe(200)
    expect(served.grants.length, "it is served Alice's grants").toBeGreaterThan(0)
    expect(served.grants.filter(g => g.rkeyId === unadmittedRkey), 'none addresses the unadmitted key').toEqual([])

    // ── No epoch: its own keyring, as its own code kept it, holds nothing, and adopts nothing of what it is served ──
    expect(await heldInApp(unadmittedApp, alice.pubkey, hubId), 'the unadmitted device holds no epoch').toEqual([])
    expect(await adoptInApp(unadmittedApp, alice.pubkey, hubId, served.grants)).toEqual({ adopted: [], alerts: [] })
    expect(await heldInApp(unadmittedApp, alice.pubkey, hubId)).toEqual([])

    // ── No header: Alice's device opens every tier; the unadmitted one holds a secret for none of its headers ──
    const generations = await threadGenerations(request, hubId, m.conversationId)
    for (const sealed of sealedDocs) {
      expect(await openInApp(aliceApp, alice.pubkey, hubId, sealed, generations), `Alice's device opens ${sealed.label}`).toEqual({ ok: true, plaintext: sealed.plaintext })
      const result = await openInApp(unadmittedApp, alice.pubkey, hubId, sealed, generations)
      expect(result.ok, `the unadmitted device cannot open ${sealed.label}`).toBe(false)
      if (!result.ok) expect(result.error, `${sealed.label}: no header the unadmitted device holds a secret for`).toContain('no_held_epoch')
    }

    await aliceApp.context().close()
    await unadmittedApp.context().close()
  })
})
