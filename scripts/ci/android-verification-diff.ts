/**
 * What a regeneration of Gradle's verification-metadata.xml changed (#4259).
 *
 *   bun scripts/ci/android-verification-diff.ts <committed.xml> <regenerated.xml>
 *
 * Exit 0: only artifacts added or removed, which is what a dependency bump does.
 * Exit 1: a file recorded before is now accepted with a checksum it did not have. A
 *         published version does not change, so this is a finding, not an update.
 *
 * A file it cannot read in full throws: an artifact skipped here would be accepted unseen.
 */
import { readFileSync } from 'node:fs'

/** Accepted sha256 values, keyed by `group:name:version file`. */
export type Checksums = Map<string, Set<string>>

const COMPONENT = /<component group="([^"]*)" name="([^"]*)" version="([^"]*)"[^>]*>([\s\S]*?)<\/component>/g
const ARTIFACT = /<artifact name="([^"]*)">([\s\S]*?)<\/artifact>/g
const ACCEPTED = /<(?:sha256|also-trust) value="([0-9a-f]{64})"/g

const occurrences = (text: string, part: string): number => text.split(part).length - 1

export function checksums(xml: string): Checksums {
  const out: Checksums = new Map()
  let components = 0
  let artifacts = 0
  for (const [, group, name, version, body] of xml.matchAll(COMPONENT)) {
    components++
    for (const [, file, hashes] of body.matchAll(ARTIFACT)) {
      artifacts++
      const key = `${group}:${name}:${version} ${file}`
      const values = [...hashes.matchAll(ACCEPTED)].map((m) => m[1])
      if (!hashes.includes('<sha256 ') || values.length === 0) throw new Error(`no sha256 for ${key}`)
      out.set(key, new Set([...(out.get(key) ?? []), ...values]))
    }
  }
  if (artifacts === 0 || components !== occurrences(xml, '<component ') || artifacts !== occurrences(xml, '<artifact ')) {
    throw new Error('verification metadata is not in the layout Gradle writes: not every entry could be read')
  }
  return out
}

function main([committedPath, regeneratedPath]: string[]): number {
  const committed = checksums(readFileSync(committedPath, 'utf8'))
  const regenerated = checksums(readFileSync(regeneratedPath, 'utf8'))

  const added = [...regenerated.keys()].filter((k) => !committed.has(k))
  const removed = [...committed.keys()].filter((k) => !regenerated.has(k))
  const changed = [...regenerated].flatMap(([key, values]) => {
    const recorded = committed.get(key)
    return recorded && [...values].some((v) => !recorded.has(v)) ? [{ key, recorded, values }] : []
  })

  console.log(`verification-metadata.xml: ${added.length} added, ${removed.length} removed, ${changed.length} changed`)
  for (const key of added) console.log(`  + ${key}`)
  for (const key of removed) console.log(`  - ${key}`)
  for (const { key, recorded, values } of changed) {
    console.log(`  CHANGED ${key}\n    recorded:   ${[...recorded].join(' ')}\n    downloaded: ${[...values].join(' ')}`)
  }
  if (changed.length === 0) return 0
  console.error(
    '\nA checksum changed for a file that was already recorded. The committed metadata was left as it was.\n' +
      'Do not accept the new value until you have checked it against the publisher (apps/android/README.md).',
  )
  return 1
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
