// @suite: repo
/**
 * Neither mobile client may declare its own copy of a blast response (#3138).
 *
 * The `{ blast }` envelope, the blast row, its delivery counts and the subscriber
 * counts are generated from `packages/protocol/schemas/blasts.ts`. A hand-written
 * model beside a generated one drifts silently: iOS once decoded subscriber counts
 * the server never sent, so the numbers simply did not appear.
 *
 * A hand-written model is recognised by what it decodes, not by its name: a
 * serialisable type with a property that only a blast response has.
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(import.meta.dir, '..')

const RESPONSE_ONLY = ['blast', 'blasts', 'targetChannels', 'totalRecipients', 'byChannel']

function sources(dir: string, suffix: string, skip: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith(suffix) && !path.split('/').includes(skip))
    .map((path) => join(ROOT, dir, path))
}

const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '')

/** The text from the bracket at `open` to its match. */
function block(source: string, open: number, pair: '{}' | '()'): string {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === pair[0]) depth++
    else if (source[i] === pair[1] && --depth === 0) return source.slice(open, i + 1)
  }
  return source.slice(open)
}

const SWIFT_MODEL = /\b(?:struct|class)\s+(\w+)\s*(?:<[^>{]*>)?\s*:\s*[^{]*\b(?:Codable|Decodable)\b[^{]*\{/g
const KOTLIN_MODEL = /@Serializable(?:\([^)]*\))?\s+(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:internal|private|public)\s+)?(?:data\s+)?class\s+(\w+)[^({]*\(/g

/** `Type.property` for every serialisable type in `source` that restates a blast response. */
function restated(source: string, language: 'swift' | 'kotlin'): string[] {
  const text = withoutComments(source)
  const [model, pair] = language === 'swift' ? [SWIFT_MODEL, '{}' as const] : [KOTLIN_MODEL, '()' as const]
  return [...text.matchAll(model)].flatMap((match) => {
    const body = block(text, match.index + match[0].length - 1, pair)
    return RESPONSE_ONLY.filter((name) => new RegExp(`\\b(?:let|var|val)\\s+${name}\\s*:`).test(body))
      .map((name) => `${match[1]}.${name}`)
  })
}

const CLIENTS = [
  { language: 'swift', files: sources('apps/ios/Sources', '.swift', 'Generated') },
  { language: 'kotlin', files: sources('apps/android/app/src/main/java', '.kt', 'i18n') },
] as const

describe('blast responses are decoded with the generated types only', () => {
  for (const { language, files } of CLIENTS) {
    it(`no hand-written ${language} model restates one`, () => {
      expect(files.length).toBeGreaterThan(50)
      expect(
        files.flatMap((file) =>
          restated(readFileSync(file, 'utf8'), language).map((found) => `${relative(ROOT, file)}: ${found}`),
        ),
      ).toEqual([])
    })
  }

  // The detector has to fire on the models this replaced, or the two tests above prove nothing.
  it('recognises a hand-written Swift envelope and row', () => {
    expect(
      restated(
        `struct AppBlastEnvelope: Codable, Sendable { let blast: AppBlast }
         struct AppBlast: Codable { struct Inner { let a: Int } let targetChannels: [String] }
         final class Model { var blasts: [BlastResponse] = [] }`,
        'swift',
      ),
    ).toEqual(['AppBlastEnvelope.blast', 'AppBlast.targetChannels'])
  })

  it('recognises a hand-written Kotlin list and stats', () => {
    expect(
      restated(
        `@Serializable
         data class BlastsListResponse(val blasts: List<BlastItem>, val total: Int = 0)
         @Serializable data class BlastStats(val totalRecipients: Int = 0)
         data class BlastsUiState(val blasts: List<BlastResponse> = emptyList())`,
        'kotlin',
      ),
    ).toEqual(['BlastsListResponse.blasts', 'BlastStats.totalRecipients'])
  })
})
