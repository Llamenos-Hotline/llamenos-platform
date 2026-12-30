// Hub routes are not migrated to the entity-router factory — access control
// (super-admin vs member-filtered) and hub construction logic cannot be
// expressed in factory config. All CRUD handlers remain hand-written.
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv, Env } from '../types'
import type { Services } from '../services'
import { requirePermission, requireAnyPermission } from '../middleware/permission-guard'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions, permissionGranted, resolveHubPermissions } from '@shared/permissions'
import { hubFounderRoleIds, hubGrantableRoleIds } from '../lib/hub-admin'
import { hubBundlesQuerySchema, hubChainQuerySchema, hubChainResponseSchema, hubErasedMembersResponseSchema, hubFoundingResponseSchema } from '@protocol/schemas/hub-chain'
import { hubPendingMembersResponseSchema, myPendingHubsResponseSchema } from '@protocol/schemas/invites'
import { createHubBodySchema, updateHubBodySchema, hubListResponseSchema, hubDetailResponseSchema, hubPermissionsResponseSchema, hubReadersQuerySchema, hubReadersResponseSchema } from '@protocol/schemas/hubs'
import { okResponseSchema } from '@protocol/schemas/common'
import { authErrors, notFoundError } from '../openapi/helpers'
import type { Hub } from '@shared/types'
import { hubWriteResponseSchema, type HubKeptChannels } from '@protocol/schemas/provider-setup'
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
            schema: resolver(hubWriteResponseSchema),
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
    let kept: HubKeptChannels | undefined
    try {
      // Numbers named at creation are the deployment's own only when instance authority names them.
      const numberScope = permissionGranted(c.get('permissions'), 'system:manage-hubs') ? 'platform' : 'hub'
      kept = (await services.hubs.createHub(hub, { pubkey, genesis: body.genesis, numberScope })).assignments?.kept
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
            encryptedSecretKey: encryptStorageCredential(creds.secretAccessKey, hub.id, c.env.SERVER_KEK),
            policyName: creds.policyName,
            userName: creds.userName,
          })
        }
      } catch (storageErr) {
        console.warn(`[hubs] Storage provisioning failed for hub ${hub.id}:`, storageErr)
      }
    }

    // The first hub keeping its channels is an instance-authority act nobody asked
    // for by name, so it is always logged (#3954), in the instance's log as every
    // channel assignment is, never the hub's own. Who holds which channel is the
    // instance administrator's to know: a creator with only system:create-hub is
    // not told.
    if (kept) {
      await audit(services.audit, 'channelsKeptForFirstHub', pubkey, { channels: kept.channels, hubId: kept.hubId, newHubId: hub.id }, undefined, null)
    }
    const told = kept && permissionGranted(c.get('permissions'), 'system:manage-hubs')
    return c.json({ hub, ...(told ? { assignments: { kept } } : {}) }, 201)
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
            schema: resolver(hubWriteResponseSchema),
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
      // Reactivating a hub while one other was active: that one kept the channels
      // nobody assigned, as when a second hub is created. Archiving the only active
      // hub: it kept them, so they do not pass to the next hub (#3954). Logged in the
      // instance's log, as every channel assignment is.
      const kept = result.assignments?.kept
      if (kept) {
        const [event, details] = body.status === 'active'
          ? ['channelsKeptForFirstHub', { reactivatedHubId: hubId }] as const
          : ['channelsKeptByArchivedHub', { archivedHubId: hubId }] as const
        await audit(services.audit, event, c.get('pubkey'), { channels: kept.channels, hubId: kept.hubId, ...details }, undefined, null)
      }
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

// The members an admin device signs out because their account left: erasure
// and deactivation cannot sign a chain link, and the chain lists them until a
// device does (#2961 Model 3). The path predates deactivation joining the queue.
routes.get('/:hubId/erased-members',
  describeRoute({
    tags: ['Hubs'],
    summary: 'Members the hub chain still lists whose account has been erased or deactivated',
    responses: {
      200: {
        description: 'Their pubkeys',
        content: { 'application/json': { schema: resolver(hubErasedMembersResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  hubContext,
  requirePermission('hubs:manage-members'),
  async (c) => {
    const hubId = c.req.param('hubId')
    return c.json({ members: await c.get('services').hubChain.departedAccountMembers(hubId) })
  },
)

// The pending members an admin device signs in (#3133).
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
    const catalogVersion = asked ?? await c.get('services').hubChain.catalogVersion(hubId)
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
    description:
      'The channels and instance-assigned numbers the hub held pass to no other hub: they are released, listed as ' +
      'unassigned and refused until an instance administrator assigns them.',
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

      const { released } = await services.hubs.deleteHub(
        hubId,
        services.hubBlobs,
        services.providerRecordings.eraser((id) =>
          getHubTelephonyFromService(c.env as unknown as Env, services.providerConfig, id)),
        { beforeDrop: destroyHubStorage },
      )

      for (const member of members) {
        await revokeSipIdentityIfRoleless(services, c.env.SERVER_KEK, member, c.get('allRoles'))
      }
      // In the instance's log, as every channel assignment is: the hub's own went
      // with it. After the revocations, which a failed audit write must not skip.
      if (released) {
        await audit(services.audit, 'channelsReleasedByDeletedHub', c.get('pubkey'), { deletedHubId: hubId, ...released }, undefined, null)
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

// --- Reader sets (PROTOCOL §2.4.2; operator decisions D1, D2, A7) ---

// The keys a client must seal a purpose's content to, for THIS hub: the device
// X25519 keys of every member holding the purpose's permissions in the hub's own
// role assignments. Any member may ask — every member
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

export default routes
