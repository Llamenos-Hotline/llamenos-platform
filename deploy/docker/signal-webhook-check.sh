#!/bin/sh
# Refuses a SIGNAL_RECEIVE_WEBHOOK_URL that does not go through signal-bridge-filter (#4281).
#
# The Signal bridge cannot reach the app itself, so the address documented before the
# filter (app:3000) loses every received message, with only a connection error in the
# bridge's log. The app's public address would work, and would hand the app what the filter
# removes: the number and account ID on every delivery receipt.
#
# Run by the `signal-webhook-preflight` one-shot in docker-compose.yml, which the bridge
# waits for, and by check-legacy-env.sh. The Ansible role and playbooks/preflight.yml
# assert the same rule. Empty is accepted: nothing is received. Never prints the value,
# which holds the webhook secret. POSIX sh: it runs in postgres:alpine (busybox).
set -eu

url="${SIGNAL_RECEIVE_WEBHOOK_URL:-}"
rest="${url#http://}"
authority="${rest%%/*}"
if [ -z "$url" ] || { [ "$rest" != "$url" ] && [ "${authority##*@}" = "signal-bridge-filter:8081" ]; }; then
  exit 0
fi
echo "ERROR: SIGNAL_RECEIVE_WEBHOOK_URL does not go through the Signal bridge filter: change its host and port (app:3000 before the filter) to signal-bridge-filter:8081" >&2
echo "  Until it is changed: the Signal bridge does not start, and no Signal message is sent or received." >&2
exit 1
