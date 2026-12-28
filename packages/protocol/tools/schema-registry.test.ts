// @suite: repo
/**
 * A file response's tier may carry no header (#4110), and Swift and Kotlin still
 * get ONE tier type: a second one renamed the `Header` the mobile clients import.
 *
 *   bun test packages/protocol/tools/schema-registry.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { getSchemaRegistry, unifyArrayBounds, type SchemaRegistryEntry } from './schema-registry'

type Tier = { properties: { headers: { minItems?: number } } }
const schemaOf = (entries: SchemaRegistryEntry[], name: string) => {
  const { $schema: _dialect, ...body } = entries.find(e => e.name === name)!.jsonSchema as Record<string, unknown>
  return body as { properties: Record<string, Tier> }
}

describe('unifyArrayBounds', () => {
  const registry = getSchemaRegistry()
  const unified = unifyArrayBounds(registry)

  test('the response schema says a tier may have no header, and a submitted one may not', () => {
    for (const tier of ['summary', 'file']) {
      expect(schemaOf(registry, 'SealedFileResponse').properties[tier]!.properties.headers.minItems).toBeUndefined()
      expect(schemaOf(registry, 'InitSealedFileBody').properties[tier]!.properties.headers.minItems).toBe(1)
    }
  })

  test('both generate the one SealedTier type', () => {
    const sealedTier = schemaOf(registry, 'SealedTier') as unknown
    for (const name of ['SealedFileResponse', 'InitSealedFileBody']) {
      for (const tier of ['summary', 'file']) expect(schemaOf(unified, name).properties[tier] as unknown).toEqual(sealedTier)
    }
  })

  test('a tier that differs in more than its bounds keeps its own shape', () => {
    // A hub-value tier is tier 4 only.
    expect(schemaOf(unified, 'HubTier')).toEqual(schemaOf(registry, 'HubTier'))
  })
})
