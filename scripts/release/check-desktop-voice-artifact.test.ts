// @suite: repo
// The in-app audio artifact check (#1770), executed for real against installers
// built here: a C "app" linked against a stand-in liblinphone.so.10, packed into a
// .deb with dpkg-deb, then unpacked and judged by check-desktop-voice-artifact.ts
// exactly as the release leg judges the real ones.
//
// Every failing case is a MUTATION of the passing fixture, so a check that always
// fails (or always passes) cannot satisfy this file. The cases are the ways a
// release can look complete and not be: the binary built without `voice`, the
// library not bundled, a different library on the loader path, bytes that are not
// the staged ones, a dynamic plugin or its dependency closure missing, AEC not
// registered, the grammars or the notices missing.
//
// Needs cc and dpkg-deb (Linux). Missing tools fail the file rather than skip it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseElf, parsePe } from './binary-deps'
import { BINARY, checkInstaller, findInstallers, probeMediaFilter, PRODUCT } from './check-desktop-voice-artifact'
import { APPIMAGE_NESTED_RUNPATH, MANIFEST, parseManifest, PLUGIN_MANIFEST, stageAppImageNestedPlugin } from './stage-linphone-runtime'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const VERSION = '5.5.39'
let scratch: string

function sh(cmd: string, args: string[], cwd?: string): void {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.error?.message ?? r.stderr}`)
}

interface Fixture {
  /** Link the app binary against liblinphone (a `voice` build). */
  linked: boolean
  /** Ship liblinphone.so.10 in the package. */
  bundled: boolean
  /** What the bundled library reports from linphone_core_get_version(). */
  version: string
  /** RUNPATH of the app binary. */
  runpath: string
  grammars: boolean
  noticesNamesLib: boolean
  agplText: string
  /** Rewrite the manifest digest (bytes that are not the staged ones). */
  corruptManifest: boolean
  /** Ship the dynamically loaded WebRTC AEC plugin and its manifest. */
  plugin: boolean
  /** AppImage layout: beside the static libraries in usr/lib. */
  flatPlugin: boolean
  pluginManifest: boolean
  noticesNamesPlugin: boolean
  corruptPluginManifest: boolean
  /** Give the plugin a DT_NEEDED entry no installer library satisfies. */
  pluginMissingDependency: boolean
  /** What the stand-in core reports for MSWebRTCAEC. */
  webrtcSupported: boolean
}

const GOOD: Fixture = {
  linked: true,
  bundled: true,
  version: VERSION,
  runpath: `$ORIGIN/../lib/${PRODUCT}/linphone-sdk/lib:$ORIGIN/../lib`,
  grammars: true,
  noticesNamesLib: true,
  agplText: 'GNU AFFERO GENERAL PUBLIC LICENSE\n',
  corruptManifest: false,
  plugin: true,
  flatPlugin: false,
  pluginManifest: true,
  noticesNamesPlugin: true,
  corruptPluginManifest: false,
  pluginMissingDependency: false,
  webrtcSupported: true,
}

let n = 0
/** Build a .deb laid out like the real one, varied by `over`. */
function buildDeb(over: Partial<Fixture> = {}): string {
  const f = { ...GOOD, ...over }
  const dir = join(scratch, `fx${n++}`)
  const root = join(dir, 'root')
  const sdk = join(root, 'usr', 'lib', PRODUCT, 'linphone-sdk')
  const libDir = join(sdk, 'lib')
  const build = join(dir, 'build')
  for (const d of [join(root, 'DEBIAN'), join(root, 'usr', 'bin'), libDir, join(sdk, 'licenses'), build]) mkdirSync(d, { recursive: true })

  // The stand-in liblinphone: the version and core/media-filter symbols the probes call.
  writeFileSync(join(build, 'linphone.c'), `
#include <string.h>
static int core;
const char *linphone_core_get_version(void) { return "${f.version}"; }
void *linphone_factory_get(void) { return &core; }
void linphone_factory_set_data_dir(void *f, const char *p) { (void)f; (void)p; }
void linphone_factory_set_config_dir(void *f, const char *p) { (void)f; (void)p; }
void linphone_factory_set_top_resources_dir(void *f, const char *p) { (void)f; (void)p; }
void linphone_factory_set_msplugins_dir(void *f, const char *p) { (void)f; (void)p; }
void *linphone_factory_create_core_3(void *f, const char *c, const char *r, void *d) { (void)f; (void)c; (void)r; (void)d; return &core; }
void linphone_core_enable_database(void *c, int on) { (void)c; (void)on; }
void linphone_core_enable_lime_x3dh(void *c, int on) { (void)c; (void)on; }
int linphone_core_start(void *c) { (void)c; return 0; }
void linphone_core_stop(void *c) { (void)c; }
void linphone_core_unref(void *c) { (void)c; }
void *linphone_core_get_ms_factory(void *c) { return c; }
int linphone_core_is_media_filter_supported(void *c, const char *name) { (void)c; return strcmp(name, "MSWebRTCAEC") == 0 && ${f.webrtcSupported ? 1 : 0}; }
`)
  const lib = join(build, 'liblinphone.so.10')
  sh('cc', ['-shared', '-fPIC', '-Wl,-soname,liblinphone.so.10', '-o', lib, join(build, 'linphone.c')])

  const app = join(root, 'usr', 'bin', BINARY)
  if (f.linked) {
    writeFileSync(join(build, 'main.c'), 'extern const char *linphone_core_get_version(void);\nint main(void) { return linphone_core_get_version()[0] == 0; }\n')
    sh('cc', ['-o', app, join(build, 'main.c'), `-L${build}`, '-l:liblinphone.so.10', '-Wl,--no-as-needed', `-Wl,-rpath,${f.runpath}`])
  } else {
    writeFileSync(join(build, 'main.c'), 'int main(void) { return 0; }\n')
    sh('cc', ['-o', app, join(build, 'main.c')])
  }

  if (f.bundled) writeFileSync(join(libDir, 'liblinphone.so.10'), readFileSync(lib))
  const digest = createHash('sha256').update(readFileSync(lib)).digest('hex')
  writeFileSync(join(sdk, MANIFEST), `${f.corruptManifest ? '0'.repeat(64) : digest}  liblinphone.so.10\n`)

  writeFileSync(join(build, 'plugin.c'), `extern const char *linphone_core_get_version(void);\n${f.pluginMissingDependency ? 'extern void missing_dependency(void);' : ''}\nvoid libmswebrtc_init(void) { (void)linphone_core_get_version(); ${f.pluginMissingDependency ? 'missing_dependency();' : ''} }\n`)
  const plugin = join(build, 'libmswebrtc.so')
  const pluginDeps = [`-L${build}`, '-l:liblinphone.so.10']
  if (f.pluginMissingDependency) {
    writeFileSync(join(build, 'missing.c'), 'void missing_dependency(void) {}\n')
    sh('cc', ['-shared', '-fPIC', '-Wl,-soname,libnot-shipped.so', '-o', join(build, 'libnot-shipped.so'), join(build, 'missing.c')])
    pluginDeps.push('-l:libnot-shipped.so')
  }
  sh('cc', ['-shared', '-fPIC', '-o', plugin, join(build, 'plugin.c'), ...pluginDeps, '-Wl,--no-as-needed', '-Wl,-rpath,$ORIGIN'])
  if (f.plugin) {
    const pluginDir = f.flatPlugin ? join(root, 'usr', 'lib') : join(libDir, 'mediastreamer', 'plugins')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(join(pluginDir, 'libmswebrtc.so'), readFileSync(plugin))
    if (f.flatPlugin) {
      const runtimeDir = join(libDir, 'mediastreamer', 'plugins')
      mkdirSync(runtimeDir, { recursive: true })
      writeFileSync(join(root, 'usr', 'lib', 'liblinphone.so.10'), readFileSync(lib))
      stageAppImageNestedPlugin(plugin, join(runtimeDir, 'libmswebrtc.so'))
    }
  }
  const pluginDigest = createHash('sha256').update(readFileSync(plugin)).digest('hex')
  if (f.pluginManifest) writeFileSync(join(sdk, PLUGIN_MANIFEST), `${f.corruptPluginManifest ? '0'.repeat(64) : pluginDigest}  libmswebrtc.so\n`)
  if (f.grammars) {
    mkdirSync(join(sdk, 'share', 'belr', 'grammars'), { recursive: true })
    writeFileSync(join(sdk, 'share', 'belr', 'grammars', 'sip_grammar.belr'), 'grammar')
  }
  const notices = [f.noticesNamesLib ? '| liblinphone | `liblinphone.so.10` | AGPL |' : '| nothing |', f.noticesNamesPlugin ? '| mswebrtc | `libmswebrtc.so` | AGPL |' : '| nothing |'].join('\n')
  writeFileSync(join(sdk, 'NOTICES.md'), `${notices}\n`)
  writeFileSync(join(sdk, 'licenses', 'AGPL-3.0.txt'), f.agplText)
  writeFileSync(join(sdk, 'licenses', 'GPL-3.0.txt'), '                    GNU GENERAL PUBLIC LICENSE\n')
  writeFileSync(join(sdk, 'licenses', 'LGPL-2.1.txt'), 'GNU LESSER GENERAL PUBLIC LICENSE\n')
  writeFileSync(join(root, 'DEBIAN', 'control'), 'Package: hotline-fixture\nVersion: 1.0\nArchitecture: amd64\nMaintainer: test <test@example.invalid>\nDescription: fixture\n')
  const deb = join(dir, 'fixture.deb')
  sh('dpkg-deb', ['--root-owner-group', '--build', root, deb])
  return deb
}

function judge(over: Partial<Fixture> = {}) {
  const r = checkInstaller(buildDeb(over), VERSION)
  return { ok: r.ok, out: r.lines.join('\n') }
}

function judgeWindowsDescriptorProbe() {
  const deb = buildDeb()
  const root = join(scratch, 'windows-descriptor-probe')
  sh('dpkg-deb', ['-x', deb, root])
  const sdk = join(root, 'usr', 'lib', PRODUCT, 'linphone-sdk')
  const libDir = join(sdk, 'lib')
  const source = join(scratch, 'mediastreamer2.c')
  writeFileSync(source, `
typedef struct fixture_list { struct fixture_list *next; struct fixture_list *prev; void *data; } fixture_list;
typedef struct fixture_desc {
  const char *driver_type;
  void *detect;
  void *init;
  void *set_level;
  void *get_level;
  void *set_capture;
  void *set_control;
  void *get_control;
  void *create_reader;
  void *create_writer;
  void *uninit;
  void *duplicate;
  void *unload;
  void *usage_hint;
  void *audio_session_activated;
  void *callkit_enabled;
  void *audio_route_changed;
  void *configure;
  void *reload_requested;
} fixture_desc;
static void *fixture_constructor(void *card) { (void)card; return 0; }
static fixture_desc wasapi = {
  .driver_type = "WASAPI",
  .create_reader = fixture_constructor,
  .create_writer = fixture_constructor,
};
static fixture_list node = { .data = &wasapi };
fixture_list *bctbx_list_next(const fixture_list *elem) { return elem->next; }
void *bctbx_list_get_data(const fixture_list *elem) { return elem->data; }
static struct {
  void *factory;
  fixture_list *cards;
  fixture_list *descs;
  char *param_string;
} manager = { .descs = &node };
void *ms_factory_get_snd_card_manager(void *factory) { (void)factory; return &manager; }
`)
  sh('cc', ['-shared', '-fPIC', '-o', join(libDir, 'mediastreamer2.dll'), source])
  sh('cc', ['-shared', '-fPIC', '-o', join(libDir, 'bctoolbox.dll'), source])
  return probeMediaFilter(
    join(libDir, 'liblinphone.so.10'),
    libDir,
    join(sdk, 'share'),
    join(libDir, 'mediastreamer', 'plugins'),
    'win32',
  )
}

function persistentWindowsLock() {
  const state = { attempts: 0, now: 0, delays: [] as number[] }
  const options = {
    platform: 'win32' as const,
    now: () => state.now,
    sleep: (ms: number) => { state.delays.push(ms); state.now += ms },
    remove: () => {
      state.attempts++
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    },
  }
  return { state, options }
}

beforeAll(() => {
  scratch = tmpDir('voice-artifact-test-')
})
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/**
 * The cases below inject a cleanup that always fails, so `checkInstaller` leaves its
 * own scratch directory behind by design. The lock is simulated; the directory is
 * real, and the warning names it — remove it here so the case does not leak (#3893).
 */
function removeReportedScratch(lines: readonly string[]): void {
  for (const line of lines) {
    const named = /temporary artifact directory (\S+):/.exec(line)
    if (named) rmSync(named[1] as string, { recursive: true, force: true })
  }
}

describe('check-desktop-voice-artifact: judges the installer, not the build (#1770)', () => {
  test('passes an installer whose binary links the bundled liblinphone', () => {
    const { ok, out } = judge()
    expect(out).toContain(`was built with voice: DT_NEEDED liblinphone.so.10`)
    expect(out).toContain(`linphone_core_get_version() = ${VERSION}`)
    expect(out).toContain('all 1 bundled libraries load from the installer')
    expect(out).toContain('all 1 bundled plugins present with the staged bytes')
    expect(out).toContain('libmswebrtc.so dependency closure resolves inside the installer')
    expect(out).toContain('MSWebRTCAEC is registered by the bundled libmswebrtc plugin')
    // Listed by where it is in the unpacked installer, not where staging put it.
    expect(out).toMatch(new RegExp(`^  LIB   usr/lib/${PRODUCT}/linphone-sdk/lib/liblinphone\\.so\\.10  sha256:[0-9a-f]{16}$`, 'm'))
    expect(out).not.toContain('FAIL')
    expect(ok).toBe(true)
  }, 60_000)

  test('retries transient Windows EBUSY and EPERM cleanup locks', () => {
    let attempts = 0
    let now = 0
    const delays: number[] = []
    const codes = ['EBUSY', 'EPERM']
    const r = checkInstaller(buildDeb(), VERSION, {
      platform: 'win32',
      now: () => now,
      sleep: (ms) => { delays.push(ms); now += ms },
      remove: (path) => {
        attempts++
        if (attempts <= codes.length) throw Object.assign(new Error(`${codes[attempts - 1]}: resource busy or locked`), { code: codes[attempts - 1] })
        rmSync(path, { recursive: true, force: true })
      },
    })
    expect(r.ok).toBe(true)
    expect(attempts).toBe(3)
    expect(delays).toEqual([50, 50])
    expect(r.lines.join('\n')).not.toContain('WARN')
  })

  test('warns about persistent cleanup failure without failing a passing artifact', () => {
    const cleanup = persistentWindowsLock()
    const r = checkInstaller(buildDeb(), VERSION, cleanup.options)
    removeReportedScratch(r.lines)
    const out = r.lines.join('\n')
    expect(r.ok).toBe(true)
    expect(out).toContain('WARN')
    expect(out).toContain('cleanup')
    expect(out).toContain('EBUSY')
    expect(out).not.toContain('FAIL')
    expect(cleanup.state.now).toBe(5000)
    expect(cleanup.state.delays).toHaveLength(100)
    expect(cleanup.state.delays.every((delay) => delay === 50)).toBe(true)
  })

  test('keeps a real artifact failure as FAIL despite persistent cleanup failure', () => {
    const cleanup = persistentWindowsLock()
    const r = checkInstaller(buildDeb({ linked: false }), VERSION, cleanup.options)
    removeReportedScratch(r.lines)
    const out = r.lines.join('\n')
    expect(r.ok).toBe(false)
    expect(out).toContain('built WITHOUT the voice feature')
    expect(out).toContain('WARN')
    expect(out).toContain('EBUSY')
    expect(cleanup.state.now).toBe(5000)
  })

  test('FAILS a binary built without voice (the 0.22.0 defect)', () => {
    const { ok, out } = judge({ linked: false })
    expect(out).toContain('built WITHOUT the voice feature')
    expect(ok).toBe(false)
  })

  test('FAILS a voice binary whose installer does not carry liblinphone', () => {
    const { ok, out } = judge({ bundled: false })
    expect(out).toContain('ldd: not found: liblinphone.so.10')
    expect(ok).toBe(false)
  })

  test('FAILS when the loader resolves liblinphone outside the installer', () => {
    const elsewhere = join(scratch, 'system-lib')
    mkdirSync(elsewhere, { recursive: true })
    writeFileSync(join(elsewhere, 'linphone.c'), `const char *linphone_core_get_version(void) { return "${VERSION}"; }\n`)
    sh('cc', ['-shared', '-fPIC', '-Wl,-soname,liblinphone.so.10', '-o', join(elsewhere, 'liblinphone.so.10'), join(elsewhere, 'linphone.c')])
    const { ok, out } = judge({ runpath: elsewhere })
    expect(out).toContain('not to a file inside the installer')
    expect(ok).toBe(false)
  })

  test('FAILS a bundled library that is not the pinned version', () => {
    const { ok, out } = judge({ version: '5.5.38' })
    expect(out).toContain(`did not load as ${VERSION}`)
    expect(ok).toBe(false)
  })

  test('FAILS bundled bytes that are not the staged ones', () => {
    const { ok, out } = judge({ corruptManifest: true })
    expect(out).toContain('liblinphone.so.10 (sha256 differs)')
    expect(ok).toBe(false)
  })

  test('FAILS the old artifact shape: no dynamically loaded WebRTC plugin', () => {
    const { ok, out } = judge({ plugin: false })
    expect(out).toContain('libmswebrtc.so (missing)')
    expect(ok).toBe(false)
  })

  test('FAILS an installer without the dynamic-plugin manifest', () => {
    const { ok, out } = judge({ pluginManifest: false })
    expect(out).toContain(PLUGIN_MANIFEST)
    expect(ok).toBe(false)
  })

  test('FAILS plugin bytes that are not the staged ones', () => {
    const { ok, out } = judge({ corruptPluginManifest: true })
    expect(out).toContain('libmswebrtc.so (sha256 differs)')
    expect(ok).toBe(false)
  })

  test('FAILS a plugin whose own dependency closure is incomplete', () => {
    const { ok, out } = judge({ pluginMissingDependency: true })
    expect(out).toContain('libnot-shipped.so')
    expect(ok).toBe(false)
  })

  test('FAILS notices that do not name the dynamically loaded plugin', () => {
    const { ok, out } = judge({ noticesNamesPlugin: false })
    expect(out).toContain('NOTICES.md does not name: libmswebrtc.so')
    expect(ok).toBe(false)
  })

  test('compiles the hyphenated native probe source with an explicit valid crate name', () => {
    const realRustc = spawnSync('which', ['rustc'], { encoding: 'utf8' }).stdout.trim()
    expect(realRustc).not.toBe('')
    const bin = join(scratch, 'crate-name-rustc-bin')
    const argsFile = join(scratch, 'crate-name-rustc-args')
    mkdirSync(bin)
    writeFileSync(join(bin, 'rustc'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nexec "${realRustc}" "$@"\n`)
    chmodSync(join(bin, 'rustc'), 0o755)
    const module = join(import.meta.dir, 'check-desktop-voice-artifact.ts')
    const root = join(scratch, 'crate-name-probe')
    sh('dpkg-deb', ['-x', buildDeb(), root])
    const sdk = join(root, 'usr', 'lib', PRODUCT, 'linphone-sdk')
    const libDir = join(sdk, 'lib')
    const probeArgs = [join(libDir, 'liblinphone.so.10'), join(sdk, 'share'), join(libDir, 'mediastreamer', 'plugins'), libDir]
    const child = spawnSync(process.execPath, ['-e', `
      import { probeMediaFilter } from ${JSON.stringify(module)}
      const [lib, resources, plugins, searchDir] = ${JSON.stringify(probeArgs)}
      const result = probeMediaFilter(lib, resources, plugins, '/missing-state', searchDir, 'linux')
      console.log(JSON.stringify(result))
    `], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` } })
    expect(child.stderr).toBe('')
    expect(child.status).toBe(0)
    const result = JSON.parse(child.stdout) as ReturnType<typeof probeMediaFilter>
    expect(result.error).toBeUndefined()
    expect(result.supported).toBe(true)
    expect(result.wasapiSupported).toBe(false)
    const args = readFileSync(argsFile, 'utf8').trim().split('\n')
    expect(args).toContain('--crate-name=probe_desktop_voice')
    expect(args.some((arg) => arg.endsWith('probe-desktop-voice.rs'))).toBe(true)
  })

  test('Windows media-filter probe traverses WASAPI descriptors in a standalone native child', () => {
    const unavailableBun = join(scratch, 'unavailable-bun')
    writeFileSync(unavailableBun, '#!/bin/sh\nexit 97\n')
    chmodSync(unavailableBun, 0o755)
    const execPath = process.execPath
    process.execPath = unavailableBun
    try {
      const result = judgeWindowsDescriptorProbe()
      expect(result.error).toBeUndefined()
      expect(result.supported).toBe(true)
      expect(result.wasapiSupported).toBe(true)
    } finally {
      process.execPath = execPath
    }
  })

  test('FAILS when liblinphone cannot register MSWebRTCAEC from the bundled plugin', () => {
    const { ok, out } = judge({ webrtcSupported: false })
    expect(out).toContain('MSWebRTCAEC')
    expect(ok).toBe(false)
  })

  test('FAILS an installer without the belr grammars (liblinphone aborts without them)', () => {
    const { ok, out } = judge({ grammars: false })
    expect(out).toContain('sip_grammar.belr')
    expect(ok).toBe(false)
  })

  test('FAILS notices that do not name a bundled library', () => {
    const { ok, out } = judge({ noticesNamesLib: false })
    expect(out).toContain('NOTICES.md does not name: liblinphone.so.10')
    expect(ok).toBe(false)
  })

  test('FAILS when the AGPL text is not shipped', () => {
    const { ok, out } = judge({ agplText: 'something else\n' })
    expect(out).toContain('AGPL-3.0.txt missing or not the GNU AFFERO GENERAL PUBLIC LICENSE text')
    expect(ok).toBe(false)
  })

  test('--find refuses a leg that did not produce every installer type', () => {
    const dir = join(scratch, 'find', 'release', 'bundle', 'deb')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'x.deb'), '')
    expect(() => findInstallers(join(scratch, 'find'), 'linux')).toThrow(/AppImage/)
    writeFileSync(join(dir, 'x.AppImage'), '')
    writeFileSync(join(dir, 'x.rpm'), '')
    expect(findInstallers(join(scratch, 'find'), 'linux')).toHaveLength(3)
    expect(() => findInstallers(join(scratch, 'find'), 'win32')).toThrow(/msi/)
    expect(() => findInstallers(join(scratch, 'find'), 'darwin')).toThrow(/no release leg/)
  })

  // Tauri 2.13 leaves the linuxdeploy tools it downloaded in bundle/appimage/tools/ (#4003). They
  // are AppImages, but not installers: the check must not judge them, nor skip a real installer.
  test('--find takes installers from release/bundle/<kind>/ only, never the bundler tools or an unpacked AppDir', () => {
    const root = join(scratch, 'find-tools')
    const bundle = join(root, 'release', 'bundle')
    for (const sub of ['deb', 'rpm', 'appimage', 'appimage/tools', 'appimage/Hotline.AppDir/usr/bin']) mkdirSync(join(bundle, sub), { recursive: true })
    writeFileSync(join(bundle, 'deb', 'Hotline_1_amd64.deb'), '')
    writeFileSync(join(bundle, 'rpm', 'Hotline-1.x86_64.rpm'), '')
    writeFileSync(join(bundle, 'appimage', 'Hotline_1_amd64.AppImage'), '')
    writeFileSync(join(bundle, 'appimage', 'tools', 'linuxdeploy-07333c6-x86_64.AppImage'), '')
    writeFileSync(join(bundle, 'appimage', 'tools', 'linuxdeploy-plugin-appimage.AppImage'), '')
    writeFileSync(join(bundle, 'appimage', 'Hotline.AppDir', 'usr', 'bin', 'nested.AppImage'), '')
    expect(findInstallers(root, 'linux').map((p) => basename(p)).sort()).toEqual(['Hotline-1.x86_64.rpm', 'Hotline_1_amd64.AppImage', 'Hotline_1_amd64.deb'])
  })

  test('--find does not count a tool AppImage as the AppImage installer a leg must produce', () => {
    const root = join(scratch, 'find-tools-only')
    const bundle = join(root, 'release', 'bundle')
    for (const sub of ['deb', 'rpm', 'appimage/tools']) mkdirSync(join(bundle, sub), { recursive: true })
    writeFileSync(join(bundle, 'deb', 'x.deb'), '')
    writeFileSync(join(bundle, 'rpm', 'x.rpm'), '')
    writeFileSync(join(bundle, 'appimage', 'tools', 'linuxdeploy-x86_64.AppImage'), '')
    expect(() => findInstallers(root, 'linux')).toThrow(/AppImage/)
  })
})

describe('binary-deps: reads dependency tables from the bytes', () => {
  test('ELF: DT_NEEDED and RUNPATH of a linked binary', () => {
    const deb = buildDeb()
    const out = join(scratch, 'elf-x')
    sh('dpkg-deb', ['-x', deb, out])
    const d = parseElf(readFileSync(join(out, 'usr', 'bin', BINARY)))
    expect(d.needed).toContain('liblinphone.so.10')
    expect(d.needed).toContain('libc.so.6')
    expect(d.runpath).toEqual([`$ORIGIN/../lib/${PRODUCT}/linphone-sdk/lib`, '$ORIGIN/../lib'])
  })

  test('ELF: AppImage checks flat plugin bytes and resolves the nested runtime copy without LD_LIBRARY_PATH', () => {
    const deb = buildDeb({ flatPlugin: true })
    const out = join(scratch, 'elf-plugin')
    sh('dpkg-deb', ['-x', deb, out])
    const plugin = join(out, 'usr', 'lib', 'libmswebrtc.so')
    const nested = join(out, 'usr', 'lib', PRODUCT, 'linphone-sdk', 'lib', 'mediastreamer', 'plugins', 'libmswebrtc.so')
    expect(parseElf(readFileSync(plugin)).runpath).toEqual(['$ORIGIN'])
    expect(parseElf(readFileSync(nested)).runpath).toEqual([APPIMAGE_NESTED_RUNPATH])
    const env = { ...process.env }
    delete env['LD_LIBRARY_PATH']
    const ldd = spawnSync('ldd', [nested], { env, encoding: 'utf8' })
    expect(ldd.status).toBe(0)
    expect(ldd.stdout).not.toContain('not found')
    expect(ldd.stdout).toContain(`usr/lib/${PRODUCT}/linphone-sdk/lib/mediastreamer/plugins/../../../../../liblinphone.so.10`)
    const judged = checkInstaller(deb, VERSION)
    expect(judged.ok).toBe(true)
    expect(judged.lines.join('\n')).toContain('usr/lib/libmswebrtc.so')
  })

  test('ELF: refuses a truncated file instead of reporting no dependencies', () => {
    const deb = buildDeb()
    const out = join(scratch, 'elf-t')
    sh('dpkg-deb', ['-x', deb, out])
    const b = readFileSync(join(out, 'usr', 'bin', BINARY))
    expect(() => parseElf(b.subarray(0, 200))).toThrow(/truncated|outside/)
    expect(() => parseElf(Buffer.from('not an elf at all, padding padding padding padding padding padding'))).toThrow(/not an ELF/)
  })

  /** A minimal PE32+ image: one section holding an import and a delay-import directory. */
  function pe(imports: string[], delay: string[]): Buffer {
    const b = Buffer.alloc(0x800)
    b.write('MZ', 0, 'latin1')
    const peOff = 0x80
    b.writeUInt32LE(peOff, 0x3c)
    b.writeUInt32LE(0x00004550, peOff)
    b.writeUInt16LE(0x8664, peOff + 4) // machine
    b.writeUInt16LE(1, peOff + 6) // one section
    const optSize = 240
    b.writeUInt16LE(optSize, peOff + 20)
    const opt = peOff + 24
    b.writeUInt16LE(0x20b, opt)
    b.writeUInt32LE(16, opt + 108)
    const ddir = opt + 112
    const sect = opt + optSize
    const VA = 0x1000
    const RAW = 0x400
    b.write('.idata\0\0', sect, 'latin1')
    b.writeUInt32LE(0x400, sect + 8)
    b.writeUInt32LE(VA, sect + 12)
    b.writeUInt32LE(0x400, sect + 16)
    b.writeUInt32LE(RAW, sect + 20)
    // Layout inside the section: import descriptors, delay descriptors, then names.
    let names = 0x200
    const name = (s: string) => { const rva = VA + names; b.write(`${s}\0`, RAW + names, 'latin1'); names += s.length + 1; return rva }
    let d = 0
    for (const i of imports) { b.writeUInt32LE(1, RAW + d); b.writeUInt32LE(name(i), RAW + d + 12); b.writeUInt32LE(1, RAW + d + 16); d += 20 }
    d += 20 // all-zero terminator
    const delayStart = d
    for (const i of delay) { b.writeUInt32LE(1, RAW + d); b.writeUInt32LE(name(i), RAW + d + 4); d += 32 }
    b.writeUInt32LE(VA, ddir + 8) // [1] import
    b.writeUInt32LE(delayStart, ddir + 12)
    if (delay.length) b.writeUInt32LE(VA + delayStart, ddir + 13 * 8)
    return b
  }

  test('PE: import and delay-import DLL names', () => {
    const d = parsePe(pe(['liblinphone.dll', 'KERNEL32.dll'], ['bctoolbox.dll']))
    expect(d.imports).toEqual(['liblinphone.dll', 'KERNEL32.dll'])
    expect(d.delayImports).toEqual(['bctoolbox.dll'])
  })

  test('PE: a binary without liblinphone reports exactly what it imports', () => {
    expect(parsePe(pe(['KERNEL32.dll'], [])).imports).toEqual(['KERNEL32.dll'])
  })

  test('PE: refuses a truncated image', () => {
    expect(() => parsePe(pe(['liblinphone.dll'], []).subarray(0, 0x300))).toThrow(/truncated|no section/)
  })
})

describe('the staging manifest', () => {
  test('parses digest + name lines and refuses anything else', () => {
    const m = parseManifest(`${'a'.repeat(64)}  liblinphone.so.10\n${'b'.repeat(64)}  libortp.so.15\n`)
    expect([...m.keys()]).toEqual(['liblinphone.so.10', 'libortp.so.15'])
    expect(() => parseManifest('')).toThrow(/no libraries/)
    expect(() => parseManifest('nothex  liblinphone.so.10\n')).toThrow(/malformed/)
  })
})
