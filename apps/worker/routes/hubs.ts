// Hub routes are not migrated to the entity-router factory — access control
// (super-admin vs member-filtered) and hub construction logic cannot be
// expressed in factory config. All CRUD handlers remain hand-written.
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv, Env } from '../types'
import type { Services } from '../services'
import { requirePermission, requireAnyPermission } from '../middleware/permission-guard'
import { CATALOG_VERSION, DEFAULT_ROLES, catalogVersionOf, expandPermissions, resolveHubPermissions } from '@shared/permissions'
import { hubFounderRoleIds, hubGrantableRoleIds } from '../lib/hub-admin'
import { hubBundlesQuerySchema, hubChainQuerySchema, hubChainResponseSchema, hubFoundingResponseSchema, type HubChainState } from '@protocol/schemas/hub-chain'
import { hubPendingMembersResponseSchema, myPendingHubsResponseSchema } from '@protocol/schemas/invites'
import { createHubBodySchema, updateHubBodySchema, hubKeyEnvelopesBodySchema, hubListResponseSchema, hubDetailResponseSchema, hubKeyEnvelopeResponseSchema, hubKeyRecipientsResponseSchema, hubKeySetResponseSchema, hubKeyRotateBodySchema, hubKeyRotateResponseSchema, hubKeyRotationResponseSchema, hubPermissionsResponseSchema, hubReadersQuerySchema, hubReadersResponseSchema, hubEscrowKeyResponseSchema, setHubEscrowKeyBodySchema } from '@protocol/schemas/hubs'
import { assertMayManageHubEscrow } from '../lib/readers'
import { assertMayManageHubKey } from '../lib/hub-key'
import { hpkeRecipientPubkey, transitionalInstanceRecipient } from '../lib/hpke-recipient'
import { okResponseSchema } from '@protocol/schemas/common'
import { authErrors, notFoundError } from '../openapi/helpers'
import type { Hub } from '@shared/types'
import { ServiceError, serviceErrorBody } from '../services/service-error'
import { SealedRecordingDeleteError } from '../services/call-recordings'
import { audit } from '../services/audit'
import { encryptStorageCredential } from '../lib/crypto'
import { hubContext } from '../middleware/hub'
import type { StorageManager } from '../lib/storage-manager'
import { getHubTelephonyFromService } from '../lib/service-factories'
import { revokeSipIdentityIfRoleless } from '../telephony/registrar'
import { createLogger } from '../lib/logger'

const logger = createLogger('routes.hubs')

/**
 * The hub survives a refused deletion, so the people who run its telephony
 * provider are told through an incident (a log line is not a person finding
 * out), and the hub's own audit log says which calls' audio is still held.
 * Best-effort: the 502 the caller gets is the primary report.
 */
async function reportUndeletedRecordings(
  services: Services,
  actorPubkey: string,
  err: SealedRecordingDeleteError,
): Promise<void> {
  try {
    for (const failure of err.failures) {
      await audit(services.audit, 'callRecordingCopyDeleteFailed', actorPubkey, { callId: failure.callId, error: failure.error.slice(0, 500) }, undefined, err.hubId)
    }
    await services.incidents.signal(err.hubId, 'provider-media', 'delete_failed', err.failures.length)
  } catch (reportErr) {
    logger.error('Hub deletion refused over undeletable call recordings, and the report of it failed', { hubId: err.hubId, err: reportErr })
  }
}

const routes = new Hono<AppEnv>()

// Hub routes are not migrated to the entity-router factory — access control
// and hub construction logic cannot be expressed in factory config. Hub
// creation uses inline crypto.randomUUID() + slug generation; GET / and
// GET /:hubId have non-standard access control checks (isSuperAdmin OR
// hasHubAccess) that cannot be expressed via the factory's single domain prefix.

// List hubs (filtered by user's membership, super admin sees all)
routes.get('/',
  describeRoute({
    tags: ['Hubs'],
    summary: 'List hubs visible to the current user',
    responses: {
      200: {
        description: 'List of hubs',
        content: {
          'application/json': {
            schema: resolver(hubListResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  // No global permission gate: hub membership is per hub (#1037), so a member
  // whose roles are all hub-scoped must still be able to list their hubs.
  //
  // A hub is listed iff the caller holds AT LEAST ONE permission in it — the
  // same predicate `hubContext` admits a request with (middleware/hub.ts), and
  // `resolveHubPermissions` grants a super-admin every hub. So this endpoint
  // answers exactly "the hubs you can do something in", which is what makes it
  // usable as the client's membership oracle (#1708).
  //
  // It used to require `hubs:read` in the hub, and that is a different
  // question. `role-reporter` holds no `hubs:read` (packages/shared/
  // permissions.ts) yet is admitted to `/hubs/:hubId/reports` by hubContext —
  // so a reporter was a hub member who could not discover which hub they were
  // in. Measured: the desktop client resolved no active hub for a reporter and
  // could render nothing at all. Narrowing a list to less than the access it
  // describes makes the list lie, and nothing here widens what a caller can
  // reach: a hub they hold no permission in is still not listed.
  async (c) => {
    const services = c.get('services')
    const user = c.get('user')
    const allRoles = c.get('allRoles')

    const { hubs } = await services.hubs.getHubs()
    const visible = hubs.filter(h =>
      h.status === 'active' &&
      resolveHubPermissions(user.roles, user.hubRoles ?? [], allRoles, h.id).length > 0,
    )
    return c.json({ hubs: visible })
  },
)

// Create hub (super admin only)
// What a founder signs into a new hub's chain (#2963): the founder role the
// catalog designates by permission, with the concrete permissions its bundle
// policy commits. The founder's own client signs the genesis and the policy;
// the server only names the role, and validates both when they arrive.
routes.get('/founding',
  describeRoute({
    tags: ['Hubs'],
    summary: "The bundles a new hub's founder signs into its genesis",
    responses: {
      200: {
        description: 'Founder bundles with their concrete permissions',
        content: { 'application/json': { schema: resolver(hubFoundingResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  requireAnyPermission('system:manage-hubs', 'system:create-hub', 'settings:manage-setup'),
  async (c) => {
    const catalog = c.get('allRoles')
    const known = new Set(catalog.map(r => r.id))
    const defs = [...catalog, ...DEFAULT_ROLES.filter(r => !known.has(r.id))]
    // A genesis the crate builds pins the newest catalogue (#3648), so the
    // founder's bundles are expanded at it.
    const bundles = hubFounderRoleIds(catalog).map(id => ({
      bundle: id,
      permissions: expandPermissions(defs.find(r => r.id === id)?.permissions ?? [], CATALOG_VERSION),
    }))
    return c.json({ bundles, catalogVersion: CATALOG_VERSION })
  },
)

// A pending member (#3133) is no member yet, so `hubContext` admits them
// nowhere; these two routes are theirs: which hubs they wait in, and each such
// hub's chain to verify against the anchor in their invite link.
routes.get('/pending',
  describeRoute({
    tags: ['Hubs'],
    summary: 'The hubs this user redeemed an invite into and waits to be signed into',
    responses: {
      200: {
        description: 'Pending memberships',
        content: { 'application/json': { schema: resolver(myPendingHubsResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  async (c) => c.json({ pending: await c.get('services').hubChain.pendingHubsOf(c.get('pubkey')) }),
)

routes.get('/pending/:hubId/chain',
  describeRoute({
    tags: ['Hubs'],
    summary: "A pending member's read of the hub's authority chain",
    responses: {
      200: {
        description: 'Links with seq >= from, in seq order',
        content: { 'application/json': { schema: resolver(hubChainResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('query', hubChainQuerySchema),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')
    if (!(await services.hubChain.isPending(hubId, c.get('pubkey')))) {
      return c.json({ error: 'Not a pending member of this hub' }, 404)
    }
    const { from, limit } = c.req.valid('query')
    return c.json({ hubId, ...(await services.hubChain.read(hubId, from, limit)) })
  },
)

routes.post('/',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Create a new hub',
    responses: {
      201: {
        description: 'Hub created',
        content: {
          'application/json': {
            schema: resolver(hubDetailResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requireAnyPermission('system:manage-hubs', 'system:create-hub'),
  validator('json', createHubBodySchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const name = body.name.trim()
    const slug = body.slug?.trim() || name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    if (!slug || slug === '-') {
      return c.json({ error: 'Generated slug is empty. Provide a non-empty name or explicit slug.' }, 400)
    }

    const hub: Hub = {
      // Minted by the client: the founder's genesis names it (#2963).
      id: body.id,
      name,
      slug,
      description: body.description?.trim(),
      status: 'active',
      phoneNumber: body.phoneNumber?.trim(),
      phoneNumbers: body.phoneNumbers?.map((n) => n.trim()),
      timezone: body.timezone,
      createdBy: pubkey,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    // The creator becomes the hub's first admin in the same transaction as the
    // hub itself (#2126): a hub never exists without one, and if the grant
    // cannot be made the hub is not created. The founder's roles are the bundles
    // their signed genesis names, and the genesis is the chain's first link —
    // validated by the crate and stored in the same transaction (#2963).
    try {
      await services.hubs.createHub(hub, { pubkey, genesis: body.genesis })
    } catch (err) {
      if (err instanceof ServiceError) {
        return c.json(serviceErrorBody(err), err.status as 400 | 404 | 409 | 500)
      }
      const message = err instanceof Error ? err.message : 'Failed to create hub'
      return c.json({ error: message }, 500)
    }

    // Provision hub-scoped storage buckets and IAM
    const storageManager = (c.env as unknown as Record<string, unknown>).STORAGE_MANAGER as StorageManager | undefined
    if (storageManager) {
      try {
        const creds = await storageManager.provisionHub(hub.id)
        if (creds) {
          await services.hubStorage.storeHubStorageCredentials({
            hubId: hub.id,
            accessKeyId: creds.accessKeyId,
            encryptedSecretKey: encryptStorageCredential(creds.secretAccessKey, c.env.SERVER_KEK),
            policyName: creds.policyName,
            userName: creds.userName,
          })
        }
      } catch (storageErr) {
        console.warn(`[hubs] Storage provisioning failed for hub ${hub.id}:`, storageErr)
      }
    }

    return c.json({ hub }, 201)
  },
)

// Get hub details
routes.get('/:hubId',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Get hub details',
    responses: {
      200: {
        description: 'Hub details',
        content: {
          'application/json': {
            schema: resolver(hubDetailResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  // hubContext: 404 for an unknown hub, 403 unless the caller holds a role in
  // this hub (or is super-admin); `permissions` becomes the hub-resolved set.
  hubContext,
  requirePermission('hubs:read'),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')
    const { hub } = await services.hubs.getHub(hubId)
    return c.json({ hub })
  },
)

// The caller's own permissions in this hub (#1101). `/auth/me` is the account-wide
// union and `/settings/users/:id/effective-permissions` needs a GLOBAL `users:read`,
// which a member whose roles are all hub-scoped does not hold — so neither can tell
// such a member what they may do HERE. This answers it with exactly the set
// `hubContext` authorises the request with; nothing about anyone else.
routes.get('/:hubId/permissions/me',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Get the current user\'s permissions in one hub',
    responses: {
      200: {
        description: 'Permissions the caller holds in this hub',
        content: {
          'application/json': {
            schema: resolver(hubPermissionsResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  // hubContext: 404 for an unknown hub, 403 unless the caller holds a role in it.
  hubContext,
  async (c) => {
    return c.json({ hubId: c.get('hubId'), permissions: c.get('hubPermissions') })
  },
)

// Update hub
routes.patch('/:hubId',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Update a hub',
    responses: {
      200: {
        description: 'Hub updated',
        content: {
          'application/json': {
            schema: resolver(hubDetailResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('system:manage-hubs'),
  validator('json', updateHubBodySchema),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')
    const body = c.req.valid('json')

    try {
      const result = await services.hubs.updateHub(hubId, body)
      return c.json(result)
    } catch (err) {
      // A ServiceError carries its HTTP answer (e.g. 404 for an unknown hub) —
      // honour it. Anything else is a server fault: log it (#1700 — a bare
      // catch here answered 500 with no log line at all).
      if (err instanceof ServiceError) {
        return c.json(serviceErrorBody(err), err.status as 400 | 404 | 409 | 500)
      }
      logger.error('Failed to update hub', err, { hubId })
      return c.json({ error: 'Failed to update hub' }, 500)
    }
  },
)

// Membership is written ONLY as signed links on the hub's authority chain
// (POST /hubs/:hubId/chain, #3133): a role_grant adds a member, a role_revoke
// removes one, and the server writes `hub_roles` from the crate's state_after.
// There is no unsigned member write.

// The pending members an admin device signs in (#3133, the first admin-client job).
routes.get('/:hubId/pending-members',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Members who redeemed an invite and wait for their role grants',
    responses: {
      200: {
        description: 'Pending members with the bundles their invite chose',
        content: { 'application/json': { schema: resolver(hubPendingMembersResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  hubContext,
  requirePermission('hubs:manage-members'),
  async (c) => {
    const hubId = c.req.param('hubId')
    return c.json({ members: await c.get('services').hubChain.pendingMembers(hubId) })
  },
)

// Turn a pending member away: their invite is void, and no admin device will
// sign them in. They were never a member, so nothing else changes.
routes.delete('/:hubId/pending-members/:pubkey',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Reject a pending member',
    responses: {
      200: {
        description: 'Rejected',
        content: { 'application/json': { schema: resolver(okResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  requirePermission('hubs:manage-members'),
  async (c) => {
    const hubId = c.req.param('hubId')
    const target = c.req.param('pubkey')
    const services = c.get('services')
    if (!(await services.hubChain.rejectPending(hubId, target))) {
      return c.json({ error: 'Not a pending member of this hub' }, 404)
    }
    await audit(services.audit, 'pendingMemberRejected', c.get('pubkey'), { target }, undefined, hubId)
    return c.json({ ok: true })
  },
)

/**
 * The catalogue version `hubId`'s verified chain is at (#3648); a hub with no
 * chain (service-level fixtures only) is at the newest.
 */
async function hubCatalogVersion(services: { hubChain: { state(hubId: string): Promise<HubChainState | null> } }, hubId: string): Promise<number> {
  const state = await services.hubChain.state(hubId)
  return state ? catalogVersionOf(state) : CATALOG_VERSION
}

// The bundles an admin may commit in this hub's chain: every catalog role
// usable here with no instance-level authority, with the concrete permissions
// a `policy {kind: bundle}` link for it must declare for the server's cache to
// resolve it (hubGrantableRoleIds). The client signs the policy; the server
// only names the permission sets — expanded at the catalogue version the
// hub's chain is at (#3648), or at the newer one an admin device asks for to
// re-sign its bundles under after adopting it.
routes.get('/:hubId/bundles',
  describeRoute({
    tags: ['Hubs'],
    summary: 'The bundles a role link in this hub may name, with their permissions',
    responses: {
      200: {
        description: 'Grantable bundles with their concrete permissions',
        content: { 'application/json': { schema: resolver(hubFoundingResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  hubContext,
  validator('query', hubBundlesQuerySchema),
  async (c) => {
    const hubId = c.req.param('hubId')
    const asked = c.req.valid('query').catalogVersion
    if (asked !== undefined && asked > CATALOG_VERSION) {
      return c.json({ error: `Catalogue version ${asked} is newer than this server's ${CATALOG_VERSION}` }, 400)
    }
    const catalogVersion = asked ?? await hubCatalogVersion(c.get('services'), hubId)
    const catalog = c.get('allRoles')
    const known = new Set(catalog.map(r => r.id))
    const defs = [...catalog, ...DEFAULT_ROLES.filter(r => !known.has(r.id))]
    const bundles = hubGrantableRoleIds(defs.map(r => r.id), catalog, hubId).map(id => ({
      bundle: id,
      permissions: expandPermissions(defs.find(r => r.id === id)?.permissions ?? [], catalogVersion),
    }))
    return c.json({ bundles, catalogVersion })
  },
)

// Delete hub (super admin only — permanent, cascades all hub data)
routes.delete('/:hubId',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Permanently delete a hub and all its data',
    responses: {
      200: {
        description: 'Hub deleted',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('system:manage-hubs'),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')

    try {
      // Our sealed call recordings first, before anything is destroyed: a
      // recording the object store will not delete refuses the whole deletion
      // with the hub still intact, instead of half-destroyed. `deleteHub` runs
      // the same erase again as its own guarantee (it also catches a recording
      // callback that landed since), so no other caller can drop the rows that
      // name the blobs without it (#2338).
      await services.hubBlobs.eraseForHub(hubId)

      // Destroy hub-scoped storage buckets and IAM before deleting the hub —
      // but only once the provider has deleted the hub's caller audio
      // (#2364): a refusal must leave the buckets, like everything else, intact.
      const storageManager = (c.env as unknown as Record<string, unknown>).STORAGE_MANAGER as StorageManager | undefined
      const destroyHubStorage = async () => {
        if (!storageManager) return
        const creds = await services.hubStorage.getHubStorageCredentials(hubId)
        await storageManager.destroyHub(hubId, creds?.userName)
      }

      // Deleting a hub strips its role from every member (and deletes those
      // who belonged to no other hub), so it is a member-removal path like
      // any other: read the roster BEFORE the hub is gone, and revoke the SIP
      // identity of everyone the deletion leaves with no hub role.
      // Best-effort throughout — telephony cleanup must never be what stops a
      // hub from being deleted.
      let members: string[] = []
      try {
        members = (await services.identity.listUserFacts(hubId)).users.map(u => u.pubkey)
      } catch (err) {
        logger.error('Hub deletion: member roster unreadable — SIP endpoints may linger', { hubId, err })
      }

      await services.hubs.deleteHub(
        hubId,
        services.hubBlobs,
        services.providerRecordings.eraser((id) =>
          getHubTelephonyFromService(c.env as unknown as Env, services.providerConfig, id)),
        { beforeDrop: destroyHubStorage },
      )

      for (const member of members) {
        await revokeSipIdentityIfRoleless(services, c.env.SERVER_KEK, member, c.get('allRoles'))
      }
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof SealedRecordingDeleteError) {
        await reportUndeletedRecordings(c.get('services'), c.get('pubkey'), err)
      }
      if (err instanceof ServiceError) {
        return c.json(serviceErrorBody(err), err.status as 404 | 500 | 502)
      }
      const message = err instanceof Error ? err.message : 'Failed to delete hub'
      return c.json({ error: message }, 500)
    }
  },
)

// --- Hub Key Management ---

// Get my hub key envelope (any hub member)
routes.get('/:hubId/key',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Get hub key envelope for current user',
    responses: {
      200: {
        description: 'Hub key envelope',
        content: {
          'application/json': {
            schema: resolver(hubKeyEnvelopeResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  // CRIT-H1: hubContext admits only members of this hub (or super-admin)
  hubContext,
  requirePermission('hubs:read'),
  async (c) => {
    const hubId = c.req.param('hubId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    try {
      const { envelopes } = await services.hubKeys.getHubKeyEnvelopes(hubId)

      // Return only the envelope for this user
      const myEnvelope = envelopes.find(e => e.pubkey === pubkey)
      if (!myEnvelope) return c.json({ error: 'No key envelope for this user' }, 404)

      return c.json({ envelope: myEnvelope })
    } catch (err) {
      // hubContext has already 404'd an unknown hub, so reaching the catch at
      // all means a store fault: answer 500 and log it (#1700 — a bare catch
      // here reported a database failure as "Hub not found" and logged nothing).
      if (err instanceof ServiceError) {
        return c.json(serviceErrorBody(err), err.status as 404 | 500)
      }
      logger.error('Failed to read hub key envelopes', err, { hubId })
      return c.json({ error: 'Failed to read hub key' }, 500)
    }
  },
)

// What a key holder needs to distribute the hub key: every member, the device
// key to wrap for, and who already holds a wrap (PROTOCOL.md §2.7). Authority is
// the hub's OWN roles (assertMayManageHubKey): a super-admin with no role here
// must not be able to install a key and so read the hub (D1).
routes.get('/:hubId/key/recipients',
  describeRoute({
    tags: ['Hubs'],
    summary: 'List the members a hub key is distributed to',
    responses: {
      200: {
        description: 'Generation, the current wraps, and every member with their device key',
        content: { 'application/json': { schema: resolver(hubKeyRecipientsResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  async (c) => {
    const hubId = c.req.param('hubId')
    try {
      assertMayManageHubKey(c.get('user'), hubId, c.get('allRoles'))
      return c.json(await c.get('services').identity.getHubKeyRecipients(hubId))
    } catch (err) {
      if (err instanceof ServiceError && [403, 404, 409].includes(err.status)) {
        return c.json(serviceErrorBody(err), err.status as 403 | 404 | 409)
      }
      throw err
    }
  },
)

// Replace the hub key envelopes — compare-and-set on `expectedGeneration`.
routes.put('/:hubId/key',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Set hub key envelopes for all members',
    responses: {
      200: {
        description: 'Hub key envelopes set; the envelope set\'s new generation',
        content: {
          'application/json': {
            schema: resolver(hubKeySetResponseSchema),
          },
        },
      },
      409: { description: 'The generation moved on since it was read (re-read and retry), or the hub is shredded' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  validator('json', hubKeyEnvelopesBodySchema),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')
    const body = c.req.valid('json')

    try {
      assertMayManageHubKey(c.get('user'), hubId, c.get('allRoles'))
      return c.json(await services.hubKeys.setHubKeyEnvelopes(hubId, body))
    } catch (err) {
      if (err instanceof ServiceError && [403, 404, 409].includes(err.status)) {
        return c.json(serviceErrorBody(err), err.status as 403 | 404 | 409)
      }
      logger.error('Failed to set hub key envelopes', err, { hubId })
      return c.json({ error: 'Failed to set hub key' }, 500)
    }
  },
)

// The hub key's epoch and the statement that introduced it (any member). A
// device holding the previous epoch's key opens the statement before adopting
// the new key, so a server-chosen key is never adopted (PROTOCOL.md §2.7).
routes.get('/:hubId/key/rotation',
  describeRoute({
    tags: ['Hubs'],
    summary: "Get the hub key's epoch and rotation statement",
    responses: {
      200: {
        description: 'The current key epoch and the statement sealed under the previous key',
        content: { 'application/json': { schema: resolver(hubKeyRotationResponseSchema) } },
      },
      409: { description: 'The hub is shredded' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  requirePermission('hubs:read'),
  async (c) => {
    const hubId = c.req.param('hubId')
    try {
      return c.json(await c.get('services').identity.getHubKeyRotation(hubId))
    } catch (err) {
      if (err instanceof ServiceError && [404, 409].includes(err.status)) {
        return c.json(serviceErrorBody(err), err.status as 404 | 409)
      }
      throw err
    }
  },
)

// Rotate the hub key: a fresh key wrapped for exactly the current members, with
// every hub-sealed value re-sealed under it, in one transaction (PROTOCOL.md
// §2.7 "Key Rotation"). Authority as for distribution: the hub's own roles.
routes.post('/:hubId/key/rotate',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Rotate the hub key',
    responses: {
      200: {
        description: "The hub key is rotated; the envelope set's new generation and the new epoch",
        content: { 'application/json': { schema: resolver(hubKeyRotateResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
      400: { description: 'Validation error, a re-seal that adds or drops a value, or a member wrapped twice' },
      403: { description: 'Not a key manager in this hub, or a wrap for someone who is not a member' },
      409: { description: 'The generation, the membership or a sealed value moved on since it was read (re-read and retry), or the hub is shredded' },
    },
  }),
  hubContext,
  validator('json', hubKeyRotateBodySchema),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')
    const body = c.req.valid('json')
    try {
      assertMayManageHubKey(c.get('user'), hubId, c.get('allRoles'))
      const rotated = await services.identity.rotateHubKey(hubId, body)
      await audit(services.audit, 'hubKeyRotated', c.get('pubkey'), {
        epoch: rotated.epoch,
        recipients: body.envelopes.length,
      }, undefined, hubId)
      return c.json(rotated)
    } catch (err) {
      if (err instanceof ServiceError && [400, 403, 404, 409].includes(err.status)) {
        return c.json(serviceErrorBody(err), err.status as 400 | 403 | 404 | 409)
      }
      logger.error('Failed to rotate hub key', err, { hubId })
      return c.json({ error: 'Failed to rotate hub key' }, 500)
    }
  },
)

// --- Reader sets (PROTOCOL §2.4.2; operator decisions D1, D2, A7) ---

// The keys a client must seal a purpose's content to, for THIS hub: the device
// X25519 keys of every member holding the purpose's permissions in the hub's own
// role assignments, plus the hub's escrow key. Any member may ask — every member
// writes records an admin must be able to read. The purpose is a closed enum;
// the permissions behind it are fixed server-side.
routes.get('/:hubId/readers',
  describeRoute({
    tags: ['Hubs'],
    summary: "List the hub's reader set for a purpose",
    responses: {
      200: {
        description: 'X25519 recipient keys to seal this purpose to',
        content: { 'application/json': { schema: resolver(hubReadersResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  validator('query', hubReadersQuerySchema),
  async (c) => {
    const hubId = c.req.param('hubId')
    const { purpose } = c.req.valid('query')
    const recipients = await c.get('services').identity.readersFor(hubId, purpose)
    return c.json({ hubId, purpose, recipients })
  },
)

routes.get('/:hubId/escrow-key',
  describeRoute({
    tags: ['Hubs'],
    summary: "Get the hub's escrow key",
    responses: {
      200: {
        description: 'The escrow key, absent when the hub has none',
        content: { 'application/json': { schema: resolver(hubEscrowKeyResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  requirePermission('hubs:read'),
  async (c) => {
    const escrowPubkey = await c.get('services').identity.getHubEscrowKey(c.req.param('hubId'))
    return c.json(escrowPubkey ? { escrowPubkey } : {})
  },
)

// Install or rotate the escrow key. Authority comes from the hub's OWN role
// assignments (assertMayManageHubEscrow), not from requirePermission: that
// resolves a global super-admin to `*` in every hub, and whoever sets the escrow
// key holds a reader of every purpose (D1: super-admins read no hub).
routes.put('/:hubId/escrow-key',
  describeRoute({
    tags: ['Hubs'],
    summary: "Set or rotate the hub's escrow key",
    responses: {
      200: {
        description: 'Escrow key set',
        content: { 'application/json': { schema: resolver(okResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  validator('json', setHubEscrowKeyBodySchema),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')
    const actor = c.get('pubkey')
    try {
      assertMayManageHubEscrow(c.get('user'), hubId, c.get('allRoles'), await hubCatalogVersion(services, hubId))
      const escrowPubkey = hpkeRecipientPubkey(c.req.valid('json').escrowPubkey)
      if (!escrowPubkey) return c.json({ error: 'escrowPubkey must be 64 lowercase hex characters' }, 400)
      await services.identity.setHubEscrowKey(hubId, escrowPubkey, transitionalInstanceRecipient(c.env))
      await audit(services.audit, 'hubEscrowKeySet', actor, { escrowPubkey }, undefined, hubId)
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof ServiceError && [403, 404, 409].includes(err.status)) {
        return c.json(serviceErrorBody(err), err.status as 403 | 404 | 409)
      }
      throw err
    }
  },
)

routes.delete('/:hubId/escrow-key',
  describeRoute({
    tags: ['Hubs'],
    summary: "Remove the hub's escrow key",
    responses: {
      200: {
        description: 'Escrow key removed',
        content: { 'application/json': { schema: resolver(okResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  hubContext,
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')
    try {
      assertMayManageHubEscrow(c.get('user'), hubId, c.get('allRoles'), await hubCatalogVersion(services, hubId))
      await services.identity.clearHubEscrowKey(hubId)
      await audit(services.audit, 'hubEscrowKeyCleared', c.get('pubkey'), {}, undefined, hubId)
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof ServiceError && [403, 404, 409].includes(err.status)) {
        return c.json(serviceErrorBody(err), err.status as 403 | 404 | 409)
      }
      throw err
    }
  },
)

export default routes
