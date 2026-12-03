// @suite: repo
// scripts/ci/apt-install-bounded.sh (#2545) against a stub apt-get.
//
// The real `timeout` is used, so every stall below is a genuine wall-clock
// budget expiring, not a simulated exit code. Budgets are shrunk to 2 s through
// the script's own env knobs; the stub apt-get sleeps far past them.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = join(import.meta.dir, 'apt-install-bounded.sh')
const PACKAGES = ['libwebkit2gtk-4.1-dev', 'libgtk-3-dev']

// Behaviour per phase is chosen by STUB_<PHASE>_<SOURCE>, where PHASE is
// UPDATE | DOWNLOAD | INSTALL and SOURCE is RUNNER (attempt 1) or ARCHIVE (the
// fallback, recognisable by its Dir::Etc::SourceParts override). Values:
// ok | hang | partial-hang (prints a sized download, then hangs) | missing.
const STUB_APT = `#!/usr/bin/env bash
echo "apt-get $*" >> "$STUB_CALLS"
src=RUNNER; case "$*" in *Dir::Etc::SourceParts=*) src=ARCHIVE ;; esac
phase=UPDATE
case "$*" in *--download-only*) phase=DOWNLOAD ;; *--no-download*) phase=INSTALL ;; *--fix-broken*) phase=FIX ;; esac
# Real apt accepts --error-on only on \`update\`; \`install\` rejects it with exactly
# this error and exit 100 (measured on apt 2.4.14, 2.8.3 and 3.2.0).
if [ "$phase" != UPDATE ]; then case "$*" in *--error-on*)
  echo "E: Command line option --error-on=any is not understood in combination with the other options"; exit 100 ;;
esac; fi
var="STUB_\${phase}_\${src}"; mode="\${!var:-ok}"
case "$phase:$mode" in
  UPDATE:ok) echo "Get:1 http://mirror.test/ubuntu resolute InRelease [137 kB]"; echo "Reading package lists..." ;;
  DOWNLOAD:ok) echo "Need to get 1000 kB of archives."; echo "Get:1 http://mirror.test/ubuntu resolute/main a [1000 kB]"; echo "Fetched 1000 kB in 0s" ;;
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
  dir = mkdtempSync(join(tmpdir(), 'apt-bounded-test-'))
  calls = join(dir, 'calls.log')
  summary = join(dir, 'summary.md')
  writeFileSync(join(dir, 'apt-get'), STUB_APT)
  writeFileSync(join(dir, 'sudo'), '#!/usr/bin/env bash\nexec "$@"\n')
  writeFileSync(join(dir, 'keyring.gpg'), '')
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

  // #2736: the mirrors being down must cost a cache miss, not a merge group.
  describe('without the network (#2736)', () => {
    const cacheDir = () => join(dir, 'deb-cache')
    const seedCache = () => {
      mkdirSync(cacheDir())
      writeFileSync(join(cacheDir(), 'libgtk-3-dev_1_amd64.deb'), 'x')
      writeFileSync(join(cacheDir(), 'patchelf_1_amd64.deb'), 'x')
    }

    test('every package already installed: exit 0 and apt is never invoked', () => {
      const r = run({ STUB_INSTALLED: 'all', STUB_UPDATE_RUNNER: 'hang' })
      expect(r.code).toBe(0)
      expect(r.out).toContain('already installed')
      expect(r.calls).toBe('')
    })

    test('a cache hit installs with dpkg and never calls apt, even when every mirror hangs', () => {
      seedCache()
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), STUB_UPDATE_RUNNER: 'hang', STUB_UPDATE_ARCHIVE: 'hang' })
      expect(r.code).toBe(0)
      expect(r.out).toContain('installed from the .deb cache; no network used')
      expect(r.calls).toMatch(/^dpkg --force-unsafe-io -i .*libgtk-3-dev_1_amd64\.deb .*patchelf_1_amd64\.deb$/m)
      expect(r.calls).not.toContain('apt-get')
      expect(r.seconds).toBeLessThan(5)
    })

    test('a cache dpkg rejects falls through to the network phase instead of failing', () => {
      seedCache()
      const r = run({ APT_DEB_CACHE_DIR: cacheDir(), STUB_DPKG: 'fail' })
      expect(r.code).toBe(0)
      expect(annotation(r.out, 'warning').title).toBe('Install Linux deps — the .deb cache entry did not install; falling back to the network (a cache miss)')
      expect(r.calls).toContain('install -y --no-download')
    })

    // #3191: dpkg does not roll back. A cache entry that is not the closure
    // leaves what it could not configure unpacked, and apt refuses to work from
    // that state — the merge group of run 46278328625 died exactly so.
    describe('a cache entry that is not the dependency closure (#3191)', () => {
      const seedState = (lines: string) => writeFileSync(join(dir, 'dpkg-state'), `${lines}\n`)
      const downloads = (calls: string) => calls.split('\n').filter((l) => l.includes('--download-only')).length

      test('removes only what the cache install left unconfigured, then installs from the network', () => {
        seedCache()
        seedState('ii coreutils')
        const r = run({
          APT_DEB_CACHE_DIR: cacheDir(),
          STUB_DPKG: 'fail',
          STUB_DPKG_AFTER: 'ii coreutils\nii libglib2.0-0t64\niU xdg-desktop-portal\niU xdg-desktop-portal-gtk',
        }, ['xdg-desktop-portal-gtk'])
        expect(r.code).toBe(0)
        expect(r.calls).toContain('dpkg --remove xdg-desktop-portal xdg-desktop-portal-gtk')
        expect(r.calls).toContain('dpkg --configure --pending')
        // Nothing is left unconfigured, so apt needs no --fix-broken.
        expect(r.calls).not.toContain('--fix-broken')
        expect(r.calls).not.toContain('--purge')
        expect(r.out).not.toContain('::error')
        expect(r.calls).toContain('install -y --no-download xdg-desktop-portal-gtk')
      })

      test('a package the runner already had is never removed; apt --fix-broken, with no packages, repairs it', () => {
        seedCache()
        seedState('ii image-pkg')
        const r = run({
          APT_DEB_CACHE_DIR: cacheDir(),
          STUB_DPKG: 'fail',
          STUB_DPKG_AFTER: 'iU image-pkg\niU xdg-desktop-portal',
        }, ['xdg-desktop-portal'])
        expect(r.code).toBe(0)
        expect(r.calls).toMatch(/^dpkg --remove xdg-desktop-portal$/m)
        expect(r.calls).not.toMatch(/dpkg --(remove|purge).*image-pkg/)
        // apt 3.2 refuses --fix-broken next to packages it counts as installed,
        // so the repair is its own command and names none.
        expect(r.calls).toMatch(/^apt-get .* install -y --fix-broken$/m)
      })

      test("an unmet dependency the leftovers cause is a cache miss: purge what the cache added, retry once, succeed", () => {
        seedCache()
        seedState('ii coreutils')
        const r = run({
          APT_DEB_CACHE_DIR: cacheDir(),
          STUB_DPKG: 'fail',
          STUB_DPKG_AFTER: 'ii coreutils\nii libglib2.0-0t64',
          STUB_DOWNLOAD_RUNNER: 'unmet-until-purge',
        })
        expect(r.code).toBe(0)
        expect(r.calls).toMatch(/^dpkg --purge libglib2\.0-0t64$/m)
        expect(annotation(r.out, 'warning').found).toBe(true)
        expect(r.out).toContain('purging what it added and retrying')
        expect(r.out).not.toContain('::error')
        expect(downloads(r.calls)).toBe(2)
        // Recovered on the same source; the archive fallback was not needed.
        expect(r.calls).not.toContain('SourceParts')
      })

      test('a dependency error that survives the purge: one retry, apt --fix-broken, then the other index, then fail with the evidence', () => {
        seedCache()
        seedState('ii coreutils')
        const r = run({
          APT_DEB_CACHE_DIR: cacheDir(),
          STUB_DPKG: 'fail',
          STUB_DPKG_AFTER: 'ii coreutils\nii libglib2.0-0t64',
          STUB_DOWNLOAD_RUNNER: 'unmet-until-never',
          STUB_DOWNLOAD_ARCHIVE: 'unmet-until-never',
        })
        expect(r.code).toBe(1)
        const err = errorLine(r.out)
        expect(annotation(r.out, 'error').title).toBe('Install Linux deps — apt could not resolve the package set (cause not established)')
        // The failed cache install is part of the evidence.
        expect(err).toContain('a cached .deb install had failed first')
        // Runner index: first run, post-purge run, post-fix-broken run; archive index: first run, post-fix-broken run.
        expect(downloads(r.calls)).toBe(5)
        expect(r.calls).toContain('SourceParts')
        expect(r.calls).not.toContain('--no-download')
      })

      test('an unknown package is never purged for or repaired: it is asked of the other index, once each, then fails', () => {
        seedCache()
        seedState('ii coreutils')
        const r = run({
          APT_DEB_CACHE_DIR: cacheDir(),
          STUB_DPKG: 'fail',
          STUB_DPKG_AFTER: 'ii coreutils\nii libglib2.0-0t64',
          STUB_DOWNLOAD_RUNNER: 'missing',
          STUB_DOWNLOAD_ARCHIVE: 'missing',
        })
        expect(r.code).toBe(1)
        expect(errorLine(r.out)).toContain('E: Unable to locate package libwebkit2gtk-9.9-dev')
        expect(r.calls).not.toContain('--purge')
        expect(r.calls).not.toMatch(/^apt-get .* install -y --fix-broken$/m)
        expect(downloads(r.calls)).toBe(2)
      })

      test('with no cache install, an unmet dependency still fails when neither index resolves it', () => {
        const r = run({ STUB_DOWNLOAD_RUNNER: 'unmet-until-never', STUB_DOWNLOAD_ARCHIVE: 'unmet-until-never' })
        expect(r.code).toBe(1)
        expect(annotation(r.out, 'error').title).toBe('Install Linux deps — apt could not resolve the package set (cause not established)')
        expect(r.calls).not.toContain('dpkg ')
        expect(r.calls).not.toContain('--purge')
        expect(r.out).not.toContain('a cached .deb install had failed')
      })
    })

    test('an empty cache dir is a plain miss: the network path runs', () => {
      mkdirSync(cacheDir())
      const r = run({ APT_DEB_CACHE_DIR: cacheDir() })
      expect(r.code).toBe(0)
      expect(r.calls).not.toContain('dpkg ')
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
    })
  })

  test('no packages is a usage error, not a silent success', () => {
    const r = run({}, [])
    expect(r.code).toBe(2)
    expect(r.calls).toBe('')
  })
})
