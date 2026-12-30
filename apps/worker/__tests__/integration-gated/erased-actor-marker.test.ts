/**
 * #3672: a missing `users` row is not proof an account was erased, and not proof it
 * never existed. Where a check must tell the two apart it reads the keyed marker an
 * account-deleting erasure leaves in `erased_actors`.
 *
 * Proven against real PostgreSQL: the marker lookup itself, and the hub-chain
 * departure queue (`departedAccountMembers`), which must queue a member whose erasure
 * deleted their row and must leave alone a member who simply has not registered yet.
 */
// pg-array-patch must be imported before any schema is loaded.
import '../../db/pg-array-patch'
import '../mocks/llamenos-crypto-ffi'

import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '../../db/schema'
import { erasedActorMarker } from '../../lib/crypto'
import { assertKeyNotErased, erasedActorsAmong, forgetErasedActors, markErasedActor } from '../../services/erased-actors'
import { ErasedIdentityError } from '../../services/service-error'
import { HubChainService } from '../../services/hub-chain'
import { freshHubDb } from './hub-shred-helpers'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const fresh = freshHubDb('erased_actor_marker')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

const SECRET = '1a'.repeat(32)
const ERASED_AND_DELETED = 'e1'.repeat(32)
const NEVER_REGISTERED = 'e2'.repeat(32)
const ERASED_ROW = 'e3'.repeat(32)
const DEACTIVATED = 'e4'.repeat(32)
const ACTIVE = 'e5'.repeat(32)

describe('erasedActorsAmong', () => {
  it('names only the pubkeys with a marker, and needs the secret to look any up', async () => {
    await fresh.db.insert(schema.erasedActors).values({ actorHash: erasedActorMarker(ERASED_AND_DELETED, SECRET) })

    expect(await erasedActorsAmong(fresh.db, [ERASED_AND_DELETED, NEVER_REGISTERED], SECRET))
      .toEqual(new Set([ERASED_AND_DELETED]))
    expect(await erasedActorsAmong(fresh.db, [ERASED_AND_DELETED], undefined)).toEqual(new Set())
    expect(await erasedActorsAmong(fresh.db, [], SECRET)).toEqual(new Set())
    // The marker is keyed: another secret finds nothing.
    expect(await erasedActorsAmong(fresh.db, [ERASED_AND_DELETED], '2b'.repeat(32))).toEqual(new Set())
  })
})

/** #4186: the write, both lookups and the fixture cleanup agree on the marker's own label. */
describe('the marker under its own label', () => {
  it('is what an erasure writes, what refuses a creation, and what the cleanup forgets', async () => {
    const pubkey = 'a1'.repeat(32)
    const actorHash = createHmac('sha256', Buffer.from(SECRET, 'hex'))
      .update(`llamenos:erased-actor:v1:${pubkey}`)
      .digest('hex')
    const stored = async () => (await fresh.db.select().from(schema.erasedActors)).map(r => r.actorHash)
    const refuseIfErased = () => fresh.db.transaction(tx => assertKeyNotErased(tx, pubkey, SECRET))

    await markErasedActor(fresh.db, pubkey, SECRET)
    expect(await stored()).toContain(actorHash)
    expect(await erasedActorsAmong(fresh.db, [pubkey], SECRET)).toEqual(new Set([pubkey]))
    await expect(refuseIfErased()).rejects.toBeInstanceOf(ErasedIdentityError)

    await forgetErasedActors(fresh.db, [pubkey], SECRET)
    expect(await stored()).not.toContain(actorHash)
    await expect(refuseIfErased()).resolves.toBeUndefined()
  })
})

describe('the hub-chain departure queue', () => {
  it('queues a member whose erasure deleted their row, not one who has not registered yet', async () => {
    await fresh.db.insert(schema.users).values([
      { pubkey: ERASED_ROW, status: 'erased', active: false },
      { pubkey: DEACTIVATED, active: false },
      { pubkey: ACTIVE },
    ])
    const chain = new HubChainService(fresh.db, {} as never, SECRET)
    const members = [ERASED_AND_DELETED, NEVER_REGISTERED, ERASED_ROW, DEACTIVATED, ACTIVE]
    vi.spyOn(chain, 'state').mockResolvedValue({ members: members.map(user => ({ user })) } as never)

    expect(await chain.departedAccountMembers('hub-marker')).toEqual([ERASED_AND_DELETED, ERASED_ROW, DEACTIVATED].sort())
  })
})
