/**
 * Take the GStreamer plugin Tauri's bundler embeds back out of the Linux .deb and .rpm (#3976).
 *
 *   bun scripts/release/strip-linux-asset-plugin.ts <installer>...
 *   bun scripts/release/strip-linux-asset-plugin.ts --find <dir>
 *
 * The bundler copies a prebuilt `libgsttauriasset.so`, which this repo cannot rebuild, into every
 * .deb and .rpm and has no option to leave it out. `deb.files`/`rpm.files` cannot override it
 * either: the rpm writer rejects a path added twice. So each package is rebuilt without it, in
 * place, and compared with the original: anything that differs beyond the plugin and its
 * directory fails the run. A rebuilt package's `.sig` is deleted, because it signs the old bytes.
 *
 * Needs dpkg-deb, rpm, rpmbuild, 7z and cpio (Ubuntu: the `rpm`, `p7zip-full` and `cpio` packages).
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { findInstallers, unpack, walk } from './check-desktop-voice-artifact'
import { PLUGIN_DIR, PLUGIN_PATH } from './check-linux-asset-plugin'

function run(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`)
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout).slice(-2000)}`)
  return r.stdout
}

/** A pipeline, with its arguments passed as positional parameters rather than spliced into the script. */
const shell = (script: string, ...args: string[]) => run('bash', ['-c', `set -o pipefail; ${script}`, 'bash', ...args])

const lines = (s: string) => s.split('\n').filter(Boolean)

/** Everything a package says about itself and its files. `files` are keyed by path without a leading `/` or `./`. */
interface Description {
  metadata: string[]
  files: Map<string, string>
}

function describeDeb(pkg: string): Description {
  const files = new Map<string, string>()
  for (const line of lines(shell('dpkg-deb --fsys-tarfile "$1" | tar --numeric-owner -tvf -', pkg))) {
    // mode owner size date time path
    const m = /^(\S+)\s+(\S+)\s+(\d+)\s+\S+\s+\S+\s+(.*)$/.exec(line)
    if (!m) throw new Error(`unreadable tar listing line: ${line}`)
    const path = m[4]!.replace(/^\.\//, '').replace(/\/$/, '')
    if (path && path !== '.') files.set(path, `${m[1]} ${m[2]} ${m[3]}`)
  }
  // Installed-Size is the one field that must change.
  return { metadata: lines(run('dpkg-deb', ['-f', pkg])).filter((l) => !l.startsWith('Installed-Size:')), files }
}

function stripDeb(pkg: string, work: string): string {
  const tree = join(work, 'tree')
  run('dpkg-deb', ['-R', pkg, tree])
  const plugin = join(tree, PLUGIN_PATH)
  const kib = Math.floor(statSync(plugin).size / 1024)
  rmSync(plugin)
  rmdirSync(join(tree, PLUGIN_DIR)) // throws if anything else is in it
  const md5sums = join(tree, 'DEBIAN', 'md5sums')
  writeFileSync(md5sums, readFileSync(md5sums, 'utf8').split('\n').filter((l) => !l.endsWith(`  ${PLUGIN_PATH}`)).join('\n'))
  const control = join(tree, 'DEBIAN', 'control')
  writeFileSync(control, readFileSync(control, 'utf8').replace(/^Installed-Size: (\d+)$/m, (_, n: string) => `Installed-Size: ${Number(n) - kib}`))
  const out = join(work, 'out.deb')
  run('dpkg-deb', ['--root-owner-group', '-Zgzip', '-z6', '-b', tree, out])
  return out
}

const rpmQuery = (pkg: string, format: string) => run('rpm', ['-qp', '--qf', format, pkg])
const rpmList = (pkg: string, what: string) => lines(run('rpm', ['-qp', what, pkg]))
/** `rpmlib(...)` requirements describe the package format and are added by whatever writes it. */
const rpmRequires = (pkg: string) => rpmList(pkg, '--requires').filter((r) => !r.startsWith('rpmlib(')).sort()

function rpmFiles(pkg: string) {
  return lines(rpmQuery(pkg, '[%{FILEMODES:octal}|%{FILEUSERNAME}|%{FILEGROUPNAME}|%{FILEFLAGS}|%{FILECAPS}|%{FILELINKTOS}|%{FILEDIGESTS}|%{FILENAMES}\\n]')).map((line) => {
    const [mode, user, group, flags, caps, link, digest, ...name] = line.split('|')
    return { mode: mode!, user: user!, group: group!, path: name.join('|'), rest: [flags, caps, link, digest].join('|') }
  })
}

function describeRpm(pkg: string): Description {
  const tags = ['NAME', 'EPOCH', 'VERSION', 'RELEASE', 'ARCH', 'LICENSE', 'SUMMARY', 'DESCRIPTION', 'URL', 'GROUP', 'VENDOR', 'PACKAGER', 'DISTRIBUTION', 'RSAHEADER:pgpsig', 'SIGPGP:pgpsig']
  const dependencies = ['--provides', '--conflicts', '--obsoletes', '--recommends', '--suggests', '--supplements', '--enhances']
  return {
    metadata: [
      ...tags.map((t) => `${t}=${rpmQuery(pkg, `%{${t}}`)}`),
      ...rpmRequires(pkg).map((r) => `Requires: ${r}`),
      ...dependencies.flatMap((d) => rpmList(pkg, d).sort().map((l) => `${d} ${l}`)),
      run('rpm', ['-qp', '--scripts', '--triggers', pkg]),
    ],
    files: new Map(rpmFiles(pkg).map((f) => [f.path.replace(/^\//, ''), `${f.mode} ${f.user} ${f.group} ${f.rest}`])),
  }
}

/**
 * Rebuild with rpmbuild from the package's own header. Only what Tauri's bundler writes for this
 * app is carried; anything else (a scriptlet, a signature) fails the comparison.
 */
function stripRpm(pkg: string, work: string): string {
  const payload = join(work, 'payload')
  mkdirSync(payload)
  // Not rpm2cpio: on Ubuntu 22.04 it exits 1 on the bundler's rpm, which records no archive size.
  unpack(pkg, payload)
  rmSync(join(payload, PLUGIN_PATH))
  rmdirSync(join(payload, PLUGIN_DIR))

  const tag = (t: string) => rpmQuery(pkg, `%{${t}}`).replaceAll('%', '%%')
  /** A spec line for a tag the package need not have: rpm prints `(none)` for an absent one. */
  const optional = (label: string, value: string) => (value === '(none)' ? [] : [`${label}: ${value}`])
  const spec = [
    // Ship the bytes as they are: no stripping, no debuginfo, no build-id links.
    '%define __os_install_post %{nil}',
    '%define debug_package %{nil}',
    '%define _build_id_links none',
    '%define _binary_payload w6.gzdio',
    `Name: ${tag('NAME')}`,
    ...optional('Epoch', tag('EPOCH')),
    `Version: ${tag('VERSION')}`,
    `Release: ${tag('RELEASE')}`,
    `Summary: ${tag('SUMMARY')}`,
    `License: ${tag('LICENSE')}`,
    ...optional('URL', tag('URL')),
    'AutoReqProv: no',
    ...rpmRequires(pkg).map((r) => `Requires: ${r}`),
    '%description',
    tag('DESCRIPTION'),
    '%install',
    'mkdir -p %{buildroot}',
    `cp -a "${payload}/." %{buildroot}/`,
    '%files',
    ...rpmFiles(pkg)
      .filter((f) => ![`/${PLUGIN_PATH}`, `/${PLUGIN_DIR}`].includes(f.path))
      .map((f) => {
        const mode = (parseInt(f.mode, 8) & 0o7777).toString(8).padStart(4, '0')
        return `${f.mode.startsWith('40') ? '%dir ' : ''}%attr(${mode},${f.user},${f.group}) "${f.path.replaceAll('%', '%%')}"`
      }),
    '',
  ]
  const specFile = join(work, 'package.spec')
  writeFileSync(specFile, spec.join('\n'))
  const out = join(work, 'rpms')
  run('rpmbuild', ['-bb', '--target', rpmQuery(pkg, '%{ARCH}'), '--define', `_topdir ${join(work, 'rpmbuild')}`, '--define', `_rpmdir ${out}`, specFile])
  const built = walk(out).filter((p) => p.endsWith('.rpm'))
  if (built.length !== 1) throw new Error(`rpmbuild wrote ${built.length} packages: ${readdirSync(out).join(', ')}`)
  return built[0]!
}

/** Rebuild `pkg` without the plugin, in place. False, and untouched, if it holds no plugin. */
export function strip(pkg: string): boolean {
  const [describe, rebuild] = pkg.endsWith('.deb') ? [describeDeb, stripDeb] : pkg.endsWith('.rpm') ? [describeRpm, stripRpm] : []
  if (!describe || !rebuild) throw new Error(`not a .deb or .rpm: ${pkg}`)
  const before = describe(pkg)
  if (!before.files.has(PLUGIN_PATH)) return false
  const work = mkdtempSync(join(tmpdir(), 'strip-plugin-'))
  try {
    const rebuilt = rebuild(pkg, work)
    const after = describe(rebuilt)
    before.files.delete(PLUGIN_PATH)
    before.files.delete(PLUGIN_DIR)
    if (!isDeepStrictEqual(after, before)) {
      const paths = new Set([...before.files.keys(), ...after.files.keys()])
      const changed = [
        ...[...paths].filter((p) => before.files.get(p) !== after.files.get(p)).map((p) => `${p}: ${before.files.get(p) ?? 'absent'} -> ${after.files.get(p) ?? 'absent'}`),
        ...before.metadata.filter((l) => !after.metadata.includes(l)).map((l) => `lost: ${l}`),
        ...after.metadata.filter((l) => !before.metadata.includes(l)).map((l) => `gained: ${l}`),
      ]
      throw new Error(`rebuilding ${basename(pkg)} changed more than the plugin:\n${changed.join('\n')}`)
    }
    copyFileSync(rebuilt, pkg)
    rmSync(`${pkg}.sig`, { force: true })
    return true
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function main(): void {
  const args = process.argv.slice(2)
  const [flag, dir] = args
  // The AppImage carries the plugin only with bundleMediaFramework, which is off; the check covers it.
  const packages = flag === '--find' && dir ? findInstallers(dir).filter((p) => !p.endsWith('.AppImage')) : args
  if (packages.length === 0 || packages.some((p) => !existsSync(p))) {
    console.error('usage: strip-linux-asset-plugin.ts <installer>... | --find <dir>')
    process.exit(2)
  }
  for (const pkg of packages) {
    console.log(`${strip(pkg) ? 'stripped' : 'no plugin in'} ${basename(pkg)}`)
  }
}

if (import.meta.main) main()
