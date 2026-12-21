#!/usr/bin/env bash
# Bounds android-emulator-runner's teardown (#3875).
#
#     emulator-teardown.sh watch           start the detached watchdog (once per job)
#     emulator-teardown.sh deadline SECS   this job's emulator must be gone SECS from now
#     emulator-teardown.sh disarm          no deadline (tests are running)
#     emulator-teardown.sh invalidate-snapshot
#                                          discard quickboot snapshots a force-kill may
#                                          have corrupted (once, after the cache-warm steps)
#     emulator-teardown.sh report          surface what the watchdog did
#
# The action ends with `adb emu kill` and then waits, with no limit of its own, for every
# process holding the emulator's stdout: qemu, crashpad_handler and netsimd. A qemu that
# ignores the kill held a green shard until the job limit cancelled it. The action has no
# teardown hook and no later step can run while it waits, so the bound lives in a process
# started before it: the pre-launch script sets a deadline past the action's boot timeout,
# the step's own script replaces it with a short one as it ends.
#
# Only processes carrying this job's RUNNER_TRACKING_ID (the runner's own mark for a job's
# processes) are killed, one pid at a time, never a process group.
#
# The deadline file is shared between the watchdog and the steps that write it, so every
# read-and-delete and every write holds an exclusive flock on a lock inode beside it (#3910).
# Without it, the watchdog could read an expired deadline, the next step's pre-launch script
# could write a fresh one, and the watchdog's delete would remove the FRESH deadline, leaving
# the next boot unbounded. Under the lock a fresh deadline either lands before the watchdog
# reads (it is honoured) or after the delete (it survives); it can never be the one deleted.
#
# A correct invocation always exits 0: the tests alone decide the job's result.
set -u

dir="${EMULATOR_TEARDOWN_DIR:-${RUNNER_TEMP:-/tmp}/emulator-teardown}"
deadline="$dir/deadline"
lock="$dir/lock"
force_killed="$dir/force-killed"
pidfile="$dir/watchdog.pid"
log="$dir/watchdog.log"

# Print the pids of this job's emulator processes.
emulator_pids() {
  local proc argv0
  for proc in /proc/[0-9]*; do
    argv0=''
    IFS= read -r -d '' argv0 2>/dev/null <"$proc/cmdline" || continue
    case "${argv0##*/}" in
      qemu-system-* | crashpad_handler | netsimd) ;;
      *) continue ;;
    esac
    grep -qzxF -- "RUNNER_TRACKING_ID=$RUNNER_TRACKING_ID" "$proc/environ" 2>/dev/null && echo "${proc#/proc/}"
  done
}

watch_loop() {
  local at pid names expired
  exec 9>"$lock"
  while sleep 1; do
    expired=0
    flock 9
    at=''
    if read -r at 2>/dev/null <"$deadline" && [ "$(date +%s)" -ge "$at" ]; then
      rm -f "$deadline"
      # Record the force-kill for `invalidate-snapshot`: it can land in the middle of
      # the quickboot save `adb emu kill` starts, corrupting the cached snapshot (#3910).
      touch "$force_killed"
      expired=1
    fi
    flock -u 9
    [ "$expired" -eq 1 ] || continue
    local pids=()
    mapfile -t pids < <(emulator_pids)
    [ "${#pids[@]}" -gt 0 ] || continue
    names=''
    for pid in "${pids[@]}"; do
      names+=" $(tr '\0' '\n' 2>/dev/null <"/proc/$pid/cmdline" | head -n 1 | sed 's|.*/||')($pid)"
      kill -KILL "$pid" 2>/dev/null
    done
    echo "::warning title=INFRASTRUCTURE: emulator teardown hung::The emulator did not exit within its deadline; force-killed:$names. This is a runner fault, not a test result: the job's outcome is still the tests' (#3875)."
  done
}

case "${1:-}" in
  watch)
    if [ -z "${RUNNER_TRACKING_ID:-}" ]; then
      echo "::warning title=Emulator teardown unbounded::RUNNER_TRACKING_ID is not set, so this job's emulator cannot be told from any other process; no watchdog started."
      exit 0
    fi
    mkdir -p "$dir"
    (
      flock 9
      rm -f "$deadline" "$force_killed"
    ) 9>"$lock"
    # Detached from the step's pipes, or the step that starts it would never end.
    nohup bash "$0" loop >"$log" 2>&1 </dev/null &
    echo "$!" >"$pidfile"
    ;;
  loop) watch_loop ;;
  deadline)
    mkdir -p "$dir"
    (
      flock 9
      echo "$(($(date +%s) + ${2:?usage: emulator-teardown.sh deadline SECS}))" >"$deadline"
    ) 9>"$lock"
    ;;
  disarm)
    # No directory: `watch` never ran, so there is no deadline to disarm either.
    [ -d "$dir" ] || exit 0
    (
      flock 9
      rm -f "$deadline"
    ) 9>"$lock"
    ;;
  invalidate-snapshot)
    # The cache-warm steps exist to write a quickboot snapshot, and a force-kill past
    # the teardown deadline can interrupt that save mid-write. The test steps adopt the
    # existing AVD (`force-avd-creation: false`), so discard any snapshot a force-kill
    # may have corrupted: the next step cold-boots the same AVD instead of loading
    # wreckage. Only the boot changes; the suite and its results do not (#3910).
    [ -f "$force_killed" ] || exit 0
    (
      flock 9
      rm -f "$force_killed"
    ) 9>"$lock"
    avd_home="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
    for snapshots in "$avd_home"/*.avd/snapshots; do
      [ -d "$snapshots" ] || continue
      rm -rf "$snapshots"
      echo "::warning title=INFRASTRUCTURE: quickboot snapshot invalidated::The teardown watchdog force-killed an emulator, which can interrupt a quickboot save. Discarded $snapshots so the next step cold-boots the AVD instead of loading a half-written snapshot. This is a runner fault, not a test result (#3910)."
    done
    ;;
  report)
    # No pidfile: the job stopped before `watch`, so no emulator ran either.
    [ -f "$pidfile" ] || exit 0
    cat "$log"
    if ! kill -0 "$(cat "$pidfile")" 2>/dev/null; then
      echo "::warning title=Emulator teardown unbounded::The teardown watchdog was not running at the end of the job."
    fi
    ;;
  *)
    echo "usage: emulator-teardown.sh watch|deadline SECS|disarm|invalidate-snapshot|report" >&2
    exit 2
    ;;
esac
exit 0
