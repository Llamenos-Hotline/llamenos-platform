/**
 * A server restored from a backup is BEHIND its clients, not forked (#3717,
 * wire spec §5.7 "Server behind") — against real PostgreSQL and the real crate:
 *
 *  - restore to an older chain; a client that holds the lost links proves the
 *    served chain is a strict prefix of its own (`verifyBehind`) and
 *    re-submits them through the ordinary append, which accepts links that
 *    extend the head and verify — whoever signed them; then EVERY client
 *    verifies again (and so seals again), the hub_roles cache follows;
 *  - a DIFFERENT link at an anchored seq is still a fork: the crate refuses to
 *    call it behind, and the server never lets a re-submission replace a link
 *    it holds;
 *  - a client with no newer links than the restored head simply follows the
 *    restored chain;
 *  - a re-submitted link that does not verify is refused by its code.
 *
 * A "client" here is exactly what a device keeps: its anchor and the chain it
 * verified (`held`). Each verdict is the crate's, through the server binding
 * every host shares (`hub_chain::call`).
 *
 * The restore removes the hub's links above the backup and puts the
 * `hub_roles` cache back as it was at the backup — what restoring the database
 * does to these rows.
 *
 * MUST run under `bun test` (bun:ffi, bun-jsonb):
 *   bun run test:worker:integration-bun -- hub-chain-restore
 * Requires DATABASE_URL with migrations applied (#2912).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { and, eq, gt, inArray } from 'drizzle-orm'
import '../../db/pg-array-patch'
import { CryptoError, hubChainCall } from '@llamenos/crypto/ffi'
import { createDatabase } from '../../db'
import { erasureRequests, hubChainLinks, hubs, sigchainLinks, users } from '../../db/schema'
import { createSettingsDomain } from '../../services/settings-domain'
import { HubChainConflictError, HubChainRejectedError, HubChainService } from '../../services/hub-chain'
import { GroupKeysService } from '../../services/group-keys'
import { bundlePermsHashMock, signHubLinkMock } from '../../../../tests/mocks/hub-chain-mock'
import type { ChainHead, HubChainLink } from '@protocol/schemas/hub-chain'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } from '@shared/permissions'
import { requireDatabaseUrl } from '../helpers/database-url'
import { founding, newFounder, storeUserChain, type Founder } from '../helpers/founder'
import { expectHubRolesMatchChain } from '../helpers/hub-roles-invariant'

const db = createDatabase(requireDatabaseUrl())
const settings = createSettingsDomain(db)
const chain = new HubChainService(db, new GroupKeysService(db))

const createdUsers: string[] = []
const createdHubs: string[] = []

afterAll(async () => {
  if (createdUsers.length > 0) await db.delete(erasureRequests).where(inArray(erasureRequests.userId, createdUsers))
  if (createdHubs.length > 0) await db.delete(hubs).where(inArray(hubs.id, createdHubs))
  if (createdUsers.length > 0) {
    await db.delete(sigchainLinks).where(inArray(sigchainLinks.userPubkey, createdUsers))
    await db.delete(users).where(inArray(users.pubkey, createdUsers))
  }
})

// The hub_roles invariant (#3185) holds after every test: a restore and the
// re-submission that repairs it leave the cache equal to the chain.
let hubsBefore = 0
beforeEach(() => { hubsBefore = createdHubs.length })
afterEach(async () => { await expectHubRolesMatchChain(db, createdHubs.slice(hubsBefore)) })

interface TestUser extends Founder { head: ChainHead }

async function makeUser(): Promise<TestUser> {
  const f = newFounder()
  await db.insert(users).values({ pubkey: f.pubkey })
  createdUsers.push(f.pubkey)
  return { ...f, head: await storeUserChain(db, f) }
}

const rolePerms = (id: string) => expandPermissions(DEFAULT_ROLES.find(r => r.id === id)!.permissions, CATALOG_VERSION)
const bundle = (name: string) => {
  const permissions = rolePerms(name)
  return { type: 'policy' as const, kind: 'bundle', bundle: name, permissions, permsHash: bundlePermsHashMock(permissions) }
}
const grant = (user: string, b: string) => ({ type: 'role_grant' as const, user, bundle: b })

function next(prev: HubChainLink, signer: TestUser, body: HubChainLink['body']): HubChainLink {
  return signHubLinkMock({
    hub: prev.hub,
    seq: prev.seq + 1,
    prevHash: prev.entryHash,
    signerUser: signer.pubkey,
    signerUserHead: signer.head,
    body,
  }, signer.seedHex)
}

/** What one device keeps for the hub (§5.7): its anchor, and the chain it verified. */
interface Client { name: string; anchor: ChainHead | null; held: HubChainLink[] }
type Verdict = { kind: 'verified'; head: ChainHead } | { kind: 'behind'; resubmit: HubChainLink[] } | { kind: 'fork'; detail: string }

/**
 * A device loading the hub's chain, as every client does: verify against the
 * anchor; on a fork, ask the crate whether the served chain is merely behind
 * the held one. A verified chain advances the anchor and becomes the held one.
 */
async function load(hubId: string, client: Client): Promise<Verdict> {
  const links = await chain.allLinks(db, hubId)
  try {
    const verified = hubChainCall('verify', {
      links,
      userChains: await chain.userChainsFor(db, links),
      ...(client.anchor ? { anchor: client.anchor } : {}),
    })
    expect(verified.hub).toBe(hubId)
    client.anchor = verified.head
    client.held = links
    return { kind: 'verified', head: verified.head }
  } catch (err) {
    if (!(err instanceof CryptoError) || err.reason !== 'chain_fork') throw err
    if (!client.anchor) throw err
    try {
      const behind = hubChainCall('verifyBehind', {
        links,
        held: client.held,
        userChains: await chain.userChainsFor(db, client.held),
        anchor: client.anchor,
      })
      expect(behind.verified.hub).toBe(hubId)
      expect(behind.verified.head).toEqual(client.anchor)
      return { kind: 'behind', resubmit: behind.resubmit }
    } catch (e) {
      if (!(e instanceof CryptoError) || e.reason !== 'chain_fork') throw e
      return { kind: 'fork', detail: e.message }
    }
  }
}

/** Re-submit what the crate said the server lost, through the ordinary append. */
async function resubmit(hubId: string, links: HubChainLink[]): Promise<void> {
  for (const link of links) await chain.append(hubId, link)
}

/** Snapshot what a backup holds of the hub's chain rows: the links and the role cache. */
async function backup(hubId: string, members: string[]): Promise<{ seq: number; roles: Map<string, unknown> }> {
  const head = await chain.head(db, hubId)
  const rows = await db.select({ pubkey: users.pubkey, hubRoles: users.hubRoles }).from(users).where(inArray(users.pubkey, members))
  return { seq: head!.seq, roles: new Map(rows.map(r => [r.pubkey, r.hubRoles])) }
}

/** Restore the hub's chain rows to `snap`: what restoring the database from that backup does to them. */
async function restore(hubId: string, snap: { seq: number; roles: Map<string, unknown> }): Promise<void> {
  await db.delete(hubChainLinks).where(and(eq(hubChainLinks.hubId, hubId), gt(hubChainLinks.seq, snap.seq)))
  for (const [pubkey, hubRoles] of snap.roles) {
    await db.update(users).set({ hubRoles: hubRoles as typeof users.$inferInsert.hubRoles }).where(eq(users.pubkey, pubkey))
  }
}

/**
 * A hub founded by admin `a`, with the admin and volunteer bundles defined and
 * admin `b` granted: seq 1..=4. Every client verifies it there.
 */
async function hubWithAdmins() {
  const a = await makeUser()
  const b = await makeUser()
  const c = await makeUser()
  const { id, genesis } = founding(a, a.head)
  const now = new Date().toISOString()
  await settings.hubs.createHub(
    { id, name: `restore ${id}`, slug: `restore-${id}`, status: 'active', timezone: 'UTC', createdBy: a.pubkey, createdAt: now, updatedAt: now },
    { pubkey: a.pubkey, genesis },
  )
  createdHubs.push(id)
  const l2 = next(genesis, a, bundle('role-hub-admin'))
  const l3 = next(l2, a, bundle('role-volunteer'))
  const l4 = next(l3, a, grant(b.pubkey, 'role-hub-admin'))
  await resubmit(id, [l2, l3, l4])
  return { id, a, b, c, links: [genesis, l2, l3, l4] }
}

async function rolesOf(pubkey: string, hubId: string): Promise<string[]> {
  const [row] = await db.select({ hubRoles: users.hubRoles }).from(users).where(eq(users.pubkey, pubkey))
  return ((row?.hubRoles ?? []) as { hubId: string; roleIds: string[] }[]).find(r => r.hubId === hubId)?.roleIds ?? []
}

describe('a server restored from a backup (#3717)', () => {
  it('is behind the clients that saw newer links; one re-submits, and every client verifies (seals) again', async () => {
    const { id, a, b, c, links } = await hubWithAdmins()
    const snap = await backup(id, [a.pubkey, b.pubkey, c.pubkey])
    const early: Client = { name: 'early', anchor: null, held: [] }
    expect((await load(id, early)).kind).toBe('verified')
    // After the backup: c joins as a volunteer, then a second policy is committed.
    const l5 = next(links[3], a, grant(c.pubkey, 'role-volunteer'))
    await chain.append(id, l5)
    const middle: Client = { name: 'middle', anchor: null, held: [] }
    expect((await load(id, middle)).kind).toBe('verified')
    const l6 = next(l5, b, grant(c.pubkey, 'role-hub-admin'))
    await chain.append(id, l6)
    const latest: Client = { name: 'latest', anchor: null, held: [] }
    expect(await load(id, latest)).toEqual({ kind: 'verified', head: { seq: 6, hash: l6.entryHash } })
    expect(await rolesOf(c.pubkey, id)).toEqual(['role-hub-admin', 'role-volunteer'].sort())

    await restore(id, snap)
    expect((await chain.head(db, id))?.seq).toBe(4)
    expect(await rolesOf(c.pubkey, id)).toEqual([])

    // The client that last saw seq 4 follows the restored chain as it is.
    expect(await load(id, early)).toEqual({ kind: 'verified', head: { seq: 4, hash: links[3].entryHash } })
    // The others are BEHIND, not forked: each holds what the server lost.
    expect(await load(id, middle)).toEqual({ kind: 'behind', resubmit: [l5] })
    expect(await load(id, latest)).toEqual({ kind: 'behind', resubmit: [l5, l6] })

    // `middle` re-submits l5 — signed by a, accepted from anyone because it
    // extends the head and verifies — and verifies again.
    await resubmit(id, [l5])
    expect(await load(id, middle)).toEqual({ kind: 'verified', head: { seq: 5, hash: l5.entryHash } })
    // `latest` is now behind by l6 only, and re-submits it.
    expect(await load(id, latest)).toEqual({ kind: 'behind', resubmit: [l6] })
    await resubmit(id, [l6])

    // Every client verifies the same head: every client seals again.
    for (const client of [early, middle, latest]) {
      expect(await load(id, client)).toEqual({ kind: 'verified', head: { seq: 6, hash: l6.entryHash } })
    }
    // The server's role cache followed the re-submitted links.
    expect(await rolesOf(c.pubkey, id)).toEqual(['role-hub-admin', 'role-volunteer'].sort())
  })

  it('a DIFFERENT link at an anchored seq is still a fork, and no re-submission replaces a link the server holds', async () => {
    const { id, a, b, c, links } = await hubWithAdmins()
    const snap = await backup(id, [a.pubkey, b.pubkey, c.pubkey])
    const l5 = next(links[3], a, grant(c.pubkey, 'role-volunteer'))
    await chain.append(id, l5)
    const l6 = next(l5, a, grant(c.pubkey, 'role-hub-admin'))
    await chain.append(id, l6)
    const atFive: Client = { name: 'at-five', anchor: { seq: 5, hash: l5.entryHash }, held: [...links, l5] }
    const atSix: Client = { name: 'at-six', anchor: null, held: [] }
    expect((await load(id, atSix)).kind).toBe('verified')

    await restore(id, snap)
    // After the restore, a DIFFERENT link is written at seq 5 — a rewrite of
    // what the clients anchored, not a restore.
    const other5 = next(links[3], b, grant(c.pubkey, 'role-hub-admin'))
    expect(other5.entryHash).not.toBe(l5.entryHash)
    await chain.append(id, other5)

    // A different link at the anchored seq: a fork.
    expect((await load(id, atFive)).kind).toBe('fork')
    // A shorter chain that differs below the anchor: a fork too, not behind.
    const verdict = await load(id, atSix)
    expect(verdict.kind).toBe('fork')
    expect(verdict.kind === 'fork' && verdict.detail).toContain('different link at seq 5')

    // Re-submitting the held link at seq 5 cannot replace the server's.
    await expect(chain.append(id, l5)).rejects.toBeInstanceOf(HubChainConflictError)
    const [stored] = await db.select({ entryHash: hubChainLinks.entryHash }).from(hubChainLinks)
      .where(and(eq(hubChainLinks.hubId, id), eq(hubChainLinks.seq, 5)))
    expect(stored.entryHash).toBe(other5.entryHash)
    // The anchors did not move.
    expect(atFive.anchor).toEqual({ seq: 5, hash: l5.entryHash })
    expect(atSix.anchor).toEqual({ seq: 6, hash: l6.entryHash })
  })

  it('a client with no links newer than the restored head simply follows the restored chain', async () => {
    const { id, a, b, c, links } = await hubWithAdmins()
    const snap = await backup(id, [a.pubkey, b.pubkey, c.pubkey])
    const behindTheBackup: Client = { name: 'old', anchor: { seq: 2, hash: links[1].entryHash }, held: links.slice(0, 2) }
    await chain.append(id, next(links[3], a, grant(c.pubkey, 'role-volunteer')))
    await restore(id, snap)
    expect(await load(id, behindTheBackup)).toEqual({ kind: 'verified', head: { seq: 4, hash: links[3].entryHash } })
    expect(behindTheBackup.held).toEqual(links)
  })

  it('a re-submitted link that does not verify is refused by its code, and nothing is stored', async () => {
    const { id, a, b, c, links } = await hubWithAdmins()
    const snap = await backup(id, [a.pubkey, b.pubkey, c.pubkey])
    const l5 = next(links[3], a, grant(c.pubkey, 'role-volunteer'))
    await chain.append(id, l5)
    await restore(id, snap)
    // The same seq and prevHash, but the body altered after signing.
    const tampered = { ...l5, body: { ...l5.body, bundle: 'role-hub-admin' } }
    await expect(chain.append(id, tampered)).rejects.toBeInstanceOf(HubChainRejectedError)
    expect((await chain.head(db, id))?.seq).toBe(4)
  })
})
