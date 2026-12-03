#!/usr/bin/env bash
#
# Installs Ubuntu-archive packages on a GitHub-hosted runner with a hard
# wall-clock bound on every network phase, and names the cause when it fails.
#
#   bash scripts/ci/apt-install-bounded.sh <package>...
#
# WHY THIS EXISTS (#2545)
# -----------------------
# `desktop-rust` ran `sudo apt-get update && sudo apt-get install -y <tauri
# deps>` with no bound of its own. Five times in two days the step sat until the
# job's 30-minute `timeout-minutes` killed it. The log of the 2026-11-06 20:58Z
# occurrence (job 128149982896) shows what it was doing: not a lock and not a
# dead connection, but `azure.archive.ubuntu.com` delivering ~40 KB/s —
# libjavascriptcoregtk-4.1-0 (8.1 MB) took 205 s, and 30 minutes bought 169 of
# 180 packages out of 67.7 MB. A trickle never trips apt's own connection
# timeouts (bytes keep arriving), so nothing short of the job ceiling ended it.
# Healthy runs of the same step take 21-34 s.
#
# And because GitHub reports a `timeout-minutes` overrun as `cancelled`, every
# occurrence read like a deliberate dequeue: nothing in the log named a cause,
# and someone had to call the jobs API and count steps to tell them apart.
#
# WHAT IT DOES
# ------------
# 1. Network phase — `apt-get update` + `apt-get install --download-only` —
#    under a wall-clock budget (APT_DOWNLOAD_BUDGET_SEC, default 150 s; a
#    healthy runner needs ~10 s). Attempt 1 uses the runner's own sources (its
#    `mirror+file:` list, Azure mirror first).
# 2. If attempt 1 stalls, hits a network error or does not resolve, attempt 2 points apt at the
#    canonical archive (archive.ubuntu.com + security.ubuntu.com) instead,
#    under the same budget. That is a different backend from the Azure mirror,
#    so one throttled mirror cannot fail the step on its own. Whatever attempt
#    1 already fetched stays in apt's archive cache and is not fetched again.
#    A resolution failure (unknown package, unmet dependency) is judged against
#    the INDEX, and an index is something a mirror can get wrong (#3310): a
#    mirror pool serves its `Packages` files from several hosts that are not
#    always in step, and an installed package set that is newer than the index
#    this runner was handed leaves lockstep packages (`mount` pre-depends
#    `libblkid1 (= <exact version>)`) unsatisfiable against it. Measured on 2026-12-03: `desktop-rust`
#    alternated pass/fail across six consecutive runs, each failure 34 s and
#    `E: Unmet dependencies` out of exactly that state (run 47092062595), and
#    the step blamed "the package list or the runner image" — neither of which
#    fails every other run. So a resolution failure is no longer final on one
#    index. Per source, in order:
#      a. an unmet dependency first gets apt's own remedy, `apt-get install
#         --fix-broken` with no packages, against the index just read — it
#         upgrades the lockstep partners of what is already installed;
#      a'. when apt names an INSTALLED package whose exact-version pin is the
#         conflict (the 2026-12-03 failure: `mount : PreDepends: libblkid1
#         (= ...2.2) but ...2.4 is to be installed`, the dev packages needing the
#         new libraries and the image's util-linux/mount pinning the old), that
#         package is added to the request so apt upgrades the family in ONE
#         transaction. That is the fix for the mechanism; the retry below is not
#         what it rests on. It works whenever the index carries the new version
#         of the pinned package, which is every consistent index;
#      b. if it still does not resolve, the SAME question is asked of the
#         other index (the canonical archive, a different backend with a
#         freshly fetched `Packages` file) before anything is concluded.
#    Only when no index it tried resolves the set does the step fail, and then
#    with the evidence from each (the sources, apt's own words, how many cached
#    .debs were reused) and NOT with a claim about which cause it was.
#    A genuinely unresolvable request still fails — after two indexes, not one,
#    and ~20 s later. No timeout is raised for it: a resolution failure is fast.
# 3. Install phase — `apt-get install --no-download` — is purely local (dpkg),
#    under its own budget (APT_INSTALL_BUDGET_SEC, default 180 s).
#
# Worst case on the network path, every phase hitting its budget plus
# timeout's 15 s kill grace: 165 + 165 + 195 = 525 s (8 min 45 s). The
# workflow step adds a `timeout-minutes` backstop just above that in case this
# script itself misbehaves. Verifying cached .debs happens inside the network
# phase's own budget. The package set and install semantics (recommends
# included) are exactly what the step installed before; only the bounding
# changed.
#
# 0. Before any of that (#2736): if every requested package is already installed,
#    exit 0 without touching apt.
#
# THE .deb CACHE (#2736, #3313)
# -----------------------------
# The runner image does not ship the ~180 packages desktop-rust needs, so the
# workflow caches the .debs the network phase downloads (APT_DEB_CACHE_DIR,
# keyed on the runner image version and package list) and a hit skips the
# download — the slow and stall-prone part (#2545).
#
# What a hit does NOT do is install them. It used to: `dpkg -i` over the whole
# directory. That had two defects.
#   - It was a cost on every hit. dpkg unpacks `libblkid1` at the new version but
#     cannot configure it before unpacking `mount`, so it refuses `mount` and
#     `util-linux`, and apt then resolves from a half-upgraded state — the
#     `PreDepends ... but ... is to be installed` conflict of #3310. After #3311
#     recovered from it, the recovery was the NORMAL path of a cache hit: a failed
#     dpkg, a purge and a network pass, every run. A step that routinely exercises
#     its own error handling stops reading its errors as signals.
#   - It was unverified. `dpkg -i` (and `apt-get install ./x.deb`, which treats a
#     local file as trusted) installs whatever it is given, checking no signature
#     and no hash. The only provenance of a cached .deb is "whoever wrote that
#     cache entry": any job on a ref that may save one.
# A hit now only PRE-POPULATES apt's archives directory. The network phase runs as
# on a miss (`apt-get update`, then `--download-only`), with one addition between
# them (apt-reuse-cached-debs.sh): every archive apt says the request needs is
# looked up in the cache and moved into the archives directory only if its
# SHA256 equals the one in the package index that `apt-get update` just verified
# against the archive's signed InRelease. A file that does not match, or that the
# index does not describe, is left out and apt downloads it — a rejection is a
# cache miss for that file, named in a warning annotation, never an install.
# apt itself cannot be left to do that check: it accepts a file in
# /var/cache/apt/archives on its size alone (measured, apt 2.8.3: a same-size file
# with different bytes was installed by `install --no-download`).
# Nothing dpkg-installs a cached file, so the half-upgraded state cannot arise
# and the cache needs no repair path. The co-upgrade and `--fix-broken` of #3310
# stay in step 2 as the backstop for a runner whose index and installed packages
# disagree for any reason (a mirror serving a stale `Packages`, say).
#
# The price is that a hit needs the index: `apt-get update` still runs, so a
# mirror that does not answer fails the step on both sources instead of being
# skipped. Without a signed index there is nothing to check a file against, and
# an install that cannot be checked is not one this step makes.
#
# Every failure ends with a `::error title=...::` annotation that says which
# phase, which source, and what was observed: how much of the download had
# arrived and at what rate for a stall, apt's own words for a resolution
# failure. It names a cause only when the evidence establishes one.
#
# APT VERSIONS
# ------------
# Used by ubuntu-latest (ci.yml desktop-rust) and ubuntu-22.04 (tauri-release.yml).
# `apt-get update --error-on=any` is accepted by every apt either can land on —
# measured in ubuntu:22.04 / 24.04 / 26.04 containers, exit 0 on apt 2.4.14,
# 2.8.3 and 3.2.0 — and this script runs this file end to end on each of them,
# including the failover to the deb822 archive sources. The flag is passed ONLY
# to `update`: `install` rejects it (exit 100, "Command line option --error-on=any
# is not understood"), which the test's stub apt-get reproduces.
#
# SCOPE
# -----
# Only for packages that come from the Ubuntu archive itself: attempt 2
# replaces ALL apt sources with the archive's, so a package from a third-party
# repo (k6, packages.microsoft.com) would be "not found" there.

set -euo pipefail

DOWNLOAD_BUDGET="${APT_DOWNLOAD_BUDGET_SEC:-150}"
INSTALL_BUDGET="${APT_INSTALL_BUDGET_SEC:-180}"
KILL_GRACE=15
# Overridable only so the test can run on a machine without the keyring.
KEYRING="${APT_FALLBACK_KEYRING:-/usr/share/keyrings/ubuntu-archive-keyring.gpg}"
STEP="${APT_STEP_NAME:-Install Linux deps}"

# GitHub workflow commands: a property value (title=) ENDS at the first comma
# or colon unless they are %-escaped, and data needs %, CR and LF escaped. The
# first CI run of this script showed it — "apt mirror stall (infrastructure,
# not a test ...)" was cut to "apt mirror stall (infrastructure".
gh_escape_data() {
  local s="$1"
  s="${s//'%'/%25}"; s="${s//$'\r'/%0D}"; s="${s//$'\n'/%0A}"
  printf '%s' "$s"
}
gh_escape_prop() {
  local s
  s="$(gh_escape_data "$1")"
  s="${s//:/%3A}"; s="${s//,/%2C}"
  printf '%s' "$s"
}
# annotate <error|warning> <title> <message>
annotate() {
  printf '::%s title=%s::%s\n' "$1" "$(gh_escape_prop "$2")" "$(gh_escape_data "$3")"
}

if [ "$#" -eq 0 ]; then
  annotate error "${STEP} — no packages given" "usage: apt-install-bounded.sh <package>..." >&2
  exit 2
fi
PACKAGES=("$@")
DEB_CACHE="${APT_DEB_CACHE_DIR:-}"
APT_ARCHIVES="${APT_ARCHIVES_DIR:-/var/cache/apt/archives}"

SUDO=()
[ "$(id -u)" -eq 0 ] || SUDO=(sudo)

WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/apt-bounded.XXXXXX")"
chmod 755 "$WORK"
trap 'rm -rf "$WORK"' EXIT

# Options common to every apt invocation. Lock::Timeout makes a held dpkg lock
# wait (inside the budget) instead of failing instantly; the HTTP timeouts end a
# connection that goes fully silent. Neither catches a trickle — the budget does.
COMMON_OPTS=(
  -o DPkg::Lock::Timeout=60
  -o Acquire::http::Timeout=30
  -o Acquire::https::Timeout=30
  -o Acquire::Retries=2
)

# Attempt-specific source options, set by use_*_sources.
SOURCE_OPTS=()
SOURCE_LABEL=""

use_runner_sources() {
  SOURCE_OPTS=()
  SOURCE_LABEL="runner sources ($(mirror_hosts))"
}

use_archive_sources() {
  local codename
  # shellcheck disable=SC1091
  codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-}")"
  if [ -z "$codename" ] || [ ! -r "$KEYRING" ]; then
    echo "cannot build the archive fallback: codename='${codename}' keyring='${KEYRING}' (readable: $([ -r "$KEYRING" ] && echo yes || echo no))" >&2
    return 1
  fi
  mkdir -p "$WORK/sources.list.d"
  cat >"$WORK/sources.list.d/archive.sources" <<EOF
Types: deb
URIs: http://archive.ubuntu.com/ubuntu
Suites: ${codename} ${codename}-updates ${codename}-backports
Components: main restricted universe multiverse
Signed-By: ${KEYRING}

Types: deb
URIs: http://security.ubuntu.com/ubuntu
Suites: ${codename}-security
Components: main restricted universe multiverse
Signed-By: ${KEYRING}
EOF
  chmod 755 "$WORK/sources.list.d"
  chmod 644 "$WORK/sources.list.d/archive.sources"
  SOURCE_OPTS=(
    -o "Dir::Etc::SourceList=/dev/null"
    -o "Dir::Etc::SourceParts=$WORK/sources.list.d"
  )
  SOURCE_LABEL="canonical archive (archive.ubuntu.com, security.ubuntu.com)"
}

# The hosts the runner's own sources resolve to, for the failure message.
mirror_hosts() {
  local hosts
  hosts="$( { cat /etc/apt/apt-mirrors.txt 2>/dev/null; cat /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources 2>/dev/null; } \
    | grep -vE '^[[:space:]]*#' | grep -oE 'https?://[^/ 	]+' | sed -E 's#https?://##' | sort -u | paste -sd, - || true)"
  echo "${hosts:-unknown}"
}

# Human-readable byte count.
human() {
  awk -v b="$1" 'BEGIN { split("B kB MB GB", u, " "); i = 1; while (b >= 1000 && i < 4) { b /= 1000; i++ } printf (i == 1 ? "%d %s" : "%.1f %s"), b, u[i] }'
}

# Bytes of every archive `Get:` line except the last, which is the one that
# was still in flight when the budget expired. apt prints `Get:` as a fetch
# STARTS, so the completed total is all of them but the final one. It is an
# estimate (apt fetches from several hosts in parallel), and is reported as
# one: its job is to show "stalled at 2 MB of 68" versus "nearly done". Only lines
# after "Need to get" count: the index fetches of `apt-get update` before it
# are not part of the download that line sizes. If apt never got that far, the
# index fetches are all there is, so they are counted instead.
completed_bytes() {
  local scope=archives
  grep -q '^Need to get ' "$1" || scope=indexes
  awk -v scope="$scope" '
    /^Need to get / { counting = 1; have = 0; total = 0; next }
    (scope == "indexes" || counting) && /^Get:[0-9]+ https?:\/\// && /\[[0-9.]+ [kMG]?B\]/ {
      match($0, /\[[0-9.]+ [kMG]?B\]/); s = substr($0, RSTART + 1, RLENGTH - 2)
      split(s, p, " "); v = p[1]; u = p[2]
      m = (u == "kB" ? 1e3 : u == "MB" ? 1e6 : u == "GB" ? 1e9 : 1)
      if (have) total += last
      last = v * m; have = 1
    }
    END { printf "%d", total }' "$1"
}

# "Need to get 67.7 MB of archives." -> bytes, or empty if apt never got that far.
needed_bytes() {
  awk '/^Need to get / {
      v = $4; u = $5; sub(/\/.*/, "", u)
      m = (u == "kB" ? 1e3 : u == "MB" ? 1e6 : u == "GB" ? 1e9 : 1)
      printf "%d", v * m; exit }' "$1"
}

last_fetch() {
  grep -E '^Get:[0-9]+ https?://' "$1" | tail -n 1 | sed -E 's/^Get:[0-9]+ //' || true
}

# Run one bounded apt command, streaming its output to the job log AND to $log.
# Returns apt's exit status, or 124/137 when the budget expired.
# Call as `bounded ... || rc=$?` — pipefail makes the pipeline's status the
# command's own, never tee's.
bounded() {
  local budget="$1" log="$2"
  shift 2
  "${SUDO[@]}" timeout --kill-after="$KILL_GRACE" "$budget" "$@" 2>&1 | tee -a "$log"
}

# Resolution failures: apt read an index and could not satisfy the request from
# it. Not a network failure, so they are not retried as one — but not final on
# one index either (#3310): they are judged against the other index too, and an
# unmet dependency first gets `apt-get install --fix-broken`.
is_unknown_package_error() {
  grep -qE 'Unable to locate package|has no installation candidate' "$1"
}
is_dependency_error() {
  grep -qE 'unmet dependencies|Unmet dependencies|held broken packages' "$1"
}

ATTEMPT_REPORTS=()

# First lines of what apt said about an unmet dependency, on one line: the
# "following packages have unmet dependencies" block, or failing that the E:
# line. Evidence for the annotation, never an interpretation of it.
resolution_evidence() {
  local block
  block="$(awk '/^The following packages have unmet dependencies:/ { on = 1; next } /^E: / { on = 0 } on' "$1" \
    | sed -E 's/^[[:space:]]+//' | head -n 8 | paste -sd';' - | sed 's/;/; /g' | cut -c1-700 || true)"
  printf '%s%s' "$(grep -m1 -E '^E: ' "$1" | cut -c1-200 || echo 'no E: line')" "${block:+ [$block]}"
}

# Installed packages whose EXACT-VERSION pin blocks the transaction, as apt names
# them: in
#     mount : PreDepends: libblkid1 (= 2.41.3-3ubuntu2.2) but 2.41.3-3ubuntu2.4 is to be installed
# `mount` is installed at the old version and pins its libraries to it, while the
# dev packages being installed need the libraries at the new one. The transaction
# cannot hold both, and no amount of re-reading the index changes that: the
# request has to move the pinned package with the libraries it pins (#3310).
# Asking for it by name lets apt upgrade it in the same transaction, IF the index
# carries the newer version; if it does not, apt fails again and the other index
# is tried. Only packages dpkg reports as installed, and none already requested.
pinned_installed_packages() {
  local name p st
  awk '/^ ?[^ ]+ : / { name = $1 } /\(= [^)]*\) but .* is to be installed/ && name != "" { print name }' "$1" | LC_ALL=C sort -u \
    | while read -r name; do
        st="$(dpkg-query -W -f='${db:Status-Status}' "$name" 2>/dev/null || true)"
        [ "$st" = installed ] || continue
        for p in "${PACKAGES[@]}"; do [ "$p" != "$name" ] || continue 2; done
        echo "$name"
      done
}

# Set by download_attempt when an attempt ended in a resolution failure, so the
# final report can tell "no index resolved it" from "no mirror answered".
RESOLUTION_FAILED=""
# Installed packages added to the request because apt named their version pins.
CO_UPGRADED=()

# Network phase for one source configuration. 0 = everything downloaded; 1 = it
# did not complete (a stall or a network error), 2 = apt read the index and could
# not resolve the request from it.
download_attempt() {
  local n="$1" log="$WORK/attempt-$1.log" started elapsed rc what fix reuse
  local fix_tried="" pkgs
  while :; do
    : >"$log"
    # An unmet dependency gets apt's own repair first (#3310).
    fix=""
    if [ "$fix_tried" = retry ]; then
      fix='DEBIAN_FRONTEND=noninteractive apt-get "$@" install -y --fix-broken && '
      fix_tried=retried
    fi
    pkgs="$(printf '%q ' "${PACKAGES[@]}")"
    # #3313: with cached .debs to offer, ask apt what the request needs and let
    # the verifier move into apt's archives only the ones whose bytes match the
    # signed index. `tee`, not `>`: apt prints its unmet-dependency block on
    # stdout too, and the log has to carry it for the checks below.
    reuse=""
    if cache_has_debs; then
      reuse='apt-get "$@" install --print-uris -qq -y '"$pkgs"'| tee '"$(printf '%q' "$WORK/uris.txt")"' && bash '"$(printf '%q' "$REUSE_SCRIPT")"' '"$(printf '%q ' "$DEB_CACHE" "$APT_ARCHIVES" "$WORK/uris.txt" "$REUSE_RESULT")"'-- "$@" && '
    fi
    echo "::group::${STEP} — attempt ${n}: ${SOURCE_LABEL}, network budget ${DOWNLOAD_BUDGET}s${fix:+, repairing first with apt-get install --fix-broken}${reuse:+, reusing verified cached .debs}"
    started=$(date +%s)
    rc=0
    bounded "$DOWNLOAD_BUDGET" "$log" bash -c '
      set -o pipefail
      apt-get "$@" update --error-on=any \
        && '"$fix$reuse"'apt-get "$@" install -y --download-only '"$pkgs"'
    ' _ "${COMMON_OPTS[@]}" "${SOURCE_OPTS[@]}" || rc=$?
    elapsed=$(( $(date +%s) - started ))
    echo "::endgroup::"

    if [ "$rc" -eq 0 ]; then
      echo "${STEP}: attempt ${n} (${SOURCE_LABEL}) downloaded everything in ${elapsed}s."
      return 0
    fi

    if is_unknown_package_error "$log" || ! is_dependency_error "$log"; then
      break
    fi
    # Installed versions that disagree with each other (a pre-dependency pinned
    # to an exact version, say) are what `apt-get install --fix-broken` exists
    # for: it upgrades the partners from the index just read. Once per attempt.
    if [ -z "$fix_tried" ]; then
      fix_tried=retry
      mapfile -t pinned < <(pinned_installed_packages "$log")
      if [ "${#pinned[@]}" -gt 0 ]; then
        PACKAGES+=("${pinned[@]}")
        CO_UPGRADED+=("${pinned[@]}")
        echo "${STEP}: attempt ${n} (${SOURCE_LABEL}): $(grep -m1 -E '^E: ' "$log"); installed package(s) pin the libraries being upgraded to their current version: adding ${pinned[*]} to the request so apt upgrades them together."
      else
        echo "${STEP}: attempt ${n} (${SOURCE_LABEL}): $(grep -m1 -E '^E: ' "$log"); running apt-get install --fix-broken against this index before concluding."
      fi
      continue
    fi
    break
  done

  if is_unknown_package_error "$log" || is_dependency_error "$log"; then
    RESOLUTION_FAILED=1
    ATTEMPT_REPORTS+=("attempt ${n}, ${SOURCE_LABEL}: apt did not resolve the package set — $(resolution_evidence "$log")${fix_tried:+; apt-get install --fix-broken was tried}${CO_UPGRADED[0]:+; asked for ${CO_UPGRADED[*]} too, which the resolver named as pinning the new libraries to the installed version}")
    echo "${STEP}: ${ATTEMPT_REPORTS[-1]}"
    return 2
  fi

  local done_b need_b rate inflight of
  done_b="$(completed_bytes "$log")"
  need_b="$(needed_bytes "$log")"
  rate=$(( elapsed > 0 ? done_b / elapsed : 0 ))
  inflight="$(last_fetch "$log")"
  of="<download size never reported — stalled in apt-get update>"
  [ -z "$need_b" ] || of="$(human "$need_b")"
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    what="STALLED — budget of ${DOWNLOAD_BUDGET}s expired"
  else
    what="network error (apt exit ${rc}: $(grep -m1 -E '^(E|Err):' "$log" | cut -c1-200 || true))"
  fi
  ATTEMPT_REPORTS+=("attempt ${n}, ${SOURCE_LABEL}: ${what}; ≈$(human "$done_b") fetched of ${of} in ${elapsed}s (≈$(human "$rate")/s)${inflight:+; in flight: ${inflight}}")
  echo "${STEP}: ${ATTEMPT_REPORTS[-1]}"
  return 1
}

# ── no-network paths (#2736) ───────────────────────────────────────────────────
all_installed() {
  local p st
  for p in "${PACKAGES[@]}"; do
    st="$(dpkg-query -W -f='${db:Status-Status}' "$p" 2>/dev/null || true)"
    [ "$st" = installed ] || return 1
  done
}

if all_installed; then
  echo "${STEP}: all ${#PACKAGES[@]} requested package(s) are already installed — nothing to install, no network used."
  exit 0
fi

# ── the .deb cache (#2736, #3313) ──────────────────────────────────────────────
# The cache is never installed from. It is offered to the network phase, which
# takes a file only when its SHA256 matches the signed index (see the header).
REUSE_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/apt-reuse-cached-debs.sh"
REUSE_RESULT="$WORK/cache-reuse.result"
: >"$REUSE_RESULT"

cache_has_debs() {
  [ -n "$DEB_CACHE" ] && compgen -G "$DEB_CACHE/*.deb" >/dev/null
}

# ── network phase ──────────────────────────────────────────────────────────────
ok=""
FIRST_FAILURE=""
use_runner_sources
if download_attempt 1; then
  ok=1
else
  FIRST_FAILURE="${RESOLUTION_FAILED:+resolution}"
  if use_archive_sources && download_attempt 2; then
    ok=1
    if [ "$FIRST_FAILURE" = resolution ]; then
      annotate warning "${STEP} — the runner's apt index did not resolve the package set; the canonical archive's did, and it was used" "${ATTEMPT_REPORTS[0]}"
    else
      annotate warning "${STEP} — the runner's apt mirror failed; installed from the canonical archive instead" "${ATTEMPT_REPORTS[0]}"
    fi
  fi
fi

# What the cache did, said every run: a hit that reuses nothing, or a rejection,
# must be visible, not silently paid for (#3313).
report_cache_reuse() {
  local reused=0 absent=0 rejected=() unverifiable=() kind name want got
  [ -s "$REUSE_RESULT" ] || return 0
  while read -r kind name want got; do
    case "$kind" in
      reused) reused=$((reused + 1)) ;;
      absent) absent=$((absent + 1)) ;;
      rejected) rejected+=("${name} (index sha256 ${want:0:16}…, cached file ${got:0:16}…)") ;;
      unverifiable) unverifiable+=("$name") ;;
    esac
  done < <(awk '!seen[$1 " " $2]++' "$REUSE_RESULT")
  echo "${STEP}: .deb cache: ${reused} reused (SHA256 matched the signed index), ${absent} not in the cache and downloaded, ${#rejected[@]} rejected, ${#unverifiable[@]} the index could not vouch for."
  if [ "${#rejected[@]}" -gt 0 ] || [ "${#unverifiable[@]}" -gt 0 ]; then
    annotate warning "${STEP} — cached .deb(s) were not used: their bytes do not match the signed package index; fetched from the network instead (a cache miss)" \
      "${#rejected[@]} rejected: ${rejected[*]:-none}. ${#unverifiable[@]} with no SHA256 in the index: ${unverifiable[*]:-none}. None of them was installed. Observed only: the bytes differ from what the index says; not established here whether the entry was corrupted or written by something other than apt. Every run restoring this entry pays this until the cache key changes (#3313)."
  fi
}
report_cache_reuse

if [ -z "$ok" ]; then
  summary="$(printf '%s | ' "${ATTEMPT_REPORTS[@]}")"
  summary="${summary% | }"
  if [ -n "$RESOLUTION_FAILED" ]; then
    # Observed, not diagnosed: the same message on two indexes that disagree
    # points at the index; on two that agree, at the request or the image.
    annotate error "${STEP} — apt could not resolve the package set (cause not established)" \
      "${summary}. Observed only: no index this step tried satisfied the request. Not established here: whether the package list, the runner image, the .deb cache entry or a mirror's index is at fault. If the attempts above show different errors, suspect the index; if they show the same error, suspect the request or the image."
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      {
        echo "### ${STEP}: apt could not resolve the package set (cause not established)"
        echo
        for r in "${ATTEMPT_REPORTS[@]}"; do echo "- ${r}"; done
      } >>"$GITHUB_STEP_SUMMARY"
    fi
    exit 1
  fi
  annotate error "${STEP} — apt mirror stall (infrastructure, not a test or build result)" \
    "${summary}. No test ran. Re-run the job unchanged; this PR did not cause it (#2545)."
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### ${STEP}: apt mirror stall — infrastructure, not a test or build result"
      echo
      for r in "${ATTEMPT_REPORTS[@]}"; do echo "- ${r}"; done
      echo
      echo "No test ran. Re-run the job unchanged (#2545)."
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
fi

if [ -n "$DEB_CACHE" ]; then
  # Save what the network phase just fetched so the next run (and an outage)
  # needs no network. A failure here must never fail the install itself.
  if mkdir -p "$DEB_CACHE" && cp -f "$APT_ARCHIVES"/*.deb "$DEB_CACHE"/ 2>/dev/null; then
    saved=("$DEB_CACHE"/*.deb)
    echo "${STEP}: saved ${#saved[@]} .deb(s) to ${DEB_CACHE} for the cache."
  else
    echo "${STEP}: could not save .debs to ${DEB_CACHE}; the next run will use the network."
  fi
fi

# ── install phase (local only) ─────────────────────────────────────────────────
log="$WORK/install.log"
: >"$log"
started=$(date +%s)
rc=0
bounded "$INSTALL_BUDGET" "$log" apt-get "${COMMON_OPTS[@]}" "${SOURCE_OPTS[@]}" \
  install -y --no-download "${PACKAGES[@]}" || rc=$?
elapsed=$(( $(date +%s) - started ))
if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
  annotate error "${STEP} — dpkg install exceeded its ${INSTALL_BUDGET}s budget (infrastructure, not a test or build result)" \
    "Every package was already downloaded; the local install did not finish in ${elapsed}s. Last line: $(tail -n 1 "$log" | cut -c1-200). Re-run the job unchanged (#2545)."
  exit 1
elif [ "$rc" -ne 0 ]; then
  annotate error "${STEP} — apt-get install failed (exit ${rc})" \
    "$(grep -m1 -E '^(E|dpkg):' "$log" | cut -c1-300 || tail -n 1 "$log")"
  exit "$rc"
fi
echo "${STEP}: installed ${#PACKAGES[@]} requested package(s) in ${elapsed}s (${SOURCE_LABEL})."
