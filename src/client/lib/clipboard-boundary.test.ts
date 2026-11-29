/**
 * Guards the clipboard boundary (#3169): the app writes the system clipboard in
 * exactly one way — `useSensitiveCopy` → `platform.copySensitiveText` → the Rust
 * `clipboard_copy_sensitive` command, which marks the clip local-only where the OS
 * can and expires it.
 *
 * A direct `navigator.clipboard.writeText` from the webview is a clip with none of
 * that: it syncs to other devices and sits there until something else is copied.
 * A new copy button written the obvious way would silently reintroduce that for a
 * recovery key or a decrypted note, so this fails on it. Static reads of the real
 * sources: the property under test lives in the files themselves.
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '..')

/** Every non-test source file under `src/client`. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(full)
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

/** The code of a file, with comments removed so prose that names an API is not a use of it. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** Every route by which webview code could put text on the system clipboard itself. */
const DIRECT_CLIPBOARD_WRITES: ReadonlyArray<readonly [string, RegExp]> = [
  ['navigator.clipboard', /\bnavigator\s*\.\s*clipboard\b/],
  ["document.execCommand('copy')", /execCommand\s*\(\s*['"`](?:copy|cut)['"`]/],
  ['ClipboardItem', /\bClipboardItem\b/],
  ['the Tauri clipboard plugin', /@tauri-apps\/plugin-clipboard-manager/],
]

const rel = (file: string) => path.relative(SRC, file)

describe('clipboard boundary (#3169)', () => {
  const files = sourceFiles(SRC)

  it('scans the real source tree', () => {
    expect(files.length).toBeGreaterThan(100)
    expect(files.map(rel)).toContain(path.join('lib', 'use-sensitive-copy.ts'))
  })

  for (const [name, pattern] of DIRECT_CLIPBOARD_WRITES) {
    it(`no source writes the clipboard through ${name}`, () => {
      const offenders = files.filter((f) => pattern.test(code(f))).map(rel)
      expect(offenders).toEqual([])
    })
  }

  it('only the copy hook calls platform.copySensitiveText', () => {
    const callers = files
      .filter((f) => /\bcopySensitiveText\b/.test(code(f)))
      .map(rel)
      .sort()
    expect(callers).toEqual([path.join('lib', 'platform.ts'), path.join('lib', 'use-sensitive-copy.ts')].sort())
  })

  it('the IPC command is invoked only from platform.ts', () => {
    const invokers = files.filter((f) => /clipboard_copy_sensitive/.test(code(f))).map(rel)
    expect(invokers).toEqual([path.join('lib', 'platform.ts')])
  })
})
