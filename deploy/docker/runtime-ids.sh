#!/usr/bin/env bash
# Print the numeric uid and gid the app image runs as, "<uid> <gid>", read from
# the Dockerfile that creates them (#3637). The Helm chart's security context
# (deploy/helm/llamenos/values.yaml) must name the same numbers, and the image
# smoke asserts the running process has them; both read them HERE so no check
# restates the number and re-creates the drift it exists to stop.
#
#   deploy/docker/runtime-ids.sh [path/to/Dockerfile]
#
# Exits 1 if the Dockerfile does not pin both ids, or pins them to different
# groups/users than the one it switches to with USER.
set -euo pipefail

dockerfile="${1:-$(dirname "$0")/Dockerfile}"
[ -r "$dockerfile" ] || { echo "runtime-ids: cannot read $dockerfile" >&2; exit 1; }

# The app stage's `RUN groupadd -r -g <gid> <name> && useradd -r -u <uid> -g <name> ... <name>`.
line="$(grep -E '^RUN groupadd .*-g [0-9]+ .*useradd .*-u [0-9]+' "$dockerfile" || true)"
[ "$(printf '%s\n' "$line" | grep -c .)" = 1 ] \
  || { echo "runtime-ids: expected exactly one 'groupadd -g <gid> … useradd -u <uid>' line in $dockerfile" >&2; exit 1; }

gid="$(printf '%s' "$line" | sed -nE 's/.*groupadd [^&]*-g ([0-9]+).*/\1/p')"
uid="$(printf '%s' "$line" | sed -nE 's/.*useradd [^&]*-u ([0-9]+).*/\1/p')"
name="$(printf '%s' "$line" | sed -nE 's/.*useradd .* ([A-Za-z_][A-Za-z0-9_-]*)$/\1/p')"
[ -n "$gid" ] && [ -n "$uid" ] && [ -n "$name" ] \
  || { echo "runtime-ids: could not read the uid/gid/name from: $line" >&2; exit 1; }

# The account the image drops to must be the one those ids belong to.
grep -qE "^USER ${name}\$" "$dockerfile" \
  || { echo "runtime-ids: $dockerfile creates '$name' with uid $uid but never runs 'USER $name'" >&2; exit 1; }

echo "$uid $gid"
