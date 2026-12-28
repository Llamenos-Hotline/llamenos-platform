import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupTmpDirs, tmpDir } from '../helpers/tmp'

/**
 * The operator docs say `deploy/docker/check-legacy-env.sh` names every retired setting
 * that still has a value, and each prints a table of those settings. #4106 added two rows
 * to one table and to neither the other nor the script, so the check passed an `.env`
 * whose registry login had stopped working. The script and both tables are one list.
 *
 * This lives here, not beside the script's own tests, because a docs-only change skips
 * those: the three files are inputs of this group (split/narrow-inputs.ts), so an edit to
 * any one of them runs it.
 */

const ROOT = process.cwd()
const SCRIPT = join(ROOT, 'deploy/docker/check-legacy-env.sh')
const DOCS = ['docs/OPERATOR_HANDBOOK.md', 'site/src/content/docs/en/deploy/self-hosting.md']

type Renames = Record<string, string>

/** old -> new from the first markdown table headed `| Old name | Rename to |`. */
function documentedRenames(markdown: string): Renames {
  const lines = markdown.split('\n')
  const header = lines.findIndex((l) => /^\| Old name \| Rename to \|/.test(l))
  if (header < 0) throw new Error('no "Old name | Rename to" table: the check must not pass vacuously')
  const renames: Renames = {}
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break
    const row = /^\| `([A-Z0-9_]+)` \| `([A-Z0-9_]+)` \|/.exec(line)
    if (!row) throw new Error(`unreadable rename row: ${line}`)
    renames[row[1]!] = row[2]!
  }
  return renames
}

/** old -> new from the script's own table. */
function scriptRenames(script: string): Renames {
  const table = /^RENAMES='([^']+)'$/m.exec(script)?.[1]
  if (!table) throw new Error('no RENAMES table in the script: the check must not pass vacuously')
  return Object.fromEntries(table.split('\n').map((line) => line.split(' ').slice(0, 2) as [string, string]))
}

afterAll(cleanupTmpDirs)

describe('the documented rename tables and check-legacy-env.sh are one list', () => {
  const inScript = scriptRenames(readFileSync(SCRIPT, 'utf8'))

  it.each(DOCS)('%s lists exactly the settings the script checks', (doc) => {
    expect(documentedRenames(readFileSync(join(ROOT, doc), 'utf8'))).toEqual(inScript)
  })

  it.each(DOCS)('every setting %s lists is caught by running the script', (doc) => {
    const env = join(tmpDir('legacy-env-docs-'), '.env')
    for (const [oldName, newName] of Object.entries(documentedRenames(readFileSync(join(ROOT, doc), 'utf8')))) {
      writeFileSync(env, `${oldName}=placeholder\n`)
      const r = spawnSync('bash', [SCRIPT, env], { encoding: 'utf8' })
      expect(r.status, oldName).toBe(1)
      expect(r.stderr).toContain(`${oldName} is set in ${env} but is no longer read: rename it to ${newName}`)
    }
  })

  it.each(DOCS)('MUTATION: a row dropped from %s, or added to it, no longer matches', (doc) => {
    const text = readFileSync(join(ROOT, doc), 'utf8')
    const row = text.split('\n').find((l) => l.startsWith('| `GHCR_TOKEN` |'))!
    expect(documentedRenames(text.replace(`${row}\n`, ''))).not.toEqual(inScript)
    expect(documentedRenames(text.replace(row, `${row}\n| \`OLD_NAME\` | \`NEW_NAME\` |`))).not.toEqual(inScript)
  })
})
