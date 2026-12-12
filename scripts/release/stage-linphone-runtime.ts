/**
 * Stage the liblinphone runtime a desktop installer ships with in-app audio (#1770).
 *
 *   bun scripts/release/stage-linphone-runtime.ts <target> [--list]
 *
 * Reads the vendored, sha256-gated SDK (`scripts/fetch-linphone-sdk.sh <target>`)
 * and writes `apps/desktop/vendor/linphone-runtime/<target>/`:
 *
 *   resources/   laid out EXACTLY as the installed app's resource directory must
 *                look; `tauri.voice.<target>.conf.json` maps it to the resource root.
 *                  linphone-sdk/share/{belr,sounds,linphone}
 *                  linphone-sdk/NOTICES.md, linphone-sdk/licenses/*
 *                  linphone-sdk/BUNDLED-LIBRARIES.txt  (sha256 + name of every
 *                    statically linked library: the artifact check's import-closure set)
 *                  linphone-sdk/BUNDLED-PLUGINS.txt    (dynamically loaded plugins)
 *                  linphone-sdk/lib/mediastreamer/plugins/* (Windows)
 *                  <dll>…   (Windows: next to the .exe, where the loader looks first)
 *   appimage/    Linux only: manifest/dependency copy for AppImage's usr/lib
 *   appimage-nested/ Linux only: runtime copy for AppImage's resource plugin dir
 *   deb/         Linux only: nested plugins for deb/rpm's linphone-sdk resource dir
 *   lib/         Linux only: the shared libraries. The deb and rpm install them to
 *                /usr/lib/<productName>/linphone-sdk/lib and the AppImage to usr/lib;
 *                apps/desktop/build.rs gives the binary a RUNPATH covering both.
 *                They are not resources because linuxdeploy (the AppImage bundler)
 *                copies every library the binary needs into usr/lib anyway: as
 *                resources they would be shipped twice.
 *
 * Only the dependency CLOSURE of the two libraries the app links (liblinphone and
 * bctoolbox — apps/desktop/voice/sys/build.rs) and the mediastreamer2 plugins it
 * loads is staged, followed through the binaries' own dependency tables. The SDK's
 * testers, tools, import libraries and unrelated plugins stay out. Every staged
 * library must be named in apps/desktop/linphone-sdk-NOTICES.md:
 * a new library in a future SDK pin fails here until its licence is recorded.
 *
 * The AppImage gets a usr/lib copy for byte/dependency checks and a nested copy
 * for runtime loading. The nested copy's RUNPATH reaches back to usr/lib so both
 * linuxdeploy and the installed loader can resolve its dependencies; linuxdeploy
 * preserves that entry and appends $ORIGIN. The flat copy retains the staged bytes
 * while the nested copy keeps unrelated libraries out of mediastreamer2's plugin
 * scan. deb/rpm use only their nested copy.
 *
 * Windows only: the SDK's DLLs are built against the Visual C++ runtime
 * (MSVCP140.dll, VCRUNTIME140*.dll), which a clean Windows does not have. Those
 * are deployed app-locally from the build machine's Visual Studio redistributable
 * directory — the Microsoft-sanctioned redistributable copy — so the installed app
 * needs no separate VC++ redistributable install.
 *
 * `--list` prints the closure and the system libraries it expects, and stages nothing.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { dependencyNames, readBinaryDeps } from './binary-deps'

const ROOT = join(import.meta.dir, '..', '..')
const DESKTOP = join(ROOT, 'apps', 'desktop')
const CHECKSUMS = join(DESKTOP, 'linphone-sdk-checksums.txt')
const NOTICES = join(DESKTOP, 'linphone-sdk-NOTICES.md')
const LICENSES = join(DESKTOP, 'licenses')

export const BUNDLED_TARGETS = ['linux-x86_64', 'windows-x86_64'] as const
export type BundledTarget = (typeof BUNDLED_TARGETS)[number]

/** The libraries apps/desktop/voice/sys/build.rs links: the roots of the closure. */
const ROOTS: Record<BundledTarget, string[]> = {
  'linux-x86_64': ['liblinphone.so', 'libbctoolbox.so'],
  'windows-x86_64': ['liblinphone.dll', 'bctoolbox.dll'],
}

/** Mediastreamer2 discovers these with dlopen, so they are absent from the exe's import closure. */
const PLUGINS: Record<BundledTarget, string[]> = {
  'linux-x86_64': ['libmswebrtc.so'],
  'windows-x86_64': ['libmswebrtc.dll', 'libmswasapi.dll'],
}

/** The Visual C++ runtime: never on a clean Windows, so deployed app-locally. */
export const VC_RUNTIME = /^(msvcp140(_\d+|_atomic_wait|_codecvt_ids)?|vcruntime140(_\d+)?|concrt140)\.dll$/i

export function die(msg: string): never {
  console.error(`stage-linphone-runtime: ${msg}`)
  process.exit(1)
}

/** The third field of the target's single pin line (mirrors fetch-linphone-sdk.sh). */
export function pinnedDigest(target: string, checksums = CHECKSUMS): string {
  const lines = readFileSync(checksums, 'utf8')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f[0] === target)
  if (lines.length !== 1 || lines[0]!.length !== 3 || !/^[0-9a-f]{64}$/.test(lines[0]![2]!)) {
    throw new Error(`no single valid pin for ${target} in ${checksums}`)
  }
  return lines[0]![2]!
}

/** The pinned SDK version, from the checksums file's `# Version:` header. */
export function pinnedVersion(checksums = CHECKSUMS): string {
  const m = /^#\s*Version:\s*(\S+)\s*$/m.exec(readFileSync(checksums, 'utf8'))
  if (!m) throw new Error(`no "# Version:" line in ${checksums}`)
  return m[1]!
}

interface Closure {
  /** file name in the SDK → path in the SDK */
  libs: Map<string, string>
  /** names the closure needs that the SDK does not provide */
  system: Set<string>
}

/** Walk dependency tables from linked roots and explicit dynamically loaded plugins. */
export function closure(libDir: string, roots: string[], caseInsensitive: boolean, dynamicRoots: string[] = []): Closure {
  const index = new Map<string, string>()
  for (const f of readdirSync(libDir)) index.set(caseInsensitive ? f.toLowerCase() : f, f)
  const lookup = (name: string) => index.get(caseInsensitive ? name.toLowerCase() : name)

  const libs = new Map<string, string>()
  const system = new Set<string>()
  const queue: string[] = []
  for (const r of roots) {
    const f = lookup(r)
    if (!f) throw new Error(`${libDir} has no ${r}`)
    // A Linux development symlink (liblinphone.so) is not what the loader asks for:
    // the binary records the SONAME, so stage under that.
    const deps = readBinaryDeps(join(libDir, f))
    queue.push(deps.format === 'elf' && deps.soname ? deps.soname : f)
  }
  for (const path of dynamicRoots) {
    if (!existsSync(path)) throw new Error(`mediastreamer2 plugin is missing from the pinned SDK: ${path}`)
    libs.set(basename(path), path)
    for (const dep of dependencyNames(readBinaryDeps(path))) queue.push(dep)
  }
  while (queue.length) {
    const name = queue.shift()!
    const f = lookup(name)
    if (!f) { system.add(name); continue }
    if (libs.has(f)) continue
    const path = join(libDir, f)
    libs.set(f, path)
    for (const dep of dependencyNames(readBinaryDeps(path))) queue.push(dep)
  }
  return { libs, system }
}

/** The CRT directory of the newest installed Visual Studio's redistributable. */
function vcRedistCrtDir(): string {
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const vswhere = join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (!existsSync(vswhere)) die(`vswhere.exe not found at ${vswhere}; the VC++ runtime cannot be deployed app-locally`)
  const r = spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8' })
  const vs = r.stdout.trim().split(/\r?\n/)[0]
  if (r.status !== 0 || !vs) die(`vswhere found no Visual Studio with the C++ tools: ${r.stderr}`)
  const redist = join(vs, 'VC', 'Redist', 'MSVC')
  const versions = readdirSync(redist).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  for (const v of versions.reverse()) {
    const x64 = join(redist, v, 'x64')
    if (!existsSync(x64)) continue
    const crt = readdirSync(x64).find((d) => /^Microsoft\.VC\d+\.CRT$/.test(d))
    if (crt) return join(x64, crt)
  }
  die(`no x64 Microsoft.VC*.CRT directory under ${redist}`)
}

/** Written next to NOTICES.md: `<sha256>  <file name>` for every statically linked library. */
export const MANIFEST = 'BUNDLED-LIBRARIES.txt'
/** Dynamic plugins have their own manifest: they must not satisfy the static-loader check. */
export const PLUGIN_MANIFEST = 'BUNDLED-PLUGINS.txt'

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** From usr/lib/<product>/linphone-sdk/lib/mediastreamer/plugins back to usr/lib. */
export const APPIMAGE_NESTED_RUNPATH = '$ORIGIN/../../../../..'

/** Keep the flat plugin pristine; only the nested runtime copy gets the AppImage RUNPATH. */
export function stageAppImageNestedPlugin(source: string, destination: string): void {
  copyFileSync(realpathSync(source), destination)
  const r = spawnSync('patchelf', ['--set-rpath', APPIMAGE_NESTED_RUNPATH, destination], { encoding: 'utf8' })
  if (r.error || r.status !== 0) {
    throw new Error(`patchelf could not set the nested AppImage plugin RUNPATH: ${r.error?.message ?? r.stderr}`)
  }
}

/** Parse BUNDLED-LIBRARIES.txt into file name → sha256. */
export function parseManifest(text: string): Map<string, string> {
  const m = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const f = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line)
    if (!f) throw new Error(`malformed ${MANIFEST} line: ${line}`)
    m.set(f[2]!, f[1]!)
  }
  if (m.size === 0) throw new Error(`${MANIFEST} lists no libraries`)
  return m
}

/** File names the notices must name, checked for every staged library. */
export function missingFromNotices(names: string[], notices = readFileSync(NOTICES, 'utf8')): string[] {
  return names.filter((n) => !notices.includes(`\`${n}\``))
}

function main(): void {
  const args = process.argv.slice(2)
  const target = args[0] as BundledTarget
  const listOnly = args.includes('--list')
  if (target === ('macos-arm64' as BundledTarget)) {
    die('macos-arm64 is not bundled: the macOS installer is withheld until it is notarised (#741), so release builds leave voice off there')
  }
  if (!BUNDLED_TARGETS.includes(target)) die(`usage: stage-linphone-runtime.ts <${BUNDLED_TARGETS.join('|')}> [--list]`)

  const sdk = join(DESKTOP, 'vendor', 'linphone-sdk', target)
  const recorded = existsSync(join(sdk, '.sdk-sha256')) ? readFileSync(join(sdk, '.sdk-sha256'), 'utf8').trim() : ''
  const pinned = pinnedDigest(target)
  if (recorded !== pinned) {
    die(`the vendored SDK at ${sdk} was not verified against the current pin (recorded '${recorded || 'nothing'}', pinned ${pinned}) — run scripts/fetch-linphone-sdk.sh ${target}`)
  }

  const windows = target === 'windows-x86_64'
  const libDir = join(sdk, windows ? 'bin' : 'lib')
  const pluginDir = join(sdk, 'lib', 'mediastreamer', 'plugins')
  const pluginPaths = PLUGINS[target].map((name) => join(pluginDir, name))
  const pluginNames = new Set(PLUGINS[target].map((name) => windows ? name.toLowerCase() : name))
  const c = closure(libDir, ROOTS[target], windows, pluginPaths)
  const staticLibs = new Map([...c.libs].filter(([name]) => !pluginNames.has(windows ? name.toLowerCase() : name)))
  const vc = windows ? [...c.system].filter((n) => VC_RUNTIME.test(n)) : []
  const libNames = [...staticLibs.keys(), ...vc].sort()

  console.log(`liblinphone ${pinnedVersion()} runtime for ${target}: ${staticLibs.size} linked SDK libraries + ${PLUGINS[target].length} dynamic plugins${vc.length ? ` + ${vc.length} VC++ runtime` : ''}`)
  for (const n of libNames) console.log(`  bundle  ${n}`)
  for (const n of PLUGINS[target]) console.log(`  plugin  ${n}`)
  for (const n of [...c.system].filter((n) => !VC_RUNTIME.test(n)).sort()) console.log(`  system  ${n}`)

  const unlisted = missingFromNotices([...libNames, ...PLUGINS[target]])
  if (unlisted.length) die(`not named in ${NOTICES} (add each with its licence): ${unlisted.join(', ')}`)
  if (listOnly) return

  const out = join(DESKTOP, 'vendor', 'linphone-runtime', target)
  rmSync(out, { recursive: true, force: true })
  const res = join(out, 'resources', 'linphone-sdk')
  const libOut = windows ? join(out, 'resources') : join(out, 'lib')
  mkdirSync(libOut, { recursive: true })
  for (const [name, path] of staticLibs) copyFileSync(realpathSync(path), join(libOut, name))
  const pluginOut = windows
    ? join(res, 'lib', 'mediastreamer', 'plugins')
    : join(out, 'deb')
  mkdirSync(pluginOut, { recursive: true })
  for (const path of pluginPaths) copyFileSync(realpathSync(path), join(pluginOut, basename(path)))
  if (!windows) {
    const appImageOut = join(out, 'appimage')
    const appImageNestedOut = join(out, 'appimage-nested')
    mkdirSync(appImageOut, { recursive: true })
    mkdirSync(appImageNestedOut, { recursive: true })
    for (const path of pluginPaths) {
      copyFileSync(realpathSync(path), join(appImageOut, basename(path)))
      stageAppImageNestedPlugin(path, join(appImageNestedOut, basename(path)))
    }
  }
  if (vc.length) {
    const crt = vcRedistCrtDir()
    const have = new Map(readdirSync(crt).map((f) => [f.toLowerCase(), f]))
    for (const n of vc) {
      const f = have.get(n.toLowerCase())
      if (!f) die(`${crt} has no ${n}`)
      copyFileSync(join(crt, f), join(libOut, n))
    }
  }
  for (const d of ['belr', 'sounds', 'linphone']) {
    const src = join(sdk, 'share', d)
    if (!existsSync(src) || !statSync(src).isDirectory()) die(`the SDK has no share/${d}`)
    cpSync(src, join(res, 'share', d), { recursive: true, dereference: true })
  }
  copyFileSync(NOTICES, join(res, 'NOTICES.md'))
  cpSync(LICENSES, join(res, 'licenses'), { recursive: true })
  // The AGPL text is the repository's own LICENSE: one copy in the tree, not two.
  copyFileSync(join(ROOT, 'LICENSE'), join(res, 'licenses', 'AGPL-3.0.txt'))
  // What the artifact check holds every installer to: these files, these bytes,
  // resolved by the loader from inside the installer.
  const manifest = libNames.map((n) => `${sha256(join(libOut, n))}  ${n}`).join('\n')
  writeFileSync(join(res, MANIFEST), `${manifest}\n`)
  const pluginManifest = PLUGINS[target].map((n) => `${sha256(join(pluginOut, n))}  ${n}`).join('\n')
  writeFileSync(join(res, PLUGIN_MANIFEST), `${pluginManifest}\n`)
  console.log(`staged ${basename(out)} at ${out}`)
}

if (import.meta.main) main()
