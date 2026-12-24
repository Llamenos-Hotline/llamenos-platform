#!/usr/bin/env bash
# The CI side of the iOS simulator runtime pin (scripts/ci/ios-runtime.pin).
#
#   ios-runtime.sh runtime-id           print the pinned runtime's identifier, or fail
#   ios-runtime.sh create NAME [TYPE]   create simulator NAME on the pinned runtime and
#                                       print its UDID (TYPE: a device type name or id;
#                                       omitted -> the newest iPhone type simctl accepts)
#   ios-runtime.sh assert-device UDID   print the runtime UDID runs on and fail unless
#                                       it is the pinned one
#
# WHY: the two Mac runners carried different iOS runtimes (26.5 and 27.3), and every
# job took "the newest available" one, so the shards of ONE gate silently tested
# different OS versions depending on where they landed. A job on a host without the
# pinned runtime fails here, naming the runner and the missing runtime. There is
# never a fallback to another runtime.
#
# stdout carries only the requested value; everything else goes to stderr.
# bash 3.2-safe: /bin/bash on macOS is 3.2.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ios-runtime.pin
. "$HERE/ios-runtime.pin"
: "${IOS_RUNTIME_VERSION:?ios-runtime.pin does not set IOS_RUNTIME_VERSION}"
: "${IOS_RUNTIME_BUILD:?ios-runtime.pin does not set IOS_RUNTIME_BUILD}"

WHERE="${RUNNER_NAME:-$(hostname)}"
PIN="iOS ${IOS_RUNTIME_VERSION} (build ${IOS_RUNTIME_BUILD})"

die() { echo "::error title=iOS runtime pin::$*" >&2; echo "ios-runtime: ERROR: $*" >&2; exit 1; }

# Runtimes simctl lists, as "identifier<TAB>version<TAB>build<TAB>available" for iOS only.
list_runtimes() {
  xcrun simctl list runtimes -j | python3 -c "
import json, sys
for r in json.load(sys.stdin)['runtimes']:
    if r.get('platform') == 'iOS':
        print('\t'.join([r['identifier'], r.get('version', ''), r.get('buildversion', ''), str(bool(r.get('isAvailable')))]))
"
}

runtime_id() {
  local rows id
  rows="$(list_runtimes)" || die "runner '$WHERE': could not list simulator runtimes (xcrun simctl list runtimes failed)"
  id="$(printf '%s\n' "$rows" | awk -F'\t' -v v="$IOS_RUNTIME_VERSION" -v b="$IOS_RUNTIME_BUILD" '$2==v && $3==b && $4=="True" {print $1; exit}')"
  if [ -z "$id" ]; then
    die "runner '$WHERE' does not have the pinned simulator runtime $PIN. Installed iOS runtimes: $(printf '%s\n' "$rows" | awk -F'\t' '{printf "%s (build %s, available=%s); ", $2, $3, $4}')none other accepted. CI never falls back to another runtime: install the pinned one on this host (scripts/ci/ios-runtime.pin)."
  fi
  echo "$id"
}

create() {
  local name="${1:?usage: ios-runtime.sh create NAME [TYPE]}" type="${2:-}" runtime types errfile udid reason=""
  runtime="$(runtime_id)"
  if [ -n "$type" ]; then
    xcrun simctl create "$name" "$type" "$runtime" || die "runner '$WHERE': simctl refused to create '$type' on $runtime"
    echo "ios-runtime: created $name ($type) on $runtime = $PIN" >&2
    return 0
  fi
  # Newest-first iPhone types until simctl accepts one: a type newer than the runtime is
  # listed but refused ("Incompatible device").
  types="$(xcrun simctl list devicetypes -j | python3 -c "
import json, sys
ts = [t['identifier'] for t in json.load(sys.stdin)['devicetypes'] if t.get('name', '').startswith('iPhone')]
if not ts: sys.exit('simctl lists no iPhone device types')
print('\n'.join(ts))
")" || die "runner '$WHERE': simctl lists no iPhone device types"
  errfile="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ios-runtime-create.$$.err"
  for type in $types; do
    if udid="$(xcrun simctl create "$name" "$type" "$runtime" 2>"$errfile")"; then
      rm -f "$errfile"
      echo "ios-runtime: created $name ($udid) from $type on $runtime = $PIN" >&2
      echo "$udid"
      return 0
    fi
    reason="$(tr '\n' ' ' <"$errfile")"
    echo "ios-runtime: simctl refused $type on $runtime: $reason" >&2
  done
  rm -f "$errfile"
  die "runner '$WHERE': could not create an iPhone simulator on $runtime; simctl refused every iPhone device type (last refusal: $reason)"
}

assert_device() {
  local udid="${1:?usage: ios-runtime.sh assert-device UDID}" devjson rtjson found
  devjson="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ios-runtime-dev.XXXXXX")"
  rtjson="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ios-runtime-rt.XXXXXX")"
  xcrun simctl list devices -j >"$devjson" || { rm -f "$devjson" "$rtjson"; die "runner '$WHERE': could not list simulator devices"; }
  xcrun simctl list runtimes -j >"$rtjson" || { rm -f "$devjson" "$rtjson"; die "runner '$WHERE': could not list simulator runtimes"; }
  found="$(python3 - "$udid" "$devjson" "$rtjson" <<'PY'
import json, sys
udid, devfile, rtfile = sys.argv[1:4]
runtimes = {r['identifier']: r for r in json.load(open(rtfile))['runtimes']}
for rid, devices in json.load(open(devfile))['devices'].items():
    if any(d.get('udid', '').lower() == udid.lower() for d in devices):
        r = runtimes.get(rid, {})
        print('\t'.join([rid, r.get('version', '?'), r.get('buildversion', '?')]))
        break
PY
)"
  rm -f "$devjson" "$rtjson"
  [ -n "$found" ] || die "runner '$WHERE': simulator $udid is not in any runtime's device set"
  local rid ver build line
  IFS=$'\t' read -r rid ver build <<<"$found"
  line="simulator $udid on runner '$WHERE' runs iOS $ver (build $build, $rid); pin is $PIN"
  echo "ios-runtime: $line"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "iOS runtime: $line" >>"$GITHUB_STEP_SUMMARY"
  if [ "$ver" != "$IOS_RUNTIME_VERSION" ] || [ "$build" != "$IOS_RUNTIME_BUILD" ]; then
    die "runner '$WHERE': $line. The shard is testing a different OS than the gate pins."
  fi
}

case "${1:-}" in
  runtime-id) runtime_id ;;
  create) shift; create "$@" ;;
  assert-device) shift; assert_device "$@" ;;
  *) echo "usage: ios-runtime.sh runtime-id | create NAME [TYPE] | assert-device UDID" >&2; exit 2 ;;
esac
