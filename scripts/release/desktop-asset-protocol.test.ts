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
 * Also here: the packaging override that keeps the plugin itself out of the .deb and .rpm, and the
 * installer check that proves it at release time.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BINARY } from './check-desktop-voice-artifact'
import { checkTree, DESKTOP_DIR, PLUGIN_DIR, PLUGIN_PATH, REPLACEMENT } from './check-linux-asset-plugin'

const ROOT = join(import.meta.dir, '..', '..')
/** A cold cargo registry downloads the whole graph first. */
const CARGO_TIMEOUT_MS = 300_000

interface Metadata {
  packages: { id: string; name: string }[]
  resolve: { nodes: { id: string; features: string[] }[] }
}

interface TauriConfig {
  app?: { security?: { assetProtocol?: { enable?: boolean } } }
  bundle?: { linux?: Partial<Record<'deb' | 'rpm', { files?: Record<string, string> }>> }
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

describe('the Linux packages do not carry the prebuilt asset GStreamer plugin', () => {
  const trees: string[] = []
  afterEach(() => {
    for (const t of trees.splice(0)) rmSync(t, { recursive: true, force: true })
  })

  /** An unpacked installer holding the app binary and `files`; `null` content means our replacement. */
  function tree(files: Record<string, string | null>): string {
    const root = mkdtempSync(join(tmpdir(), 'asset-plugin-test-'))
    trees.push(root)
    for (const [rel, content] of Object.entries({ [`usr/bin/${BINARY}`]: 'app', ...files })) {
      const path = join(root, rel)
      mkdirSync(dirname(path), { recursive: true })
      if (content === null) copyFileSync(join(DESKTOP_DIR, REPLACEMENT), path)
      else writeFileSync(path, content)
    }
    return root
  }

  test('the .deb and .rpm put our text file where the bundler puts the plugin', () => {
    const linux = readConfig('tauri.conf.json').bundle?.linux
    for (const type of ['deb', 'rpm'] as const) {
      expect(linux?.[type]?.files?.[`/${PLUGIN_PATH}`], type).toBe(REPLACEMENT)
    }
  })

  test('the installer check accepts the replacement', () => {
    expect(checkTree(tree({ [PLUGIN_PATH]: null }))).toEqual([])
  })

  test.each([
    ['the plugin at its own path', PLUGIN_PATH],
    ['another library in the plugin directory', `${PLUGIN_DIR}/libgstother.so`],
    ['the plugin where an AppImage carries it', 'squashfs-root/usr/lib/gstreamer-1.0/libgsttauriasset.so'],
  ])('the installer check rejects %s', (_, path) => {
    expect(checkTree(tree({ [path]: '\x7fELF' }))).toEqual([`${path} is not apps/desktop/${REPLACEMENT}`])
  })

  test('the installer check rejects a tree that is not an unpacked app', () => {
    const root = tree({})
    rmSync(join(root, 'usr'), { recursive: true })
    expect(checkTree(root)).toEqual([`no usr/bin/${BINARY} in the unpacked installer`])
  })
})
