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
 * Also here: the release check that the plugin Tauri's bundler puts in the .deb and .rpm anyway
 * is the pinned one, and that the SBOM records it.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'
import { BINARY } from './check-desktop-voice-artifact'
import { checkInstaller, checkTree, PLUGIN_PATH, SDK_DIR } from './check-linux-asset-plugin'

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

afterAll(cleanupTmpDirs)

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

const sha256 = (content: string) => createHash('sha256').update(content).digest('hex')
const elf = (name: string) => `\x7fELF ${name}`

describe('the binaries in the Linux packages are accounted for', () => {
  const PLUGIN = elf('plugin')
  const LIB = elf('linked library')
  const MEDIA_PLUGIN = elf('media plugin')
  const APP = {
    [`usr/bin/${BINARY}`]: elf('app'),
    [`${SDK_DIR}/BUNDLED-LIBRARIES.txt`]: `${sha256(LIB)}  libstaged.so\n`,
    [`${SDK_DIR}/BUNDLED-PLUGINS.txt`]: `${sha256(MEDIA_PLUGIN)}  libmsstaged.so\n`,
    [`${SDK_DIR}/lib/libstaged.so`]: LIB,
    [`${SDK_DIR}/lib/mediastreamer/plugins/libmsstaged.so`]: MEDIA_PLUGIN,
    [`${SDK_DIR}/NOTICES.md`]: 'not a binary',
  }

  function tree(files: Record<string, string>): string {
    const root = tmpDir('asset-plugin-test-')
    for (const [rel, content] of Object.entries(files)) {
      const path = join(root, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
    return root
  }

  test.each(['deb', 'rpm'] as const)('a .%s holding the app, the staged libraries and the pinned plugin passes', (type) => {
    expect(checkTree(tree({ ...APP, [PLUGIN_PATH]: PLUGIN }), type, sha256(PLUGIN))).toEqual([])
  })

  test('a .rpm may omit the plugin; a .deb may not, or the SBOM record would be false', () => {
    expect(checkTree(tree(APP), 'rpm', sha256(PLUGIN))).toEqual([])
    expect(checkTree(tree(APP), 'deb', sha256(PLUGIN))).toEqual([expect.stringContaining(`no ${PLUGIN_PATH}`)])
  })

  test.each([
    ['the plugin with other bytes', PLUGIN_PATH, elf('other plugin')],
    ['a script where the plugin belongs', PLUGIN_PATH, 'not even ELF'],
    ['the plugin at another path', 'usr/lib/gstreamer-1.0/libgsttauriasset.so', PLUGIN],
    ['a binary nothing lists', 'usr/lib/libother.so', elf('other')],
    ['a library no manifest lists', `${SDK_DIR}/lib/libother.so`, elf('other')],
    ['a staged library with other bytes', `${SDK_DIR}/lib/libstaged.so`, elf('rebuilt')],
  ])('rejects %s', (_, path, content) => {
    const root = tree({ ...APP, [PLUGIN_PATH]: PLUGIN, [path]: content })
    expect(checkTree(root, 'deb', sha256(PLUGIN))).toContain(`unaccounted binary ${path} (sha256 ${sha256(content)})`)
  })

  test('an AppImage may carry system libraries, but no Tauri plugin', () => {
    const app = { [`squashfs-root/usr/bin/${BINARY}`]: elf('app'), 'squashfs-root/usr/lib/libsystem.so': elf('system') }
    expect(checkTree(tree(app), 'AppImage')).toEqual([])
    const path = 'squashfs-root/usr/lib/gstreamer-1.0/libgsttauriasset.so'
    expect(checkTree(tree({ ...app, [path]: PLUGIN }), 'AppImage')).toEqual([`unaccounted binary ${path} (sha256 ${sha256(PLUGIN)})`])
  })

  test('rejects a tree that is not an unpacked app', () => {
    expect(checkTree(tree({}), 'deb')).toEqual([`no usr/bin/${BINARY} in the unpacked installer`])
  })

  // CI must run this; a developer machine without dpkg-deb may skip it.
  test.skipIf(!process.env['CI'] && !Bun.which('dpkg-deb'))('reads a real .deb and holds it to the pinned sha256', () => {
    const root = tree({
      ...APP,
      [PLUGIN_PATH]: PLUGIN,
      'DEBIAN/control': 'Package: hotline\nVersion: 1.0\nArchitecture: amd64\nMaintainer: t\nDescription: t\n',
    })
    const pkg = join(tmpDir('asset-plugin-test-'), 'app.deb')
    const r = spawnSync('dpkg-deb', ['--root-owner-group', '-b', root, pkg], { encoding: 'utf8' })
    expect(r.status, r.error?.message ?? r.stderr).toBe(0)
    expect(checkInstaller(pkg)).toEqual([`unaccounted binary ${PLUGIN_PATH} (sha256 ${sha256(PLUGIN)})`])
  })

  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'tauri-release.yml'), 'utf8')
  const inOrder = (...steps: string[]) => {
    const at = steps.map((step) => workflow.indexOf(step))
    expect(at).not.toContain(-1)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  }

  test('the Linux release leg checks the packages after bundling and before signing', () => {
    inOrder(
      '- name: Build (Linux)',
      'run: bun scripts/release/check-linux-asset-plugin.ts --find apps/desktop/target',
      'bunx tauri signer sign "$f"',
    )
  })

  test('the release SBOM records the pinned plugin, after the empty-SBOM check', () => {
    inOrder(
      'if [ "$count" -eq 0 ]; then',
      "jq --slurpfile plugin scripts/release/linux-asset-plugin.cdx.json '.components += $plugin'",
      '- name: Upload SBOM',
    )
  })
})
