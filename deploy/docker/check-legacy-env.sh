#!/usr/bin/env bash
# Names every retired setting still present in the Compose .env (#3559).
#
# Compose hands each container an explicit `environment:` list that names only the
# CURRENT variables, and a test keeps the retired names out of it on purpose. So a
# retired name in .env never reaches the app, the Signal notifier or Watchtower, and
# none of them can warn about it: the boot warnings in the first two can only fire for a
# process started with the old name in its own environment. The .env on the host is the
# one place the old name is visible, so it is checked here, before the stack starts.
#
# An operator mid-rotation who upgraded with NOTIFIER_API_KEY_PREVIOUS still set lost
# the previous token with no message at all (it fails closed: the sidecar starts and
# rejects whoever still presents the old token).
#
# Usage:
#   bash check-legacy-env.sh [ENV_FILE]     # default: .env next to this script
#
# Exit 0: no retired name or address is set. Exit 1: at least one is, each named on stderr
# with what to change it to and what does not work until then. Exit 2: the file cannot be read.
#
# A name counts only when it has a value: `NAME=` is nothing lost. The value is never
# printed, never sourced, and never passed on a command line; the file is read as text.
#
# KEEP IN STEP with LEGACY_ENV_RENAMES in signal-notifier/src/config.ts and the
# NOTIFIER_URL warning in src/server/index.ts (deploy/docker/tests/legacy-env-check.test.ts
# fails when this table and either of them disagree), and with the rename tables in
# docs/OPERATOR_HANDBOOK.md and site/src/content/docs/en/deploy/self-hosting.md
# (tests/orchestrator/legacy-env-docs.test.ts fails when this table and either disagree).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${1:-$SCRIPT_DIR/.env}"

# old name, new name, then what does not work until it is renamed; one per line.
RENAMES='NOTIFIER_API_KEY SIGNAL_NOTIFIER_BEARER_TOKEN Signal notifications stop
NOTIFIER_URL SIGNAL_NOTIFIER_URL Signal notifications stop
NOTIFIER_API_KEY_PREVIOUS SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS the Signal notifier rejects the previous token
GHCR_USERNAME REGISTRY_USERNAME Watchtower cannot log in to a private image registry, so it stops updating from it
GHCR_TOKEN REGISTRY_TOKEN Watchtower cannot log in to a private image registry, so it stops updating from it'

if [ ! -r "$ENV_FILE" ]; then
  echo "check-legacy-env: cannot read $ENV_FILE" >&2
  exit 2
fi

found=0
while read -r old new effect; do
  # `NAME=value`, optionally `export NAME=value`, with the value non-blank once any
  # quotes and whitespace are removed. grep -E on the file as text: nothing is evaluated.
  if grep -Eq "^[[:space:]]*(export[[:space:]]+)?${old}[[:space:]]*=[[:space:]]*(\"[^\"]+\"|'[^']+'|[^\"'#[:space:]]+)" "$ENV_FILE"; then
    echo "ERROR: ${old} is set in ${ENV_FILE} but is no longer read: rename it to ${new}" >&2
    echo "  Until it is renamed: ${effect}." >&2
    found=1
  fi
done <<<"$RENAMES"

if [ "$found" -ne 0 ]; then
  echo "Nothing forwards a retired name into a container, so its value has no effect." >&2
fi

# The bridge can no longer reach the app itself (#4281), so a webhook URL naming it
# loses every inbound Signal message, with only a connection error in the bridge's log.
if grep -Eq "^[[:space:]]*(export[[:space:]]+)?SIGNAL_RECEIVE_WEBHOOK_URL[[:space:]]*=.*(@|//)app:3000/" "$ENV_FILE"; then
  echo "ERROR: SIGNAL_RECEIVE_WEBHOOK_URL in ${ENV_FILE} points at app:3000, which the Signal bridge cannot reach: change app:3000 to signal-bridge-filter:8081" >&2
  echo "  Until it is changed: no Signal message is received." >&2
  found=1
fi

exit "$found"
