#!/usr/bin/env bun
/**
 * Protocol codegen tool.
 *
 * Generates Swift structs and Kotlin data classes from Zod schemas
 * (via toJSONSchema()) defined in packages/protocol/schemas/.
 * Also generates crypto label constants.
 *
 * Usage:
 *   bun run codegen           # Generate all platform types
 *   bun run codegen:check     # Check generated files are up-to-date (local pre-push gate)
 */

import {
  quicktype,
  InputData,
  JSONSchemaInput,
  JSONSchemaStore,
  type LanguageName,
} from 'quicktype-core'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { join, resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { getSchemaRegistry, unifyArrayBounds } from './schema-registry'
import {
  ADMINS_GROUP,
  CARRIERLESS_CHANNELS,
  HUB_VALUE_SCHEMA_VERSION,
  HUB_VALUE_TYPE,
  MEMBERS_GROUP,
  MESSAGE_DOC_TYPE,
  MESSAGE_SCHEMA_VERSION,
  SCHEDULED_ROTATION,
  SEALED_TIER_NUMBER,
  THREAD_CHANNELS,
  respondersGroup,
  threadReadersFor,
} from '../schemas/sealed'
import { CRYPTO_FORMAT_V2 } from '../crypto-format'
import { CATALOG_VERSION, DEFAULT_ROLES, expandPermissions } from '../../shared/permissions'

const CHECK_MODE = process.argv.includes('--check')

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const GENERATED_DIR = resolve(__dirname, '../generated')
const CRYPTO_LABELS_FILE = resolve(__dirname, '../crypto-labels.json')

/** Get the array at `key`, creating an empty one first if absent, and return it for mutation. */
function getOrCreateArray<K, V>(map: Map<K, V[]>, key: K): V[] {
  const existing = map.get(key)
  if (existing) return existing
  const created: V[] = []
  map.set(key, created)
  return created
}

/** Get the Set at `key`, creating an empty one first if absent, and return it for mutation. */
function getOrCreateSet<K, V>(map: Map<K, Set<V>>, key: K): Set<V> {
  const existing = map.get(key)
  if (existing) return existing
  const created = new Set<V>()
  map.set(key, created)
  return created
}

/** Get the Map at `key`, creating an empty one first if absent, and return it for mutation. */
function getOrCreateMap<K1, K2, V>(map: Map<K1, Map<K2, V>>, key: K1): Map<K2, V> {
  const existing = map.get(key)
  if (existing) return existing
  const created = new Map<K2, V>()
  map.set(key, created)
  return created
}

/**
 * Schema store backed by the full registry. Resolves $ref addresses by name
 * so that any future schema using $defs or z.lazy() resolves correctly.
 */
class FlatSchemaStore extends JSONSchemaStore {
  private readonly schemaMap: Map<string, object>

  constructor(schemas: Array<{ name: string; schema: string }>) {
    super()
    this.schemaMap = new Map(schemas.map(({ name, schema }) => [name, JSON.parse(schema)]))
  }

  async fetch(address: string): Promise<object | undefined> {
    return this.schemaMap.get(address)
  }
}

/**
 * Recursively remove "additionalProperties" from a JSON Schema object.
 * z.looseObject() emits additionalProperties: {} which causes quicktype to add
 * open-map index signatures to generated types. Strip it before passing to quicktype.
 */
function stripAdditionalProperties(schema: object): object {
  const s = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>
  // Only strip unconstrained additionalProperties (empty object {} or true from z.looseObject).
  // Keep typed additionalProperties like { type: "number" } from z.record(z.string(), z.number()).
  const ap = s['additionalProperties']
  if (ap === true || (typeof ap === 'object' && ap !== null && Object.keys(ap).length === 0)) {
    delete s['additionalProperties']
  }
  if (s['properties'] && typeof s['properties'] === 'object') {
    for (const key of Object.keys(s['properties'] as object)) {
      const prop = (s['properties'] as Record<string, object>)[key]
      if (prop && typeof prop === 'object') {
        (s['properties'] as Record<string, object>)[key] = stripAdditionalProperties(prop) as object
      }
    }
  }
  if (Array.isArray(s['items'])) {
    s['items'] = (s['items'] as object[]).map(stripAdditionalProperties)
  } else if (s['items'] && typeof s['items'] === 'object') {
    s['items'] = stripAdditionalProperties(s['items'] as object)
  }
  return s
}

/**
 * Canonical JSON representation for hashing: sorted keys, no whitespace.
 */
function canonicalize(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj)
  if (Array.isArray(obj)) return '[' + obj.map(canonicalize).join(',') + ']'
  const sorted = Object.keys(obj as Record<string, unknown>).sort()
  return '{' + sorted.map(k => JSON.stringify(k) + ':' + canonicalize((obj as Record<string, unknown>)[k])).join(',') + '}'
}

/**
 * Singularize a PascalCase noun for array-item naming.
 * Handles common English plural patterns found in our schemas.
 */
function singularize(name: string): string {
  // Deliveries → Delivery, Categories → Category
  if (name.endsWith('ies') && name.length > 3) {
    return name.slice(0, -3) + 'y'
  }
  // Statuses → Status, Indexes → Index, Addresses → Address
  if (name.endsWith('es') && name.length > 2) {
    const stem = name.slice(0, -2)
    if (/[sxz]$/i.test(stem) || /sh$/i.test(stem) || /ch$/i.test(stem)) {
      return stem
    }
  }
  // Envelopes → Envelope, Members → Member (but not "ss" words like Addresses)
  if (name.endsWith('s') && !name.endsWith('ss') && name.length > 1) {
    return name.slice(0, -1)
  }
  return name
}

/**
 * Derive a PascalCase $def name from the property path leading to the inline object.
 * e.g. "adminEnvelopes" → "AdminEnvelope" (strip trailing 's' for arrays),
 *      "providerType" → "ProviderType"
 *
 * Prefixed with "Shared" to avoid conflicts with Swift/Kotlin built-in types
 * (Error, Group, Location, etc.) and to signal these are extracted sub-schemas.
 */
function defNameFromPath(propertyName: string, isArrayItem: boolean): string {
  let name = propertyName.charAt(0).toUpperCase() + propertyName.slice(1)
  if (isArrayItem) name = singularize(name)
  return 'Shared' + name
}

/**
 * Top-level schemas that an identical inline occurrence must reference BY NAME.
 *
 * quicktype names an inline object after the property holding it (`messages`
 * → `Message`). When two schemas hold differently-shaped objects under the
 * same property name, quicktype prefixes BOTH with their parent's name — so
 * adding a schema can silently rename an existing generated type that mobile
 * code imports (`Message` → `MessageListResponseMessage`). Listing the item
 * schema here makes the new parent reference it by its own name instead, and
 * leaves every existing name alone.
 *
 * Opt-in, not a general rule: applied to every registered schema it renames
 * ~60 existing Swift/Kotlin types (measured 2026-10-22), which is a bulk
 * mobile rename, not a codegen tweak.
 */
const REFERENCED_BY_NAME = new Set([
  // #2963 — the crate's hub-chain verdict. Its `alerts` items and `state` would
  // otherwise be named `Alert` (shadowing SwiftUI's `Alert`) and `StateClass`.
  'HubChainAlert',
  'HubChainState',
  'HubChainGroup',
  'HubChainMember',
  'HubChainBundle',
  // The founding catalog's items would otherwise be a bare `Bundle`, which
  // shadows Foundation's `Bundle` across the iOS module: every `Bundle.main`
  // stopped type-checking ("failed to produce diagnostic").
  'HubFoundingBundle',
  // #3133 — the invite anchor and the pending-member rows. Inline they took
  // positional names (`SharedAnchor`, `Pending`, `HubPendingMembersResponseMember`)
  // that the next schema to share their shape would rename under the mobile clients.
  'InviteAnchor',
  'PendingHub',
  'HubPendingMember',
  'SignedHubInvite',
  'InviterSignature',
  'ChainHead',
  // #2999 — `serverEventKeys` items would otherwise be named `ServerEventKey`,
  // which is the crate's UniFFI record of the same shape: a Swift-module collision.
  'RelayEventKey',
  // #2046 — the report assignee re-wrap: `messages` / `envelopes` / `recipients`
  // items. Inline, the `messages` item took the name `Message` and renamed the
  // real conversation `Message` under the mobile clients.
  'AssigneeEnvelopeGap',
  'AssigneeRecipient',
  'AssigneeEnvelopeEntry',
  // #1641 — `{ reply }` would otherwise mint a second, identical `Reply` type,
  // and a bare `Reply` is one Swift-module name away from a collision.
  'NoteReplyResponse',
  // #2347 — the platform incident list holds `incidents` items too. Without
  // this quicktype sees two differently-shaped `incidents` items and prefixes
  // BOTH, renaming the hub one (`Incident` → `HubIncidentListResponseIncident`)
  // out from under the mobile incident screens.
  'PlatformIncident',
  // #2462 — the upload owner and the encrypted-metadata entry. `owner` would
  // otherwise mint a second, identical `Owner` beside `FileOwner`; and once
  // `fileMetadataResponseSchema` returned whole entries under `metadata`, the
  // entry took the name `SharedMetadata` and pushed the report metadata object
  // that held it to `SharedConversationListResponseMetadata`.
  'FileOwner',
  'EncryptedMetadataEntry',
  // #2682 — the call status enum sits inline on `activeCallsResponse`, `callHistoryResponse`
  // and `callActionResponse` rows. Deduplicated, it took its name from whichever parent sorted
  // first (`SharedActiveCallResponseStatus`, then `SharedActiveCallsResponseStatus`), so removing
  // or adding a schema renamed it out from under the Android/iOS call screens. It is named
  // `CallRecordStatus` — its own schema's name — whatever holds it.
  'CallRecordStatus',
  // #2961 — format-2 sealed values sit inline on tags, teams, hub roles, thread
  // generations and notes exports. Deduplicated, they took names from whichever
  // parent sorted first (`SharedSealed`, `SharedCreateHubRoleSealed`), so adding a
  // ported type renamed them out from under the mobile clients. Each is named by
  // its own schema.
  'SealedHeader',
  'SealedTier',
  'HubTier',
  'StoredSealedTier',
  // #3716 — a thread generation's record sits inline in a generation (`record`)
  // and in a re-wrap work item (`generation`). Deduplicated, it was named after
  // its holder (`SharedGenerationRecord`), and the work item's copy renamed it
  // (`SharedPostThreadGenerationBodyGenerationRecord`) out from under Android.
  // It is `ThreadGenerationRecord` — its own schema's name — wherever it appears.
  'ThreadGenerationRecord',
  // #3716 — a page of the re-wrap pass holds its work items inline: without this
  // they mint bare top-level `Item` and `To` types, one unrelated schema from a
  // Swift-module collision. Each is named by its own schema.
  'HeaderWorkItem',
  'HeaderWorkTarget',
  // #2780 — `roleListResponseSchema.roles` holds exactly `roleResponseSchema`. It used to
  // differ (no `hubId`), so quicktype named the list item `RoleListResponseRole` and iOS
  // imported that. Once hub roles gained `hubId` the two became identical and the item was
  // renamed `Role`, breaking the iOS compile. It is `RoleResponse` — its own schema's name.
  'RoleResponse',
  // #1342 — `callHistoryResponse.access`. Inline it mints a bare `Access` beside the
  // identical `CallHistoryAccess`, and a bare `Access` is a Swift-module collision waiting.
  'CallHistoryAccess',
  'CallHistoryAccessScope',
  // #2777 / #2778 — the sealed availability reason and override note are one shape.
  // Deduplicated, it was named after whichever property sorted first
  // (`SharedEncryptedReason`, even on the override's `encryptedNote`). It is
  // `SealedShiftField` — its own schema's name — wherever it appears.
  'SealedShiftField',
  // #2759 — a search's per-scope lookups and evaluations. Without this the array items take
  // the bare property names `Lookup` and `Evaluation`, which say nothing about bans and sit
  // one unrelated schema away from being renamed under the mobile clients.
  'BanLookup',
  'BanScopeEvaluation',
  // #878 — custom field definitions are held by the custom-field list AND by report types
  // (`fields` on their create/update bodies and responses). Deduplicated, the copy was named
  // after whichever holder sorted first (`SharedCreateReportTypeBodyField`), renaming the
  // list item out from under the iOS/Android note screens. It is `CustomFieldDefinition` —
  // its own schema's name — wherever it appears (Swift: `ProtocolCustomFieldDefinition`).
  'CustomFieldDefinition',
  // #878 — the spam settings response holds the over-limit action inline beside the
  // settings and PATCH schemas; deduplicated it became `SharedOverLimitAction`.
  'OverLimitAction',
  // #878 — once the custom-field list item became a `$ref`, the PUT body's `fields` item was
  // the only inline `fields` item left and quicktype dropped its parent prefix (`Field`).
  'CustomFieldsBodyField',
  // #878 — a report is a conversation stamped `metadata.type: 'report'`. Inline under
  // `reportListResponse.conversations` it no longer matched the conversation list's item and
  // quicktype named it a bare `Conversation`; it is `ReportConversation`, its own schema's name.
  'ReportConversation',
  // #3138 — the blast list, the mutation envelope and the single read all hold
  // one blast. By name they are one type, `BlastResponse`, which is what the
  // mobile clients decode.
  'BlastResponse',
  'BlastStats',
  'BlastStatus',
  'BlastMessage',
  'BlastContentResponse',
])

/**
 * Deduplicate identical anonymous inline objects across all schemas.
 *
 * Walks each schema tree collecting inline `{ type: "object", properties: ... }` and
 * inline `{ type: "string", enum: [...] }` sub-schemas. Groups them by canonical JSON hash.
 * When duplicates are found (same shape appears in 2+ locations), extracts one copy as a
 * new top-level schema entry and replaces all inline occurrences with `{ "$ref": "DefName" }`.
 *
 * quicktype's FlatSchemaStore resolves top-level `$ref` addresses by name, so these
 * references produce stable named types instead of Purple/Fluffy invented names.
 */
function deduplicateAnonymousSchemas(
  schemas: Array<{ name: string; schema: string }>,
): Array<{ name: string; schema: string }> {
  type InlineRef = {
    schemaIdx: number
    path: string[] // JSON pointer path segments
    propertyName: string
    isArrayItem: boolean
    canonical: string
  }

  const parsed = schemas.map(s => JSON.parse(s.schema) as Record<string, unknown>)
  const existingNames = new Set(schemas.map(s => s.name))
  const inlinesByHash = new Map<string, InlineRef[]>()
  // Union-typed properties (`oneOf`/`anyOf` with no `type` of their own, e.g. a
  // discriminated union). Never extracted by Phase 2 — only Phase 3 may point
  // one at the opted-in top-level schema it is identical to.
  const unionInlinesByHash = new Map<string, InlineRef[]>()

  function collectInlines(
    node: Record<string, unknown>,
    path: string[],
    schemaIdx: number,
  ) {
    if (!node || typeof node !== 'object') return
    const props = node['properties'] as Record<string, Record<string, unknown>> | undefined
    if (!props) return

    for (const [propName, propSchema] of Object.entries(props)) {
      if (!propSchema || typeof propSchema !== 'object') continue
      const propPath = [...path, 'properties', propName]

      // Inline object with properties
      if (propSchema['type'] === 'object' && propSchema['properties']) {
        const canon = canonicalize(propSchema)
        const ref: InlineRef = { schemaIdx, path: propPath, propertyName: propName, isArrayItem: false, canonical: canon }
        getOrCreateArray(inlinesByHash, canon).push(ref)
        collectInlines(propSchema, propPath, schemaIdx)
      }

      // Inline enum
      if (propSchema['type'] === 'string' && Array.isArray(propSchema['enum'])) {
        const canon = canonicalize(propSchema)
        const ref: InlineRef = { schemaIdx, path: propPath, propertyName: propName, isArrayItem: false, canonical: canon }
        getOrCreateArray(inlinesByHash, canon).push(ref)
      }

      // Array items
      if (propSchema['type'] === 'array' && propSchema['items']) {
        const items = propSchema['items'] as Record<string, unknown>
        if (items['type'] === 'object' && items['properties']) {
          const itemPath = [...propPath, 'items']
          const canon = canonicalize(items)
          const ref: InlineRef = { schemaIdx, path: itemPath, propertyName: propName, isArrayItem: true, canonical: canon }
          getOrCreateArray(inlinesByHash, canon).push(ref)
          collectInlines(items, itemPath, schemaIdx)
        }
      }

      // A whole union property (e.g. a discriminated union)
      if (!propSchema['type'] && (Array.isArray(propSchema['oneOf']) || Array.isArray(propSchema['anyOf']))) {
        const canon = canonicalize(propSchema)
        const ref: InlineRef = { schemaIdx, path: propPath, propertyName: propName, isArrayItem: false, canonical: canon }
        getOrCreateArray(unionInlinesByHash, canon).push(ref)
      }

      // anyOf/oneOf variants (e.g., nullable objects)
      for (const combiner of ['anyOf', 'oneOf'] as const) {
        const variants = propSchema[combiner] as Record<string, unknown>[] | undefined
        if (!Array.isArray(variants)) continue
        for (let i = 0; i < variants.length; i++) {
          const variant = variants[i]
          if (!variant || typeof variant !== 'object') continue
          if (variant['type'] === 'object' && variant['properties']) {
            const varPath = [...propPath, combiner, String(i)]
            const canon = canonicalize(variant)
            const ref: InlineRef = { schemaIdx, path: varPath, propertyName: propName, isArrayItem: false, canonical: canon }
            getOrCreateArray(inlinesByHash, canon).push(ref)
            collectInlines(variant, varPath, schemaIdx)
          }
          if (variant['type'] === 'string' && Array.isArray(variant['enum'])) {
            const varPath = [...propPath, combiner, String(i)]
            const canon = canonicalize(variant)
            const ref: InlineRef = { schemaIdx, path: varPath, propertyName: propName, isArrayItem: false, canonical: canon }
            getOrCreateArray(inlinesByHash, canon).push(ref)
          }
        }
      }
    }
  }

  for (let i = 0; i < parsed.length; i++) {
    collectInlines(parsed[i], [], i)
  }

  // Phase 2: Extract duplicates as new top-level schemas, replace with $ref.
  // Sort groups by deepest path first so inner schemas are replaced before their containers.
  // A group that is exactly an opted-in top-level schema is referenced by that
  // schema's name in Phase 3. Extracting it here as well would mint a dead
  // `SharedX` copy that still claims its name — and pushes an unrelated group
  // holding the same property name to a parent-prefixed name.
  const optedInCanonicals = new Set<string>()
  for (let i = 0; i < schemas.length; i++) {
    if (!REFERENCED_BY_NAME.has(schemas[i].name)) continue
    const { $schema: _dialect, ...body } = parsed[i]
    optedInCanonicals.add(canonicalize(body))
  }

  const sortedGroups = [...inlinesByHash.entries()]
    .filter(([canon, refs]) => refs.length >= 2 && !optedInCanonicals.has(canon))
    .sort(([, a], [, b]) => {
      const maxA = Math.max(...a.map(r => r.path.length))
      const maxB = Math.max(...b.map(r => r.path.length))
      return maxB - maxA // deepest first
    })

  const extractedSchemas: Array<{ name: string; schema: string }> = []
  const usedDefNames = new Set(existingNames)

  // Inline copies of an opted-in schema that Phase 3 replaces by a named reference.
  // A shape nested inside one still counts as an occurrence (it is on the wire there),
  // but it must not NAME the extracted type: the copy is about to become `$ref` to the
  // schema that owns the shape. Left voting, adding one more holder of an opted-in
  // schema renamed its nested types after whichever holder sorted first — report types
  // gaining `fields: CustomFieldDefinition[]` turned `SharedCustomFieldDefinitionType`
  // into `SharedCreateReportTypeBodyType` under the iOS/Android custom-field screens.
  const replacedByName: InlineRef[] = []
  for (const [canon, refs] of [...inlinesByHash, ...unionInlinesByHash]) {
    if (!optedInCanonicals.has(canon)) continue
    replacedByName.push(...refs)
  }
  const insideReplacedCopy = (ref: InlineRef): boolean =>
    replacedByName.some(copy =>
      copy.schemaIdx === ref.schemaIdx
      && copy.path.length < ref.path.length
      && copy.path.every((seg, i) => ref.path[i] === seg))

  for (const [, refs] of sortedGroups) {
    // Name from the occurrences outside a replaced copy; sort them by parent schema
    // name for deterministic naming on collision.
    const namingRefs = refs.filter(r => !insideReplacedCopy(r))
    const sortedRefs = [...(namingRefs.length > 0 ? namingRefs : refs)].sort((a, b) =>
      schemas[a.schemaIdx].name.localeCompare(schemas[b.schemaIdx].name),
    )

    const baseName = defNameFromPath(sortedRefs[0].propertyName, sortedRefs[0].isArrayItem)
    let defName = baseName

    if (usedDefNames.has(defName)) {
      // Disambiguate using parent schema name: SharedStatus → SharedActiveCallResponseStatus
      // Try each parent (alphabetically) until we find a unique name
      for (const ref of sortedRefs) {
        const parentName = schemas[ref.schemaIdx].name
        const propPart = baseName.replace(/^Shared/, '')
        defName = 'Shared' + parentName + propPart
        if (!usedDefNames.has(defName)) break
      }
      // Last resort: numeric suffix (should be rare)
      let suffix = 2
      while (usedDefNames.has(defName)) {
        defName = baseName + suffix++
      }
    }
    usedDefNames.add(defName)

    // Register the extracted schema as a new top-level entry
    extractedSchemas.push({ name: defName, schema: refs[0].canonical })

    // Replace each inline occurrence with a store-level $ref
    for (const ref of refs) {
      const root = parsed[ref.schemaIdx]
      let parent: Record<string, unknown> = root
      let valid = true
      for (let i = 0; i < ref.path.length - 1; i++) {
        const next = parent[ref.path[i]]
        if (!next || typeof next !== 'object') { valid = false; break }
        parent = next as Record<string, unknown>
      }
      if (!valid) continue
      const lastKey = ref.path[ref.path.length - 1]
      // Preserve "default" value from the original inline schema so that
      // post-processors (Kotlin/Swift default injection) can still read it.
      const original = parent[lastKey] as Record<string, unknown> | undefined
      const replacement: Record<string, unknown> = { '$ref': defName }
      if (original && typeof original === 'object' && 'default' in original) {
        replacement['default'] = original['default']
      }
      parent[lastKey] = replacement
    }
  }

  console.log(`  Deduplicated ${extractedSchemas.length} anonymous sub-schemas into top-level types`)

  // Phase 3: an inline object that is exactly an opted-in top-level schema
  // (REFERENCED_BY_NAME) is replaced by a $ref to it, so quicktype emits that
  // schema's name instead of inventing one from the property name.
  const topLevelByCanonical = new Map<string, string>()
  for (let i = 0; i < schemas.length; i++) {
    if (!REFERENCED_BY_NAME.has(schemas[i].name)) continue
    const { $schema: _dialect, ...body } = JSON.parse(schemas[i].schema) as Record<string, unknown>
    topLevelByCanonical.set(canonicalize(body), schemas[i].name)
  }
  let referenced = 0
  for (const [canon, refs] of [...inlinesByHash, ...unionInlinesByHash]) {
    const target = topLevelByCanonical.get(canon)
    if (!target) continue
    for (const ref of refs) {
      if (schemas[ref.schemaIdx].name === target) continue
      let parent: Record<string, unknown> = parsed[ref.schemaIdx]
      let valid = true
      for (let i = 0; i < ref.path.length - 1; i++) {
        const next = parent[ref.path[i]]
        if (!next || typeof next !== 'object') { valid = false; break }
        parent = next as Record<string, unknown>
      }
      if (!valid) continue
      parent[ref.path[ref.path.length - 1]] = { '$ref': target }
      referenced++
    }
  }
  console.log(`  Referenced ${referenced} inline sub-schemas to opted-in top-level types`)

  const updatedSchemas = parsed.map((p, i) => ({
    name: schemas[i].name,
    schema: JSON.stringify(p),
  }))

  return [...updatedSchemas, ...extractedSchemas]
}

/**
 * Build integer field maps from JSON schemas.
 * Returns:
 *  - perType: Map<TypeName, Set<fieldName>> for per-type conversion
 *  - alwaysInt: Set<fieldName> for fields that are ALWAYS integer across all schemas
 *    (never appear as "type": "number"), safe for global conversion
 */
function buildIntegerFieldMaps(
  schemas: Array<{ name: string; schema: string }>,
): { perType: Map<string, Set<string>>; alwaysInt: Set<string> } {
  const perType = new Map<string, Set<string>>()
  // Track which fields appear as integer vs number globally
  const asInt = new Map<string, number>()
  const asNum = new Map<string, number>()

  for (const { name, schema } of schemas) {
    const parsed = JSON.parse(schema) as Record<string, unknown>
    collectIntegerFieldsDeep(parsed, name, perType, asInt, asNum)
  }

  // Fields that are ALWAYS integer (never appear as number)
  const alwaysInt = new Set<string>()
  for (const [field, count] of asInt) {
    if (count > 0 && !asNum.has(field)) {
      alwaysInt.add(field)
    }
  }

  return { perType, alwaysInt }
}

function collectIntegerFieldsDeep(
  schema: Record<string, unknown>,
  typeName: string,
  perType: Map<string, Set<string>>,
  asInt: Map<string, number>,
  asNum: Map<string, number>,
) {
  const props = schema['properties'] as Record<string, Record<string, unknown>> | undefined
  if (!props) return

  for (const [propName, propSchema] of Object.entries(props)) {
    if (!propSchema || typeof propSchema !== 'object') continue

    if (propSchema['type'] === 'integer') {
      getOrCreateSet(perType, typeName).add(propName)
      asInt.set(propName, (asInt.get(propName) ?? 0) + 1)
      continue
    }

    if (propSchema['type'] === 'number') {
      asNum.set(propName, (asNum.get(propName) ?? 0) + 1)
      continue
    }

    // Check anyOf/oneOf for nullable patterns
    for (const combiner of ['anyOf', 'oneOf'] as const) {
      const variants = propSchema[combiner] as Record<string, unknown>[] | undefined
      if (!Array.isArray(variants)) continue
      const hasInt = variants.some(v => v['type'] === 'integer')
      const hasNum = variants.some(v => v['type'] === 'number')
      if (hasInt) {
        getOrCreateSet(perType, typeName).add(propName)
        asInt.set(propName, (asInt.get(propName) ?? 0) + 1)
      }
      if (hasNum) {
        asNum.set(propName, (asNum.get(propName) ?? 0) + 1)
      }
      // Also recurse into nullable objects
      for (const v of variants) {
        if (v && v['type'] === 'object' && v['properties']) {
          collectIntegerFieldsDeep(v as Record<string, unknown>, typeName + propName.charAt(0).toUpperCase() + propName.slice(1), perType, asInt, asNum)
        }
      }
    }

    // Recurse into nested objects and array items
    if (propSchema['type'] === 'object' && propSchema['properties']) {
      collectIntegerFieldsDeep(
        propSchema as Record<string, unknown>,
        typeName + propName.charAt(0).toUpperCase() + propName.slice(1),
        perType, asInt, asNum,
      )
    }
    if (propSchema['type'] === 'array') {
      const items = propSchema['items'] as Record<string, unknown> | undefined
      if (items && items['type'] === 'object' && items['properties']) {
        collectIntegerFieldsDeep(items, typeName + propName.charAt(0).toUpperCase() + propName.slice(1), perType, asInt, asNum)
      }
    }
  }
}

/**
 * Case-insensitive field name matching.
 * quicktype's acronym-style may change casing (e.g., bufferTtlDays → bufferTTLDays),
 * so compare lowercase to handle these discrepancies.
 */
function fieldMatchesSet(lowerFieldName: string, fieldSet: Set<string>): boolean {
  for (const f of fieldSet) {
    if (f.toLowerCase() === lowerFieldName) return true
  }
  return false
}

/**
 * Post-process Swift output to fix integer types.
 * Replace Double with Int for fields that are "type": "integer" in their source schema.
 * Uses per-type mapping so a field named "limit" is only converted in types where it's
 * declared as integer, not in types where it's declared as number.
 */
function fixSwiftIntegerTypes(
  output: string,
  integerPerType: Map<string, Set<string>>,
  alwaysInt: Set<string>,
): string {
  if (integerPerType.size === 0 && alwaysInt.size === 0) return output

  const lines = output.split('\n')
  const result: string[] = []
  let currentType: string | null = null

  for (const line of lines) {
    // Track which struct we're inside
    const structMatch = line.match(/^struct (\w+):/)
    if (structMatch) currentType = structMatch[1]
    if (line === '}') currentType = null

    if (currentType) {
      const match = line.match(/^(\s+let\s+)([\w,\s]+)(:\s*)(Double)(\??\s*(?:$|\/\/.*$))/)
      if (match) {
        const [, prefix, fieldNames, colon, , suffix] = match
        const names = fieldNames.split(',').map(n => n.trim())
        // Try matching the current type name against the per-type map.
        // quicktype may singularize names (e.g., CustomFieldsBodyField vs CustomFieldsBodyFields),
        // so also check with 's' appended.
        const typeIntFields = integerPerType.get(currentType)
          ?? integerPerType.get(currentType + 's')

        // Convert if ALL names on this line are integer:
        // either in the per-type map for this type, or in the always-integer global set
        const allAreIntegers = names.every(n => {
          const lower = n.toLowerCase()
          return fieldMatchesSet(lower, alwaysInt)
            || (typeIntFields && fieldMatchesSet(lower, typeIntFields))
        })
        if (allAreIntegers) {
          result.push(`${prefix}${fieldNames}${colon}Int${suffix}`)
          continue
        }
      }
    }

    result.push(line)
  }

  return result.join('\n')
}

/**
 * Post-process Kotlin output to fix integer types.
 * Replace Long with Int for fields that are "type": "integer" in their source schema.
 */
function fixKotlinIntegerTypes(
  output: string,
  integerPerType: Map<string, Set<string>>,
  alwaysInt: Set<string>,
): string {
  if (integerPerType.size === 0 && alwaysInt.size === 0) return output

  const lines = output.split('\n')
  const result: string[] = []
  let currentType: string | null = null

  for (const line of lines) {
    const classMatch = line.match(/^data class (\w+)\s*\(/)
    if (classMatch) currentType = classMatch[1]
    if (line.trim() === ')' || line.trim() === ') {') currentType = null

    if (currentType) {
      const match = line.match(/^(\s+val\s+)(\w+)(:\s*)(Long)(\??(?:\s*=\s*.+?)?,?\s*$)/)
      if (match) {
        const [, prefix, fieldName, colon, , suffix] = match
        const lowerField = fieldName.toLowerCase()
        const typeIntFields = integerPerType.get(currentType)
          ?? integerPerType.get(currentType + 's')
        // Match field names case-insensitively because quicktype's acronym-style
        // may change casing (e.g., bufferTtlDays → bufferTTLDays)
        const isInt = fieldMatchesSet(lowerField, alwaysInt)
          || (typeIntFields && fieldMatchesSet(lowerField, typeIntFields))
        if (isInt) {
          const fixedSuffix = suffix.replace(/(\s*=\s*)(\d+)L/g, '$1$2')
          result.push(`${prefix}${fieldName}${colon}Int${fixedSuffix}`)
          continue
        }
      }
    }

    result.push(line)
  }

  return result.join('\n')
}

// Generate types for a target language from all schemas
async function generateForLanguage(
  language: LanguageName,
  schemas: Array<{ name: string; schema: string }>,
  rendererOptions: Record<string, string> = {},
): Promise<string[]> {
  const store = new FlatSchemaStore(schemas)
  const schemaInput = new JSONSchemaInput(store)

  for (const { name, schema } of schemas) {
    await schemaInput.addSource({ name, schema })
  }

  const inputData = new InputData()
  inputData.addInput(schemaInput)

  const result = await quicktype({
    inputData,
    lang: language,
    rendererOptions,
  })

  return result.lines
}

// Generate Swift crypto labels
function generateSwiftCryptoLabels(labels: Record<string, string>): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts',
    '// Do not edit manually.',
    '',
    'import Foundation',
    '',
    '/// Cryptographic domain separation labels for all llamenos crypto operations.',
    '/// Every ECIES derivation, HKDF context, HMAC key, and Schnorr signature binding',
    '/// uses a unique context string from this enum.',
    'enum CryptoLabels {',
  ]
  for (const [name, value] of Object.entries(labels)) {
    lines.push(`    static let ${name} = "${value}"`)
  }
  lines.push('}', '')
  return lines.join('\n')
}

// Generate Rust crypto labels (reference/validation file — does NOT replace packages/crypto/src/labels.rs)
function generateRustCryptoLabels(labels: Record<string, string>): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts',
    '// Do not edit manually.',
    '//',
    '// NOTE: This file is a REFERENCE generated from crypto-labels.json.',
    '// The authoritative Rust label source is packages/crypto/src/labels.rs,',
    '// which includes the LABEL_REGISTRY with stable numeric indices.',
    '// Update LABEL_REGISTRY manually when adding new labels to maintain index stability.',
    '',
  ]
  for (const [name, value] of Object.entries(labels)) {
    lines.push(`pub const ${name}: &str = "${value}";`)
  }
  lines.push('')
  return lines.join('\n')
}

// Generate TypeScript crypto labels (packages/shared/crypto-labels.ts)
function generateTypeScriptCryptoLabels(labels: Record<string, string>): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts from crypto-labels.json',
    '// Do not edit manually.',
    '',
    '/**',
    ' * Authoritative domain separation constants for all cryptographic operations.',
    ' *',
    ' * Every ECIES derivation, HKDF context, HMAC key, and Schnorr signature binding',
    ' * uses a unique context string from this file. This prevents cross-context key',
    ' * reuse attacks where a ciphertext from one domain could be valid in another.',
    ' *',
    ' * RULES:',
    ' * 1. NEVER use raw string literals for crypto contexts — import from here',
    ' * 2. New crypto operations MUST add a new constant to crypto-labels.json before implementation',
    ' * 3. All constants share the llamenos namespace prefix for collision avoidance',
    ' */',
    '',
  ]
  for (const [name, value] of Object.entries(labels)) {
    lines.push(`export const ${name} = '${value}'`)
  }
  lines.push('')
  return lines.join('\n')
}

// Generate Kotlin crypto labels
function generateKotlinCryptoLabels(labels: Record<string, string>): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts',
    '// Do not edit manually.',
    '',
    'package org.llamenos.protocol',
    '',
    '/**',
    ' * Cryptographic domain separation labels for all llamenos crypto operations.',
    ' * Every ECIES derivation, HKDF context, HMAC key, and Schnorr signature binding',
    ' * uses a unique context string from this object.',
    ' */',
    'object CryptoLabels {',
  ]
  for (const [name, value] of Object.entries(labels)) {
    lines.push(`    const val ${name} = "${value}"`)
  }
  lines.push('}', '')
  return lines.join('\n')
}

/**
 * The format-2 document and group constants every host needs (`schemas/sealed.ts`),
 * so no mobile client restates them by hand (#2961 invariant 9). The thread-reader
 * rule is generated too (`threadReaders`), from these values, after
 * {@link checkThreadReaderRule} proves it is `threadReadersFor` for every channel.
 */
interface SealedConstantSet {
  strings: Array<[name: string, value: string]>
  ints: Array<[name: string, value: number]>
  lists: Array<[name: string, values: readonly string[]]>
  /** Tier number to tier name: what a header carries to what an op takes. */
  tiers: Array<[number: number, name: string]>
  respondersPrefix: string
}

/**
 * The generated `threadReaders` is `threadReadersFor` read as two branches: the
 * assignee's own user group then `admins` once a thread is assigned, the channel's
 * responders then `admins` while it waits (`admins` alone on a channel that has no
 * responders group). Refuse to generate if the TypeScript rule says anything else, for
 * any channel: a host would otherwise seal to a set only the
 * server refuses (#3247 review).
 */
function checkThreadReaderRule(): void {
  const assignee = 'ab'.repeat(32)
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  for (const channel of [...THREAD_CHANNELS, 'telegram']) {
    const assigned = [{ kind: 'user', subject: assignee }, ADMINS_GROUP]
    const waiting = channel === 'telegram' ? [ADMINS_GROUP] : [respondersGroup(channel), ADMINS_GROUP]
    for (const [who, want] of [[assignee, assigned], [null, waiting], [undefined, waiting], ['', waiting]] as const) {
      if (!same(threadReadersFor(channel, who), want)) {
        throw new Error(`threadReadersFor(${channel}, ${JSON.stringify(who)}) no longer matches the generated threadReaders: update the generator`)
      }
    }
  }
}

function sealedConstantSet(): SealedConstantSet {
  checkThreadReaderRule()
  const respondersPrefix = respondersGroup('').subject
  // A responders subject is the prefix followed by the channel, nothing else.
  for (const channel of THREAD_CHANNELS) {
    if (respondersGroup(channel).subject !== respondersPrefix + channel) {
      throw new Error(`respondersGroup(${channel}) is not the prefix followed by the channel`)
    }
  }
  const tierName = (name: string) => `TIER_${name.replace(/-/g, '_').toUpperCase()}`
  return {
    strings: [
      ['PURPOSE_KIND', ADMINS_GROUP.kind],
      ['USER_KIND', 'user'],
      ['ADMINS_SUBJECT', ADMINS_GROUP.subject],
      ['MEMBERS_SUBJECT', MEMBERS_GROUP.subject],
      ['RESPONDERS_SUBJECT_PREFIX', respondersPrefix],
      ['MESSAGE_DOC_TYPE', MESSAGE_DOC_TYPE],
      ['HUB_VALUE_TYPE_TAG', HUB_VALUE_TYPE.tag],
      ['HUB_VALUE_TYPE_TEAM', HUB_VALUE_TYPE.team],
      ['HUB_VALUE_TYPE_ROLE', HUB_VALUE_TYPE.role],
      ...Object.keys(SEALED_TIER_NUMBER).map((name): [string, string] => [`${tierName(name)}_NAME`, name]),
    ],
    ints: [
      ['CRYPTO_FORMAT_V2', CRYPTO_FORMAT_V2],
      ['MESSAGE_SCHEMA_VERSION', MESSAGE_SCHEMA_VERSION],
      ['HUB_VALUE_SCHEMA_VERSION', HUB_VALUE_SCHEMA_VERSION],
      ['SCHEDULED_ROTATION_PERIOD_DAYS', SCHEDULED_ROTATION.periodDays],
      ...Object.entries(SEALED_TIER_NUMBER).map(([name, n]): [string, number] => [tierName(name), n]),
    ],
    lists: [
      ['THREAD_CHANNELS', THREAD_CHANNELS],
      ['CARRIERLESS_CHANNELS', CARRIERLESS_CHANNELS],
      ['SCHEDULED_ROTATION_SUBJECTS', SCHEDULED_ROTATION.subjects],
    ],
    tiers: Object.entries(SEALED_TIER_NUMBER).map(([name, n]): [number, string] => [n, name]),
    respondersPrefix,
  }
}

const SEALED_CONSTANTS_DOC = [
  'Format-2 document and group constants (packages/protocol/schemas/sealed.ts).',
  'Generated so no host restates them: a drift would fail closed, but only at the server.',
]

/** UPPER_SNAKE to lowerCamel, for Swift. */
function lowerCamel(name: string): string {
  return name.toLowerCase().replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

function generateKotlinSealedConstants(set: SealedConstantSet): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts',
    '// Do not edit manually.',
    '',
    'package org.llamenos.protocol',
    '',
    '/**',
    ...SEALED_CONSTANTS_DOC.map(l => ` * ${l}`),
    ' */',
    'object SealedConstants {',
  ]
  for (const [name, value] of set.strings) lines.push(`    const val ${name} = "${value}"`)
  for (const [name, value] of set.ints) lines.push(`    const val ${name} = ${value}`)
  for (const [name, values] of set.lists) {
    lines.push(`    val ${name}: List<String> = listOf(${values.map(v => `"${v}"`).join(', ')})`)
  }
  lines.push(`    val TIER_NAMES: Map<Int, String> = mapOf(${set.tiers.map(([n, name]) => `${n} to "${name}"`).join(', ')})`)
  lines.push(
    '',
    '    /** The subject of [channel]\'s responders group (`respondersGroup`). */',
    '    fun respondersSubject(channel: String): String = RESPONDERS_SUBJECT_PREFIX + channel',
    '',
    '    /** Whether a carrier transmits [channel]\'s messages in clear (`carrierTransmits`, #3247). */',
    '    fun carrierTransmits(channel: String): Boolean = channel !in CARRIERLESS_CHANNELS',
    '',
    '    /**',
    '     * Who a conversation\'s thread key is sealed to (`threadReadersFor`, wire §2.7), as',
    '     * `(kind, subject)` pairs: the assignee\'s own user group and `admins` once the thread',
    '     * is assigned, the channel\'s responders and `admins` while it waits. A channel with no',
    '     * responders group waits sealed to `admins` alone.',
    '     */',
    '    fun threadReaders(channel: String, assignedTo: String?): List<Pair<String, String>> =',
    '        if (!assignedTo.isNullOrEmpty()) listOf(USER_KIND to assignedTo, PURPOSE_KIND to ADMINS_SUBJECT)',
    '        else if (channel in THREAD_CHANNELS) listOf(PURPOSE_KIND to respondersSubject(channel), PURPOSE_KIND to ADMINS_SUBJECT)',
    '        else listOf(PURPOSE_KIND to ADMINS_SUBJECT)',
    '}',
    '',
  )
  return lines.join('\n')
}

function generateSwiftSealedConstants(set: SealedConstantSet): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts',
    '// Do not edit manually.',
    '',
    'import Foundation',
    '',
    ...SEALED_CONSTANTS_DOC.map(l => `/// ${l}`),
    'enum SealedConstants {',
  ]
  for (const [name, value] of set.strings) lines.push(`    static let ${lowerCamel(name)} = "${value}"`)
  for (const [name, value] of set.ints) lines.push(`    static let ${lowerCamel(name)} = ${value}`)
  for (const [name, values] of set.lists) {
    lines.push(`    static let ${lowerCamel(name)}: [String] = [${values.map(v => `"${v}"`).join(', ')}]`)
  }
  lines.push(`    static let tierNames: [Int: String] = [${set.tiers.map(([n, name]) => `${n}: "${name}"`).join(', ')}]`)
  lines.push(
    '',
    '    /// The subject of `channel`\'s responders group (`respondersGroup`).',
    '    static func respondersSubject(_ channel: String) -> String { respondersSubjectPrefix + channel }',
    '',
    '    /// Whether a carrier transmits `channel`\'s messages in clear (`carrierTransmits`, #3247).',
    '    static func carrierTransmits(_ channel: String) -> Bool { !carrierlessChannels.contains(channel) }',
    '',
    '    /// Who a conversation\'s thread key is sealed to (`threadReadersFor`, wire §2.7): the',
    '    /// assignee\'s own user group and `admins` once the thread is assigned, the channel\'s',
    '    /// responders and `admins` while it waits. A channel with no responders group waits',
    '    /// sealed to `admins` alone.',
    '    static func threadReaders(_ channel: String, assignedTo: String?) -> [(kind: String, subject: String)] {',
    '        if let assignee = assignedTo, !assignee.isEmpty { return [(userKind, assignee), (purposeKind, adminsSubject)] }',
    '        if threadChannels.contains(channel) { return [(purposeKind, respondersSubject(channel)), (purposeKind, adminsSubject)] }',
    '        return [(purposeKind, adminsSubject)]',
    '    }',
    '}',
    '',
  )
  return lines.join('\n')
}

/**
 * The shipped default roles, each expanded at every catalogue version
 * (`expandPermissions`, packages/shared/permissions.ts): exactly the concrete
 * permission set a bundle policy for that role commits at that version. A
 * mobile signer checks a server-named set for a shipped role against this
 * before signing it, as desktop does against `DEFAULT_ROLES` (#3949).
 */
type ShippedRoleBundles = [role: string, byVersion: [version: number, permissions: string[]][]][]

function shippedRoleBundles(): ShippedRoleBundles {
  const versions = Array.from({ length: CATALOG_VERSION }, (_, i) => i + 1)
  return DEFAULT_ROLES.map(r => [r.id, versions.map(v => [v, expandPermissions(r.permissions, v)])])
}

const SHIPPED_ROLES_DOC = [
  'The permission set each shipped default role\'s bundle commits, per catalogue version',
  '(`DEFAULT_ROLES` expanded by `expandPermissions`, packages/shared/permissions.ts).',
  'A server names the set a device signs; for a shipped role it must be this one (#3949).',
]

function generateKotlinShippedRoles(roles: ShippedRoleBundles): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts',
    '// Do not edit manually.',
    '',
    'package org.llamenos.protocol',
    '',
    '/**',
    ...SHIPPED_ROLES_DOC.map(l => ` * ${l}`),
    ' */',
    'object ShippedRoles {',
    '    val BUNDLES: Map<String, Map<Int, List<String>>> = mapOf(',
  ]
  for (const [role, byVersion] of roles) {
    lines.push(`        "${role}" to mapOf(`)
    for (const [v, perms] of byVersion) lines.push(`            ${v} to listOf(${perms.map(p => `"${p}"`).join(', ')}),`)
    lines.push('        ),')
  }
  lines.push(
    '    )',
    '',
    '    /** The set [bundle] commits at [catalogVersion]; null when it is no shipped role, or the version is unknown here. */',
    '    fun permissions(bundle: String, catalogVersion: Int): List<String>? = BUNDLES[bundle]?.get(catalogVersion)',
    '',
    '    /** Whether this client ships [bundle] as a default role. */',
    '    fun isShipped(bundle: String): Boolean = bundle in BUNDLES',
    '}',
    '',
  )
  return lines.join('\n')
}

function generateSwiftShippedRoles(roles: ShippedRoleBundles): string {
  const lines = [
    '// Auto-generated by packages/protocol/tools/codegen.ts',
    '// Do not edit manually.',
    '',
    'import Foundation',
    '',
    ...SHIPPED_ROLES_DOC.map(l => `/// ${l}`),
    'enum ShippedRoles {',
    '    static let bundles: [String: [Int: [String]]] = [',
  ]
  for (const [role, byVersion] of roles) {
    lines.push(`        "${role}": [`)
    for (const [v, perms] of byVersion) lines.push(`            ${v}: [${perms.map(p => `"${p}"`).join(', ')}],`)
    lines.push('        ],')
  }
  lines.push(
    '    ]',
    '',
    '    /// The set `bundle` commits at `catalogVersion`; nil when it is no shipped role, or the version is unknown here.',
    '    static func permissions(of bundle: String, at catalogVersion: Int) -> [String]? { bundles[bundle]?[catalogVersion] }',
    '',
    '    /// Whether this client ships `bundle` as a default role.',
    '    static func isShipped(_ bundle: String) -> Bool { bundles[bundle] != nil }',
    '',
    '    /// What each shipped role is called on screen: these constants, never the name in a server\'s listing (#4311).',
    '    static let labels: [String: (name: String, description: String)] = [',
    ...DEFAULT_ROLES.map(r => `        "${r.id}": (name: ${JSON.stringify(r.name ?? r.id)}, description: ${JSON.stringify(r.description)}),`),
    '    ]',
    '}',
    '',
  )
  return lines.join('\n')
}

/**
 * Strip quicktype convenience initializer extensions from Swift output,
 * keeping only struct/enum/class/typealias definitions with CodingKeys.
 * Also adds Sendable conformance alongside Codable.
 */
function stripSwiftConvenienceExtensions(lines: string[]): string {
  const result: string[] = []
  let skipDepth = 0  // brace depth when skipping a block
  let isSkipping = false

  for (const line of lines) {
    // Detect start of blocks to skip:
    // 1. extension blocks (convenience initializers)
    // 2. func newJSONDecoder/newJSONEncoder
    if (!isSkipping) {
      if (/^extension\b/.test(line) && /\{/.test(line)) {
        isSkipping = true
        skipDepth = 0
        for (const ch of line) {
          if (ch === '{') skipDepth++
          if (ch === '}') skipDepth--
        }
        if (skipDepth <= 0) isSkipping = false
        continue
      }
      if (/^func newJSON/.test(line) || /^\s+func newJSON/.test(line)) {
        isSkipping = true
        skipDepth = 0
        for (const ch of line) {
          if (ch === '{') skipDepth++
          if (ch === '}') skipDepth--
        }
        if (skipDepth <= 0) isSkipping = false
        continue
      }
    }

    // Track braces inside skipped blocks
    if (isSkipping) {
      for (const ch of line) {
        if (ch === '{') skipDepth++
        if (ch === '}') skipDepth--
      }
      if (skipDepth <= 0) isSkipping = false
      continue
    }

    // Skip standalone "// MARK: ... convenience initializers" comments
    if (/convenience initializers/.test(line)) continue
    // Skip "// MARK: - Helper functions for creating encoders and decoders"
    if (/Helper functions for creating/.test(line)) continue
    // Skip "// MARK: - Encode/decode helpers"
    if (/Encode\/decode helpers/.test(line)) continue
    // Skip orphaned decoder/encoder body lines (from stripped func declarations)
    if (/^\s+let (decoder|encoder) = JSON(De|En)coder\(\)/.test(line)) continue
    if (/^\s+if #available/.test(line) && /(dateDecod|dateEncod)/.test(line)) continue
    if (/^\s+(decoder|encoder)\.(date(De|En)codingStrategy)/.test(line)) continue
    if (/^\s+return (decoder|encoder)/.test(line)) continue

    result.push(line)
  }

  // Add Sendable to Codable structs and enums
  let output = result.join('\n')
  output = output.replace(/^(struct \w+): Codable \{/gm, '$1: Codable, Sendable {')
  output = output.replace(/^(enum \w+: String), Codable \{/gm, '$1, Codable, Sendable {')

  // Rename generated types that shadow Swift built-ins, SwiftUI types, or UniFFI types.
  // Each rename must cover the type declaration, MARK comment, and all property type references.

  // `Error` shadows Swift's Error protocol — rename to InviteError.
  output = output.replace(/^enum Error: String/gm, 'enum InviteError: String')
  output = output.replace(/\blet error: Error\?/g, 'let error: InviteError?')

  // `Group` shadows SwiftUI's Group view — rename to AffinityGroupElement.
  output = output.replace(/^(struct |\/\/ MARK: - )Group\b/gm, '$1AffinityGroupElement')
  output = output.replace(/\blet groups: \[Group\]/g, 'let groups: [AffinityGroupElement]')

  // `Event` is too generic and shadows NSEvent — rename to ProtocolEvent.
  output = output.replace(/^(struct |\/\/ MARK: - )Event:/gm, '$1ProtocolEvent:')
  output = output.replace(/^(struct |\/\/ MARK: - )Event\b(?! *[A-Z])/gm, '$1ProtocolEvent')

  // `Record` is too generic (CoreData, etc.) — rename to CaseLinkRecord.
  // Only rename standalone `Record` type, not types that start with Record (e.g., RecordNotesEnvelope).
  output = output.replace(/^(struct |\/\/ MARK: - )Record:/gm, '$1CaseLinkRecord:')
  output = output.replace(/^(struct |\/\/ MARK: - )Record\b(?! *[A-Z])/gm, '$1CaseLinkRecord')
  output = output.replace(/\blet records: \[Record\]/g, 'let records: [CaseLinkRecord]')

  // `Report` is too generic — rename to CaseLinkReport (used in report-case link context).
  // Only rename standalone `Report` type, not types that start with Report (e.g., ReportResponse).
  output = output.replace(/^(struct |\/\/ MARK: - )Report:/gm, '$1CaseLinkReport:')
  output = output.replace(/^(struct |\/\/ MARK: - )Report\b(?! *[A-Z])/gm, '$1CaseLinkReport')
  output = output.replace(/\blet reports: \[Report\]/g, 'let reports: [CaseLinkReport]')

  // `Location` shadows CoreLocation types — rename to EventLocation.
  output = output.replace(/^(struct |\/\/ MARK: - )Location:/gm, '$1EventLocation:')
  output = output.replace(/^(struct |\/\/ MARK: - )Location\b(?! *[A-Z])/gm, '$1EventLocation')
  output = output.replace(/\blet location: Location\?/g, 'let location: EventLocation?')

  // `Value` shadows Swift generic Value type parameter — rename to FieldValue.
  output = output.replace(/^(enum |\/\/ MARK: - )Value:/gm, '$1FieldValue:')
  output = output.replace(/^(enum |\/\/ MARK: - )Value\b(?! *[A-Z])/gm, '$1FieldValue')
  output = output.replace(/\bValue\.self\b/g, 'FieldValue.self')
  output = output.replace(/\blet defaultValue: Value\?/g, 'let defaultValue: FieldValue?')
  output = output.replace(/\blet value: Value\?/g, 'let value: FieldValue?')

  // `Detail` is too generic — rename to ErrorDetail (used inside ErrorResponse).
  output = output.replace(/^(struct |\/\/ MARK: - )Detail:/gm, '$1ErrorDetail:')
  output = output.replace(/^(struct |\/\/ MARK: - )Detail\b(?! *[A-Z])/gm, '$1ErrorDetail')
  output = output.replace(/\blet details: \[Detail\]\?/g, 'let details: [ErrorDetail]?')

  // `Category` shadows ObjC concept and would collide with iOS app's ReportCategory —
  // rename to ReportTypeCategory.
  output = output.replace(/^(enum |\/\/ MARK: - )Category:/gm, '$1ReportTypeCategory:')
  output = output.replace(/^(enum |\/\/ MARK: - )Category\b(?! *[A-Z])/gm, '$1ReportTypeCategory')
  output = output.replace(/\blet category: Category\b/g, 'let category: ReportTypeCategory')
  // Catch remaining property references to `Category` (e.g., `let type: Category?` in SharedMetadata)
  output = output.replace(/\b: Category\b/g, ': ReportTypeCategory')

  // `MediaEncryption` COLLIDES with linphonesw's own `MediaEncryption` enum, which the
  // iOS app imports — `LinphoneService` cannot name either one unqualified while both are
  // in scope, and the build fails outright. It comes from `sipTokenResponseSchema`'s
  // inline enum, where the property name is what gets promoted to a type name (#1659).
  output = output.replace(/^(enum |\/\/ MARK: - )MediaEncryption\b/gm, '$1SipMediaEncryption')
  output = output.replace(/\blet mediaEncryption: MediaEncryption\b/g, 'let mediaEncryption: SipMediaEncryption')

  // `Transport` is from the same schema and is far too generic to leave at the top level
  // of a module that also imports a SIP stack. Renamed for the same reason as `Value` and
  // `Category` above, before it collides rather than after.
  output = output.replace(/^(enum |\/\/ MARK: - )Transport\b(?! *[A-Z])/gm, '$1SipTransport')
  output = output.replace(/\blet transport: Transport\b/g, 'let transport: SipTransport')

  // `SIP` and `IceServer` likewise come from `sipTokenResponseSchema`'s nesting. Neither
  // collides today, but `SIP` names a whole protocol family rather than a response field,
  // and the hand-written iOS/Android models this will eventually replace (#1189) are
  // called SipAccountParams/SipIceServer.
  output = output.replace(/^(struct |\/\/ MARK: - )SIP\b(?![A-Za-z])/gm, '$1SipAccountParamsDTO')
  output = output.replace(/\blet sip: SIP\b(?![A-Za-z])/g, 'let sip: SipAccountParamsDTO')
  output = output.replace(/^(struct |\/\/ MARK: - )IceServer\b/gm, '$1SipIceServerDTO')
  output = output.replace(/\blet iceServers: \[IceServer\]/g, 'let iceServers: [SipIceServerDTO]')

  // `Operator` is near-identical to Swift keyword `operator` — rename to FieldOperator.
  output = output.replace(/^(enum |\/\/ MARK: - )Operator:/gm, '$1FieldOperator:')
  output = output.replace(/^(enum |\/\/ MARK: - )Operator\b(?! *[A-Z])/gm, '$1FieldOperator')
  output = output.replace(/\bshowWhenOperator: Operator\b/g, 'showWhenOperator: FieldOperator')

  // `CustomFieldDefinition` conflicts with the iOS app's local CustomField.swift model —
  // rename to ProtocolCustomFieldDefinition. Only match the standalone type declaration.
  output = output.replace(/^(struct |\/\/ MARK: - )CustomFieldDefinition\b(?![A-Z])/gm, '$1ProtocolCustomFieldDefinition')
  // …and every property referencing it: the custom-field list and report types hold it by
  // name (`REFERENCED_BY_NAME`), so `[CustomFieldDefinition]` must follow the rename.
  output = output.replace(/(: \[?)CustomFieldDefinition\b(?![A-Za-z])/g, '$1ProtocolCustomFieldDefinition')

  // Types that conflict with iOS app's local model files. The generated types have different
  // shapes from the local models (iOS app uses the local versions for API decoding).
  // Rename to Protocol-prefixed names so both can coexist in the same Swift module.

  // `ConversationStatus` conflicts with local Conversation.swift — same cases, local adds displayName.
  output = output.replace(/\bConversationStatus\b/g, 'ProtocolConversationStatus')

  // `ContactIdentifier` conflicts with local Contact.swift — different shape.
  output = output.replace(/\bContactIdentifier\b(?!Type)/g, 'ProtocolContactIdentifier')

  // `ContactSearchResponse` conflicts with local Contact.swift — different shape.
  output = output.replace(/\bContactSearchResponse\b(?!Contact)/g, 'ProtocolContactSearchResponse')

  // `ContactSummary` conflicts with local Contact.swift — different shape.
  output = output.replace(/\bContactSummary\b(?!Envelope)/g, 'ProtocolContactSummary')

  // `ContactTimelineResponse` conflicts with local Contact.swift — different shape.
  output = output.replace(/\bContactTimelineResponse\b(?!Contact)/g, 'ProtocolContactTimelineResponse')

  // `ActiveCallsResponse` conflicts with local Call.swift — different shape (uses CallRecordDTO).
  output = output.replace(/\bActiveCallsResponse\b/g, 'ProtocolActiveCallsResponse')

  // `CallHistoryResponse` conflicts with local Call.swift — different shape (uses CallRecordDTO, Int fields).
  output = output.replace(/\bCallHistoryResponse\b/g, 'ProtocolCallHistoryResponse')

  // Note: CaseInteraction and EvidenceListResponse are NOT renamed — the iOS app
  // uses the generated types directly (custom duplicates removed from CaseRecord.swift).

  // A wire `required` property. `required` is a Swift declaration modifier, so quicktype
  // escapes it with a name derived from the type and from every other name it has
  // allocated — `fieldRequired`, `sharedFielRequired`, `customFieldDefinitioRequired` —
  // and the same type's property is renamed whenever an unrelated schema shifts that
  // allocation (#878: `CustomFieldsBodyField.fieldRequired` became
  // `customFieldsBodyFieldRequired`). It is `fieldRequired` on every type. The escaped
  // name only ever appears as its own CodingKey case and declaration, so the rename is
  // keyed on the `= "required"` mapping and confined to identifiers it names.
  const escapedRequired = new Set(
    [...output.matchAll(/^\s+case (\w+) = "required"$/gm)].map(m => m[1]).filter(n => n !== 'fieldRequired'),
  )
  for (const name of escapedRequired) {
    output = output.replace(new RegExp(`\\b${name}\\b`, 'g'), 'fieldRequired')
  }

  // Clean up consecutive blank lines
  output = output.replace(/\n{3,}/g, '\n\n')

  assertNoSwiftShadowing(output)
  return output
}

/**
 * Names a generated top-level Swift type must never take: each is a
 * Foundation, SwiftUI or Swift standard-library type the iOS module uses. A
 * shadow does not fail where it is declared — it fails every unrelated use
 * (a generated `Bundle` broke `Bundle.main` in two untouched files with
 * "failed to produce diagnostic", #3133), so codegen refuses it here.
 */
const SWIFT_RESERVED_TYPE_NAMES = new Set([
  'Bundle', 'Data', 'Date', 'URL', 'UUID', 'Locale', 'Calendar', 'TimeZone', 'Notification', 'Timer',
  'Error', 'Result', 'Task', 'Set', 'Array', 'Dictionary', 'String', 'Int', 'Double', 'Bool', 'Character',
  'Alert', 'Group', 'Text', 'Image', 'Color', 'Font', 'Section', 'List', 'Form', 'Label', 'Button',
  'Toggle', 'Picker', 'Link', 'Menu', 'Tab', 'State', 'Binding', 'Environment', 'Animation', 'Transaction',
  'Event', 'Record', 'Value', 'Location', 'Range', 'Index', 'Element', 'Never', 'Void', 'Any', 'Type',
])

function assertNoSwiftShadowing(swift: string): void {
  const shadows = [...swift.matchAll(/^(?:struct|enum|class|typealias) (\w+)/gm)]
    .map(m => m[1])
    .filter(name => SWIFT_RESERVED_TYPE_NAMES.has(name))
  if (shadows.length > 0) {
    throw new Error(
      `Generated Swift types shadow built-in names: ${[...new Set(shadows)].join(', ')}. ` +
      'Name the schema (export it and add it to REFERENCED_BY_NAME) or add a rename above.',
    )
  }
}

/**
 * Serializers for the unions of "a string or one object".
 *
 * quicktype declares them as sealed classes with no serializer, so kotlinx
 * cannot read or write them: blast content (`Map<String, …>` of exactly this
 * union) failed to decode, and Android carried a hand-written blast model
 * instead (#3138). The JSON kind decides the variant. Other union shapes are
 * left as they are.
 */
export function addKotlinStringOrObjectSerializers(source: string): string {
  return source.replace(
    /^@Serializable\nsealed class (\w+) \{\n([\s\S]*?)\n\}$/gm,
    (declaration: string, name: string, body: string) => {
      const variants = [...body.matchAll(/class (\w+)\(val value: ([\w<>]+)\)/g)]
      const text = variants.find(([, , type]) => type === 'String')
      const object = variants.find(([, , type]) => type !== 'String')
      if (variants.length !== 2 || !text || !object || /[<>]|^(Boolean|Double|Long)$/.test(object[2])) {
        return declaration
      }
      const serializer = `${name}Serializer`
      return `@Serializable(with = ${serializer}::class)
sealed class ${name} {
${body}
}

object ${serializer} : KSerializer<${name}> {
    override val descriptor: SerialDescriptor = JsonElement.serializer().descriptor

    override fun deserialize(decoder: Decoder): ${name} {
        val input = decoder as JsonDecoder
        val element = input.decodeJsonElement()
        return if (element is JsonPrimitive && element.isString) {
            ${name}.${text[1]}(element.content)
        } else {
            ${name}.${object[1]}(input.json.decodeFromJsonElement(${object[2]}.serializer(), element))
        }
    }

    override fun serialize(encoder: Encoder, value: ${name}) {
        when (value) {
            is ${name}.${text[1]} -> encoder.encodeString(value.value)
            is ${name}.${object[1]} -> encoder.encodeSerializableValue(${object[2]}.serializer(), value.value)
        }
    }
}`
    },
  )
}

/**
 * Post-process Kotlin output:
 * 1. Replace package name
 * 2. Add default values for required fields that have defaults in JSON Schema.
 *    quicktype generates `val x: Boolean` for required fields with `"default": false`,
 *    but kotlinx.serialization needs `val x: Boolean = false` to deserialize
 *    responses that omit the field (common with Zod `.default()` fields).
 * 3. Add `= emptyList()` for required List<*> fields that have `"default": []`.
 */
function postProcessKotlin(
  raw: string,
  schemas: Array<{ name: string; schema: string }>,
): string {
  // A top-level array schema (`recoveryListSessionsResponseSchema`). quicktype's
  // kotlinx renderer aliases it to `JsonArray<T>`, but kotlinx's `JsonArray` is a
  // non-generic `List<JsonElement>` — the alias does not compile. The decoded type
  // is a plain list of the element class.
  const output = raw.replace(/^(typealias \w+ = )JsonArray<(\w+)>$/gm, '$1List<$2>')

  // Build a map of schema defaults: { TypeName: { fieldName: defaultValue } }
  const defaultsMap = new Map<string, Map<string, unknown>>()
  for (const { name, schema } of schemas) {
    try {
      const parsed = JSON.parse(schema)
      if (parsed.properties && parsed.required) {
        // Convert schema name to PascalCase type name (e.g., 'entityTypeDefinitionSchema' → 'EntityTypeDefinition')
        const typeName = name
          .replace(/Schema$/, '')
          .replace(/(^|_)(\w)/g, (_, _prefix, ch) => ch.toUpperCase())
        const fieldDefaults = new Map<string, unknown>()
        for (const [prop, def] of Object.entries(parsed.properties)) {
          const propDef = def as { default?: unknown }
          if (propDef.default !== undefined && parsed.required.includes(prop)) {
            fieldDefaults.set(prop, propDef.default)
          }
        }
        if (fieldDefaults.size > 0) {
          defaultsMap.set(typeName, fieldDefaults)
        }
      }
    } catch { /* skip non-JSON schemas */ }
  }

  // Apply defaults to Kotlin data class fields.
  // Match patterns like:
  //   val fieldName: Boolean,       → val fieldName: Boolean = false,
  //   val fieldName: Long,          → val fieldName: Long = 0,
  //   val fieldName: String,        → val fieldName: String = "",
  //   val fieldName: List<...>,     → val fieldName: List<...> = emptyList(),
  // Only within data class bodies for types that have defaults.

  // Build a map of enum types → { serialName: variant } for enum default injection
  const enumVariantMap = new Map<string, Map<string, string>>()
  const enumRegex = /^enum class (\w+)\(val value: String\) \{$/gm
  const variantRegex = /@SerialName\("(.+?)"\)\s+(\w+)\(".*?"\)/g
  let enumMatch: RegExpExecArray | null
  while ((enumMatch = enumRegex.exec(output)) !== null) {
    const enumName = enumMatch[1]
    const enumBlock = output.slice(enumMatch.index, output.indexOf('}', enumMatch.index + 1) + 1)
    const variants = new Map<string, string>()
    let varMatch: RegExpExecArray | null
    while ((varMatch = variantRegex.exec(enumBlock)) !== null) {
      variants.set(varMatch[1], varMatch[2]) // e.g., "case" → "Case"
    }
    enumVariantMap.set(enumName, variants)
  }

  // Build @SerialName → fieldName mapping for fields with renamed properties (e.g., hubId → hubID)
  let currentType: string | null = null
  let serialNameMap = new Map<string, string>() // serialName → fieldName for current class
  const lines = output.split('\n')
  const result: string[] = []

  // First pass: collect @SerialName mappings per class
  const classSerialNames = new Map<string, Map<string, string>>()
  let curClass: string | null = null
  let pendingSerialName: string | null = null
  for (const line of lines) {
    const classMatch = line.match(/^data class (\w+)\s*\(/)
    if (classMatch) curClass = classMatch[1]
    if (line.trim() === ')' || line.trim() === ') {') curClass = null

    if (curClass) {
      const snMatch = line.match(/@SerialName\("(.+?)"\)/)
      if (snMatch) {
        pendingSerialName = snMatch[1]
      } else if (pendingSerialName) {
        const fMatch = line.match(/^\s+val (\w+):/)
        if (fMatch) {
          getOrCreateMap(classSerialNames, curClass).set(fMatch[1], pendingSerialName) // hubID → hubId
        }
        pendingSerialName = null
      }
    }
  }

  // Second pass: inject defaults
  currentType = null
  for (const line of lines) {
    // Track which data class we're inside
    const classMatch = line.match(/^data class (\w+)\s*\(/)
    if (classMatch) {
      currentType = classMatch[1]
      serialNameMap = classSerialNames.get(currentType) ?? new Map()
    }
    if (line.trim() === ')' || line.trim() === ') {') {
      currentType = null
    }

    // Check if this line is a field declaration that needs a default
    const defaults = currentType ? defaultsMap.get(currentType) : undefined
    if (defaults) {
      // Match: val fieldName: Type,  OR  val fieldName: Type
      const fieldMatch = line.match(/^(\s+val )(\w+)(: .+?)(,?\s*)$/)
      if (fieldMatch) {
        const [, prefix, fieldName, typeDecl, suffix] = fieldMatch
        // Look up default using: fieldName, snake_case(fieldName), or @SerialName mapping
        const jsonPropName = serialNameMap.get(fieldName) // e.g., hubID → hubId
        const defaultVal = defaults.get(fieldName)
          ?? defaults.get(fieldName.replace(/[A-Z]/g, m => '_' + m.toLowerCase()))
          ?? (jsonPropName ? defaults.get(jsonPropName) : undefined)
        if (defaultVal !== undefined && !typeDecl.includes('=')) {
          // Determine the Kotlin default expression
          let kotlinDefault: string | undefined
          if (typeof defaultVal === 'boolean') {
            kotlinDefault = String(defaultVal)
          } else if (typeof defaultVal === 'number') {
            if (typeDecl.includes('Long')) {
              kotlinDefault = `${defaultVal}L`
            } else if (typeDecl.includes('Double') || typeDecl.includes('Float')) {
              kotlinDefault = Number.isInteger(defaultVal) ? `${defaultVal}.0` : String(defaultVal)
            } else {
              kotlinDefault = String(defaultVal)
            }
          } else if (typeof defaultVal === 'string') {
            const typeOnly = typeDecl.replace(/^:\s*/, '').replace(/[,\s].*$/, '')
            if (typeOnly === 'String' || typeOnly === 'String?') {
              kotlinDefault = `"${defaultVal}"`
            } else {
              // Try to map string default to enum variant
              const variants = enumVariantMap.get(typeOnly)
              if (variants?.has(defaultVal)) {
                kotlinDefault = `${typeOnly}.${variants.get(defaultVal)}`
              }
              // else: skip — can't inject default for unknown types
            }
          } else if (Array.isArray(defaultVal) && defaultVal.length === 0) {
            kotlinDefault = 'emptyList()'
          }
          if (kotlinDefault !== undefined) {
            result.push(`${prefix}${fieldName}${typeDecl} = ${kotlinDefault}${suffix}`)
            continue
          }
        }
      }
    }

    result.push(line)
  }

  // Reorder data class constructor params: fields without defaults before fields with defaults.
  // Kotlin requires non-default params to precede default params in constructors.
  return addKotlinStringOrObjectSerializers(reorderKotlinConstructorParams(result.join('\n')))
}

/**
 * Reorder Kotlin data class constructor parameters so that fields without
 * default values come before fields with default values.
 *
 * Handles @SerialName annotations that precede field declarations by
 * treating annotation+field as a single logical unit.
 */
function reorderKotlinConstructorParams(output: string): string {
  const lines = output.split('\n')
  const result: string[] = []
  let i = 0

  while (i < lines.length) {
    const classMatch = lines[i].match(/^data class \w+\s*\(/)
    if (!classMatch) {
      result.push(lines[i])
      i++
      continue
    }

    // Found a data class — collect all constructor param lines
    result.push(lines[i]) // push the "data class Foo (" line
    i++

    // Collect field entries (each entry may be annotation + field line)
    type FieldEntry = { lines: string[]; hasDefault: boolean }
    const fields: FieldEntry[] = []
    let pendingAnnotation: string | null = null

    while (i < lines.length) {
      const line = lines[i]
      const trimmed = line.trim()

      // End of constructor
      if (trimmed === ')' || trimmed === ') {') {
        // Reorder: non-default fields first, then default fields (stable within each group)
        const noDefault = fields.filter(f => !f.hasDefault)
        const withDefault = fields.filter(f => f.hasDefault)
        const reordered = [...noDefault, ...withDefault]

        // Output reordered fields, fixing trailing commas
        for (let j = 0; j < reordered.length; j++) {
          const entry = reordered[j]
          for (let k = 0; k < entry.lines.length; k++) {
            let fieldLine = entry.lines[k]
            // Fix trailing comma on the last field's last line
            if (j === reordered.length - 1 && k === entry.lines.length - 1) {
              fieldLine = fieldLine.replace(/,(\s*)$/, '$1')
            }
            // Ensure non-last fields have trailing comma
            if (j < reordered.length - 1 && k === entry.lines.length - 1) {
              if (!fieldLine.trimEnd().endsWith(',')) {
                fieldLine = fieldLine.replace(/(\s*)$/, ',$1')
              }
            }
            result.push(fieldLine)
          }
        }
        result.push(line) // push the closing ")" or ") {"
        i++
        break
      }

      // @SerialName annotation line (precedes a val declaration)
      if (trimmed.startsWith('@SerialName(')) {
        pendingAnnotation = line
        i++
        continue
      }

      // Field declaration line
      const fieldMatch = trimmed.match(/^val \w+:/)
      if (fieldMatch) {
        const hasDefault = /=\s*.+/.test(trimmed.replace(/,\s*$/, ''))
        const entryLines = pendingAnnotation ? [pendingAnnotation, line] : [line]
        fields.push({ lines: entryLines, hasDefault })
        pendingAnnotation = null
        i++
        continue
      }

      // Blank line inside constructor — skip (reordering normalizes spacing)
      if (trimmed === '') {
        i++
        continue
      }

      // Other content inside constructor — preserve as-is
      result.push(line)
      i++
    }
  }

  return result.join('\n')
}

/**
 * UniFFI Swift bindings for packages/crypto. The iOS target compiles these into the SAME
 * module as the generated protocol Types.swift, so a protocol type that shares a name with
 * a UniFFI type is an "invalid redeclaration" / "ambiguous for type lookup" build error
 * (PR #1088: protocol `SigchainLink` vs UniFFI `SigchainLink`). Kotlin is unaffected: the
 * UniFFI Kotlin bindings live in `org.llamenos.core`, protocol types in `org.llamenos.protocol`.
 */
const UNIFFI_SWIFT_BINDINGS = resolve(__dirname, '../../crypto/bindings/swift/LlamenosCore.swift')

/** Top-level nominal type names declared in a Swift source file. */
function swiftTopLevelTypeNames(source: string): Set<string> {
  const names = new Set<string>()
  const decl = /^(?:public |internal |fileprivate |private )?(?:final )?(?:struct|enum|class|protocol|typealias|actor) ([A-Za-z_][A-Za-z0-9_]*)/gm
  for (const match of source.matchAll(decl)) names.add(match[1])
  return names
}

/**
 * Fail codegen when a generated Swift protocol type collides with a UniFFI type. Fix a
 * collision at the schema (rename the export so every platform gets the same distinct name),
 * not with a Swift-only rename.
 */
function assertNoUniffiSwiftCollisions(swiftContent: string): void {
  if (!existsSync(UNIFFI_SWIFT_BINDINGS)) {
    console.error(`UniFFI Swift bindings not found at ${UNIFFI_SWIFT_BINDINGS} — cannot check for type collisions.`)
    process.exit(1)
  }
  const uniffiNames = swiftTopLevelTypeNames(readFileSync(UNIFFI_SWIFT_BINDINGS, 'utf-8'))
  const collisions = [...swiftTopLevelTypeNames(swiftContent)].filter((name) => uniffiNames.has(name)).sort()
  if (collisions.length > 0) {
    console.error(`SWIFT TYPE COLLISION: generated protocol types share a name with UniFFI types in LlamenosCore.swift: ${collisions.join(', ')}`)
    console.error('Both compile into the iOS module, so the iOS build fails. Rename the Zod schema export in packages/protocol/schemas/.')
    process.exit(1)
  }
}

/**
 * In normal mode: write content to outputPath.
 * In --check mode: compare content to existing file; exit 1 if different.
 */
function writeOrCheck(outputPath: string, content: string): void {
  if (CHECK_MODE) {
    if (!existsSync(outputPath)) {
      console.error(`DRIFT DETECTED: ${outputPath} does not exist.`)
      console.error('Run: bun run codegen')
      process.exit(1)
    }
    const existing = readFileSync(outputPath, 'utf-8')
    if (existing !== content) {
      console.error(`DRIFT DETECTED: ${outputPath} is out of sync with schemas.`)
      console.error('Run: bun run codegen')
      process.exit(1)
    }
  } else {
    writeFileSync(outputPath, content)
  }
}

async function main() {
  // Build schema registry from Zod schemas
  const registry = getSchemaRegistry()
  console.log(`Found ${registry.length} schemas from Zod registry`)

  // Convert registry entries to JSON strings for quicktype
  const strippedSchemas = unifyArrayBounds(registry).map(({ name, jsonSchema }) => ({
    name,
    schema: JSON.stringify(stripAdditionalProperties(jsonSchema)),
  }))

  // Deduplicate identical anonymous inline objects into shared $defs
  const allSchemas = deduplicateAnonymousSchemas(strippedSchemas)

  // Build integer field maps for type post-processing
  const { perType: integerPerType, alwaysInt: integerAlwaysInt } = buildIntegerFieldMaps(allSchemas)
  const totalIntFields = [...integerPerType.values()].reduce((n, s) => n + s.size, 0)
  console.log(`Found ${totalIntFields} integer fields across ${integerPerType.size} schemas (${integerAlwaysInt.size} always-integer)`)

  // Read crypto labels
  const cryptoLabelsData = JSON.parse(readFileSync(CRYPTO_LABELS_FILE, 'utf-8'))
  const cryptoLabels = cryptoLabelsData.labels as Record<string, string>
  console.log(`Found ${Object.keys(cryptoLabels).length} crypto labels`)

  // Generate for Swift and Kotlin (TypeScript consumers use z.infer<> directly)
  const [swiftLines, kotlinLines] = await Promise.all([
    generateForLanguage('swift', allSchemas, {
      'struct-or-class': 'struct',
      'swift-5-support': 'true',
      density: 'dense',
      'access-level': 'internal',
      'acronym-style': 'pascal',
      sendable: 'true',
    }),
    generateForLanguage('kotlin', allSchemas, {
      'just-types': 'true',
      framework: 'kotlinx',
      'acronym-style': 'pascal',
      package: 'org.llamenos.protocol',
    }),
  ])

  const header = '// Auto-generated by packages/protocol/tools/codegen.ts\n// Do not edit manually.\n\n'

  // Post-process Swift: strip convenience initializer extensions, fix integer types.
  // Sendable conformance is now handled by quicktype's sendable renderer option.
  let swiftOutput = stripSwiftConvenienceExtensions(swiftLines)
  swiftOutput = fixSwiftIntegerTypes(swiftOutput, integerPerType, integerAlwaysInt)
  const swiftContent = header + swiftOutput + '\n'
  assertNoUniffiSwiftCollisions(swiftContent)

  // Post-process Kotlin: inject defaults, fix integer types.
  // Package name is now handled by quicktype's package renderer option.
  let kotlinOutput = postProcessKotlin(kotlinLines.join('\n'), allSchemas)
  kotlinOutput = fixKotlinIntegerTypes(kotlinOutput, integerPerType, integerAlwaysInt)
  const kotlinContent = header + kotlinOutput + '\n'

  const tsCryptoContent = generateTypeScriptCryptoLabels(cryptoLabels)
  const swiftCryptoContent = generateSwiftCryptoLabels(cryptoLabels)
  const kotlinCryptoContent = generateKotlinCryptoLabels(cryptoLabels)
  const rustCryptoContent = generateRustCryptoLabels(cryptoLabels)
  const sealedConstants = sealedConstantSet()
  const swiftSealedContent = generateSwiftSealedConstants(sealedConstants)
  const kotlinSealedContent = generateKotlinSealedConstants(sealedConstants)
  const shippedRoles = shippedRoleBundles()
  const swiftShippedRolesContent = generateSwiftShippedRoles(shippedRoles)
  const kotlinShippedRolesContent = generateKotlinShippedRoles(shippedRoles)

  // Write generated files (or check for drift in --check mode)
  if (!CHECK_MODE) {
    for (const dir of ['swift', 'kotlin', 'rust']) {
      mkdirSync(join(GENERATED_DIR, dir), { recursive: true })
    }
  }

  // TypeScript crypto labels go to packages/shared/ (not gitignored — consumed directly by TS imports)
  const TS_CRYPTO_LABELS_OUTPUT = resolve(__dirname, '../../shared/crypto-labels.ts')
  writeOrCheck(TS_CRYPTO_LABELS_OUTPUT, tsCryptoContent)

  writeOrCheck(join(GENERATED_DIR, 'swift', 'Types.swift'), swiftContent)
  writeOrCheck(join(GENERATED_DIR, 'swift', 'CryptoLabels.swift'), swiftCryptoContent)
  writeOrCheck(join(GENERATED_DIR, 'kotlin', 'Types.kt'), kotlinContent)
  writeOrCheck(join(GENERATED_DIR, 'kotlin', 'CryptoLabels.kt'), kotlinCryptoContent)
  writeOrCheck(join(GENERATED_DIR, 'swift', 'SealedConstants.swift'), swiftSealedContent)
  writeOrCheck(join(GENERATED_DIR, 'kotlin', 'SealedConstants.kt'), kotlinSealedContent)
  writeOrCheck(join(GENERATED_DIR, 'swift', 'ShippedRoles.swift'), swiftShippedRolesContent)
  writeOrCheck(join(GENERATED_DIR, 'kotlin', 'ShippedRoles.kt'), kotlinShippedRolesContent)
  writeOrCheck(join(GENERATED_DIR, 'rust', 'crypto_labels.rs'), rustCryptoContent)

  if (CHECK_MODE) {
    console.log('Check passed: generated files are up-to-date.')
  } else {
    console.log('Generated:')
    console.log('  packages/shared/crypto-labels.ts')
    console.log('  swift/Types.swift + CryptoLabels.swift + SealedConstants.swift + ShippedRoles.swift')
    console.log('  kotlin/Types.kt + CryptoLabels.kt + SealedConstants.kt + ShippedRoles.kt')
    console.log('  rust/crypto_labels.rs')
  }
}

main()
