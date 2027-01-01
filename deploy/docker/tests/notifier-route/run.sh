#!/usr/bin/env bash
# Registers a Signal contact against a running Docker Compose deployment the way a packaged
# desktop build does: through the ingress, on its published port, verifying the certificate
# against Caddy's own local CA (#4282). What it checks is in route.e2e.ts.
#
# The stack must be up with `--profile signal`, DOMAIN=localhost, and the test admin's public
# keys (ADMIN_PUBKEY and ADMIN_DECRYPTION_PUBKEY as TEST_ADMIN_* in .github/workflows/ci.yml).
# It registers a contact for that admin and restarts the notifier: use a throwaway stack.
#
# Usage: deploy/docker/tests/notifier-route/run.sh <compose project>
# Needs: Docker, and `bun install` + `bun run codegen` in the checkout.
set -euo pipefail

PROJECT="${1:?usage: run.sh <compose project>}"
cd "$(dirname "${BASH_SOURCE[0]}")/../../../.."

container() {
  local id
  id="$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1")"
  [[ -n "$id" ]] || { echo "::error::no running '$1' container in project '$PROJECT'" >&2; exit 2; }
  echo "$id"
}
caddy="$(container caddy)"
app="$(container app)"
notifier="$(container signal-notifier)"
port="$(docker port "$caddy" 443/tcp | sed -n '1s/.*://p')"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# Caddy issues its certificate after it starts.
for _ in $(seq 1 60); do
  docker cp "$caddy:/data/caddy/pki/authorities/local/root.crt" "$work/ca.crt" >/dev/null 2>&1 &&
    curl -sf --cacert "$work/ca.crt" -o /dev/null "https://localhost:$port/api/health/ready" && break
  sleep 1
done

NOTIFIER_ROUTE_ORIGIN="https://localhost:$port" NOTIFIER_ROUTE_CA="$work/ca.crt" \
  NOTIFIER_ROUTE_APP_CONTAINER="$app" NOTIFIER_ROUTE_NOTIFIER_CONTAINER="$notifier" \
  bunx vitest run --config deploy/docker/tests/notifier-route/vitest.config.ts
