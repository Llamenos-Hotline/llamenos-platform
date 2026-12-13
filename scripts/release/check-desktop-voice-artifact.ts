/**
 * Prove, from the INSTALLER itself, that a desktop release carries in-app audio (#1770).
 *
 *   bun scripts/release/check-desktop-voice-artifact.ts <installer>...
 *   bun scripts/release/check-desktop-voice-artifact.ts --find <dir>
 *
 * Accepts .AppImage, .deb, .rpm (on Linux) and .msi, -setup.exe (on Windows). Each
 * installer is unpacked the way a user's machine would install it, and the checks
 * below run against the unpacked files. Exits 1 if any check fails for any installer.
 * `--find <dir>` checks every installer under a `release/bundle/` directory in `<dir>` that this
 * host's release leg produces, and fails if any of those installer TYPES is absent:
 * an installer that was never built is not one that passed.
 *
 * Why the artifact and nothing else: 0.22.0 shipped an AppImage with no audio
 * while its build log was green and its release notes advertised the feature. A
 * check that read the build log, the cargo invocation or the workflow inputs
 * would have passed that release. This one would not:
 *
 *   1. compiled with `voice` — the app binary's own dependency table (ELF
 *      DT_NEEDED / PE import table) names liblinphone. Only a `voice` build links
 *      it (apps/desktop/voice/sys is the one crate that does);
 *   2. loader resolution — Linux: `ldd` on the unpacked binary, with no
 *      LD_LIBRARY_PATH, resolves liblinphone to a file INSIDE the installer and
 *      reports nothing "not found". Windows: every DLL the app and its bundled DLLs
 *      import is either bundled next to the .exe or a Windows system DLL, and none
 *      is a Visual C++ runtime DLL left to the system (a clean Windows has none);
 *   3. the bundled library loads — the resolved liblinphone is loaded in a child
 *      process and `linphone_core_get_version()` must return the pinned version;
 *   4. resources — liblinphone aborts at core creation without its belr
 *      grammars, so `<resource dir>/linphone-sdk/share/belr/grammars` must be there;
 *   5. the bundled set — every library in `linphone-sdk/BUNDLED-LIBRARIES.txt`
 *      is in the installer with exactly those bytes and is in the static import
 *      closure. `BUNDLED-PLUGINS.txt` separately covers dlopen'ed plugins and
 *      their own dependencies; they are deliberately not required by the exe;
 *   6. dynamic filters — a fresh core loads the installed plugin directory and
 *      registers MSWebRTCAEC and the WASAPI sound-card descriptor on Windows;
 *   7. notices — `linphone-sdk/NOTICES.md` names every bundled library file, and
 *      the AGPL, GPL and LGPL texts are present.
 *
 * Every bundled library is listed (`LIB` lines) by the path it has INSIDE the
 * unpacked installer, so a release log shows what the artifact carries, not what
 * the workflow meant to copy.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { dependencyNames, readBinaryDeps } from './binary-deps'
import { MANIFEST, parseManifest, pinnedVersion, PLUGIN_MANIFEST, VC_RUNTIME } from './stage-linphone-runtime'

const ROOT = join(import.meta.dir, '..', '..')
const CONF = JSON.parse(readFileSync(join(ROOT, 'apps', 'desktop', 'tauri.conf.json'), 'utf8')) as { productName: string }
export const PRODUCT = CONF.productName
const CARGO = readFileSync(join(ROOT, 'apps', 'desktop', 'Cargo.toml'), 'utf8')
export const BINARY = /^\[package\][^[]*?^name\s*=\s*"([^"]+)"/m.exec(CARGO)?.[1] ?? fail0('no package name in apps/desktop/Cargo.toml')

function fail0(msg: string): never {
  console.error(`check-desktop-voice-artifact: ${msg}`)
  process.exit(2)
}

export interface Result { ok: boolean; lines: string[] }

class Report {
  lines: string[] = []
  ok = true
  pass(msg: string) { this.lines.push(`  OK    ${msg}`) }
  /** A file found in the installer: listed, never judged by itself. */
  list(msg: string) { this.lines.push(`  LIB   ${msg}`) }
  fail(msg: string) { this.ok = false; this.lines.push(`  FAIL  ${msg}`) }
  warn(msg: string) { this.lines.push(`  WARN  ${msg}`) }
  check(cond: boolean, okMsg: string, failMsg: string) { if (cond) this.pass(okMsg); else this.fail(failMsg) }
}

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`)
  return r
}

function must(cmd: string, args: string[], opts: { cwd?: string } = {}) {
  const r = run(cmd, args, opts)
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout).slice(-2000)}`)
  return r
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

function sevenZip(): string {
  const candidates = ['7z', 'C:\\Program Files\\7-Zip\\7z.exe']
  for (const c of candidates) {
    const r = spawnSync(c, ['i'], { encoding: 'utf8' })
    if (!r.error && r.status === 0) return c
  }
  throw new Error('7-Zip (7z) is required to unpack this installer and was not found')
}

/** Unpack an installer into `dest` the way an install lays the files out. */
export function unpack(installer: string, dest: string): void {
  const name = basename(installer)
  if (name.endsWith('.AppImage')) {
    // The AppImage runtime unpacks itself; no FUSE needed for --appimage-extract.
    const copy = join(dest, name)
    copyFileSync(installer, copy)
    chmodSync(copy, 0o755)
    must(copy, ['--appimage-extract'], { cwd: dest })
    rmSync(copy)
  } else if (name.endsWith('.deb')) {
    must('dpkg-deb', ['-x', installer, dest])
  } else if (name.endsWith('.rpm')) {
    // 7-Zip unwraps the rpm's compressed cpio payload; cpio lays it out as installed.
    const payload = mkdtempSync(join(tmpdir(), 'voice-rpm-'))
    try {
      must(sevenZip(), ['x', '-y', `-o${payload}`, installer])
      const cpio = readdirSync(payload).filter((f) => f.endsWith('.cpio'))
      if (cpio.length !== 1) throw new Error(`expected one cpio payload in ${name}, found: ${readdirSync(payload).join(', ')}`)
      const r = spawnSync('cpio', ['-idm', '--quiet', '-F', join(payload, cpio[0]!)], { cwd: dest, encoding: 'utf8' })
      if (r.error || r.status !== 0) throw new Error(`cpio failed: ${r.error?.message ?? r.stderr}`)
    } finally {
      rmSync(payload, { recursive: true, force: true })
    }
  } else if (name.endsWith('.msi')) {
    // An administrative install: the MSI's file table, unpacked to TARGETDIR, no system change.
    const log = join(dest, '..', `${name}.msiexec.log`)
    const r = run('msiexec', ['/a', resolve(installer), '/qn', `TARGETDIR=${resolve(dest)}`, '/L*v', log])
    if (r.status !== 0) throw new Error(`msiexec /a exited ${r.status}; log: ${existsSync(log) ? readFileSync(log, 'utf16le').slice(-3000) : '(none)'}`)
  } else if (name.endsWith('-setup.exe')) {
    must(sevenZip(), ['x', '-y', `-o${dest}`, installer])
  } else {
    throw new Error(`unsupported installer type: ${name}`)
  }
}

function findBinary(root: string, windows: boolean): string {
  const want = windows ? `${BINARY}.exe` : BINARY
  const hits = walk(root).filter((p) => basename(p).toLowerCase() === want.toLowerCase() && (windows || p.includes('/usr/bin/')))
  if (hits.length !== 1) throw new Error(`expected exactly one ${want} in the installer, found ${hits.length}: ${hits.map((h) => relative(root, h)).join(', ')}`)
  return hits[0]!
}

const inside = (root: string, p: string) => {
  const rel = relative(resolve(root), resolve(p))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Load `lib` in a fresh process and return linphone_core_get_version(). */
export function probeVersion(lib: string, searchDir: string): { version?: string; error?: string } {
  const probe = join(mkdtempSync(join(tmpdir(), 'voice-probe-')), 'probe.ts')
  writeFileSync(probe, [
    "import { dlopen, FFIType } from 'bun:ffi'",
    "const lib = dlopen(process.argv[2]!, { linphone_core_get_version: { args: [], returns: FFIType.cstring } })",
    'console.log(`VERSION=${String(lib.symbols.linphone_core_get_version())}`)',
  ].join('\n'))
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['LD_LIBRARY_PATH']
  delete env['LD_PRELOAD']
  // Windows resolves a DLL's own imports through the search path, not the DLL's
  // directory; the installed app finds them in its application directory, which
  // is this one.
  if (process.platform === 'win32') env['PATH'] = `${searchDir};${env['PATH'] ?? ''}`
  const r = run(process.execPath, [probe, lib], { cwd: searchDir, env })
  rmSync(dirname(probe), { recursive: true, force: true })
  const m = /^VERSION=(.*)$/m.exec(r.stdout)
  if (r.status === 0 && m) return { version: m[1]!.trim() }
  return { error: `exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(-1500)}` }
}

export function readLittleEndianPointer(bytes: Uint8Array): number {
  let value = 0n
  for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!)
  return Number(value)
}

export function copyNativePointer(address: number, offset: number, copy: (destination: Uint8Array, sourceAddress: number) => void): number {
  const bytes = new Uint8Array(8)
  copy(bytes, address + offset)
  return readLittleEndianPointer(bytes)
}

/** Create a core in a fresh process and prove the bundled WebRTC and WASAPI plugin registrations. */
export function probeMediaFilter(lib: string, searchDir: string, resourcesDir: string, pluginsDir: string, platform: NodeJS.Platform = process.platform): { supported: boolean; wasapiSupported: boolean; error?: string } {
  const scratch = mkdtempSync(join(tmpdir(), 'voice-filter-probe-'))
  const probe = join(scratch, 'probe.ts')
  const state = join(scratch, 'state')
  mkdirSync(state)
  writeFileSync(probe, [
    "import { dlopen, FFIType, ptr, CString } from 'bun:ffi'",
    "import { join } from 'node:path'",
    'const lib = dlopen(process.argv[2]!, {',
    '  linphone_factory_get: { args: [], returns: FFIType.pointer },',
    "  linphone_factory_set_data_dir: { args: [FFIType.pointer, FFIType.cstring], returns: FFIType.void },",
    "  linphone_factory_set_config_dir: { args: [FFIType.pointer, FFIType.cstring], returns: FFIType.void },",
    "  linphone_factory_set_top_resources_dir: { args: [FFIType.pointer, FFIType.cstring], returns: FFIType.void },",
    "  linphone_factory_set_msplugins_dir: { args: [FFIType.pointer, FFIType.cstring], returns: FFIType.void },",
    '  linphone_factory_create_core_3: { args: [FFIType.pointer, FFIType.pointer, FFIType.pointer, FFIType.pointer], returns: FFIType.pointer },',
    "  linphone_core_enable_database: { args: [FFIType.pointer, FFIType.i32], returns: FFIType.void },",
    "  linphone_core_enable_lime_x3dh: { args: [FFIType.pointer, FFIType.i32], returns: FFIType.void },",
    "  linphone_core_is_media_filter_supported: { args: [FFIType.pointer, FFIType.cstring], returns: FFIType.u8 },",
    "  linphone_core_get_ms_factory: { args: [FFIType.pointer], returns: FFIType.pointer },",
    "  linphone_core_unref: { args: [FFIType.pointer], returns: FFIType.void },",
    '})',
    'const c = (s: string) => Buffer.from(`${s}\\0`)',
    'const factory = lib.symbols.linphone_factory_get()',
    'lib.symbols.linphone_factory_set_data_dir(factory, c(process.argv[5]!))',
    'lib.symbols.linphone_factory_set_config_dir(factory, c(process.argv[5]!))',
    'lib.symbols.linphone_factory_set_top_resources_dir(factory, c(process.argv[3]!))',
    'lib.symbols.linphone_factory_set_msplugins_dir(factory, c(process.argv[4]!))',
    'const core = lib.symbols.linphone_factory_create_core_3(factory, null, null, null)',
    'if (!core) throw new Error("linphone_factory_create_core_3 returned NULL")',
    'lib.symbols.linphone_core_enable_database(core, 0)',
    'lib.symbols.linphone_core_enable_lime_x3dh(core, 0)',
    'console.log(`SUPPORTED=${lib.symbols.linphone_core_is_media_filter_supported(core, c("MSWebRTCAEC"))}`)',
    'let wasapiDescriptors = 0',
    `if (${platform === 'win32'}) {`,
    "  const ms = dlopen(join(process.argv[6]!, 'mediastreamer2.dll'), {",
    '    ms_factory_get_snd_card_manager: { args: [FFIType.pointer], returns: FFIType.pointer },',
    '  })',
    "  const crt = dlopen(process.platform === 'win32' ? 'msvcrt.dll' : process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {",
    '    memcpy: { args: [FFIType.pointer, FFIType.pointer, FFIType.u64], returns: FFIType.pointer },',
    '  })',
    `  const readLittleEndianPointer = ${readLittleEndianPointer.toString()}`,
    `  const copyNativePointer = ${copyNativePointer.toString()}`,
    '  const readPtr = (address: number, offset: number) => copyNativePointer(address, offset, (bytes, sourceAddress) => {',
    '    crt.symbols.memcpy(ptr(bytes), sourceAddress, 8)',
    '  })',
    '  const msFactory = lib.symbols.linphone_core_get_ms_factory(core)',
    '  if (!msFactory) throw new Error("linphone_core_get_ms_factory returned NULL")',
    '  const manager = ms.symbols.ms_factory_get_snd_card_manager(msFactory)',
    '  if (!manager) throw new Error("ms_factory_get_snd_card_manager returned NULL")',
    '  let descNode = readPtr(manager, 16)',
    '  for (let i = 0; descNode && i < 256; i++) {',
    '    const desc = readPtr(descNode, 0)',
    '    const driverPointer = readPtr(desc, 0)',
    '    if (!driverPointer) throw new Error("sound-card descriptor has NULL driver_type")',
    '    const driver = new CString(driverPointer).toString()',
    "    if (driver === 'WASAPI' && readPtr(desc, 64) && readPtr(desc, 72)) wasapiDescriptors++",
    '    descNode = readPtr(descNode, 8)',
    '  }',
    '  ms.close()',
    '  crt.close()',
    '}',
    'console.log(`WASAPI_DESCRIPTORS=${wasapiDescriptors}`)',
    'lib.symbols.linphone_core_unref(core)',
    'lib.close()',
  ].join('\n'))
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['LD_LIBRARY_PATH']
  delete env['LD_PRELOAD']
  if (platform === 'win32') env['PATH'] = `${searchDir};${env['PATH'] ?? ''}`
  const r = run(process.execPath, [probe, lib, resourcesDir, pluginsDir, state, searchDir], { cwd: searchDir, env })
  rmSync(scratch, { recursive: true, force: true })
  const m = /^SUPPORTED=(\d+)$/m.exec(r.stdout)
  const wasapiDescriptors = /^WASAPI_DESCRIPTORS=(\d+)$/m.exec(r.stdout)
  if (r.status === 0 && m && wasapiDescriptors) return { supported: m[1] !== '0', wasapiSupported: wasapiDescriptors[1] !== '0' }
  return { supported: false, wasapiSupported: false, error: `exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(-1500)}` }
}

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** BUNDLED-LIBRARIES.txt from the installer's resource dir. Missing or empty fails. */
function readManifestFile(rep: Report, resDir: string, file: string): Map<string, string> | undefined {
  const p = join(resDir, 'linphone-sdk', file)
  if (!existsSync(p)) { rep.fail(`no linphone-sdk/${file} under the resource dir ${resDir}`); return undefined }
  try { return parseManifest(readFileSync(p, 'utf8')) } catch (e) { rep.fail((e as Error).message); return undefined }
}

function readManifest(rep: Report, resDir: string): Map<string, string> | undefined {
  return readManifestFile(rep, resDir, MANIFEST)
}

function readPluginManifest(rep: Report, resDir: string): Map<string, string> | undefined {
  return readManifestFile(rep, resDir, PLUGIN_MANIFEST)
}

/** Every manifest library is in `libDir` with the bytes staging recorded; each one found is listed by its path in the installer. */
function checkLibraryBytes(rep: Report, root: string, libDir: string, manifest: Map<string, string>, kind = 'libraries'): void {
  if (!existsSync(libDir)) {
    rep.fail(`bundled ${kind} wrong in ${libDir}: ${[...manifest.keys()].map((name) => `${name} (missing)`).join(', ')}`)
    return
  }
  const here = new Map(readdirSync(libDir).map((f) => [f.toLowerCase(), f]))
  const bad: string[] = []
  for (const [name, digest] of manifest) {
    const f = here.get(name.toLowerCase())
    if (!f) { bad.push(`${name} (missing)`); continue }
    const actual = sha256(join(libDir, f))
    rep.list(`${relative(root, join(libDir, f)).split('\\').join('/')}  sha256:${actual.slice(0, 16)}`)
    if (actual !== digest) bad.push(`${name} (sha256 differs)`)
  }
  rep.check(bad.length === 0, `all ${manifest.size} bundled ${kind} present with the staged bytes`, `bundled ${kind} wrong in ${libDir}: ${bad.join(', ')}`)
}

function checkResources(rep: Report, resDir: string, manifest: Map<string, string>, plugins: Map<string, string>): void {
  const sdk = join(resDir, 'linphone-sdk')
  const grammars = join(sdk, 'share', 'belr', 'grammars')
  rep.check(existsSync(join(grammars, 'sip_grammar.belr')), 'belr grammars bundled (linphone-sdk/share/belr/grammars)', `no linphone-sdk/share/belr/grammars/sip_grammar.belr under the resource dir ${resDir} — liblinphone aborts at core creation without it`)
  const notices = join(sdk, 'NOTICES.md')
  if (!existsSync(notices)) { rep.fail('linphone-sdk/NOTICES.md is missing'); return }
  const text = readFileSync(notices, 'utf8')
  const all = new Map([...manifest, ...plugins])
  const unnamed = [...all.keys()].filter((n) => !text.includes(`\`${n}\``))
  rep.check(unnamed.length === 0, `NOTICES.md names all ${all.size} bundled libraries and plugins`, `NOTICES.md does not name: ${unnamed.join(', ')}`)
  for (const [file, head] of [['AGPL-3.0.txt', 'GNU AFFERO GENERAL PUBLIC LICENSE'], ['GPL-3.0.txt', 'GNU GENERAL PUBLIC LICENSE'], ['LGPL-2.1.txt', 'GNU LESSER GENERAL PUBLIC LICENSE']] as const) {
    const p = join(sdk, 'licenses', file)
    rep.check(existsSync(p) && readFileSync(p, 'utf8').trimStart().startsWith(head), `licence text ${file}`, `licenses/${file} missing or not the ${head} text`)
  }
}

function linuxPluginDir(root: string, resDir: string, plugins: Map<string, string>): string {
  const nested = join(resDir, 'linphone-sdk', 'lib', 'mediastreamer', 'plugins')
  return [...plugins.keys()].some((name) => existsSync(join(nested, name)))
    ? nested
    : join(root, 'usr', 'lib')
}

function linuxPluginBytesDir(root: string, resDir: string, plugins: Map<string, string>): string {
  // linuxdeploy may rewrite the nested runtime copy's RUNPATH. The flat copy
  // retains the staged bytes and sits beside every dependency.
  const flat = join(root, 'usr', 'lib')
  return [...plugins.keys()].some((name) => existsSync(join(flat, name)))
    ? flat
    : join(resDir, 'linphone-sdk', 'lib', 'mediastreamer', 'plugins')
}

function checkLinuxPlugins(rep: Report, root: string, resDir: string, libDir: string, linked: Map<string, string>, plugins: Map<string, string>): void {
  const pluginDir = linuxPluginBytesDir(root, resDir, plugins)
  checkLibraryBytes(rep, root, pluginDir, plugins, 'plugins')
  const env: NodeJS.ProcessEnv = { ...process.env, LD_LIBRARY_PATH: libDir }
  delete env['LD_PRELOAD']
  const notFound: string[] = []
  const wrong: string[] = []
  const missingFiles = [...plugins.keys()].filter((name) => !existsSync(join(pluginDir, name)))
  for (const name of plugins.keys()) {
    const path = join(pluginDir, name)
    if (!existsSync(path)) continue
    const needed = dependencyNames(readBinaryDeps(path))
    const ldd = run('ldd', [path], { env })
    const resolved = new Map<string, string>()
    for (const line of ldd.stdout.split('\n')) {
      const m = /^\s*(\S+)\s+=>\s+(.*?)\s+\(0x[0-9a-f]+\)\s*$/.exec(line)
      if (m) resolved.set(m[1]!, m[2]!)
      const nf = /^\s*(\S+)\s+=>\s+not found/.exec(line)
      if (nf) notFound.push(`${name}: ${nf[1]!}`)
    }
    for (const dep of needed) {
      const expected = linked.has(dep) ? join(libDir, dep) : plugins.has(dep) ? join(pluginDir, dep) : undefined
      if (expected && resolved.get(dep) !== expected) wrong.push(`${name}: ${dep} => ${resolved.get(dep) ?? 'not loaded'}`)
    }
  }
  rep.check(missingFiles.length === 0 && notFound.length === 0 && wrong.length === 0, `${[...plugins.keys()].join(', ')} dependency closure resolves inside the installer`, `dynamic plugin dependencies do not resolve: ${[...missingFiles, ...notFound, ...wrong].join(', ')}`)
}

function checkLinux(rep: Report, root: string, version: string): void {
  const bin = findBinary(root, false)
  const deps = readBinaryDeps(bin)
  if (deps.format !== 'elf') throw new Error(`${bin} is not ELF`)
  const linked = deps.needed.find((n) => n.startsWith('liblinphone.so'))
  rep.check(!!linked, `${relative(root, bin)} was built with voice: DT_NEEDED ${linked}`, `${relative(root, bin)} does not link liblinphone (DT_NEEDED: ${deps.needed.join(' ')}) — built WITHOUT the voice feature`)
  if (!linked) return

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['LD_LIBRARY_PATH']
  delete env['LD_PRELOAD']
  const ldd = run('ldd', [bin], { env })
  const resolved = new Map<string, string>()
  const notFound: string[] = []
  for (const line of ldd.stdout.split('\n')) {
    const m = /^\s*(\S+)\s+=>\s+(.*?)\s+\(0x[0-9a-f]+\)\s*$/.exec(line)
    if (m) resolved.set(m[1]!, m[2]!)
    const nf = /^\s*(\S+)\s+=>\s+not found/.exec(line)
    if (nf) notFound.push(nf[1]!)
  }
  rep.check(notFound.length === 0, 'ldd: every library resolves', `ldd: not found: ${notFound.join(', ')}`)
  const lib = resolved.get(linked)
  rep.check(!!lib && inside(root, lib), `ldd: ${linked} => ${lib ? relative(root, resolve(lib)) : '?'} (inside the installer)`, `ldd: ${linked} resolves to ${lib ?? 'nothing'}, not to a file inside the installer`)
  if (!lib || !inside(root, lib)) return

  const resDir = join(root, 'usr', 'lib', PRODUCT)
  const manifest = readManifest(rep, resDir)
  const plugins = readPluginManifest(rep, resDir)
  const libDir = resolve(dirname(lib))
  if (manifest) {
    checkLibraryBytes(rep, root, libDir, manifest)
    // The loader, not a file listing, decides what runs: every statically bundled
    // library must be one it resolved, from the installer's copy.
    const at = (n: string) => resolved.get(n) && resolve(resolved.get(n)!)
    const wrong = [...manifest.keys()].filter((n) => at(n) !== resolve(libDir, n)).map((n) => `${n} => ${at(n) ?? 'not loaded'}`)
    rep.check(wrong.length === 0, `ldd: all ${manifest.size} bundled libraries load from the installer's copy`, `ldd: bundled libraries not loaded from ${relative(root, libDir)}: ${wrong.join(', ')}`)
  }
  if (plugins) checkLinuxPlugins(rep, root, resDir, libDir, manifest ?? new Map(), plugins)
  if (manifest && plugins) {
    checkResources(rep, resDir, manifest, plugins)
    const filter = probeMediaFilter(lib, libDir, join(resDir, 'linphone-sdk', 'share'), linuxPluginDir(root, resDir, plugins))
    rep.check(filter.supported, 'MSWebRTCAEC is registered by the bundled libmswebrtc plugin', `bundled libmswebrtc did not register MSWebRTCAEC: ${filter.error ?? 'filter unsupported'}`)
  }

  const probe = probeVersion(lib, dirname(lib))
  rep.check(probe.version?.startsWith(version) === true, `bundled liblinphone loads: linphone_core_get_version() = ${probe.version}`, `bundled liblinphone did not load as ${version}: ${probe.version ?? probe.error}`)
}

/** Present on every supported Windows without installing anything. */
function systemDll(name: string): boolean {
  if (/^(api|ext)-ms-win-/i.test(name)) return true
  const sys = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name)
  return existsSync(sys)
}

function checkWindowsPlugins(rep: Report, root: string, dir: string, linked: Map<string, string>, plugins: Map<string, string>): void {
  const pluginDir = join(dir, 'linphone-sdk', 'lib', 'mediastreamer', 'plugins')
  checkLibraryBytes(rep, root, pluginDir, plugins, 'plugins')
  const app = new Map(existsSync(dir) ? readdirSync(dir).map((f) => [f.toLowerCase(), f]) : [])
  const bundled = new Map([...linked, ...plugins])
  const missing: string[] = []
  const unlisted: string[] = []
  const vcFromSystem: string[] = []
  const missingFiles = [...plugins.keys()].filter((name) => !existsSync(join(pluginDir, name)))
  for (const name of plugins.keys()) {
    const path = join(pluginDir, name)
    if (!existsSync(path)) continue
    const queue = dependencyNames(readBinaryDeps(path))
    const seen = new Set<string>()
    while (queue.length) {
      const dep = queue.shift()!
      const key = dep.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const f = app.get(key)
      if (f) {
        if (!bundled.has(dep) && ![...bundled.keys()].some((n) => n.toLowerCase() === key)) unlisted.push(`${name}: ${dep}`)
        queue.push(...dependencyNames(readBinaryDeps(join(dir, f))))
      } else if (VC_RUNTIME.test(dep)) {
        vcFromSystem.push(`${name}: ${dep}`)
      } else if (!systemDll(dep)) {
        missing.push(`${name}: ${dep}`)
      }
    }
  }
  rep.check(missingFiles.length === 0 && missing.length === 0 && unlisted.length === 0 && vcFromSystem.length === 0, `${[...plugins.keys()].join(', ')} dependency closure resolves inside the installer`, `dynamic plugin DLL dependencies wrong: ${[...missingFiles, ...missing, ...unlisted, ...vcFromSystem].join(', ')}`)
}

function checkWindows(rep: Report, root: string, version: string): void {
  const bin = findBinary(root, true)
  const dir = dirname(bin)
  const deps = readBinaryDeps(bin)
  if (deps.format !== 'pe') throw new Error(`${bin} is not PE`)
  const names = dependencyNames(deps)
  const linked = names.find((n) => /^liblinphone\.dll$/i.test(n))
  rep.check(!!linked, `${relative(root, bin)} was built with voice: imports ${linked}`, `${relative(root, bin)} does not import liblinphone.dll (imports: ${names.join(' ')}) — built WITHOUT the voice feature`)
  if (!linked) return

  // The loader searches the application directory first: walk the imports from the .exe.
  const here = new Map(readdirSync(dir).map((f) => [f.toLowerCase(), f]))
  const loaded = new Set<string>()
  const missing: string[] = []
  const vcFromSystem: string[] = []
  const queue = [...names]
  const seen = new Set<string>()
  while (queue.length) {
    const n = queue.shift()!
    const key = n.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const f = here.get(key)
    if (f) {
      loaded.add(key)
      queue.push(...dependencyNames(readBinaryDeps(join(dir, f))))
    } else if (VC_RUNTIME.test(n)) {
      vcFromSystem.push(n)
    } else if (!systemDll(n)) {
      missing.push(n)
    }
  }
  rep.check(missing.length === 0, `every imported DLL is next to the .exe or ships with Windows (${loaded.size} from the app directory)`, `imported DLLs neither bundled nor in System32: ${missing.join(', ')}`)
  rep.check(vcFromSystem.length === 0, 'Visual C++ runtime is deployed app-locally', `Visual C++ runtime DLLs left to the system (a clean Windows has none): ${vcFromSystem.join(', ')}`)

  const manifest = readManifest(rep, dir)
  const plugins = readPluginManifest(rep, dir)
  if (manifest) {
    checkLibraryBytes(rep, root, dir, manifest)
    const unused = [...manifest.keys()].filter((n) => !loaded.has(n.toLowerCase()))
    rep.check(unused.length === 0, `all ${manifest.size} bundled DLLs are in the .exe's import closure`, `bundled DLLs the .exe never loads: ${unused.join(', ')}`)
  }
  if (plugins) checkWindowsPlugins(rep, root, dir, manifest ?? new Map(), plugins)
  if (manifest && plugins) {
    checkResources(rep, dir, manifest, plugins)
    const filter = probeMediaFilter(join(dir, here.get('liblinphone.dll')!), dir, join(dir, 'linphone-sdk', 'share'), join(dir, 'linphone-sdk', 'lib', 'mediastreamer', 'plugins'))
    rep.check(filter.supported, 'MSWebRTCAEC is registered by the bundled libmswebrtc plugin', `bundled libmswebrtc did not register MSWebRTCAEC: ${filter.error ?? 'filter unsupported'}`)
    rep.check(filter.wasapiSupported, 'WASAPI sound-card capture/playback constructors are registered by the bundled libmswasapi plugin', `bundled libmswasapi did not register its sound-card capture/playback constructors: ${filter.error ?? 'descriptor absent'}`)
  }

  const probe = probeVersion(join(dir, here.get('liblinphone.dll')!), dir)
  rep.check(probe.version?.startsWith(version) === true, `bundled liblinphone loads: linphone_core_get_version() = ${probe.version}`, `bundled liblinphone did not load as ${version}: ${probe.version ?? probe.error}`)
}

interface CleanupOptions {
  platform?: NodeJS.Platform
  remove?: (path: string) => void
  now?: () => number
  sleep?: (ms: number) => void
}

function cleanupScratch(scratch: string, options: CleanupOptions): Error | undefined {
  const platform = options.platform ?? process.platform
  const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }))
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms))
  const deadline = now() + 5000
  for (;;) {
    try {
      remove(scratch)
      return
    } catch (e) {
      const error = e as NodeJS.ErrnoException
      const retryable = platform === 'win32' && (error.code === 'EBUSY' || error.code === 'EPERM')
      if (!retryable || now() >= deadline) return error
      sleep(50)
    }
  }
}

export function checkInstaller(installer: string, version = pinnedVersion(), cleanupOptions: CleanupOptions = {}): Result {
  const rep = new Report()
  const scratch = mkdtempSync(join(tmpdir(), 'voice-artifact-'))
  const root = join(scratch, 'root')
  try {
    mkdirSync(root)
    unpack(installer, root)
    const tree = existsSync(join(root, 'squashfs-root')) ? join(root, 'squashfs-root') : root
    const windows = /\.(msi|exe)$/i.test(installer)
    if (windows) checkWindows(rep, tree, version)
    else checkLinux(rep, tree, version)
  } catch (e) {
    rep.fail((e as Error).message)
  } finally {
    const cleanupError = cleanupScratch(scratch, cleanupOptions)
    if (cleanupError) rep.warn(`cleanup failed for temporary artifact directory ${scratch}: ${cleanupError.message}`)
  }
  return { ok: rep.ok, lines: rep.lines }
}

/** The installer types each release leg produces — and must therefore prove. */
export const LEG_INSTALLERS: Record<'linux' | 'win32', RegExp[]> = {
  linux: [/\.AppImage$/, /\.deb$/, /\.rpm$/],
  win32: [/\.msi$/, /-setup\.exe$/],
}

/** Every installer under a `release/bundle/` directory in `dir` for this host; throws if a type is missing. */
export function findInstallers(dir: string, platform: NodeJS.Platform = process.platform): string[] {
  const types = platform === 'win32' ? LEG_INSTALLERS.win32 : platform === 'linux' ? LEG_INSTALLERS.linux : undefined
  if (!types) throw new Error(`no release leg builds in-app audio on ${platform}`)
  const all = walk(dir).filter((p) => /[\\/]release[\\/]bundle[\\/]/.test(p))
  const out: string[] = []
  for (const t of types) {
    const hits = all.filter((p) => t.test(basename(p))).sort()
    if (hits.length === 0) throw new Error(`no installer matching ${t} under ${dir} — there is nothing to prove in-app audio in`)
    out.push(...hits)
  }
  return out
}

function main(): void {
  const args = process.argv.slice(2)
  let installers: string[]
  if (args[0] === '--find') {
    if (args.length !== 2) fail0('usage: check-desktop-voice-artifact.ts --find <dir>')
    try { installers = findInstallers(args[1]!) } catch (e) { fail0((e as Error).message) }
  } else {
    installers = args
  }
  if (installers.length === 0) fail0('usage: check-desktop-voice-artifact.ts <installer>... | --find <dir>')
  const version = pinnedVersion()
  let failed = 0
  for (const i of installers) {
    if (!existsSync(i)) { console.log(`FAIL ${i}: no such file`); failed++; continue }
    const r = checkInstaller(i, version)
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${basename(i)} — in-app audio (liblinphone ${version})`)
    for (const l of r.lines) console.log(l)
    if (!r.ok) failed++
  }
  if (failed) {
    console.log(`\n${failed} of ${installers.length} installer(s) do NOT carry working in-app audio. Refusing: a desktop release without audio must not publish (#1770).`)
    process.exit(1)
  }
  console.log(`\nAll ${installers.length} installer(s) carry in-app audio.`)
}

if (import.meta.main) main()
