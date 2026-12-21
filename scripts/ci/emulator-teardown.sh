#!/usr/bin/env bash
# Bounds android-emulator-runner's teardown (#3875).
#
#     emulator-teardown.sh watch           start the detached watchdog (once per job)
#     emulator-teardown.sh deadline SECS   this job's emulator must be gone SECS from now
#     emulator-teardown.sh disarm          no deadline (tests are running)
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
# A correct invocation always exits 0: the tests alone decide the job's result.
set -u

dir="${EMULATOR_TEARDOWN_DIR:-${RUNNER_TEMP:-/tmp}/emulator-teardown}"
deadline="$dir/deadline"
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
  local at pid names
  while sleep 1; do
    at=''
    read -r at 2>/dev/null <"$deadline" || continue
    [ "$(date +%s)" -ge "$at" ] || continue
    rm -f "$deadline"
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
    rm -f "$deadline"
    # Detached from the step's pipes, or the step that starts it would never end.
    nohup bash "$0" loop >"$log" 2>&1 </dev/null &
    echo "$!" >"$pidfile"
    ;;
  loop) watch_loop ;;
  deadline)
    mkdir -p "$dir"
    echo "$(($(date +%s) + ${2:?usage: emulator-teardown.sh deadline SECS}))" >"$deadline"
    ;;
  disarm) rm -f "$deadline" ;;
  report)
    # No pidfile: the job stopped before `watch`, so no emulator ran either.
    [ -f "$pidfile" ] || exit 0
    cat "$log"
    if ! kill -0 "$(cat "$pidfile")" 2>/dev/null; then
      echo "::warning title=Emulator teardown unbounded::The teardown watchdog was not running at the end of the job."
    fi
    ;;
  *)
    echo "usage: emulator-teardown.sh watch|deadline SECS|disarm|report" >&2
    exit 2
    ;;
esac
exit 0
