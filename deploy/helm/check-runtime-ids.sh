#!/usr/bin/env bash
# Assert the chart's security-context IDs are the IDs the app image runs as
# (#3637). The image's numbers are READ from deploy/docker/Dockerfile through
# deploy/docker/runtime-ids.sh, never restated here, so changing either side
# without the other fails this check.
#
#   deploy/helm/check-runtime-ids.sh [chart-dir] [-- extra `helm template` args]
#
# Renders the chart with the CI values, then requires runAsUser, runAsGroup and
# fsGroup to each appear and every occurrence to equal the image's uid/gid.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
chart="${1:-$here/llamenos}"
[ $# -eq 0 ] || shift
[ "${1:-}" != "--" ] || shift

read -r uid gid < <("$here/../docker/runtime-ids.sh")
rendered="$(helm template llamenos-ci "$chart" -f "$chart/ci-values.yaml" "$@")"

status=0
check() { # <key> <expected>
  local key="$1" want="$2" values v
  values="$(printf '%s\n' "$rendered" | sed -nE "s/^[[:space:]]*${key}:[[:space:]]*([0-9]+)[[:space:]]*\$/\1/p")"
  if [ -z "$values" ]; then
    echo "::error::the chart renders no $key — the pod would not run as the image's user (#3637)"
    status=1
    return
  fi
  for v in $values; do
    if [ "$v" != "$want" ]; then
      echo "::error::the chart renders $key: $v but the image (deploy/docker/Dockerfile) runs as $want (#3637)"
      status=1
    fi
  done
}
check runAsUser "$uid"
check runAsGroup "$gid"
check fsGroup "$gid"
[ "$status" = 0 ] && echo "chart security context matches the image: uid=$uid gid=$gid"
exit "$status"
