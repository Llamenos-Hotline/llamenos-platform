#!/usr/bin/env bash
#
# Runs the crate instruction-count gate (packages/crypto/scripts/bench-gate.ts)
# for CI and says WHICH of three different things happened, because they mean
# different things to the person reading the check (#3286):
#
#   exit 0 from the gate  PASS            every operation within tolerance
#   exit 1 from the gate  REGRESSION      a performance change the PR did not record
#   exit 2 from the gate  COULD NOT RUN   valgrind, the runner, gungraun or the
#                                         build is missing/broken: it measured
#                                         NOTHING, so it says nothing about the PR
#
# "Could not run" is never reported as a pass and never reported as a regression:
# a gate that reports it as a failure teaches people to ignore it, and one that
# reports it as a pass is worse. Anything other than 0/1/2 is treated as COULD
# NOT RUN (the gate itself crashed).
#
# Environment:
#   BENCH_GATE_MODE    `report` (default): a REGRESSION is an annotation and a
#                      summary, the job stays green. `enforce`: a REGRESSION
#                      fails the job. COULD NOT RUN fails the job in BOTH modes.
#   BENCH_GATE_REPEAT  how many times to run the gate back to back (default 1).
#                      Used to show the verdict is stable: every run must agree,
#                      and a disagreement is reported as UNSTABLE and fails the job.
#   BENCH_GATE_MEASURED_DIR  when set, run N also writes what it measured to
#                      $BENCH_GATE_MEASURED_DIR/run-N.snapshot (the gate's
#                      `--measured=`, the same bytes `update` would write), so a
#                      later step can report the counts without measuring again
#                      (#4104). The directory is created if missing.
#   BENCH_GATE_CMD     the command to run (default: the real gate). Tests only.
#
# Exit codes of THIS script: 0 ok (or REGRESSION in report mode) · 1 REGRESSION in
# enforce mode, or UNSTABLE · 2 COULD NOT RUN.
set -uo pipefail

mode="${BENCH_GATE_MODE:-report}"
repeat="${BENCH_GATE_REPEAT:-1}"
cmd="${BENCH_GATE_CMD:-bun packages/crypto/scripts/bench-gate.ts}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
measured_dir="${BENCH_GATE_MEASURED_DIR:-}"

case "$mode" in report | enforce) ;; *)
  echo "::error title=bench gate COULD NOT RUN (not a regression)::BENCH_GATE_MODE must be report or enforce, got '$mode'"
  exit 2
  ;;
esac
if ! [[ "$repeat" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error title=bench gate COULD NOT RUN (not a regression)::BENCH_GATE_REPEAT must be a positive integer, got '$repeat'"
  exit 2
fi
if [ -n "$measured_dir" ] && ! mkdir -p "$measured_dir"; then
  echo "::error title=bench gate COULD NOT RUN (not a regression)::cannot create BENCH_GATE_MEASURED_DIR '$measured_dir'"
  exit 2
fi

codes=()
for ((i = 1; i <= repeat; i++)); do
  echo "::group::instruction gate, run $i of $repeat"
  out="$(mktemp)"
  run_cmd="$cmd"
  if [ -n "$measured_dir" ]; then
    # A file left by an earlier invocation must never stand in for this run.
    rm -f "$measured_dir/run-$i.snapshot"
    run_cmd="$cmd --measured=$(printf '%q' "$measured_dir/run-$i.snapshot")"
  fi
  bash -c "$run_cmd" 2>&1 | tee "$out"
  rc="${PIPESTATUS[0]}"
  echo "::endgroup::"
  case "$rc" in 0 | 1 | 2) ;; *) rc=2 ;; esac
  codes+=("$rc")
  {
    echo "#### Run $i of $repeat: exit $rc"
    echo '```'
    tail -n 40 "$out"
    echo '```'
  } >>"$summary"
  rm -f "$out"
done

distinct="$(printf '%s\n' "${codes[@]}" | sort -u | wc -l | tr -d ' ')"
verdict="${codes[0]}"
if [ "$distinct" -ne 1 ]; then
  echo "::error title=bench gate UNSTABLE::the same commit on the same runner gave different verdicts across $repeat runs (exit codes: ${codes[*]}). Instruction counts are supposed to be deterministic; this gate must not be enforced until that is explained."
  echo "### Verdict: UNSTABLE (exit codes ${codes[*]})" >>"$summary"
  # Could-not-run in any run dominates what the job reports, but it is still not a pass.
  exit 1
fi

case "$verdict" in
  0)
    echo "instruction gate: PASS on $repeat run(s)"
    echo "### Verdict: PASS ($repeat run(s), all agree)" >>"$summary"
    exit 0
    ;;
  1)
    echo "### Verdict: REGRESSION ($repeat run(s), all agree; mode: $mode)" >>"$summary"
    if [ "$mode" = enforce ]; then
      echo "::error title=bench gate REGRESSION::an operation moved more than the tolerance from packages/crypto/benches/instructions.snapshot. If intended, run \`bun packages/crypto/scripts/bench-gate.ts update\` and say why in the PR."
      exit 1
    fi
    echo "::warning title=bench gate REGRESSION (report-only, not blocking)::an operation moved more than the tolerance from packages/crypto/benches/instructions.snapshot. The gate is in report mode until it has been shown stable on this runner."
    exit 0
    ;;
  *)
    echo "### Verdict: COULD NOT RUN — this measured nothing and says nothing about the change" >>"$summary"
    echo "::error title=bench gate COULD NOT RUN (not a regression)::the gate measured nothing (valgrind, gungraun-runner or the bench build is missing or broken on this runner). This is a runner/toolchain problem, not a finding about the PR."
    exit 2
    ;;
esac
