/**
 * Schema registry: auto-discovers Zod schemas exported from packages/protocol/schemas/,
 * converts them to JSON Schema via Zod 4's toJSONSchema(), and
 * maps each to a PascalCase type name for quicktype codegen.
 *
 * Auto-discovery rules:
 *   - Export name must end in "Schema"
 *   - Export value must be a ZodType instance
 *   - Export name must not be in EXCLUDED_SCHEMAS
 */

import { toJSONSchema, ZodType } from 'zod'
import * as schemaExports from '../schemas'

/**
 * Schemas excluded from codegen:
 * - Query schemas (URL parameter validation, not wire types)
 * - Primitive validator schemas (string refinements, not standalone types)
 * - Overly generic schemas with no useful mobile representation
 */
const EXCLUDED_SCHEMAS = new Set([
  // The crate's own shapes (#2963): mobile receives these as UniFFI records
  // (SigchainLink, SigchainVerifiedState, ActiveDeviceKey) or passes them as
  // JSON to `mobileHubChain`, so a generated type of the same name would
  // shadow the UniFFI one in the Swift and Kotlin modules.
  'crateSigchainLinkSchema',
  'activeDeviceKeySchema',
  'sigchainVerifiedStateSchema',
  'hubChainInputSchema',
  'hubAnchorSchema',
  'hubChainQuerySchema',
  // Hub-chain LINKS have an open, type-tagged body that quicktype cannot
  // express: a generated type keeps only `body.type` and silently drops every
  // signed field. Mobile handles links as raw JSON from the response straight
  // into the crate (`mobileHubChain`), so no lossy type is generated for them.
  'hubChainBodySchema',
  'hubChainLinkSchema',
  'unsignedHubLinkSchema',
  'hubChainResponseSchema',
  'appendHubChainLinkBodySchema',
  // ...and the crate's link-building request and answer (#3133): mobile passes
  // the request to the crate as JSON and reads only the answer's head.
  'linkIntentSchema',
  'linkIntentRequestSchema',
  'signedIntentSchema',
  // ...and the two bodies that carry the founder's genesis link (#2963):
  // mobile sends them as JSON built around the crate's raw link text.
  'createHubBodySchema',
  'setupCompleteBodySchema',
  // Query schemas — URL parameter validation, not wire types
  'listRecordsQuerySchema',
  'listAuditQuerySchema',
  'listBlastsQuerySchema',
  'listContactsQuerySchema',
  'listConversationsQuerySchema',
  'listEventsQuerySchema',
  'listEvidenceQuerySchema',
  'listFilesQuerySchema',
  'listInteractionsQuerySchema',
  'listNotesQuerySchema',
  'listReportsQuerySchema',
  'listSubscribersQuerySchema',
  'listDeliveriesQuerySchema',
  'listIncidentsQuerySchema',
  'callHistoryQuerySchema',
  'hubReadersQuerySchema',
  'analyticsDateRangeQuerySchema',

  // Primitive validator schemas — string refinements, not standalone types
  'pubkeySchema',
  'e164PhoneSchema',
  'banDigestSchema',
  'banDigestElementSchema',
  'eciesPubkeySchema',
  'uuidSchema',
  'isoDateSchema',

  // Overly generic response schemas
  'okResponseSchema',

  // Mutation envelopes declared for the server's response check (#2521). Each
  // wraps a resource whose list-item type mobile code imports by its current
  // generated name (`BanListResponseBan`, `Invite`, `SharedBlastListResponseStatus`);
  // registering the envelope makes the dedup pass extract a second copy and
  // rename those types out from under iOS and Android. Mobile decodes these
  // envelopes with its own existing models until that rename is done as one
  // deliberate bulk change (see the PR that added this).
  'createBanResponseSchema',
  'createInviteResponseSchema',
  'blastEnvelopeResponseSchema',

  // Test-instance simulation (schemas/simulation.ts): the desktop admin "Test tools"
  // section and the worker routes behind it. No mobile client has the section, and a
  // `z.literal(true)` acknowledgement is not a type either platform would decode.
  'simulatedTelephonyStatusResponseSchema',
  'toggleSimulatedTelephonyBodySchema',
  'simulateIncomingCallBodySchema',
  'simulateIncomingCallResponseSchema',
  'simulateCallerHangupBodySchema',
  'simulateCallerHangupResponseSchema',
  'simulateVoicemailBodySchema',
  'simulateVoicemailResponseSchema',
  'simulateCallRecordingBodySchema',
  'simulateCallRecordingResponseSchema',
  'simulateProviderRecoversBodySchema',
  'simulateProviderRecoversResponseSchema',
  'simulatedProviderTraceResponseSchema',
  'simulatedMessagingStatusResponseSchema',
  'simulateIncomingMessageBodySchema',
  'simulateIncomingMessageResponseSchema',

  // Analytics sub-component schemas (inlined in parent response schemas)
  'callPeriodMetricsSchema',
  'channelMetricsSchema',
  'coverageSlotSchema',
  'analyticsServiceStatusSchema',
  'callHourBucketSchema',
  'userStatEntrySchema',

  // Bare enum schemas used as building blocks (already inlined in parent schemas)
  'channelTypeSchema',
  'customFieldContextSchema',
  'identifierTypeSchema',
  'interactionTypeSchema',
  'locationPrecisionSchema',
  'messagingChannelTypeSchema',
  'telephonyProviderTypeSchema',
  'relationshipDirectionSchema',
  'directoryContactTypeSchema',
  'entityCategorySchema',

  // Signal notification — bare enum schemas used as building blocks
  'digestCadenceSchema',
  'notificationChannelSchema',

  // Signal notification — bare sub-schemas inlined at call sites
  'signalTrustLevelSchema',
  'signalRegistrationMethodSchema',
  // signalRegistrationStatusSchema kept in codegen: Android imports SignalRegistrationStatus by name

  // Entity template sub-schemas (inlined in parent response)
  'entityTemplateCategorySchema',

  // Recovery group — bare enum schema used as building block
  'recoverySessionStatusSchema',
  'myShareEnvelopeQuerySchema',

  // Device management — query schemas and bare enums
  'listSecurityEventsQuerySchema',
  'adminDeviceOverviewQuerySchema',
  'securityEventTypeSchema',

  // WebSocket message unions — discriminated unions not representable in quicktype
  'wsClientMessageSchema',
  'wsServerMessageSchema',

  // Bulk contact action — discriminated union, inlined at call sites
  'bulkContactActionSchema',

  // Provider setup — bare enum building blocks
  'a2pBrandStatusSchema',
  'a2pCampaignStatusSchema',

  // EP07 shift management — query schemas and bare enum building blocks
  'overrideQuerySchema',

  // Blast progress sub-schema (inlined in parent)
  'blastProgressDeliverySchema',
])

export interface SchemaRegistryEntry {
  name: string
  jsonSchema: object
}

/**
 * Strip "Schema" suffix and capitalize first letter to produce PascalCase type name.
 * e.g. "noteResponseSchema" -> "NoteResponse"
 *      "createNoteBodySchema" -> "CreateNoteBody"
 */
function toPascalCase(schemaName: string): string {
  const withoutSuffix = schemaName.replace(/Schema$/, '')
  return withoutSuffix.charAt(0).toUpperCase() + withoutSuffix.slice(1)
}

/**
 * Returns all Zod schemas converted to JSON Schema with PascalCase type names.
 * Each entry can be fed directly to quicktype's JSONSchemaInput.
 */
export function getSchemaRegistry(): SchemaRegistryEntry[] {
  const entries: SchemaRegistryEntry[] = []

  for (const [exportName, schema] of Object.entries(schemaExports)) {
    // Only process ZodType instances whose export name ends in Schema
    if (!(schema instanceof ZodType)) continue
    if (!exportName.endsWith('Schema')) continue
    if (EXCLUDED_SCHEMAS.has(exportName)) continue

    const name = toPascalCase(exportName)
    try {
      const jsonSchema = toJSONSchema(schema, { unrepresentable: 'any' })
      entries.push({ name, jsonSchema })
    } catch (err) {
      console.warn(`Warning: Could not convert ${exportName} to JSON Schema, skipping: ${err}`)
    }
  }

  return entries
}
