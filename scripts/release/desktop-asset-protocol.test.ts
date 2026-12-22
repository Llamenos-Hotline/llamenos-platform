// @suite: repo
/**
 * The desktop app must never be built with Tauri's asset protocol (#3976).
 *
 * With the `protocol-asset` feature Tauri sets `GST_PLUGIN_PATH` to a prebuilt GStreamer plugin
 * that reads any file the user can read, ignoring the asset scope. The feature can arrive three
 * ways, and each is checked: Cargo (read from cargo's own resolution, so an alias or a plugin
 * crate that enables it counts), a Tauri config (the CLI adds the feature to the build from
 * `assetProtocol.enable`), and a build command.
 *
 * Also here: the release steps that take the plugin itself out of the .deb and .rpm, and prove
 * that no installer carries it.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BINARY } from './check-desktop-voice-artifact'
import { checkInstaller, checkTree, PLUGIN_DIR, PLUGIN_PATH } from './check-linux-asset-plugin'
import { strip } from './strip-linux-asset-plugin'

const ROOT = join(import.meta.dir, '..', '..')
const DESKTOP_DIR = join(ROOT, 'apps', 'desktop')
/** A cold cargo registry downloads the whole graph first. */
const CARGO_TIMEOUT_MS = 300_000

interface Metadata {
  packages: { id: string; name: string }[]
  resolve: { nodes: { id: string; features: string[] }[] }
}

interface TauriConfig {
  app?: { security?: { assetProtocol?: { enable?: boolean } } }
}

const readConfig = (file: string) => JSON.parse(readFileSync(join(DESKTOP_DIR, file), 'utf8')) as TauriConfig

describe('the desktop is never built with the Tauri asset protocol', () => {
  test('no desktop cargo feature enables tauri/protocol-asset', () => {
    const r = spawnSync(
      'cargo',
      ['metadata', '--locked', '--all-features', '--format-version', '1', '--manifest-path', join(DESKTOP_DIR, 'Cargo.toml')],
      { encoding: 'utf8', timeout: CARGO_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    )
    expect(r.status, r.error?.message ?? r.stderr).toBe(0)
    const metadata = JSON.parse(r.stdout) as Metadata
    const tauri = new Set(metadata.packages.filter((p) => p.name === 'tauri').map((p) => p.id))
    const features = metadata.resolve.nodes.filter((n) => tauri.has(n.id)).flatMap((n) => n.features)
    // The features the shell asks for, so an empty or wrong node cannot pass.
    expect(features).toEqual(expect.arrayContaining(['tray-icon', 'isolation']))
    expect(features).not.toContain('protocol-asset')
  }, CARGO_TIMEOUT_MS + 10_000)

  test('no Tauri config enables assetProtocol', () => {
    const configs = readdirSync(DESKTOP_DIR).filter((f) => /^tauri(\..+)?\.conf\.json5?$|^Tauri(\..+)?\.toml$/.test(f))
    expect(configs).toContain('tauri.conf.json')
    // JSON5 and TOML configs would need their own parser here: fail until one is added.
    expect(configs.filter((f) => !f.endsWith('.json'))).toEqual([])
    expect(configs.filter((f) => readConfig(f).app?.security?.assetProtocol?.enable)).toEqual([])
  })

  test('no package script or workflow passes it to a build', () => {
    const workflows = readdirSync(join(ROOT, '.github', 'workflows')).map((f) => join('.github', 'workflows', f))
    expect(workflows).toContain(join('.github', 'workflows', 'tauri-release.yml'))
    const offenders = ['package.json', ...workflows].filter((file) =>
      readFileSync(join(ROOT, file), 'utf8')
        .split('\n')
        .some((line) => !line.trimStart().startsWith('#') && /protocol-asset|assetProtocol/.test(line)),
    )
    expect(offenders).toEqual([])
  })
})

const has = (tool: string) => Bun.which(tool) !== null
/** CI must run the packaging tests; a developer machine without rpm may skip them. */
const skipWithout = (...tools: string[]) => !process.env['CI'] && !tools.every(has)

describe('the Linux packages do not carry the prebuilt asset GStreamer plugin', () => {
  const scratch: string[] = []
  afterEach(() => {
    for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function temp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'asset-plugin-test-'))
    scratch.push(dir)
    return dir
  }

  function write(root: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
      const path = join(root, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
  }

  const APP = { [`usr/bin/${BINARY}`]: 'app', 'usr/lib/Hotline/kept.txt': 'kept' }

  function must(cmd: string, ...args: string[]): void {
    const r = spawnSync(cmd, args, { encoding: 'utf8' })
    expect(r.status, `${cmd}: ${r.error?.message ?? r.stderr}`).toBe(0)
  }

  /** A real package holding the app and `files`, with a signature beside it. */
  function deb(files: Record<string, string>): string {
    const dir = temp()
    const tree = join(dir, 'tree')
    write(tree, { ...APP, ...files })
    write(tree, { 'DEBIAN/control': 'Package: hotline\nVersion: 1.0\nArchitecture: amd64\nMaintainer: t\nInstalled-Size: 500\nDescription: t\n' })
    write(tree, { 'DEBIAN/md5sums': Object.keys({ ...APP, ...files }).map((f) => `${'0'.repeat(32)}  ${f}\n`).join('') })
    const pkg = join(dir, 'app.deb')
    must('dpkg-deb', '--root-owner-group', '-b', tree, pkg)
    writeFileSync(`${pkg}.sig`, 'stale')
    return pkg
  }

  function rpm(files: Record<string, string>, extra: string[] = []): string {
    const dir = temp()
    const source = join(dir, 'source')
    const all = { ...APP, ...files }
    write(source, all)
    chmodSync(join(source, 'usr', 'bin', BINARY), 0o755)
    const dirs = PLUGIN_PATH in all ? ['/usr/lib/Hotline', `/${PLUGIN_DIR}`] : ['/usr/lib/Hotline']
    writeFileSync(join(dir, 'p.spec'), [
      '%define __os_install_post %{nil}', '%define debug_package %{nil}', '%define _build_id_links none',
      'Name: hotline', 'Version: 1.0', 'Release: 1', 'Summary: 100%% test', 'License: AGPL-3.0-or-later',
      'AutoReqProv: no', 'Requires: alsa-lib', ...extra, '%description', 'test', '%install', 'mkdir -p %{buildroot}',
      `cp -a "${source}/." %{buildroot}/`, '%files',
      ...dirs.map((d) => `%dir "${d}"`), ...Object.keys(all).map((f) => `"/${f}"`), '',
    ].join('\n'))
    must('rpmbuild', '-bb', '--define', `_topdir ${join(dir, 'top')}`, '--define', `_rpmdir ${dir}`, join(dir, 'p.spec'))
    const arch = readdirSync(dir).find((d) => existsSync(join(dir, d, 'hotline-1.0-1.' + d + '.rpm')))!
    const pkg = join(dir, arch, `hotline-1.0-1.${arch}.rpm`)
    writeFileSync(`${pkg}.sig`, 'stale')
    return pkg
  }

  test.skipIf(skipWithout('rpmbuild', 'cpio', '7z'))('keeps the epoch of a .rpm that has one', () => {
    const pkg = rpm({ [PLUGIN_PATH]: 'plugin' }, ['Epoch: 0'])
    expect(strip(pkg)).toBe(true)
    const epoch = spawnSync('rpm', ['-qp', '--qf', '%{EPOCH}', pkg], { encoding: 'utf8' })
    expect(epoch.stdout).toBe('0')
  })

  for (const [type, build, tools] of [
    ['.deb', deb, ['dpkg-deb']],
    ['.rpm', rpm, ['rpmbuild', 'cpio', '7z']],
  ] as const) {
    test.skipIf(skipWithout(...tools))(`strips the plugin from a ${type} and drops its stale signature`, () => {
      const pkg = build({ [PLUGIN_PATH]: 'plugin' })
      expect(checkInstaller(pkg)).toEqual([`ships ${PLUGIN_PATH}`])
      expect(strip(pkg)).toBe(true)
      expect(checkInstaller(pkg)).toEqual([])
      expect(existsSync(`${pkg}.sig`)).toBe(false)
    })

    test.skipIf(skipWithout(...tools))(`leaves a ${type} without the plugin untouched`, () => {
      const pkg = build({})
      const bytes = readFileSync(pkg)
      expect(strip(pkg)).toBe(false)
      expect(readFileSync(pkg).equals(bytes)).toBe(true)
      expect(existsSync(`${pkg}.sig`)).toBe(true)
    })
  }

  test.skipIf(skipWithout('rpmbuild', 'cpio', '7z'))('refuses a .rpm it cannot rebuild faithfully', () => {
    const pkg = rpm({ [PLUGIN_PATH]: 'plugin' }, ['%post', 'true'])
    const bytes = readFileSync(pkg)
    expect(() => strip(pkg)).toThrow(/changed more than the plugin/)
    expect(readFileSync(pkg).equals(bytes)).toBe(true)
  })

  test('the Linux release leg strips before it signs, then checks every installer', () => {
    const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'tauri-release.yml'), 'utf8')
    const order = [
      'run: bun run tauri:build -- --features voice --config "apps/desktop/tauri.voice.${VOICE_TARGET}.conf.json"',
      'run: bun scripts/release/strip-linux-asset-plugin.ts --find apps/desktop/target',
      'bunx tauri signer sign "$f"',
      'run: bun scripts/release/check-linux-asset-plugin.ts --find apps/desktop/target',
    ].map((step) => workflow.lastIndexOf(step))
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  test.each([
    ['the plugin at its own path', PLUGIN_PATH],
    ['another library in the plugin directory', `${PLUGIN_DIR}/libgstother.so`],
    ['the plugin where an AppImage carries it', 'squashfs-root/usr/lib/gstreamer-1.0/libgsttauriasset.so'],
  ])('the installer check rejects %s', (_, path) => {
    const root = temp()
    write(root, { ...APP, [path]: 'plugin' })
    expect(checkTree(root)).toEqual([`ships ${path}`])
  })

  test('the installer check rejects a tree that is not an unpacked app', () => {
    expect(checkTree(temp())).toEqual([`no usr/bin/${BINARY} in the unpacked installer`])
  })
})
