/**
 * Account for the binaries in the Linux desktop packages, from the INSTALLER itself (#3976).
 *
 *   bun scripts/release/check-linux-asset-plugin.ts <installer>...
 *   bun scripts/release/check-linux-asset-plugin.ts --find <dir>
 *
 * Tauri's bundler copies a GStreamer plugin the Tauri project prebuilds into every .deb and .rpm,
 * and has no option to leave it out. It is never loaded (desktop-asset-protocol.test.ts keeps
 * `protocol-asset` off), so it ships, pinned: linux-asset-plugin.cdx.json names the upstream file
 * and its sha256, and the release SBOM records that same component.
 *
 * Fails if:
 *  - any `libgsttauri*` is not the pinned file at the pinned path;
 *  - a .deb does not carry it, which would make the SBOM record false;
 *  - a .deb or .rpm holds an ELF file other than the app, the pinned plugin, and the staged
 *    liblinphone libraries with the bytes their manifests record.
 * An AppImage also carries the system libraries linuxdeploy copies in, so only the first rule
 * applies to it.
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { BINARY, findInstallers, PRODUCT, unpack, walk } from './check-desktop-voice-artifact'
import { MANIFEST, parseManifest, PLUGIN_MANIFEST } from './stage-linphone-runtime'

const pin = JSON.parse(readFileSync(join(import.meta.dir, 'linux-asset-plugin.cdx.json'), 'utf8')) as {
  hashes: [{ alg: 'SHA-256'; content: string }]
}
const PLUGIN_SHA256 = pin.hashes[0].content
/** Where the bundler puts the plugin in a .deb or .rpm. */
export const PLUGIN_PATH = `usr/lib/${PRODUCT}/gstreamer-1.0/libgsttauriasset.so`
export const SDK_DIR = `usr/lib/${PRODUCT}/linphone-sdk`

export type PackageType = 'deb' | 'rpm' | 'AppImage'

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

function isElf(path: string): boolean {
  const magic = Buffer.alloc(4)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, magic, 0, 4, 0)
  } finally {
    closeSync(fd)
  }
  return magic.toString('latin1') === '\x7fELF'
}

/** File name to sha256 of every liblinphone library and plugin the installer's manifests list. */
function stagedLibraries(root: string): Map<string, string> {
  return new Map([MANIFEST, PLUGIN_MANIFEST].flatMap((file) => [...parseManifest(readFileSync(join(root, SDK_DIR, file), 'utf8'))]))
}

/** What is wrong with an unpacked installer; empty when nothing is. */
export function checkTree(root: string, type: PackageType, pluginSha256 = PLUGIN_SHA256): string[] {
  const files = walk(root)
    .filter((path) => lstatSync(path).isFile())
    .map((path) => ({ path, rel: relative(root, path) }))
  // An unpack that produced nothing would otherwise hold nothing unaccounted for, and pass.
  const app = `usr/bin/${BINARY}`
  if (!files.some(({ rel }) => rel.endsWith(app))) return [`no ${app} in the unpacked installer`]

  const staged = type === 'AppImage' ? new Map<string, string>() : stagedLibraries(root)
  const problems: string[] = []
  for (const { path, rel } of files) {
    const tauriPlugin = basename(rel).startsWith('libgsttauri')
    if (!tauriPlugin && (type === 'AppImage' || rel === app || !isElf(path))) continue
    const expected = rel === PLUGIN_PATH ? pluginSha256 : rel.startsWith(`${SDK_DIR}/lib/`) ? staged.get(basename(rel)) : undefined
    const actual = sha256(path)
    if (actual !== expected) problems.push(`unaccounted binary ${rel} (sha256 ${actual})`)
  }
  if (type === 'deb' && !files.some(({ rel }) => rel === PLUGIN_PATH)) {
    problems.push(`no ${PLUGIN_PATH}: if the bundler no longer ships it, remove the pin and the SBOM step`)
  }
  return problems
}

export function checkInstaller(installer: string): string[] {
  const type = /\.(deb|rpm|AppImage)$/.exec(installer)?.[1] as PackageType | undefined
  if (!type) return [`not a Linux installer: ${installer}`]
  const root = mkdtempSync(join(tmpdir(), 'asset-plugin-'))
  try {
    unpack(installer, root)
    return checkTree(root, type)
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
    console.log(`${problems.length ? 'FAIL' : 'PASS'} ${basename(installer)} — every binary accounted for`)
    for (const p of problems) console.log(`  FAIL  ${p}`)
    if (problems.length) failed++
  }
  if (failed) process.exit(1)
}

if (import.meta.main) main()
