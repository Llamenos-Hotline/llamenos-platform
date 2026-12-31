import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { scoreVolunteers } from '../lib/assignment-scorer'
import { getMessagingAdapterFromService } from '../lib/service-factories'
import { requirePermission, requireAnyPermission, checkPermission } from '../middleware/permission-guard'
import {
  createRecordBodySchema,
  updateRecordBodySchema,
  listRecordsQuerySchema,
  linkContactBodySchema,
  assignBodySchema,
  unassignBodySchema,
  recordSchema,
  recordAssigneesResponseSchema,
  recordListResponseSchema,
  recordContactSchema,
  recordContactListResponseSchema,
  envelopeRecipientsResponseSchema,
  suggestAssigneesResponseSchema,
  recordsByContactResponseSchema,
  convertFromReportBodySchema,
  convertFromReportResponseSchema,
} from '@protocol/schemas/records'

import { createInteractionBodySchema, listInteractionsQuerySchema, caseInteractionSchema, interactionListResponseSchema, sourceInteractionLookupResponseSchema } from '@protocol/schemas/interactions'
import { linkReportToCaseBodySchema, reportCaseLinkSchema, reportCaseLinkListResponseSchema } from '@protocol/schemas/report-links'
import { notifyContactsBodySchema } from '@protocol/schemas/notifications'
import { normalizeSignalUsername } from '@protocol/schemas/signal-username'
import type { NotifyContactsResponse, NotificationResultItem } from '@protocol/schemas/notifications'
import { notifyContactsResponseSchema } from '@protocol/schemas/notifications'
import { okResponseSchema } from '@protocol/schemas/common'
import { authErrors, notFoundError } from '../openapi/helpers'
import { audit } from '../services/audit'
import { toRecordContact } from '../services/cases'
import { mergeRecordsBodySchema, mergeRecordsResponseSchema } from '@protocol/schemas/entity-merge'
import { KIND_RECORD_CREATED, KIND_RECORD_UPDATED, KIND_RECORD_ASSIGNED } from '@shared/event-kinds'
import { publishEvent } from '../lib/ws-events'
import { resolveHubPermissions, resolveHubRoleIds } from '@shared/permissions'
import { determineEnvelopeRecipients } from '../lib/envelope-recipients'
import { assertSealedTiersReadable, type SealedTier } from '../lib/admin-envelopes'
import type { HubMemberInfo } from '../lib/envelope-recipients'
import { hpkeRecipientPubkey, type HpkeRecipientPubkey } from '../lib/hpke-recipient'
import type { Services } from '../services'
import { hubOnly, hubsWithPermission, pathHubId } from '../lib/hub-scope'

const records = new Hono<AppEnv>()

// A record belongs to a hub, so this router is served only under /hubs/:hubId
// (#2461). Registered first: a stray unscoped mount answers 404 before any
// handler could create a record in no hub or read another hub's by id.
records.use('*', hubOnly)

// --- Helper: determine the caller's access level from permissions ---
function getAccessLevel(permissions: string[]): 'all' | 'assigned' | 'own' | null {
  if (checkPermission(permissions, 'cases:read-all')) return 'all'
  if (checkPermission(permissions, 'cases:read-assigned')) return 'assigned'
  if (checkPermission(permissions, 'cases:read-own')) return 'own'
  return null
}

/**
 * Resolve the people who hold authority in `hubId`, with the role slugs and
 * permissions they hold THERE, for envelope recipient determination.
 *
 * Recipients are the hub's members (their `hubRoles` assignment) plus
 * super-admins — the only global roles that reach into a hub. Users of other
 * hubs are never returned, however broad their roles elsewhere: the client
 * HPKE-wraps record keys for exactly this list, so a cross-hub entry here would
 * hand another hub's member a key to this hub's records (#1037).
 *
 * There is no hubless form (#2461): resolving recipients from GLOBAL roles
 * would seal a record to whoever holds a global role and to no hub admin.
 */
async function resolveHubMembers(services: Services, hubId: string): Promise<HubMemberInfo[]> {
  const { roles: roleDefs } = await services.roles.getRoles()
  const { users: allUsers } = await services.identity.listUserFacts()

  const members = allUsers
    .filter(v => v.active)
    .map(v => {
      const roleIds = resolveHubRoleIds(v.roles, v.hubRoles ?? [], roleDefs, hubId)
      return {
        pubkey: v.pubkey,
        roles: roleIds
          .map(roleId => roleDefs.find(r => r.id === roleId)?.slug)
          .filter((s): s is string => !!s),
        // Bounded to each role's chain catalogue version (#3648), as the
        // permission guards resolve it.
        permissions: resolveHubPermissions(v.roles, v.hubRoles ?? [], roleDefs, hubId),
      }
    })
    .filter(m => m.permissions.length > 0)

  // `users.pubkey` is an Ed25519 identity, not something HPKE can seal to. The
  // client wraps each record tier for exactly the keys this route names, and
  // DHKEM(X25519) accepts any 32 bytes, so naming identity keys here produced
  // envelopes no secret key can open — stored successfully and unreadable
  // forever (#1021, #1283, #1466). Resolve every member to their registered
  // device encryption keys instead; a member with none is simply not
  // addressable and contributes no recipient.
  const byUser = await services.identity.resolveDeviceEncryptionPubkeys(
    members.map(m => m.pubkey),
  )

  return members.map(m => ({
    ...m,
    recipients: (byUser.get(m.pubkey) ?? [])
      .map(key => hpkeRecipientPubkey(key))
      .filter((key): key is HpkeRecipientPubkey => !!key),
  }))
}

/**
 * The sealed tiers a case write carries. Each is opened only by its own
 * envelope set, so each must name an admin (#2174); the one place the tier list
 * lives, shared by create and update.
 */
function recordTiers(body: {
  encryptedSummary?: string
  summaryEnvelopes?: SealedTier['envelopes']
  encryptedFields?: string
  fieldEnvelopes?: SealedTier['envelopes']
  encryptedPII?: string
  piiEnvelopes?: SealedTier['envelopes']
}): SealedTier[] {
  return [
    { what: 'A case summary', content: body.encryptedSummary, envelopes: body.summaryEnvelopes },
    { what: 'A case fields tier', content: body.encryptedFields, envelopes: body.fieldEnvelopes },
    { what: 'A case PII tier', content: body.encryptedPII, envelopes: body.piiEnvelopes },
  ]
}

// First path segments of the literal (non-record-id) routes below.
const NON_RECORD_SEGMENTS = new Set([
  'by-number', 'envelope-recipients', 'by-contact', 'interactions', 'convert-from-report', 'merge',
])

/**
 * Every /:id route may only touch a record of the path hub. A record of another
 * hub is indistinguishable from a missing one (404) — otherwise a member of
 * Hub B could read, edit, assign or delete Hub A's records by id through Hub B's
 * URL. There is always a path hub here (`hubOnly`), so the binding always
 * applies; it never degrades to a lookup by id alone (#2461).
 *
 * Past this guard `pathHubId(c)` IS the record's hub, which is why handlers
 * audit and seal with it: the auditable subject of a change to a record is the
 * hub that owns the record, and here that is provably the path hub.
 */
const recordInPathHub = createMiddleware<AppEnv>(async (c, next) => {
  const hubId = pathHubId(c)
  const id = c.req.param('id')
  if (!id || NON_RECORD_SEGMENTS.has(id)) return next()
  const record = await c.get('services').cases.get(id)
  if (record.hubId !== hubId) return c.json({ error: 'Record not found' }, 404)
  return next()
})
records.use('/:id', recordInPathHub)
records.use('/:id/*', recordInPathHub)

// --- List records (paginated, with filters) ---
records.get('/',
  describeRoute({
    tags: ['Records'],
    summary: 'List case records with pagination and filters',
    responses: {
      200: {
        description: 'Paginated list of records',
        content: {
          'application/json': {
            schema: resolver(recordListResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('query', listRecordsQuerySchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const services = c.get('services')
    const hubId = pathHubId(c)
    const query = c.req.valid('query')

    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const crossHub = query.crossHub === 'true'

    // Cross-hub requires cases:read-cross-hub in this hub, and then reaches only
    // the hubs where the caller holds it. The permission is a hub-scoped grant
    // (`role-hub-admin` carries it through `cases:*`), so holding it HERE says
    // nothing about any other hub: being sealed into another hub's envelopes
    // is not a licence to list that hub's records.
    if (crossHub && !checkPermission(permissions, 'cases:read-cross-hub')) {
      return c.json({ error: 'Forbidden', required: 'cases:read-cross-hub' }, 403)
    }

    const listInput: Parameters<typeof services.cases.list>[0] = {
      hubId,
      page: query.page,
      limit: query.limit,
      entityTypeId: query.entityTypeId,
      parentRecordId: query.parentRecordId,
      crossHub: crossHub
        ? { hubIds: hubsWithPermission(c, 'cases:read-cross-hub'), requestingPubkey: pubkey }
        : undefined,
      blindIndexToken: query.blindIndexToken,
      blindIndexField: query.blindIndexField,
    }

    // Scoped read: non-admin users filter by assignment
    if (!crossHub) {
      if (accessLevel !== 'all') {
        listInput.assignedTo = pubkey
      } else if (query.assignedTo) {
        listInput.assignedTo = query.assignedTo
      }
    }

    const result = await services.cases.list(listInput)
    return c.json(result)
  },
)

// --- Lookup by case number ---
// NOTE: Must be defined BEFORE /:id to avoid Hono matching "by-number" as an id param
records.get('/by-number/:number',
  describeRoute({
    tags: ['Records'],
    summary: 'Lookup record by case number',
    responses: {
      200: {
        description: 'Record details',
        content: {
          'application/json': {
            schema: resolver(recordSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const number = c.req.param('number')
    const permissions = c.get('permissions')

    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const services = c.get('services')
    // The hub is part of the key: case numbers are unique per hub, not globally.
    const record = await services.cases.getByNumber(pathHubId(c), number)

    // If user can only see assigned records, verify assignment
    if (accessLevel !== 'all') {
      const pubkey = c.get('pubkey')
      if (!record.assignedTo.includes(pubkey) && record.createdBy !== pubkey) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }

    return c.json(record)
  },
)

// --- Envelope recipients for a record ---
records.get('/envelope-recipients',
  describeRoute({
    tags: ['Records'],
    summary: 'Get envelope recipient pubkeys for a new record (by entity type)',
    responses: {
      200: {
        description: 'Envelope recipients per tier',
        content: {
          'application/json': {
            schema: resolver(envelopeRecipientsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const permissions = c.get('permissions')
    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const entityTypeId = c.req.query('entityTypeId')
    if (!entityTypeId) {
      return c.json({ error: 'entityTypeId query parameter required' }, 400)
    }

    const services = c.get('services')

    // Fetch entity type definition
    const entityType = await services.entitySchema.getEntityTypeById(entityTypeId, pathHubId(c))

    // Resolve hub members with permissions — the members of the hub the new
    // record will belong to (the path hub)
    const hubMembers = await resolveHubMembers(services, pathHubId(c))

    // assignedTo from query (for existing records) or empty for new records
    const assignedToParam = c.req.query('assignedTo')
    const assignedTo = assignedToParam ? assignedToParam.split(',') : []

    const recipients = determineEnvelopeRecipients(entityType, assignedTo, hubMembers)
    return c.json(recipients)
  },
)

// --- List active records linked to a contact (Epic 326 — screen pop) ---
// Must be defined BEFORE /:id to avoid Hono matching "by-contact" as an id param
records.get('/by-contact/:contactId',
  describeRoute({
    tags: ['Records'],
    summary: 'List active (non-closed) records linked to a contact',
    responses: {
      200: {
        description: 'Active records for the contact',
        content: {
          'application/json': {
            schema: resolver(recordsByContactResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const contactId = c.req.param('contactId')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const hubId = pathHubId(c)

    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const services = c.get('services')
    const result = await services.cases.listByContact(contactId, hubId)

    // HIGH-W4: Non-admin users can only see records they created or are assigned to
    if (accessLevel !== 'all') {
      result.records = result.records.filter(
        r => r.createdBy === pubkey || r.assignedTo.includes(pubkey),
      )
      result.total = result.records.length
    }

    return c.json(result)
  },
)

// --- Lookup by source entity ID (must be defined BEFORE /:id to avoid Hono matching "interactions" as an id param) ---
records.get('/interactions/by-source/:sourceId',
  describeRoute({
    tags: ['Interactions'],
    summary: 'Check if a source entity is linked to a case',
    responses: {
      200: {
        description: 'Source link status',
        content: {
          'application/json': {
            schema: resolver(sourceInteractionLookupResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const sourceId = c.req.param('sourceId')
    const permissions = c.get('permissions')

    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const services = c.get('services')
    const result = await services.cases.getBySource(pathHubId(c), sourceId)
    return c.json(result)
  },
)

// --- Convert report to entity (atomic, EP06-A3) ---
records.post('/convert-from-report',
  describeRoute({
    tags: ['Records'],
    summary: 'Atomically convert a triage report to a case entity',
    responses: {
      201: {
        description: 'Entity created from report',
        content: {
          'application/json': {
            schema: resolver(convertFromReportResponseSchema),
          },
        },
      },
      ...authErrors,
      404: { description: 'Report not found' },
    },
  }),
  requirePermission('reports:triage'),
  validator('json', convertFromReportBodySchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const hubId = pathHubId(c)

    // Entity type for numbering and autoAssign. It must be
    // one of THIS hub's: a type that is another hub's, or does not exist, is a
    // 404 — never "proceed with defaults", which would also have applied the
    // wrong hub's configuration when the lookup was not hub-bound (#2605).
    const entityType = await services.entitySchema.getEntityTypeById(body.entityTypeId, hubId)
    const autoAssign = entityType.autoAssign === true
    const requiredSpecializations = entityType.requiredSpecializations ?? []
    let caseNumber: string | undefined
    if (entityType.numberingEnabled && entityType.numberPrefix) {
      const result = await services.entitySchema.generateCaseNumber({
        prefix: entityType.numberPrefix,
        hubId,
      })
      caseNumber = result.number
    }

    const result = await services.cases.convertFromReport({
      ...body,
      hubId,
      createdBy: pubkey,
      caseNumber,
    })

    // Auto-assign if entity type has autoAssign enabled
    let autoAssigned = false
    let assignedTo: string[] = []
    if (autoAssign) {
      const onShiftPubkeys = await services.shifts.getCurrentVolunteers(hubId)
      const { users: allUsers } = await services.identity.listUserFacts()
      const activeCaseCounts = new Map<string, number>()
      for (const vol of allUsers) {
        if (!vol.active || vol.onBreak) continue
        const { count } = await services.cases.countByAssignment(vol.pubkey)
        activeCaseCounts.set(vol.pubkey, count)
      }
      const suggestions = scoreVolunteers({
        allUsers,
        onShiftPubkeys,
        alreadyAssigned: [],
        activeCaseCounts,
        requiredSpecializations,
      })
      if (suggestions.length > 0) {
        assignedTo = [suggestions[0].pubkey]
        await services.cases.update(result.recordId, { assignedTo })
        autoAssigned = true
      }
    }

    publishEvent(c.env, KIND_RECORD_CREATED, {
      type: 'record:created',
      recordId: result.recordId,
      entityTypeId: result.entityTypeId,
      caseNumber: result.caseNumber,
      fromReport: body.reportId,
    }, hubId)

    await audit(services.audit, 'recordCreatedFromReport', pubkey, {
      recordId: result.recordId,
      reportId: body.reportId,
      entityTypeId: body.entityTypeId,
    }, undefined, pathHubId(c))

    return c.json({ ...result, autoAssigned, assignedTo }, 201)
  },
)

// --- Get single record ---
records.get('/:id',
  describeRoute({
    tags: ['Records'],
    summary: 'Get a single record',
    responses: {
      200: {
        description: 'Record details',
        content: {
          'application/json': {
            schema: resolver(recordSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')

    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const services = c.get('services')
    const record = await services.cases.get(id)

    // Non-admin users can only see records assigned to them or created by them
    if (accessLevel !== 'all') {
      if (!record.assignedTo.includes(pubkey) && record.createdBy !== pubkey) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }

    return c.json(record)
  },
)

// --- Envelope recipients for an existing record ---
records.get('/:id/envelope-recipients',
  describeRoute({
    tags: ['Records'],
    summary: 'Get envelope recipient pubkeys for an existing record',
    responses: {
      200: {
        description: 'Envelope recipients per tier',
        content: {
          'application/json': {
            schema: resolver(envelopeRecipientsResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const id = c.req.param('id')
    const permissions = c.get('permissions')
    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const services = c.get('services')

    // Fetch record to get entityTypeId and assignedTo
    const record = await services.cases.get(id)
    if (!record.entityTypeId) {
      return c.json({ error: 'Record has no entity type' }, 400)
    }

    // Fetch entity type definition
    const entityType = await services.entitySchema.getEntityTypeById(record.entityTypeId, record.hubId ?? '')

    // Resolve the members of the hub the record belongs to
    const hubMembers = await resolveHubMembers(services, pathHubId(c))

    const recipients = determineEnvelopeRecipients(entityType, record.assignedTo, hubMembers)
    return c.json(recipients)
  },
)

// --- Create record ---
records.post('/',
  describeRoute({
    tags: ['Records'],
    summary: 'Create a new case record',
    responses: {
      201: {
        description: 'Record created',
        content: {
          'application/json': {
            schema: resolver(recordSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermission('cases:create'),
  validator('json', createRecordBodySchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    // Refused before anything is numbered or stored: a case no admin can open is
    // a lost case, and the case number would be spent on it.
    await assertSealedTiersReadable(services, c.env, pathHubId(c), recordTiers(body), { authorPubkey: pubkey })

    // The entity type must be one of THIS hub's. A type that is another hub's,
    // or does not exist, is a 404 — the old "proceed without numbering" swallow
    // turned a failed check into a confident pass (#2605).
    const entityType = await services.entitySchema.getEntityTypeById(body.entityTypeId, pathHubId(c))
    let caseNumber: string | undefined
    if (entityType.numberingEnabled && entityType.numberPrefix) {
      const result = await services.entitySchema.generateCaseNumber({
        prefix: entityType.numberPrefix,
        hubId: pathHubId(c),
      })
      caseNumber = result.number
    }

    const record = await services.cases.create({
      ...body,
      hubId: pathHubId(c),
      createdBy: pubkey,
      caseNumber,
    })

    // Auto-assignment (EP06-A3): if entityType.autoAssign is enabled, score and assign
    if (entityType.autoAssign) {
      try {
        const threshold = entityType.autoAssignThreshold ?? 30
        const hubId = pathHubId(c)
        const onShiftPubkeys = await services.shifts.getCurrentVolunteers(hubId)
        const { users: allUsers } = await services.identity.listUserFacts()
        const activeCaseCounts = new Map<string, number>()
        for (const vol of allUsers) {
          if (!vol.active || vol.onBreak) continue
          const { count } = await services.cases.countByAssignment(vol.pubkey)
          activeCaseCounts.set(vol.pubkey, count)
        }
        const suggestions = scoreVolunteers({
          allUsers,
          onShiftPubkeys,
          alreadyAssigned: record.assignedTo ?? [],
          activeCaseCounts,
          requiredSpecializations: entityType.requiredSpecializations ?? [],
        })
        const best = suggestions[0]
        if (best && best.score >= threshold) {
          await services.cases.assign(record.id, [best.pubkey])
          publishEvent(c.env, KIND_RECORD_ASSIGNED, {
            type: 'record:assigned',
            recordId: record.id,
            pubkeys: [best.pubkey],
            autoAssigned: true,
          }, record.hubId ?? '')
        }
      } catch {
        // Auto-assignment is best-effort — never fail record creation
        console.warn('[records] Auto-assignment failed for record', record.id)
      }
    }

    // Publish to the record's hub — only that hub's members may learn of it
    publishEvent(c.env, KIND_RECORD_CREATED, {
      type: 'record:created',
      recordId: record.id,
      entityTypeId: record.entityTypeId,
      caseNumber: record.caseNumber,
    }, record.hubId ?? '')

    await audit(services.audit, 'recordCreated', pubkey, {
      recordId: record.id,
      entityTypeId: record.entityTypeId,
      caseNumber: record.caseNumber,
    }, undefined, pathHubId(c))

    return c.json(record, 201)
  },
)

// --- Update record ---
records.patch('/:id',
  describeRoute({
    tags: ['Records'],
    summary: 'Update a case record',
    responses: {
      200: {
        description: 'Record updated',
        content: {
          'application/json': {
            schema: resolver(recordSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('json', updateRecordBodySchema),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const services = c.get('services')

    // Check update permissions — cases:update for any, cases:update-own for own
    const canUpdateAll = checkPermission(permissions, 'cases:update')
    const canUpdateOwn = checkPermission(permissions, 'cases:update-own')

    if (!canUpdateAll && !canUpdateOwn) {
      return c.json({ error: 'Forbidden', required: 'cases:update-own' }, 403)
    }

    // If only own update, verify ownership or assignment
    if (!canUpdateAll) {
      const existing = await services.cases.get(id)
      if (existing.createdBy !== pubkey && !existing.assignedTo.includes(pubkey)) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }

    const body = c.req.valid('json')

    // New content is sealed under a new key, so the envelopes that arrive with it
    // are the only ones that can open it (the stored set wraps the OLD key); a
    // bare envelope swap can drop the admin. Each tier the request touches is
    // checked.
    await assertSealedTiersReadable(services, c.env, pathHubId(c), [
      ...recordTiers(body),
      { what: 'A case status-change comment', content: body.statusChangeContent, envelopes: body.statusChangeEnvelopes },
    ], { recordId: id, authorPubkey: pubkey })

    const updated = await services.cases.update(id, { ...body, authorPubkey: pubkey })

    // Publish update event
    publishEvent(c.env, KIND_RECORD_UPDATED, {
      type: 'record:updated',
      recordId: id,
    }, updated.hubId ?? '')

    await audit(services.audit, 'recordUpdated', pubkey, { recordId: id }, undefined, pathHubId(c))

    return c.json(updated)
  },
)

// --- Delete record ---
records.delete('/:id',
  describeRoute({
    tags: ['Records'],
    summary: 'Delete a case record',
    responses: {
      200: {
        description: 'Record deleted',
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
  requirePermission('cases:delete'),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    await services.cases.delete(id)

    await audit(services.audit, 'recordDeleted', pubkey, { recordId: id }, undefined, pathHubId(c))

    return c.json({ ok: true })
  },
)

// --- Link contact to record ---
records.post('/:id/contacts',
  describeRoute({
    tags: ['Records'],
    summary: 'Link a contact to a record with a role',
    responses: {
      201: {
        description: 'Contact linked',
        content: {
          'application/json': {
            schema: resolver(recordContactSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('cases:link'),
  validator('json', linkContactBodySchema),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const link = await services.cases.linkContact(id, body.contactId, body.role, pubkey)

    await audit(services.audit, 'recordContactLinked', pubkey, {
      recordId: id,
      contactId: body.contactId,
      role: body.role,
    }, undefined, pathHubId(c))

    return c.json(toRecordContact(link), 201)
  },
)

// --- Unlink contact from record ---
records.delete('/:id/contacts/:contactId',
  describeRoute({
    tags: ['Records'],
    summary: 'Unlink a contact from a record',
    responses: {
      200: {
        description: 'Contact unlinked',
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
  requireAnyPermission('cases:link', 'cases:unlink'),
  async (c) => {
    const id = c.req.param('id')
    const contactId = c.req.param('contactId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    await services.cases.unlinkContact(id, contactId)

    await audit(services.audit, 'recordContactUnlinked', pubkey, {
      recordId: id,
      contactId,
    }, undefined, pathHubId(c))

    return c.json({ ok: true })
  },
)

// --- List contacts linked to a record ---
records.get('/:id/contacts',
  describeRoute({
    tags: ['Records'],
    summary: 'List contacts linked to a record',
    responses: {
      200: {
        description: 'Linked contacts',
        content: {
          'application/json': {
            schema: resolver(recordContactListResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const id = c.req.param('id')
    const permissions = c.get('permissions')

    const canRead = checkPermission(permissions, 'cases:read-all')
      || checkPermission(permissions, 'cases:read-assigned')
      || checkPermission(permissions, 'cases:read-own')

    if (!canRead) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const services = c.get('services')
    const contacts = await services.cases.listContacts(id)
    return c.json({ contacts: contacts.map(toRecordContact) })
  },
)

// --- Suggest assignees (Epic 342) ---
records.get('/:id/suggest-assignees',
  describeRoute({
    tags: ['Records'],
    summary: 'Get ranked volunteer suggestions for case assignment',
    responses: {
      200: {
        description: 'Assignment suggestions',
        content: {
          'application/json': {
            schema: resolver(suggestAssigneesResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('cases:assign'),
  async (c) => {
    const id = c.req.param('id')
    const services = c.get('services')
    const hubId = pathHubId(c)

    // 1. Get the record to check entity type and current assignments
    const record = await services.cases.get(id)

    // 2. Get on-shift volunteers
    const onShiftPubkeys = await services.shifts.getCurrentVolunteers(hubId)

    // 3. Get all user profiles
    const { users: allUsers } = await services.identity.listUserFacts()

    // 4. Gather workload counts for on-shift volunteers
    const activeCaseCounts = new Map<string, number>()
    for (const vol of allUsers) {
      if (!vol.active || vol.onBreak) continue
      const { count } = await services.cases.countByAssignment(vol.pubkey)
      activeCaseCounts.set(vol.pubkey, count)
    }

    // 5. Fetch entity type for requiredSpecializations
    let requiredSpecializations: string[] = []
    if (record.entityTypeId) {
      try {
        const entityType = await services.entitySchema.getEntityTypeById(record.entityTypeId, record.hubId ?? '')
        requiredSpecializations = entityType.requiredSpecializations ?? []
      } catch {
        // Entity type not found — proceed with no specialization requirements
      }
    }

    // 6. Score eligible volunteers via extracted pure function
    const suggestions = scoreVolunteers({
      allUsers,
      onShiftPubkeys,
      alreadyAssigned: record.assignedTo,
      activeCaseCounts,
      languageNeed: c.req.query('language'),
      requiredSpecializations,
    })

    return c.json({ suggestions })
  },
)

// --- Assign volunteers ---
records.post('/:id/assign',
  describeRoute({
    tags: ['Records'],
    summary: 'Assign volunteers to a record',
    responses: {
      200: {
        description: 'Volunteers assigned',
        content: {
          'application/json': {
            schema: resolver(recordAssigneesResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('cases:assign'),
  validator('json', assignBodySchema),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const record = await services.cases.get(id)
    const result = await services.cases.assign(id, body.pubkeys)

    // Publish assignment event with enriched context (EP06-A3)
    publishEvent(c.env, KIND_RECORD_ASSIGNED, {
      type: 'record:assigned',
      recordId: id,
      pubkeys: body.pubkeys,
      hubId: pathHubId(c),
      entityTypeId: record.entityTypeId,
    }, record.hubId ?? '')

    await audit(services.audit, 'recordAssigned', pubkey, {
      recordId: id,
      assignedPubkeys: body.pubkeys,
    }, undefined, pathHubId(c))

    return c.json(result)
  },
)

// --- Unassign volunteer ---
records.post('/:id/unassign',
  describeRoute({
    tags: ['Records'],
    summary: 'Unassign a volunteer from a record',
    responses: {
      200: {
        description: 'Volunteer unassigned',
        content: {
          'application/json': {
            schema: resolver(recordAssigneesResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('cases:assign'),
  validator('json', unassignBodySchema),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const unassignRecord = await services.cases.get(id)
    const result = await services.cases.unassign(id, body.pubkey)

    // Publish assignment change event with enriched context (EP06-A3)
    publishEvent(c.env, KIND_RECORD_ASSIGNED, {
      type: 'record:unassigned',
      recordId: id,
      pubkey: body.pubkey,
      hubId: pathHubId(c),
      entityTypeId: unassignRecord.entityTypeId,
    }, unassignRecord.hubId ?? '')

    await audit(services.audit, 'recordUnassigned', pubkey, {
      recordId: id,
      unassignedPubkey: body.pubkey,
    }, undefined, pathHubId(c))

    return c.json(result)
  },
)

// ============================================================
// Interaction Routes (Epic 323)
// ============================================================

// --- List interactions for a case ---
records.get('/:id/interactions',
  describeRoute({
    tags: ['Interactions'],
    summary: 'List interactions for a case (chronological timeline)',
    responses: {
      200: {
        description: 'Paginated list of interactions',
        content: {
          'application/json': {
            schema: resolver(interactionListResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('query', listInteractionsQuerySchema),
  async (c) => {
    const id = c.req.param('id')
    const permissions = c.get('permissions')

    const accessLevel = getAccessLevel(permissions)
    if (!accessLevel) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const services = c.get('services')
    const query = c.req.valid('query')

    const result = await services.cases.listInteractions({
      caseId: id,
      page: query.page,
      limit: query.limit,
      interactionTypeHash: query.interactionTypeHash,
      after: query.after,
      before: query.before,
    })

    return c.json(result)
  },
)

// --- Create interaction on a case ---
records.post('/:id/interactions',
  describeRoute({
    tags: ['Interactions'],
    summary: 'Create an interaction on a case',
    responses: {
      201: {
        description: 'Interaction created',
        content: {
          'application/json': {
            schema: resolver(caseInteractionSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('json', createInteractionBodySchema),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const permissions = c.get('permissions')
    const services = c.get('services')

    // Check update permissions
    const canUpdateAll = checkPermission(permissions, 'cases:update')
    const canUpdateOwn = checkPermission(permissions, 'cases:update-own')

    if (!canUpdateAll && !canUpdateOwn) {
      return c.json({ error: 'Forbidden', required: 'cases:update-own' }, 403)
    }

    // If only own update, verify ownership or assignment
    if (!canUpdateAll) {
      const existing = await services.cases.get(id)
      if (existing.createdBy !== pubkey && !existing.assignedTo.includes(pubkey)) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }

    const body = c.req.valid('json')

    await assertSealedTiersReadable(services, c.env, pathHubId(c), [
      { what: 'A case comment', content: body.encryptedContent, envelopes: body.contentEnvelopes },
    ], { recordId: id, authorPubkey: pubkey })

    const interaction = await services.cases.createInteraction(id, pubkey, body)

    await audit(services.audit, 'interactionCreated', pubkey, {
      caseId: id,
      interactionType: body.interactionType,
    }, undefined, pathHubId(c))

    return c.json(interaction, 201)
  },
)

// --- Delete interaction ---
records.delete('/:id/interactions/:interactionId',
  describeRoute({
    tags: ['Interactions'],
    summary: 'Delete an interaction from a case',
    responses: {
      200: {
        description: 'Interaction deleted',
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
  requirePermission('cases:update'),
  async (c) => {
    const id = c.req.param('id')
    const interactionId = c.req.param('interactionId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    await services.cases.deleteInteraction(id, interactionId)

    await audit(services.audit, 'interactionDeleted', pubkey, {
      caseId: id,
      interactionId,
    }, undefined, pathHubId(c))

    return c.json({ ok: true })
  },
)

// ============================================================
// Report-Case Link Routes (Epic 324)
// ============================================================

// --- Link report to record ---
records.post('/:id/reports',
  describeRoute({
    tags: ['Records'],
    summary: 'Link a report to a case record',
    responses: {
      201: {
        description: 'Report linked',
        content: {
          'application/json': {
            schema: resolver(reportCaseLinkSchema),
          },
        },
      },
      409: { description: 'Already linked' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('cases:link'),
  validator('json', linkReportToCaseBodySchema),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    const result = await services.cases.linkReportCase(id, body.reportId, pubkey)

    await audit(services.audit, 'reportLinkedToCase', pubkey, {
      caseId: id,
      reportId: body.reportId,
    }, undefined, pathHubId(c))

    return c.json(result, 201)
  },
)

// --- Unlink report from record ---
records.delete('/:id/reports/:reportId',
  describeRoute({
    tags: ['Records'],
    summary: 'Unlink a report from a case record',
    responses: {
      200: {
        description: 'Report unlinked',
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
  requireAnyPermission('cases:link', 'cases:unlink'),
  async (c) => {
    const id = c.req.param('id')
    const reportId = c.req.param('reportId')
    const pubkey = c.get('pubkey')
    const services = c.get('services')

    await services.cases.unlinkReportCase(id, reportId)

    await audit(services.audit, 'reportUnlinkedFromCase', pubkey, {
      caseId: id,
      reportId,
    }, undefined, pathHubId(c))

    return c.json({ ok: true })
  },
)

// --- List reports linked to a record ---
records.get('/:id/reports',
  describeRoute({
    tags: ['Records'],
    summary: 'List reports linked to a case record',
    responses: {
      200: {
        description: 'Linked reports',
        content: {
          'application/json': {
            schema: resolver(reportCaseLinkListResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const permissions = c.get('permissions')

    const canRead = checkPermission(permissions, 'cases:read-all')
      || checkPermission(permissions, 'cases:read-assigned')
      || checkPermission(permissions, 'cases:read-own')

    if (!canRead) {
      return c.json({ error: 'Forbidden', required: 'cases:read-own' }, 403)
    }

    const id = c.req.param('id')
    const services = c.get('services')
    const result = await services.cases.listCaseReports(id)
    return c.json(result)
  },
)

// ============================================================
// Notification Routes (Epic 327)
// ============================================================

/**
 * POST /records/:id/notify-contacts
 *
 * Dispatch notifications to support contacts for a record.
 * The client resolves recipients and renders messages (E2EE constraint --
 * the server cannot decrypt contact profiles). The server dispatches
 * pre-rendered messages via the appropriate MessagingAdapter.
 *
 * Requires cases:update permission.
 *
 * Uses getMessagingAdapterFromService which resolves adapters via
 * the settings services (no Durable Objects dependency).
 */
records.post('/:id/notify-contacts',
  describeRoute({
    tags: ['Records', 'Notifications'],
    summary: 'Send notifications to support contacts for a record',
    responses: {
      200: {
        description: 'Notification dispatch results',
        content: {
          'application/json': {
            schema: resolver(notifyContactsResponseSchema),
          },
        },
      },
      ...authErrors,
      404: { description: 'Record not found' },
    },
  }),
  requirePermission('cases:update'),
  validator('json', notifyContactsBodySchema),
  async (c) => {
    const id = c.req.param('id')
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const body = c.req.valid('json')

    // Verify record exists (throws ServiceError 404 if not)
    await services.cases.get(id)

    const results: NotificationResultItem[] = []

    for (const recipient of body.recipients) {
      try {
        const adapter = await getMessagingAdapterFromService(recipient.channel, services, services.messagingSuppression)
        const sendResult = await adapter.sendMessage({
          // The body schema lets only a username through on Signal; the bridge takes it without an `@`.
          recipientIdentifier: (recipient.channel === 'signal' ? normalizeSignalUsername(recipient.identifier) : null) ?? recipient.identifier,
          body: recipient.message,
          conversationId: `notify-${id}-${Date.now()}`,
        })
        results.push({
          identifier: recipient.identifier,
          channel: recipient.channel,
          success: sendResult.success,
          error: sendResult.error,
        })
      } catch (err) {
        results.push({
          identifier: recipient.identifier,
          channel: recipient.channel,
          success: false,
          error: err instanceof Error ? err.message : 'Unknown error',
        })
      }
    }

    const notified = results.filter(r => r.success).length
    const skipped = results.filter(r => !r.success).length

    const response: NotifyContactsResponse = {
      recordId: id,
      notified,
      skipped,
      results,
    }

    await audit(services.audit, 'contactsNotified', pubkey, {
      recordId: id,
      notified,
      skipped,
    }, undefined, pathHubId(c))

    return c.json(response)
  },
)

// POST /merge — server-side entity record merge
records.post('/merge',
  describeRoute({
    tags: ['Records'],
    summary: 'Merge two entity records (server-side relinking)',
    responses: {
      200: {
        description: 'Records merged',
        content: { 'application/json': { schema: resolver(mergeRecordsResponseSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermission('cases:update'),
  validator('json', mergeRecordsBodySchema),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const { primaryId, secondaryId } = c.req.valid('json')
    const pubkey = c.get('pubkey') ?? ''

    const result = await services.cases.mergeRecords(hubId, primaryId, secondaryId)

    await audit(services.audit, 'recordMerged', pubkey, { primaryId, secondaryId }, undefined, pathHubId(c))
    return c.json(result)
  },
)

export default records
