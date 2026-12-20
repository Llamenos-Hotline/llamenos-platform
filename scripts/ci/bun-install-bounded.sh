#!/usr/bin/env bash
#
# `bun install --frozen-lockfile`, bounded per attempt, retried only for what a
# retry can fix, and loud about which kind of failure it saw.
#
#   bash scripts/ci/bun-install-bounded.sh            # from the repository root
#
# WHY THIS EXISTS (#3307)
# -----------------------
# The install step was a bare `bun install --frozen-lockfile` at about a dozen
# job sites. Three required jobs on 2026-12-03 (`backend-unit`, `migration-drift`
# twice, `sidecar-tests`) ended `cancelled` AT that step after almost exactly the
# job's ten-minute ceiling, while `build`, `repo-tests` and the rest of the same
# run installed fine: one hung registry connection, no timeout of its own, and
# the JOB's `timeout-minutes` ended it. GitHub reports that as `cancelled` with
# nothing in the log naming a cause, and a cancelled required job ejects a whole
# merge group. Other runs recorded installs that FAILED tarball integrity on a
# different package each time: the same unreliable fetch, with a different face.
#
# WHAT IT DOES
# ------------
# Each attempt runs under its own wall-clock budget (BUN_INSTALL_BUDGET_SEC,
# default 120 s; a cold install of this tree takes about 10-40 s). Bun keeps
# every package it finished in its cache, so an attempt after a stall resumes
# rather than restarts. Up to BUN_INSTALL_MAX_ATTEMPTS (default 3) attempts, so
# the worst case is 3 x (120 + 15) = 405 s — inside the shortest job ceiling
# with room for the steps around it, and it ends in a named failure of THIS
# step rather than a silent `cancelled`. No job timeout is raised for it.
#
# Every failed attempt is classified from bun's own output and exit status:
#
#   STALL        budget expired (exit 124/137). Retried. Evidence: how many
#                packages landed in bun's cache during the attempt, which tells
#                a dead connection from a slow one.
#   NETWORK      bun printed a transport error (ConnectionRefused,
#                FailedToOpenSocket, a 5xx/429 ...). Retried.
#   INTEGRITY    "Integrity check failed for tarball: <pkg>". The bytes bun was
#                handed do not match the lockfile's hash. Retried ONCE per
#                package: a corrupted download re-fetches clean, and the retry
#                is verified against the lockfile exactly as the first was, so
#                nothing unverified is ever installed. If the SAME package fails
#                integrity twice, that is not a flaky fetch — the lockfile hash
#                and the registry disagree — and it fails at once, as a defect,
#                naming the package.
#   LOCKFILE     `lockfile had changes, but lockfile is frozen`, or a package
#                that does not resolve. A defect in the tree. Never retried.
#   UNCLASSIFIED anything else. Never retried: an error this script cannot name
#                is not one it may assume is transient.
#
# A pass after any failed attempt is reported as a warning annotation naming
# what failed, never silently: a job that needed a retry must not look the same
# as one that did not.
#
# A caller with room for one more bounded attempt can set
# BUN_INSTALL_DIAGNOSTIC_ATTEMPT=1. If the LAST normal attempt stalls, one
# resumed attempt adds --verbose, prints sorted before/after cache names and
# their delta, and uses the watchdog on every platform so it can print the
# install's process tree and a one-second macOS sample of each process before
# termination. It never follows a non-stall failure, never changes the normal
# attempt count, and a diagnostic stall remains a failure.
#
# WHAT IT DOES NOT DO
# -------------------
# Normal attempts pass only `--frozen-lockfile` (plus `--ignore-scripts` when
# BUN_INSTALL_IGNORE_SCRIPTS=1, which only ever REMOVES behaviour: the gate jobs
# that judge a PR install with it). The opted-in diagnostic adds only `--verbose`.
# It never skips or loosens integrity checking,
# and never swallows a failure into a pass. It does not restore or save the
# dependency cache (see .github/actions/bun-install, which restores one and tells
# this script whether it hit through CACHE_STATE, used only in the log).
#
# RUNNERS THAT KEEP STATE BETWEEN JOBS (#3312)
# --------------------------------------------
# A self-hosted runner's $HOME survives the job, and bun does not re-check a
# package already in its cache against the lockfile, so a bad package that one job
# left in ~/.bun/install/cache would be installed by every later job on that
# runner, unverified. A caller on such a runner sets BUN_INSTALL_ISOLATED_CACHE=1
# and BUN_INSTALL_CACHE_DIR=$RUNNER_TEMP/<dir>: this script then refuses to run
# unless the cache directory is inside RUNNER_TEMP (which the runner empties
# between jobs), so the cache a job installs from is one that job itself filled
# from the registry, with every download verified.
#
# CO-TENANT COLD INSTALLS (#3745)
# -------------------------------
# The two self-hosted Mac runners share one host and its network. A merge group
# starts ios-build-test and ios-e2e/build together; their isolated caches cannot
# share completed downloads, so concurrent cold installs split the measured fetch
# progress and both can exhaust their retry windows. Setting BUN_INSTALL_LOCK_FILE
# to the same path on both runners serializes only the installs. The atomic
# symlink lock records its owner's pid, is released on every exit, and a dead
# owner's stale link is reclaimed under a kernel-held advisory guard, so two
# waiters cannot both remove the same stale owner. BUN_INSTALL_LOCK_WAIT_SEC
# bounds the wait and a timeout fails this step by name before bun runs. Package
# caches remain per-job.
#
# THE BOUND IS PORTABLE (#3312). GNU `timeout` is used when it is present and
# actually supports --kill-after (the Linux runners). macOS ships no `timeout`
# and Windows' is a different program, so when the probe fails the same budget is
# enforced by a small watchdog in this script: TERM, a grace period, then KILL, of
# bun and of bun's direct children (never of a process group, which on a
# self-hosted runner would include the Actions agent).
#
# A CACHE HIT IS NOT AN INTEGRITY CHECK. Measured with bun 1.3.5 and 1.3.11: a
# package already in bun's cache is NOT re-verified against the lockfile's hash,
# so with a warm cache a deliberately wrong hash installs without complaint.
# The check bites on every download, which is why the cache is only ever
# WRITTEN by a cold install (.github/workflows/bun-cache-warm.yml) on the
# default branch and is restore-only everywhere else; see the action for the
# trust model.

set -uo pipefail

BUDGET="${BUN_INSTALL_BUDGET_SEC:-120}"
MAX_ATTEMPTS="${BUN_INSTALL_MAX_ATTEMPTS:-3}"
KILL_GRACE=15
STEP="${BUN_INSTALL_STEP_NAME:-Install dependencies}"
CACHE_STATE="${CACHE_STATE:-not used}"
# Overridable so the test can drive a stub instead of the real registry.
BUN="${BUN_BIN:-bun}"
# Optional host-wide turnstile for co-tenant persistent runners. The lock is a
# symlink whose target records its owner; symlink creation is atomic even when
# the lock and RUNNER_TEMP are on different filesystems.
LOCK_FILE="${BUN_INSTALL_LOCK_FILE:-}"
LOCK_WAIT="${BUN_INSTALL_LOCK_WAIT_SEC:-1140}"
LOCK_TOKEN="$$:${GITHUB_RUN_ID:-local}:${GITHUB_RUN_ATTEMPT:-1}:${RUNNER_NAME:-local}"
LOCK_HELD=0

# The flags are fixed here and nowhere else. The only variation a caller gets is
# `--ignore-scripts`, which can only make an install do less.
INSTALL_ARGS=(install --frozen-lockfile)
if [ "${BUN_INSTALL_IGNORE_SCRIPTS:-0}" = "1" ]; then INSTALL_ARGS+=(--ignore-scripts); fi

# GitHub workflow commands: a property value (title=) ENDS at the first comma or
# colon unless %-escaped; data needs %, CR and LF escaped. (Same helpers, same
# reason, as apt-install-bounded.sh.)
gh_escape_data() {
  local s="$1" cr nl
  cr=$'\r'; nl=$'\n'
  s="${s//\%/%25}"; s="${s//$cr/%0D}"; s="${s//$nl/%0A}"
  printf '%s' "$s"
}
gh_escape_prop() {
  local s
  s="$(gh_escape_data "$1")"
  s="${s//:/%3A}"; s="${s//,/%2C}"
  printf '%s' "$s"
}
annotate() {
  printf '::%s title=%s::%s\n' "$1" "$(gh_escape_prop "$2")" "$(gh_escape_data "$3")"
}

# A runner that keeps state between jobs must not install from, or leave behind,
# a cache that outlives the job. Refuse before touching anything.
if [ "${BUN_INSTALL_ISOLATED_CACHE:-0}" = "1" ]; then
  iso_dir="${BUN_INSTALL_CACHE_DIR:-}"
  case "$iso_dir" in
    '') iso_bad="BUN_INSTALL_CACHE_DIR is not set, so bun would use ~/.bun/install/cache, which survives this job" ;;
    *'/../'*|*'/..') iso_bad="BUN_INSTALL_CACHE_DIR (${iso_dir}) contains a '..' component" ;;
    *)
      if [ -z "${RUNNER_TEMP:-}" ]; then
        iso_bad="RUNNER_TEMP is not set, so there is no per-job directory to hold the cache"
      else
        case "$iso_dir" in
          "${RUNNER_TEMP%/}"/?*) iso_bad="" ;;
          *) iso_bad="BUN_INSTALL_CACHE_DIR (${iso_dir}) is outside RUNNER_TEMP (${RUNNER_TEMP}), so it would outlive this job" ;;
        esac
      fi ;;
  esac
  if [ -n "$iso_bad" ]; then
    annotate error "${STEP} — refusing to install into a cache that survives the job" \
      "${iso_bad}. On a self-hosted runner bun's cache must live under RUNNER_TEMP: bun does not re-verify a package already in its cache, so a package left by one job would be installed by the next unchecked."
    exit 1
  fi
  CACHE_STATE="per-job, never restored (${iso_dir})"
fi

WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/bun-install-bounded.XXXXXX")"
cleanup() {
  rm -rf "$WORK"
  if [ "$LOCK_HELD" = "1" ] && [ "$(readlink "$LOCK_FILE" 2>/dev/null || true)" = "$LOCK_TOKEN" ]; then
    rm -f "$LOCK_FILE"
  fi
}
trap cleanup EXIT

# GNU `timeout` if it exists AND works with --kill-after; otherwise the watchdog.
TIMEOUT_BIN=""
for t in timeout gtimeout; do
  if command -v "$t" >/dev/null 2>&1 && "$t" --kill-after=1 5 true >/dev/null 2>&1; then TIMEOUT_BIN="$t"; break; fi
done

# bounded <budget> <grace> <cmd...>: run cmd; exit 124 when the budget expired.
bounded() {
  local budget="$1" grace="$2"; shift 2
  if [ -n "$TIMEOUT_BIN" ] && [ "${TIMEOUT_CAPTURE:-0}" != "1" ]; then "$TIMEOUT_BIN" --kill-after="$grace" "$budget" "$@"; return; fi
  local flag="$WORK/expired.$RANDOM$RANDOM" pid wd rc
  "$@" &
  pid=$!
  (
    exec >/dev/null 2>&1
    waited=0
    while kill -0 "$pid" 2>/dev/null; do
      if [ "$waited" -ge "$budget" ]; then
        : >"$flag"
        if [ "${TIMEOUT_CAPTURE:-0}" = "1" ]; then
          capture_install_tree "$pid" >"$WORK/diagnostic-process.log" 2>&1
          terminate_install_tree "$pid" TERM
        else
          pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null
        fi
        g=0
        while kill -0 "$pid" 2>/dev/null && [ "$g" -lt "$grace" ]; do sleep 1; g=$((g + 1)); done
        if [ "${TIMEOUT_CAPTURE:-0}" = "1" ]; then
          terminate_install_tree "$pid" KILL
        else
          pkill -KILL -P "$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null
        fi
        exit 0
      fi
      sleep 1
      waited=$((waited + 1))
    done
  ) &
  wd=$!
  wait "$pid"; rc=$?
  kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null
  if [ -e "$flag" ]; then return 124; fi
  return "$rc"
}

# Entries in bun's package cache, for the "did anything land" evidence.
cache_dir() {
  if [ -n "${BUN_INSTALL_CACHE_DIR:-}" ]; then printf '%s' "$BUN_INSTALL_CACHE_DIR"; else printf '%s' "${BUN_INSTALL:-$HOME/.bun}/install/cache"; fi
}
cache_entries() {
  local d
  d="$(cache_dir)"
  if [ -d "$d" ]; then find "$d" -mindepth 1 -maxdepth 1 -name '*@*' 2>/dev/null | wc -l | tr -d ' '; else echo 0; fi
}
cache_entry_names() {
  local d
  d="$(cache_dir)"
  if [ -d "$d" ]; then
    (cd "$d" && find . -mindepth 1 -maxdepth 1 -name '*@*' -print 2>/dev/null | sed 's|^\./||' | LC_ALL=C sort)
  fi
}

# Only the install tree reaches this filter. Redact credential-like flags and
# URL userinfo before ps or sample output reaches the Actions log.
redact_command_lines() {
  awk '{
    redact_next = 0
    for (i = 1; i <= NF; i++) {
      lower = tolower($i)
      if (redact_next) {
        $i = "[REDACTED]"
        redact_next = 0
        lower = tolower($i)
      }
      credential = "(token|password|passwd|secret|credential|api[-_]?key|auth|cookie)"
      if (lower ~ "^--?([a-z0-9]+[-_])*" credential "([-_][a-z0-9]+)*=") {
        sub(/=.*/, "=[REDACTED]", $i)
      } else if (lower ~ "^--?([a-z0-9]+[-_])*" credential "([-_][a-z0-9]+)*$" || lower ~ /^(authorization|proxy-authorization):$/) {
        redact_next = 1
      }
      while ($i ~ /:\/\/[^\/[:space:]:]+:[^@\/[:space:]]+@/) {
        sub(/:\/\/[^\/[:space:]:]+:[^@\/[:space:]]+@/, "://[REDACTED]@", $i)
      }
    }
    print
  }'
}

collect_install_tree() { # <root-pid> -> newline-separated root and descendants
  local root="$1" child
  printf '%s\n' "$root"
  for child in $(pgrep -P "$root" 2>/dev/null); do
    collect_install_tree "$child"
  done
}

capture_install_tree() { # <root-pid>; called after budget expiry, before TERM
  local root="$1" pids csv sample_pid
  pids="$(collect_install_tree "$root" | sort -n -u)"
  csv="${pids//$'\n'/,}"
  echo "::group::${STEP} — diagnostic install process tree at timeout (pid, ppid, redacted command)"
  if [ -n "$csv" ]; then
    ps -o pid=,ppid=,args= -p "$csv" 2>&1 | redact_command_lines
  else
    echo "The install process exited before its tree could be captured."
  fi
  echo "::endgroup::"
  if ! command -v sample >/dev/null 2>&1; then
    echo "${STEP}: macOS sample is unavailable; process-tree capture above is still available."
    return
  fi
  while IFS= read -r sample_pid; do
    [ -n "$sample_pid" ] || continue
    echo "::group::${STEP} — diagnostic sample of install-tree pid ${sample_pid} (1s)"
    sample "$sample_pid" 1 1 2>&1 | redact_command_lines
    echo "::endgroup::"
  done <<EOF
$pids
EOF
}

terminate_install_tree() { # <root-pid> <TERM|KILL>
  local root="$1" signal="$2" tree_pid
  for tree_pid in $(collect_install_tree "$root" | sort -rn -u); do
    kill "-$signal" "$tree_pid" 2>/dev/null
  done
}

# Transport signatures bun prints for a fetch that did not complete. The list is
# deliberately about the TRANSPORT: a 404 for a locked version, a resolution
# error or a bad lockfile are not here, so they are never retried.
NETWORK_RE='(ConnectionRefused|ConnectionClosed|ConnectionReset|FailedToOpenSocket|ConnectionTimedOut|Timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|UnknownHostException|TLSHandshake|CertificateExpired|SocketClosed|BrokenPipe|NetworkUnreachable|HostUnreachable| - (429|50[0-9])\b)'

REPORTS=()
INTEGRITY_SEEN=" "
PERSISTENT=""

classify() { # <log> <rc> -> prints KIND[:detail]
  local log="$1" rc="$2" pkg
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then echo STALL; return; fi
  pkg="$(grep -m1 -oE 'Integrity check failed for tarball: [^[:space:]]+' "$log" | sed -E 's/.*: //' || true)"
  if [ -n "$pkg" ]; then echo "INTEGRITY:${pkg}"; return; fi
  if grep -E '^error' "$log" | grep -qE "$NETWORK_RE"; then echo NETWORK; return; fi
  if grep -qE 'lockfile had changes, but lockfile is frozen|No version matching|error: package .* not found' "$log"; then echo LOCKFILE; return; fi
  echo UNCLASSIFIED
}

fail_final() { # <title> <message>
  annotate error "$1" "$2"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### ${STEP}: $1"
      echo
      for r in "${REPORTS[@]}"; do echo "- ${r}"; done
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

join_reports() { local s; s="$(printf '%s | ' "${REPORTS[@]}")"; printf '%s' "${s% | }"; }

# Serialize only stale reclamation. The guard is a persistent inode whose flock
# is released by the kernel if its holder dies; it is never itself stale state.
# Removing AND replacing the link before releasing the guard closes the window in
# which another reclaimer could validate the old owner and then unlink a new one.
reclaim_stale_lock() { # <expected-owner> <new-owner> -> acquired|removed|changed|busy
  python3 - "$LOCK_FILE" "$1" "$2" <<'PY'
import fcntl
import os
import sys

lock, expected, token = sys.argv[1:]
guard = os.open(lock + ".reclaim", os.O_RDWR | os.O_CREAT, 0o600)
try:
    try:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("busy")
        sys.exit(0)
    try:
        current = os.readlink(lock)
    except OSError:
        print("changed")
        sys.exit(0)
    if current != expected:
        print("changed")
        sys.exit(0)
    try:
        os.kill(int(expected.split(":", 1)[0]), 0)
    except ProcessLookupError:
        pass
    except (PermissionError, ValueError):
        print("changed")
        sys.exit(0)
    else:
        print("changed")
        sys.exit(0)
    try:
        os.unlink(lock)
    except FileNotFoundError:
        print("changed")
        sys.exit(0)
    try:
        os.symlink(token, lock)
    except FileExistsError:
        print("removed")
    else:
        print("acquired")
finally:
    os.close(guard)
PY
}

acquire_lock() {
  [ -n "$LOCK_FILE" ] || return 0
  case "$LOCK_WAIT" in
    ''|*[!0-9]*)
      fail_final "${STEP} — invalid exclusive install lock wait" \
        "BUN_INSTALL_LOCK_WAIT_SEC must be a non-negative integer, got '${LOCK_WAIT}'." ;;
  esac
  if ! mkdir -p "$(dirname "$LOCK_FILE")"; then
    fail_final "${STEP} — cannot create the exclusive install lock directory" \
      "Could not create $(dirname "$LOCK_FILE"). No dependency install was started."
  fi

  local started=$SECONDS elapsed owner pid nap announced=0 verdict rc
  while :; do
    if ln -s "$LOCK_TOKEN" "$LOCK_FILE" 2>/dev/null; then
      LOCK_HELD=1
      elapsed=$(( SECONDS - started ))
      echo "${STEP}: acquired exclusive install lock ${LOCK_FILE} after ${elapsed}s."
      return 0
    fi

    owner="$(readlink "$LOCK_FILE" 2>/dev/null || true)"
    pid="${owner%%:*}"
    case "$pid" in ''|*[!0-9]*) pid="" ;; esac
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
      if ! command -v python3 >/dev/null 2>&1; then
        fail_final "${STEP} — cannot safely reclaim the exclusive install lock" \
          "python3 is required to serialize stale-lock reclamation. No dependency install was started."
      fi
      verdict="$(reclaim_stale_lock "$owner" "$LOCK_TOKEN")"
      rc=$?
      if [ "$rc" -ne 0 ]; then
        fail_final "${STEP} — cannot safely reclaim the exclusive install lock" \
          "The stale-lock reclamation guard failed (exit ${rc}). No dependency install was started by this job."
      fi
      case "$verdict" in
        acquired)
          LOCK_HELD=1
          echo "${STEP}: removed stale exclusive install lock held by dead pid ${pid}."
          elapsed=$(( SECONDS - started ))
          echo "${STEP}: acquired exclusive install lock ${LOCK_FILE} after ${elapsed}s."
          return 0 ;;
        removed)
          echo "${STEP}: removed stale exclusive install lock held by dead pid ${pid}."
          continue ;;
        changed) continue ;;
        busy) ;; # Apply the same bounded wait as for a live lock owner.
        *)
          fail_final "${STEP} — cannot safely reclaim the exclusive install lock" \
            "The stale-lock reclamation guard returned an unrecognised result. No dependency install was started by this job." ;;
      esac
    fi

    elapsed=$(( SECONDS - started ))
    if [ "$elapsed" -ge "$LOCK_WAIT" ]; then
      fail_final "${STEP} — exclusive install lock was not available within ${LOCK_WAIT}s" \
        "Another install on this host still holds ${LOCK_FILE} (owner: ${owner:-unreadable}). No dependency install was started by this job; this is a bounded co-tenant wait, not a lockfile or test failure."
    fi
    if [ "$announced" -eq 0 ]; then
      echo "${STEP}: waiting up to ${LOCK_WAIT}s for exclusive install lock ${LOCK_FILE} (owner: ${owner:-unreadable})."
      announced=1
    fi
    nap=$(( LOCK_WAIT - elapsed ))
    [ "$nap" -le 5 ] || nap=5
    sleep "$nap"
  done
}

acquire_lock

n=0
while [ "$n" -lt "$MAX_ATTEMPTS" ]; do
  n=$((n + 1))
  log="$WORK/attempt-$n.log"
  : >"$log"
  before="$(cache_entries)"
  echo "::group::${STEP} — attempt ${n}/${MAX_ATTEMPTS}: bun ${INSTALL_ARGS[*]}, budget ${BUDGET}s via ${TIMEOUT_BIN:-the built-in watchdog} (dependency cache: ${CACHE_STATE}; ${before} package(s) in bun's cache)"
  started=$(date +%s)
  rc=0
  bounded "$BUDGET" "$KILL_GRACE" "$BUN" "${INSTALL_ARGS[@]}" 2>&1 | tee -a "$log"
  rc=${PIPESTATUS[0]}
  elapsed=$(( $(date +%s) - started ))
  after="$(cache_entries)"
  echo "::endgroup::"

  if [ "$rc" -eq 0 ]; then
    echo "${STEP}: attempt ${n} installed the locked tree in ${elapsed}s (dependency cache: ${CACHE_STATE})."
    if [ "${#REPORTS[@]}" -gt 0 ]; then
      annotate warning "${STEP} — passed only after ${#REPORTS[@]} failed attempt(s); the registry fetch is unreliable right now" \
        "$(join_reports). The final attempt completed and every package it downloaded was verified against the lockfile (--frozen-lockfile)."
    fi
    exit 0
  fi

  verdict="$(classify "$log" "$rc")"
  kind="${verdict%%:*}"
  detail="${verdict#*:}"
  landed=$(( after - before ))
  first_error="$(grep -m1 -E '^error' "$log" | cut -c1-200 || true)"

  case "$kind" in
    STALL)
      REPORTS+=("attempt ${n}: STALLED — no completion within ${BUDGET}s; ${landed} package(s) landed in bun's cache meanwhile (cache: ${CACHE_STATE})") ;;
    NETWORK)
      REPORTS+=("attempt ${n}: network error after ${elapsed}s (exit ${rc}): ${first_error}") ;;
    INTEGRITY)
      REPORTS+=("attempt ${n}: INTEGRITY check failed for ${detail} after ${elapsed}s (exit ${rc}): ${first_error}")
      case "$INTEGRITY_SEEN" in
        *" ${detail} "*) PERSISTENT="$detail" ;;
        *) INTEGRITY_SEEN="${INTEGRITY_SEEN}${detail} " ;;
      esac ;;
    LOCKFILE)
      REPORTS+=("attempt ${n}: the lockfile and the tree disagree (exit ${rc}): ${first_error}")
      fail_final "${STEP} — the lockfile and the tree disagree (a real defect, not a fetch problem; not retried)" \
        "$(join_reports). bun install --frozen-lockfile refused: commit the lockfile that matches package.json." ;;
    *)
      REPORTS+=("attempt ${n}: unrecognised failure (exit ${rc}) after ${elapsed}s: ${first_error:-$(tail -n 1 "$log" | cut -c1-200)}")
      fail_final "${STEP} — bun install failed with an error this step does not recognise as a fetch problem (not retried)" \
        "$(join_reports). Not retried: an error that cannot be named is not assumed to be transient. See the attempt's log." ;;
  esac
  echo "${STEP}: ${REPORTS[$((${#REPORTS[@]} - 1))]}"

  if [ -n "$PERSISTENT" ]; then
    fail_final "${STEP} — INTEGRITY: the lockfile hash for ${PERSISTENT} does not match what the registry served, twice (a real defect, not a flaky fetch)" \
      "$(join_reports). A corrupted download re-fetches clean; the same package failing its integrity check on a second download means the lockfile's hash and the registry's tarball disagree. Nothing unverified was installed."
  fi
done

if [ "${BUN_INSTALL_DIAGNOSTIC_ATTEMPT:-0}" = "1" ] && [ "$kind" = "STALL" ]; then
  diagnostic_log="$WORK/diagnostic-attempt.log"
  diagnostic_before="$WORK/diagnostic-cache-before.txt"
  diagnostic_after="$WORK/diagnostic-cache-after.txt"
  diagnostic_landed="$WORK/diagnostic-cache-landed.txt"
  diagnostic_removed="$WORK/diagnostic-cache-removed.txt"
  : >"$diagnostic_log"
  before="$(cache_entries)"
  cache_entry_names >"$diagnostic_before"
  echo "::group::${STEP} — diagnostic cache before (${before} entries, sorted)"
  cat "$diagnostic_before"
  echo "::endgroup::"
  echo "::group::${STEP} — diagnostic attempt 1/1 after ${MAX_ATTEMPTS} normal attempts: bun ${INSTALL_ARGS[*]} --verbose, budget ${BUDGET}s via the built-in watchdog (same dependency cache; ${before} package(s))"
  started=$(date +%s)
  rc=0
  TIMEOUT_CAPTURE=1 bounded "$BUDGET" "$KILL_GRACE" "$BUN" "${INSTALL_ARGS[@]}" --verbose 2>&1 | tee -a "$diagnostic_log"
  rc=${PIPESTATUS[0]}
  if [ -f "$WORK/diagnostic-process.log" ]; then
    tee -a "$diagnostic_log" <"$WORK/diagnostic-process.log"
  fi
  elapsed=$(( $(date +%s) - started ))
  after="$(cache_entries)"
  cache_entry_names >"$diagnostic_after"
  comm -13 "$diagnostic_before" "$diagnostic_after" >"$diagnostic_landed"
  comm -23 "$diagnostic_before" "$diagnostic_after" >"$diagnostic_removed"
  echo "::endgroup::"
  echo "::group::${STEP} — diagnostic cache after (${after} entries, sorted)"
  cat "$diagnostic_after"
  echo "::endgroup::"
  echo "::group::${STEP} — diagnostic cache entries that landed ($(wc -l <"$diagnostic_landed" | tr -d ' '))"
  cat "$diagnostic_landed"
  echo "::endgroup::"
  echo "::group::${STEP} — diagnostic cache entries that disappeared ($(wc -l <"$diagnostic_removed" | tr -d ' '))"
  cat "$diagnostic_removed"
  echo "::endgroup::"

  if [ "$rc" -eq 0 ]; then
    echo "${STEP}: diagnostic attempt installed the locked tree in ${elapsed}s from the same cache."
    annotate warning "${STEP} — passed only after ${#REPORTS[@]} failed attempt(s); the registry fetch is unreliable right now" \
      "$(join_reports). The single diagnostic attempt completed from the same cache and every package it downloaded was verified against the lockfile (--frozen-lockfile)."
    exit 0
  fi

  verdict="$(classify "$diagnostic_log" "$rc")"
  kind="${verdict%%:*}"
  detail="${verdict#*:}"
  landed=$(( after - before ))
  first_error="$(grep -m1 -E '^error' "$diagnostic_log" | cut -c1-200 || true)"
  case "$kind" in
    STALL)
      REPORTS+=("diagnostic attempt: STALLED — no completion within ${BUDGET}s; ${landed} package(s) landed in the same cache meanwhile") ;;
    NETWORK)
      REPORTS+=("diagnostic attempt: network error after ${elapsed}s (exit ${rc}): ${first_error}") ;;
    INTEGRITY)
      REPORTS+=("diagnostic attempt: INTEGRITY check failed for ${detail} after ${elapsed}s (exit ${rc}): ${first_error}") ;;
    LOCKFILE)
      REPORTS+=("diagnostic attempt: the lockfile and the tree disagree (exit ${rc}): ${first_error}") ;;
    *)
      REPORTS+=("diagnostic attempt: unrecognised failure (exit ${rc}) after ${elapsed}s: ${first_error:-$(tail -n 1 "$diagnostic_log" | cut -c1-200)}") ;;
  esac
  echo "${STEP}: ${REPORTS[$((${#REPORTS[@]} - 1))]}"
  fail_final "${STEP} — bun install did not complete after ${MAX_ATTEMPTS} normal attempts and 1 diagnostic attempt" \
    "$(join_reports). The diagnostic evidence above records cache progress and, on a timeout, the live install process tree; it does not assume Bun was downloading when the budget expired. Nothing in the tree was tested."
fi

has_integrity=""
case "$(join_reports)" in *INTEGRITY*) has_integrity=1 ;; esac
if [ -n "$has_integrity" ]; then
  fail_final "${STEP} — the registry fetch did not complete in ${MAX_ATTEMPTS} attempts, and at least one download failed its integrity check" \
    "$(join_reports). No attempt installed anything unverified. The integrity failures named different packages, so no single lockfile hash is implicated; the fetch itself is what failed."
fi
fail_final "${STEP} — the registry fetch did not complete in ${MAX_ATTEMPTS} attempts of ${BUDGET}s" \
  "$(join_reports). Observed only: bun could not finish downloading the locked tree. Nothing in the tree was tested."
