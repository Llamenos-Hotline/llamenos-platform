import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ADMINS_GROUP, RESPONDER_GROUPS, type GroupRef } from '@protocol/schemas/sealed'
import type { Hub } from '@shared/types'
import { devices, users } from '../../db/schema'
import type { Database } from '../../db'
import type { DevFixtureService } from '../../services/dev-fixtures'

const randomHex32 = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('')

/**
 * Insert a user to found a test hub with.
 *
 * `HubService.createHub` creates a hub together with its first admin and
 * refuses to create one otherwise (#2126), so fixtures that only need "a hub"
 * need a founder to hand it.
 *
 * The founder has a registered device key, as every real founder does: the
 * setup wizard refuses to found a hub for an admin without one, and the desktop
 * registers its device on unlock. The hub it founds has no chain and so no reader
 * group: a test whose hub takes conversations uses {@link foundThreadHub}.
 */
export async function insertHubFounder(db: Database): Promise<{ pubkey: string; roleIds: string[] }> {
  const pubkey = randomHex32()
  await db.insert(users).values({ pubkey })
  await db.insert(devices).values({ pubkey, platform: 'desktop', x25519Pubkey: randomHex32() })
  return { pubkey, roleIds: ['role-hub-admin'] }
}

/**
 * Found `hub` as a hub that can take conversations (#2961, wire §2.7): a
 * founder with a real Ed25519 identity signs its genesis, and the admin's app
 * creates the groups a thread is sealed to, `admins` and every channel's
 * responders. The fixture plays that app with the crate's own client keyring
 * (`DevFixtureService.ensureReaderGroups`). A hub with no reader group refuses
 * an inbound message, because nobody could open it (#1034). A test about that
 * refusal builds that hub itself. Returns the founder, whose seed signs any
 * later chain change.
 *
 * Every group is one signed chain append, and the cost of the founding is the cost
 * of those appends. `groups` is every group a hub keeps unless the test names
 * the few its messages are sealed to (`threadReadersFor`), which is a fraction of
 * the founding: a test that spends its timeout on a fixture it does not use is
 * the one that fails first when the machine is slow.
 */
export async function foundThreadHub(
  db: Database,
  devFixtures: Pick<DevFixtureService, 'foundHub' | 'ensureReaderGroups'>,
  hub: Hub,
  groups: readonly GroupRef[] = [ADMINS_GROUP, ...RESPONDER_GROUPS],
): Promise<{ seedHex: string; pubkey: string }> {
  const seed = crypto.getRandomValues(new Uint8Array(32))
  const seedHex = Array.from(seed, b => b.toString(16).padStart(2, '0')).join('')
  const pubkey = bytesToHex(ed25519.getPublicKey(seed))
  await db.insert(users).values({ pubkey })
  await devFixtures.foundHub(hub, seedHex)
  await devFixtures.ensureReaderGroups(hub.id, seedHex, [], groups)
  return { seedHex, pubkey }
}
