/**
 * Prove, from the INSTALLER itself, that no Linux desktop package ships the GStreamer plugin
 * Tauri's bundler embeds (#3976).
 *
 *   bun scripts/release/check-linux-asset-plugin.ts <installer>...
 *   bun scripts/release/check-linux-asset-plugin.ts --find <dir>
 *
 * strip-linux-asset-plugin.ts takes it out of the .deb and .rpm. This unpacks each installer and
 * fails if anything named `libgsttauri*`, or anything in the app's private GStreamer plugin
 * directory, is in it, wherever a later bundler puts it.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { BINARY, findInstallers, PRODUCT, unpack, walk } from './check-desktop-voice-artifact'

/** Where the bundler puts the plugin in a .deb or .rpm. */
export const PLUGIN_DIR = `usr/lib/${PRODUCT}/gstreamer-1.0`
export const PLUGIN_PATH = `${PLUGIN_DIR}/libgsttauriasset.so`

/** What is wrong with an unpacked installer; empty when nothing is. */
export function checkTree(root: string): string[] {
  const files = walk(root).map((path) => relative(root, path).split('\\').join('/'))
  // An unpack that produced nothing would otherwise hold no plugin and pass.
  if (!files.some((rel) => rel.endsWith(`usr/bin/${BINARY}`))) return [`no usr/bin/${BINARY} in the unpacked installer`]
  return files
    .filter((rel) => /^libgsttauri/i.test(basename(rel)) || rel.includes(`${PLUGIN_DIR}/`))
    .map((rel) => `ships ${rel}`)
}

export function checkInstaller(installer: string): string[] {
  const root = mkdtempSync(join(tmpdir(), 'asset-plugin-'))
  try {
    const dest = join(root, 'root')
    mkdirSync(dest)
    unpack(installer, dest)
    return checkTree(dest)
  } catch (e) {
    return [(e as Error).message]
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function main(): void {
  const args = process.argv.slice(2)
  const [flag, dir] = args
  const installers = flag === '--find' && dir ? findInstallers(dir) : args
  if (installers.length === 0 || installers.some((i) => !existsSync(i))) {
    console.error('usage: check-linux-asset-plugin.ts <installer>... | --find <dir>')
    process.exit(2)
  }
  let failed = 0
  for (const installer of installers) {
    const problems = checkInstaller(installer)
    console.log(`${problems.length ? 'FAIL' : 'PASS'} ${basename(installer)} — no prebuilt asset GStreamer plugin`)
    for (const p of problems) console.log(`  FAIL  ${p}`)
    if (problems.length) failed++
  }
  if (failed) process.exit(1)
}

if (import.meta.main) main()
