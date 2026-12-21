// @suite: repo
// scripts/ci/apt-install-bounded.sh (#2545) against a stub apt-get.
//
// The real `timeout` is used, so every stall below is a genuine wall-clock
// budget expiring, not a simulated exit code. Budgets are shrunk to 2 s through
// the script's own env knobs; the stub apt-get sleeps far past them.
import { afterEach, beforeEach, describe, expect, test, afterAll } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const SCRIPT = join(import.meta.dir, 'apt-install-bounded.sh')
const PACKAGES = ['libwebkit2gtk-4.1-dev', 'libgtk-3-dev']

// Behaviour per phase is chosen by STUB_<PHASE>_<SOURCE>, where PHASE is
// UPDATE | DOWNLOAD | INSTALL and SOURCE is RUNNER (attempt 1) or ARCHIVE (the
// fallback, recognisable by its Dir::Etc::SourceParts override). Values:
// ok | hang | partial-hang (prints a sized download, then hangs) | missing.
const STUB_APT = `#!/usr/bin/env bash
echo "apt-get $*" >> "$STUB_CALLS"
src=RUNNER; case "$*" in *Dir::Etc::SourceParts=*) src=ARCHIVE ;; esac
phase=UPDATE; uris=0
# \`install --print-uris\` is the same resolution as --download-only, so it takes
# the same STUB_DOWNLOAD_* mode; on ok it prints STUB_URIS, apt's own list.
case "$*" in *--download-only*) phase=DOWNLOAD ;; *--print-uris*) phase=DOWNLOAD; uris=1 ;; *--no-download*) phase=INSTALL ;; *--fix-broken*) phase=FIX ;; esac
# Real apt accepts --error-on only on \`update\`; \`install\` rejects it with exactly
# this error and exit 100 (measured on apt 2.4.14, 2.8.3 and 3.2.0).
if [ "$phase" != UPDATE ]; then case "$*" in *--error-on*)
  echo "E: Command line option --error-on=any is not understood in combination with the other options"; exit 100 ;;
esac; fi
var="STUB_\${phase}_\${src}"; mode="\${!var:-ok}"
case "$phase:$mode" in
  UPDATE:ok) echo "Get:1 http://mirror.test/ubuntu resolute InRelease [137 kB]"; echo "Reading package lists..." ;;
  DOWNLOAD:ok)
    if [ "$uris" = 1 ]; then if [ -f "$STUB_URIS" ]; then cat "$STUB_URIS"; fi
    else
      echo "Need to get 1000 kB of archives."; echo "Get:1 http://mirror.test/ubuntu resolute/main a [1000 kB]"; echo "Fetched 1000 kB in 0s"
      # What a real download leaves in the archives directory: only what is not there already.
      for n in \${STUB_DOWNLOAD_WRITES:-}; do
        [ -e "$STUB_ARCHIVES/$n" ] || { mkdir -p "$STUB_ARCHIVES"; printf 'network:%s' "$n" > "$STUB_ARCHIVES/$n"; }
      done
    fi ;;
  DOWNLOAD:partial-hang)
    echo "Need to get 67.7 MB of archives."
    echo "Get:1 http://azure.mirror.test/ubuntu resolute/main amd64 bzip2-doc all 1.0 [498 kB]"
    echo "Get:2 http://azure.mirror.test/ubuntu resolute/main amd64 libjavascriptcoregtk-4.1-0 amd64 2.52 [8127 kB]"
    exec sleep 60 ;;
  DOWNLOAD:missing) echo "E: Unable to locate package libwebkit2gtk-9.9-dev"; exit 100 ;;
  FIX:ok) touch "$STUB_FIXED"; echo "Correcting dependencies... Done" ;;
  FIX:hang) echo "0% [Working]"; exec sleep 60 ;;
  # An index that knows the lockstep partners: unmet until apt --fix-broken upgrades them.
  # The real resolver text of the 2026-12-03 failure: an installed package pinning the
  # libraries to the version it has. Resolves once that package is asked for too.
  DOWNLOAD:pinned)
    case "$*" in *" util-linux"*) echo "Need to get 1000 kB of archives."; echo "Fetched 1000 kB in 0s" ;; *)
      echo "The following packages have unmet dependencies:"
      echo " mount : PreDepends: libblkid1 (= 2.41.3-3ubuntu2.2) but 2.41.3-3ubuntu2.4 is to be installed"
      echo " util-linux : PreDepends: libblkid1 (= 2.41.3-3ubuntu2.2) but 2.41.3-3ubuntu2.4 is to be installed"
      echo " libwebkit2gtk-4.1-dev : Depends: libwebkit2gtk-4.1-0 (= 2.52.6-0ubuntu0.26.04.2) but it is not going to be installed"
      echo "E: Unmet dependencies. Try 'apt --fix-broken install' with no packages (or specify a solution)."; exit 100 ;;
    esac ;;
  DOWNLOAD:unmet-until-never)
    echo "The following packages have unmet dependencies:"
    echo " mount : PreDepends: libblkid1 (= 2.41.3-3ubuntu2.2) but 2.41.3-3ubuntu2.4 is to be installed"
    echo "E: Unmet dependencies. Try 'apt --fix-broken install' with no packages (or specify a solution)."; exit 100 ;;
  DOWNLOAD:unmet-until-fix)
    if [ -f "$STUB_FIXED" ]; then echo "Need to get 1000 kB of archives."; echo "Fetched 1000 kB in 0s"
    else
      echo "The following packages have unmet dependencies:"
      echo " mount : PreDepends: libblkid1 (= 2.41.3-3ubuntu2.2) but 2.41.3-3ubuntu2.4 is to be installed"
      echo "E: Unmet dependencies. Try 'apt --fix-broken install' with no packages (or specify a solution)."; exit 100
    fi ;;
  DOWNLOAD:unmet) echo "E: Unmet dependencies. Try 'apt --fix-broken install' with no packages (or specify a solution)."; exit 100 ;;
  # What a failed cache install's leftovers look like: unmet until they are purged.
  DOWNLOAD:unmet-until-purge)
    if [ -f "$STUB_PURGED" ]; then echo "Need to get 1000 kB of archives."; echo "Fetched 1000 kB in 0s"
    else echo "E: Unmet dependencies. Try 'apt --fix-broken install' with no packages (or specify a solution)."; exit 100; fi ;;
  INSTALL:ok) echo "Setting up libwebkit2gtk-4.1-dev ..." ;;
  *:hang) echo "0% [Waiting for headers]"; exec sleep 60 ;;
esac
`

// The signed index, as \`apt-cache show <pkg>=<version>\` reports it. One line per
// package in $STUB_INDEX: "<pkg>_<version>_<arch> <sha256>", "-" for an index
// entry that carries no SHA256.
const STUB_APT_CACHE = `#!/usr/bin/env bash
echo "apt-cache $*" >> "$STUB_CALLS"
for a in "$@"; do
  case "$a" in *=*) ;; *) continue ;; esac
  pkg="\${a%%=*}"; ver="\${a#*=}"
  while read -r key sha; do
    case "$key" in "\${pkg}_\${ver}_"*)
      printf 'Package: %s\\nVersion: %s\\nArchitecture: %s\\n' "$pkg" "$ver" "\${key##*_}"
      [ "$sha" = "-" ] || printf 'SHA256: %s\\n' "$sha"
      printf '\\n' ;;
    esac
  done < "$STUB_INDEX"
done
`

// dpkg-query reports "installed" only when STUB_INSTALLED=all (or the package is
// listed in it); dpkg -i succeeds unless STUB_DPKG=fail, and on success marks the
// requested packages installed so the script's own re-check sees them.
//
// The whole-database listing (`-W -f='\${db:Status-Abbrev} ...'`, no package)
// prints $STUB_DPKG_STATE: one "<status-abbrev> <package>" line per package.
// A failed `dpkg -i` replaces it with $STUB_DPKG_AFTER — the half-installed
// state real dpkg leaves behind, since it does not roll back (#3191) — and
// --remove / --purge drop the named packages from it.
const STUB_DPKG_QUERY = `#!/usr/bin/env bash
case "$*" in *'db:Status-Abbrev'*) [ -f "$STUB_DPKG_STATE" ] && cat "$STUB_DPKG_STATE"; exit 0 ;; esac
pkg="\${@: -1}"
case " \${STUB_INSTALLED:-} " in *" all "*|*" $pkg "*) echo installed ;; *) [ -f "$STUB_DPKG_DONE" ] && echo installed || exit 1 ;; esac
`
const STUB_DPKG = `#!/usr/bin/env bash
echo "dpkg $*" >> "$STUB_CALLS"
case "$1" in
  --remove|--purge)
    [ "$1" = --purge ] && touch "$STUB_PURGED"
    shift
    for p in "$@"; do [ -f "$STUB_DPKG_STATE" ] && sed -i "/ $p\$/d" "$STUB_DPKG_STATE"; done
    exit 0 ;;
  --configure) exit 0 ;;
esac
if [ "\${STUB_DPKG:-ok}" = fail ]; then
  [ -n "\${STUB_DPKG_AFTER:-}" ] && printf '%s\\n' "$STUB_DPKG_AFTER" > "$STUB_DPKG_STATE"
  echo "dpkg: error processing archive"; exit 1
fi
touch "$STUB_DPKG_DONE"
`

let dir: string
let calls: string
let summary: string

beforeEach(() => {
  dir = tmpDir('apt-bounded-test-')
  calls = join(dir, 'calls.log')
  summary = join(dir, 'summary.md')
  writeFileSync(join(dir, 'apt-get'), STUB_APT)
  writeFileSync(join(dir, 'sudo'), '#!/usr/bin/env bash\nexec "$@"\n')
  writeFileSync(join(dir, 'keyring.gpg'), '')
  writeFileSync(join(dir, 'apt-cache'), STUB_APT_CACHE)
  chmodSync(join(dir, 'apt-cache'), 0o755)
  writeFileSync(join(dir, 'dpkg-query'), STUB_DPKG_QUERY)
  writeFileSync(join(dir, 'dpkg'), STUB_DPKG)
  chmodSync(join(dir, 'dpkg-query'), 0o755)
  chmodSync(join(dir, 'dpkg'), 0o755)
  chmodSync(join(dir, 'apt-get'), 0o755)
  chmodSync(join(dir, 'sudo'), 0o755)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(stub: Record<string, string>, args: string[] = PACKAGES) {
  const started = Date.now()
  const r = Bun.spawnSync(['bash', SCRIPT, ...args], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: summary,
      STUB_CALLS: calls,
      STUB_DPKG_DONE: join(dir, 'dpkg-done'),
      STUB_DPKG_STATE: join(dir, 'dpkg-state'),
      STUB_PURGED: join(dir, 'purged'),
      STUB_FIXED: join(dir, 'fixed'),
      // Never the host's /var/cache/apt/archives: the save step copies from it.
      APT_ARCHIVES_DIR: join(dir, 'archives'),
      STUB_ARCHIVES: stub.APT_ARCHIVES_DIR ?? join(dir, 'archives'),
      STUB_URIS: join(dir, 'uris.txt'),
      STUB_INDEX: join(dir, 'index.txt'),
      APT_DOWNLOAD_BUDGET_SEC: '2',
      APT_INSTALL_BUDGET_SEC: '2',
      APT_FALLBACK_KEYRING: join(dir, 'keyring.gpg'),
      ...stub,
    },
  })
  return {
    code: r.exitCode,
    out: r.stdout.toString() + r.stderr.toString(),
    seconds: (Date.now() - started) / 1000,
    calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
  }
}

// Parse an annotation exactly as the runner does: the title property ends at
// the first RAW comma or `::`, then %-escapes are decoded. A title with an
// unescaped comma is therefore truncated here just as it was on GitHub.
function annotation(out: string, level: 'error' | 'warning') {
  const line = out.split('\n').find((l) => l.startsWith(`::${level} `)) ?? ''
  const m = /^::\w+ title=([^,:]*)(?:[^:]*)::(.*)$/.exec(line)
  const decode = (v: string) => v.replace(/%2C/g, ',').replace(/%3A/g, ':').replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%25/g, '%')
  return { found: line !== '', title: m ? decode(m[1]) : '', message: m ? decode(m[2]) : '' }
}
const errorLine = (out: string) => {
  const a = annotation(out, 'error')
  return a.found ? `${a.title} :: ${a.message}` : ''
}

describe('apt-install-bounded.sh', () => {
  test('healthy mirror: one attempt, installs offline, exit 0', () => {
    const r = run({})
    expect(r.code).toBe(0)
    expect(r.out).toContain('installed 2 requested package(s)')
    expect(r.out).not.toContain('::error')
    expect(r.out).not.toContain('::warning')
    expect(r.calls).not.toContain('SourceParts')
    // The install phase must never touch the network.
    expect(r.calls).toMatch(/install -y --no-download libwebkit2gtk-4\.1-dev libgtk-3-dev/)
  })

  test("a stalled runner mirror falls over to the canonical archive and says so", () => {
    const r = run({ STUB_UPDATE_RUNNER: 'hang' })
    expect(r.code).toBe(0)
    const warn = annotation(r.out, 'warning')
    expect(warn.title).toBe("Install Linux deps — the runner's apt mirror failed; installed from the canonical archive instead")
    expect(warn.message).toContain('STALLED — budget of 2s expired')
    // The install phase reads the lists the successful attempt fetched.
    const install = r.calls.split('\n').find((l) => l.includes('--no-download')) ?? ''
    expect(install).toContain('Dir::Etc::SourceParts=')
    expect(install).toContain('Dir::Etc::SourceList=/dev/null')
  })

  test('both sources stalled: bounded, exit 1, the cause is named as infrastructure', () => {
    const r = run({ STUB_UPDATE_RUNNER: 'hang', STUB_UPDATE_ARCHIVE: 'hang' })
    expect(r.code).toBe(1)
    // Two 2 s budgets; nowhere near the old 30-minute job ceiling.
    expect(r.seconds).toBeLessThan(15)
    const err = errorLine(r.out)
    // The whole title survives GitHub's parser — the first CI run of this
    // script lost everything after "(infrastructure" to an unescaped comma.
    expect(annotation(r.out, 'error').title).toBe('Install Linux deps — apt mirror stall (infrastructure, not a test or build result)')
    expect(err).toContain('attempt 1, runner sources')
    expect(err).toContain('attempt 2, canonical archive')
    expect(err).toContain('stalled in apt-get update')
    expect(err).toContain('No test ran. Re-run the job unchanged')
    expect(r.calls).not.toContain('--no-download')
    expect(readFileSync(summary, 'utf8')).toContain('apt mirror stall — infrastructure, not a test or build result')
  })

  test('a stall mid-download reports how far it got and what was in flight', () => {
    const r = run({ STUB_DOWNLOAD_RUNNER: 'partial-hang', STUB_DOWNLOAD_ARCHIVE: 'partial-hang' })
    expect(r.code).toBe(1)
    const err = errorLine(r.out)
    expect(err).toContain('≈498.0 kB fetched of 67.7 MB in 2s')
    expect(err).toContain('in flight: http://azure.mirror.test/ubuntu resolute/main amd64 libjavascriptcoregtk-4.1-0')
  })

  // #3310: a resolution failure is judged against the index, so it is judged
  // against two before the step gives up — and the message reports what was
  // seen on each, never which cause it was.
  describe('a request apt cannot resolve (#3310)', () => {
    const TITLE = 'Install Linux deps — apt could not resolve the package set (cause not established)'

    test('an unknown package fails on both indexes, loudly, in seconds, with the evidence and no claimed cause', () => {
      const r = run({ STUB_DOWNLOAD_RUNNER: 'missing', STUB_DOWNLOAD_ARCHIVE: 'missing' })
      expect(r.code).toBe(1)
      expect(r.seconds).toBeLessThan(10)
      const err = errorLine(r.out)
      expect(annotation(r.out, 'error').title).toBe(TITLE)
      expect(err).toContain('attempt 1, runner sources')
      expect(err).toContain('attempt 2, canonical archive')
      expect(err).toContain('E: Unable to locate package libwebkit2gtk-9.9-dev')
      // The old message asserted one of two causes. It must not come back.
      expect(err).not.toContain('a real defect in this step')
      expect(err).not.toContain('the package list or the runner image changed')
      expect(err).not.toContain('infrastructure, not a test')
      expect(err).toContain('Not established here')
      expect(r.calls).not.toContain('--no-download')
      expect(readFileSync(summary, 'utf8')).toContain('cause not established')
    })

    test('an installed package pinning the libraries is asked for too, so the family upgrades in one transaction — on the SAME index', () => {
      const r = run({ STUB_DOWNLOAD_RUNNER: 'pinned', STUB_INSTALLED: 'mount util-linux' })
      expect(r.code).toBe(0)
      expect(r.out).toContain('adding mount util-linux to the request')
      expect(r.calls).not.toContain('SourceParts')
      // The offline install phase must carry them too, or it hits the same wall.
      expect(r.calls).toMatch(/install -y --no-download libwebkit2gtk-4\.1-dev libgtk-3-dev mount util-linux/)
      expect(r.out).not.toContain('::error')
    })

    test('a pin on a package that is NOT installed is never added to the request', () => {
      const r = run({ STUB_DOWNLOAD_RUNNER: 'pinned', STUB_DOWNLOAD_ARCHIVE: 'pinned' })
      expect(r.code).toBe(1)
      const err = errorLine(r.out)
      // The evidence carries the actual conflict and versions.
      expect(err).toContain('mount : PreDepends: libblkid1 (= 2.41.3-3ubuntu2.2) but 2.41.3-3ubuntu2.4 is to be installed')
      expect(r.calls).not.toMatch(/--download-only .*util-linux/)
    })

    test('an unmet dependency gets apt --fix-broken against the same index, and passes if that resolves it', () => {
      const r = run({ STUB_DOWNLOAD_RUNNER: 'unmet-until-fix' })
      expect(r.code).toBe(0)
      expect(r.calls).toMatch(/^apt-get .* install -y --fix-broken$/m)
      expect(r.calls).not.toContain('SourceParts')
      expect(r.out).not.toContain('::error')
      expect(r.calls).toContain('install -y --no-download')
    })

    test("an index that cannot resolve it, where the other index can: installs from the other, and says which failed", () => {
      const r = run({ STUB_DOWNLOAD_RUNNER: 'unmet', STUB_DOWNLOAD_ARCHIVE: 'ok' })
      expect(r.code).toBe(0)
      const warn = annotation(r.out, 'warning')
      expect(warn.title).toBe("Install Linux deps — the runner's apt index did not resolve the package set; the canonical archive's did, and it was used")
      expect(warn.message).toContain('attempt 1, runner sources')
      expect(warn.message).toContain('E: Unmet dependencies')
      expect(warn.message).toContain('apt-get install --fix-broken was tried')
      expect(r.out).not.toContain('::error')
    })

    test('unmet on both indexes is fatal and reports apt\'s own words from each, including the unmet block', () => {
      const r = run({ STUB_DOWNLOAD_RUNNER: 'unmet-until-never', STUB_DOWNLOAD_ARCHIVE: 'missing' })
      expect(r.code).toBe(1)
      const err = errorLine(r.out)
      expect(annotation(r.out, 'error').title).toBe(TITLE)
      expect(err).toContain('E: Unmet dependencies')
      expect(err).toContain('PreDepends: libblkid1')
      expect(err).toContain('E: Unable to locate package')
      expect(r.calls).not.toContain('--no-download')
    })

    test('a stall on one index and an unresolvable request on the other is reported as both, as resolution', () => {
      const r = run({ STUB_UPDATE_RUNNER: 'hang', STUB_DOWNLOAD_ARCHIVE: 'missing' })
      expect(r.code).toBe(1)
      const err = errorLine(r.out)
      expect(annotation(r.out, 'error').title).toBe(TITLE)
      expect(err).toContain('STALLED')
      expect(err).toContain('E: Unable to locate package')
    })
  })

  test('a dpkg install that hangs is bounded and named', () => {
    const r = run({ STUB_INSTALL_RUNNER: 'hang' })
    expect(r.code).toBe(1)
    expect(r.seconds).toBeLessThan(10)
    expect(annotation(r.out, 'error').title).toBe('Install Linux deps — dpkg install exceeded its 2s budget (infrastructure, not a test or build result)')
  })

  // #2736, #3313: the .deb cache saves the download, never the check. A cached
  // file is moved into apt's archives only when its SHA256 is the one in the signed
  // index; nothing is ever installed from the cache directly.
  describe('the .deb cache (#2736, #3313)', () => {
    const cacheDir = () => join(dir, 'deb-cache')
    const archivesDir = () => join(dir, 'archives')
    const sha = (b: string) => createHash('sha256').update(b).digest('hex')

    // A package apt says the request needs, as the index describes it.
    type Pkg = { name: string; pkg: string; ver: string; arch: string; bytes: string }
    const GTK: Pkg = { name: 'libgtk-3-dev_1_amd64.deb', pkg: 'libgtk-3-dev', ver: '1', arch: 'amd64', bytes: 'gtk bytes' }
    // An epoch: apt writes the ':' of 1:2.39 as %3a in the file name.
    const BSD: Pkg = { name: 'bsdutils_1%3a2.39_amd64.deb', pkg: 'bsdutils', ver: '1:2.39', arch: 'amd64', bytes: 'bsdutils bytes' }
    const PATCHELF: Pkg = { name: 'patchelf_1_amd64.deb', pkg: 'patchelf', ver: '1', arch: 'amd64', bytes: 'patchelf bytes' }

    // Writes what apt would print for --print-uris (it prints MD5Sum, never SHA256 —
    // measured — so the script must take the strong hash from the index) and what
    // the index says. `cached` is what the cache directory holds, by file name.
    const setup = (wanted: Pkg[], cached: Record<string, string>, opts: { noSha?: string[] } = {}) => {
      mkdirSync(cacheDir(), { recursive: true })
      for (const [name, bytes] of Object.entries(cached)) writeFileSync(join(cacheDir(), name), bytes)
      writeFileSync(
        join(dir, 'uris.txt'),
        wanted.map((p) => `'http://mirror.test/ubuntu/pool/${p.pkg}.deb' ${p.name} ${p.bytes.length} MD5Sum:d41d8cd98f00b204e9800998ecf8427e`).join('\n') + '\n',
      )
      writeFileSync(
        join(dir, 'index.txt'),
        wanted.map((p) => `${p.pkg}_${p.ver}_${p.arch} ${opts.noSha?.includes(p.name) ? '-' : sha(p.bytes)}`).join('\n') + '\n',
      )
    }
    const archived = () => (existsSync(archivesDir()) ? readdirSync(archivesDir()).filter((f) => f.endsWith('.deb')).sort() : [])
    const read = (d: string, n: string) => readFileSync(join(d, n), 'utf8')

    test('every package already installed: exit 0 and apt is never invoked', () => {
      const r = run({ STUB_INSTALLED: 'all', STUB_UPDATE_RUNNER: 'hang' })
      expect(r.code).toBe(0)
      expect(r.out).toContain('already installed')
      expect(r.calls).toBe('')
    })

    test('a hit whose files match the signed index reuses them: no download of them, no dpkg, no conflict path', () => {
      setup([GTK, BSD], { [GTK.name]: GTK.bytes, [BSD.name]: BSD.bytes })
      const r = run({ APT_DEB_CACHE_DIR: cacheDir() })
      expect(r.code).toBe(0)
      expect(r.out).toContain('2 reused (SHA256 matched the signed index), 0 not in the cache and downloaded, 0 rejected')
      // Both are in apt's archives, byte for byte, under the name apt gave them.
      expect(archived()).toEqual([BSD.name, GTK.name].sort())
      expect(read(archivesDir(), GTK.name)).toBe(GTK.bytes)
      // The epoch's %3a was read back as ':' when asking the index.
      expect(r.calls).toContain('apt-cache')
      expect(r.calls).toContain('bsdutils=1:2.39')
      // The index is read first: a hit never skips apt-get update.
      const lines = r.calls.split('\n')
      expect(lines.findIndex((l) => / update --error-on=any/.test(l))).toBeLessThan(lines.findIndex((l) => l.includes('--print-uris')))
      // Nothing is installed from the cache, and the conflict path never ran.
      expect(r.calls).not.toMatch(/^dpkg /m)
      expect(r.calls).not.toContain('--fix-broken')
      expect(r.out).not.toContain('to the request so apt upgrades')
      expect(r.out).not.toContain('::error')
      expect(r.out).not.toContain('::warning')
      expect(r.calls).toMatch(/install -y --no-download libwebkit2gtk-4\.1-dev libgtk-3-dev/)
    })

    // The verification the whole change exists for.
    test('a cached .deb whose bytes differ from the index hash is never put where apt installs from; the network is used and says so', () => {
      // Same size as the real one: apt accepts a file in its archives on SIZE alone
      // (measured), so a size check — or no check — would take this.
      const forged = 'GTK BYTES'
      expect(forged.length).toBe(GTK.bytes.length)
      setup([GTK, PATCHELF], { [GTK.name]: forged, [PATCHELF.name]: PATCHELF.bytes })
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), STUB_DOWNLOAD_WRITES: GTK.name })
      expect(r.code).toBe(0)
      // The forged bytes are not in the archives; what the network delivered is.
      expect(read(archivesDir(), GTK.name)).toBe(`network:${GTK.name}`)
      expect(read(archivesDir(), GTK.name)).not.toContain(forged)
      // The file that did match was reused.
      expect(read(archivesDir(), PATCHELF.name)).toBe(PATCHELF.bytes)
      const warn = annotation(r.out, 'warning')
      expect(warn.title).toBe('Install Linux deps — cached .deb(s) were not used: their bytes do not match the signed package index; fetched from the network instead (a cache miss)')
      expect(warn.message).toContain(`1 rejected: ${GTK.name}`)
      expect(warn.message).toContain(sha(GTK.bytes).slice(0, 16))
      expect(warn.message).toContain(sha(forged).slice(0, 16))
      expect(warn.message).toContain('None of them was installed')
      expect(r.out).toContain('1 reused (SHA256 matched the signed index)')
      // No byte of it went through dpkg or `apt-get install ./…`.
      expect(r.calls).not.toMatch(/^dpkg /m)
      expect(r.calls).not.toMatch(/\.deb/)
      // Self-healing: the network's copy replaced the forged one in the cache.
      expect(read(cacheDir(), GTK.name)).toBe(`network:${GTK.name}`)
      expect(r.out).not.toContain('::error')
    })

    test('a cached file the index does not vouch for (no SHA256) is not used, even if its hash would have matched', () => {
      setup([GTK], { [GTK.name]: GTK.bytes }, { noSha: [GTK.name] })
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), STUB_DOWNLOAD_WRITES: GTK.name })
      expect(r.code).toBe(0)
      expect(read(archivesDir(), GTK.name)).toBe(`network:${GTK.name}`)
      expect(annotation(r.out, 'warning').message).toContain(`1 with no SHA256 in the index: ${GTK.name}`)
    })

    test('a stale entry: files apt does not ask for are left alone, files it asks for that the cache lacks are downloaded', () => {
      // The entry holds an older patchelf and no libgtk: the closure of another runner (#3191).
      setup([GTK], { 'patchelf_0_amd64.deb': 'old patchelf' })
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), STUB_DOWNLOAD_WRITES: GTK.name })
      expect(r.code).toBe(0)
      expect(archived()).toEqual([GTK.name])
      expect(r.out).toContain('0 reused (SHA256 matched the signed index), 1 not in the cache and downloaded, 0 rejected')
      // Not a rejection: nothing was wrong with what was there, it just was not needed.
      expect(r.out).not.toContain('::warning')
      expect(r.calls).not.toMatch(/^dpkg /m)
    })

    // The price of checking against a signed index: a hit still needs it.
    test('a hit does not bypass the index: with every mirror hanging the step fails bounded and installs nothing', () => {
      setup([GTK], { [GTK.name]: GTK.bytes })
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), STUB_UPDATE_RUNNER: 'hang', STUB_UPDATE_ARCHIVE: 'hang' })
      expect(r.code).toBe(1)
      expect(r.seconds).toBeLessThan(15)
      expect(annotation(r.out, 'error').title).toBe('Install Linux deps — apt mirror stall (infrastructure, not a test or build result)')
      expect(archived()).toEqual([])
      expect(r.calls).not.toMatch(/^dpkg /m)
      expect(r.calls).not.toContain('--no-download')
    })

    test('the pin co-upgrade is still the backstop with a cache present, and still works with it', () => {
      setup([GTK], { [GTK.name]: GTK.bytes })
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), STUB_DOWNLOAD_RUNNER: 'pinned', STUB_INSTALLED: 'mount util-linux' })
      expect(r.code).toBe(0)
      expect(r.out).toContain('adding mount util-linux to the request')
      expect(r.calls).toMatch(/install -y --no-download libwebkit2gtk-4\.1-dev libgtk-3-dev mount util-linux/)
      expect(r.calls).not.toMatch(/^dpkg /m)
    })

    // The two ways the cache used to install, held out by behaviour AND by text,
    // so a reintroduction fails even on a path the stubs above do not exercise.
    test('nothing installs from the cache: no dpkg call and no .deb argument to apt-get on a hit', () => {
      setup([GTK, BSD], { [GTK.name]: GTK.bytes, [BSD.name]: BSD.bytes })
      const r = run({ APT_DEB_CACHE_DIR: cacheDir() })
      expect(r.code).toBe(0)
      expect(r.calls).not.toMatch(/^dpkg /m)
      for (const l of r.calls.split('\n').filter((c) => c.startsWith('apt-get '))) {
        expect(l).not.toMatch(/\.deb/)
        expect(l).not.toMatch(/ \.{0,2}\//)
      }
    })

    test('the script text never runs dpkg -i / --install or apt-get install ./… (code, not comments)', () => {
      const code = (f: string) =>
        readFileSync(join(import.meta.dir, f), 'utf8')
          .split('\n')
          .filter((l) => !/^\s*#/.test(l))
          .join('\n')
      for (const f of ['apt-install-bounded.sh', 'apt-reuse-cached-debs.sh']) {
        const src = code(f)
        expect(src).not.toMatch(/\bdpkg\b[^\n]*\s(-i|--install|--unpack|-R|--recursive)\b/)
        expect(src).not.toMatch(/\bdpkg\s+-[a-zA-Z]*i/)
        expect(src).not.toMatch(/apt(-get)?\s[^\n]*install[^\n]*\s\.{0,2}\//)
      }
    })

    test('an empty cache dir is a plain miss: the network path runs and the index is never asked for hashes', () => {
      mkdirSync(cacheDir())
      const r = run({ APT_DEB_CACHE_DIR: cacheDir() })
      expect(r.code).toBe(0)
      expect(r.calls).not.toContain('dpkg ')
      expect(r.calls).not.toContain('--print-uris')
      expect(r.calls).not.toContain('apt-cache')
      expect(r.calls).toContain('install -y --no-download')
    })

    test('a miss that downloads saves the .debs for the next run', () => {
      const archives = join(dir, 'archives')
      mkdirSync(archives)
      writeFileSync(join(archives, 'patchelf_1_amd64.deb'), 'x')
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), APT_ARCHIVES_DIR: archives })
      expect(r.code).toBe(0)
      expect(r.out).toContain('saved 1 .deb(s)')
      expect(existsSync(join(cacheDir(), 'patchelf_1_amd64.deb'))).toBe(true)
    })

    test('no cache dir configured: behaviour is unchanged', () => {
      const r = run({})
      expect(r.code).toBe(0)
      expect(r.out).not.toContain('.deb')
      expect(r.calls).not.toContain('dpkg ')
      expect(r.calls).not.toContain('--print-uris')
    })
  })

  test('no packages is a usage error, not a silent success', () => {
    const r = run({}, [])
    expect(r.code).toBe(2)
    expect(r.calls).toBe('')
  })
})
