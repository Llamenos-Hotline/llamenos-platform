/**
 * Sigchain API routes — Phase 6 key management.
 *
 * GET  /api/users/:targetPubkey/sigchain — Fetch full sigchain (self, super-admin, or a
 *      user the caller's hubs' authority chains name — what a member device verifies).
 * POST /api/users/:targetPubkey/sigchain — Append a signed link (self only), or
 *      replay a lost link of a user the caller's hubs' chains name (#3729).
 */
import { Hono, type Context } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { checkPermission } from '../middleware/permission-guard'
import { resolveHubPermissions } from '@shared/permissions'
import { authErrors } from '../openapi/helpers'
import { CryptoKeyError, findSigchainBreak } from '../services/crypto-keys'
import {
  appendSigchainLinkBodySchema,
  sigchainLinkRecordSchema,
  sigchainResponseSchema,
} from '@protocol/schemas/sigchain'

/**
 * Whether a hub the caller is a member (or pending member) of names `target`
 * as a user its verifier needs the chain of ({@link HubChainService.namesUserForVerifier}).
 */
async function callersHubsName(c: Context<AppEnv>, target: string): Promise<boolean> {
  const user = c.get('user')
  const allRoles = c.get('allRoles')
  const hubRoles = user?.hubRoles ?? []
  // A member is who `hubContext` admits: someone holding a permission in the hub.
  const memberHubIds = hubRoles
    .map(hr => hr.hubId)
    .filter(hubId => resolveHubPermissions(user.roles, hubRoles, allRoles, hubId).length > 0)
  return c.get('services').hubChain.namesUserForVerifier(c.get('pubkey'), memberHubIds, target)
}

const sigchainRoutes = new Hono<AppEnv>()

// ---------------------------------------------------------------------------
// GET /api/users/:targetPubkey/sigchain
// ---------------------------------------------------------------------------

sigchainRoutes.get('/',
  describeRoute({
    tags: ['Sigchain'],
    summary: 'Fetch full sigchain for a user',
    description: 'Super-admins may fetch any user\'s sigchain. Anyone else may fetch their own, and the sigchain of each user their hubs\' authority chains name (each signer, each recovery holder): a member device verifies its hub\'s chain against those chains before it seals anything there. A hub the caller is pending in counts. Any other chain is 403.',
    responses: {
      200: {
        description: 'Sigchain links ordered by seqNo ascending',
        content: {
          'application/json': {
            schema: resolver(sigchainResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  // No requirePermission here — the route has inline access control:
  // users may read their own sigchain, a super-admin any sigchain, and a hub
  // member (or pending member) the chains their hub's authority chain names.
  async (c) => {
    const callerPubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const targetPubkey = c.req.param('targetPubkey') ?? ''

    if (!targetPubkey) return c.json({ error: 'Missing targetPubkey' }, 400)

    const services = c.get('services')
    // Every member device verifies its hub's authority chain before sealing
    // there (#3133, wire spec §5.7), and verification needs the user chain of
    // each signer and recovery holder the hub chain names. Refusing those to a
    // non-super-admin left every volunteer unable to verify, so unable to write
    // a note at all. Nothing outside the caller's own hubs is served.
    if (!checkPermission(permissions, '*') && callerPubkey !== targetPubkey) {
      if (!(await callersHubsName(c, targetPubkey))) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }

    const links = await services.cryptoKeys.getSigchain(targetPubkey)
    const integrityBreak = findSigchainBreak(links)
    return c.json({ links, integrityBreak })
  },
)

// ---------------------------------------------------------------------------
// POST /api/users/:targetPubkey/sigchain
// ---------------------------------------------------------------------------

sigchainRoutes.post('/',
  describeRoute({
    tags: ['Sigchain'],
    summary: 'Append a signed sigchain link',
    description: 'Users append new links only to their own sigchain. A member of a hub whose authority chain names another user may replay a link of that user\'s chain that a server restored from a backup lost (`replay: true`, #3729): it is verified exactly like a new link, signature against that user\'s key. The server validates link semantics (genesis only at seq 1, payload.type matches linkType), hash-chain continuity (seqNo, prevHash), the recomputed entry hash and the Ed25519 signature before persisting. A genesis or device_add is verified with the whole chain by packages/crypto (the X-Wing key and its possession signature, a device added once), and every device key a link names is claimed for this user: one another user holds is refused (#2496).',
    responses: {
      201: {
        description: 'Link appended',
        content: {
          'application/json': {
            schema: resolver(sigchainLinkRecordSchema),
          },
        },
      },
      ...authErrors,
      400: { ...authErrors[400], description: 'Validation error: invalid link semantics, payload shape or entry hash' },
      409: { description: 'Hash-chain continuity violation (seqNo or prevHash mismatch), or a device key another user already holds (code `key_reused`, #2496)' },
    },
  }),
  validator('json', appendSigchainLinkBodySchema),
  async (c) => {
    const callerPubkey = c.get('pubkey')
    const targetPubkey = c.req.param('targetPubkey') ?? ''

    if (!targetPubkey) return c.json({ error: 'Missing targetPubkey' }, 400)

    const { replay, ...body } = c.req.valid('json')
    const services = c.get('services')

    // Users append new links only to their own sigchain. A link of another
    // user's chain is accepted only as a replay of one a server restored from
    // a backup lost (#3729), by a member of a hub whose chain names that user:
    // the user's own device may be gone, and without it every hub link that
    // pins the lost link stays refused for good. A replay is checked exactly
    // as a new link is — continuity, entry hash, and the signature, against
    // the TARGET user's key — so the uploader decides nothing.
    if (callerPubkey !== targetPubkey && !(replay === true && await callersHubsName(c, targetPubkey))) {
      return c.json({ error: 'Forbidden: cannot write to another user\'s sigchain' }, 403)
    }

    try {
      const link = await services.cryptoKeys.appendSigchainLink(targetPubkey, body)
      return c.json(link, 201)
    } catch (err) {
      if (err instanceof CryptoKeyError) {
        // `code`: the crate's closed rejection code for a refused genesis /
        // device_add (`chain_device_pop`, …), or `key_reused` for a key another
        // user holds (#2496).
        return c.json({ error: err.message, ...(err.code && { code: err.code }) }, err.status)
      }
      throw err
    }
  },
)

export default sigchainRoutes
