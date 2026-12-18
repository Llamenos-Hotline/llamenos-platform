#!/usr/bin/env bash
# Prove the per-volunteer SIP registrar against the real PBX, end to end.
#
# Boots the same stack as run-call-e2e.sh (app built from this tree, Postgres,
# RustFS, Asterisk, sip-bridge, simulated carrier) and runs two specs:
#
# kamailio-edge.e2e.ts (#1688) — the edge is actually UP, measured at the
#   socket, not in file text: container running with zero restarts and
#   answering kamcmd, SIP OPTIONS answered on UDP 5060 / TCP 5060 / TLS 5061,
#   and a REGISTER through the verified-TLS listener getting 200 with a real
#   credential and 401 with a wrong one.
#
# kamailio-logs.e2e.ts (#3147) — the edge's and coturn's logs, read after a run
#   that provoked refusals, malformed input, failed handshakes and registrations,
#   carry no client source address.
#
# kamailio-restart.e2e.ts (#3147) — a PBX restart blanks every contact
#   (they are memory-only), keeps every endpoint, and N clients are back; the
#   burst is measured (RESTART-BURST line). It restarts the PBX, so it runs last.
#
# asterisk-register.e2e.ts, which:
#   1. configures the Asterisk provider through the API,
#   2. fetches /api/telephony/sip-token as a volunteer and checks the issued
#      per-volunteer credential + time-limited TURN credentials,
#   3. REGISTERs over TCP against the live PBX with the issued credential
#      (200 OK), with a wrong password (401), and after account deletion (401),
#   4. checks the PJSIP objects exist in ARI before and are gone after.
#
# Usage: deploy/docker/tests/telephony/run-register-e2e.sh [--keep] [playwright args…]
#
# Needs: Docker. Nothing else.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

PORT="${E2E_WORKER_PORT:-3932}"
# E2E_PROJECT: as in run-call-e2e.sh — the runner tears down its own project first, so a second run needs its own name.
PROJECT="${E2E_PROJECT:-ll-telephony-register-e2e}"
KEEP=false
[[ "${1:-}" == "--keep" ]] && { KEEP=true; shift; }

export E2E_WORKER_PORT="$PORT"
export E2E_ASTERISK_CONTAINER="$PROJECT-asterisk-1"
export E2E_KAMAILIO_CONTAINER="$PROJECT-kamailio-1"
export E2E_APP_CONTAINER="$PROJECT-app-1"
export E2E_WORKER_BRIDGE_URL=http://sip-bridge:3000
export TEST_HUB_URL="http://127.0.0.1:$PORT"
# Publish ARI on an isolated host port, and make the test client use Kamailio's
# TLS listener instead of reaching Asterisk directly.
export E2E_SIP_EDGE_HOST="${E2E_SIP_EDGE_HOST:-127.0.0.1}"
export E2E_SIP_EDGE_PORT="${E2E_SIP_EDGE_PORT:-35060}"
export E2E_SIP_EDGE_TLS_PORT="${E2E_SIP_EDGE_TLS_PORT:-35061}"
export E2E_PBX_ARI_PORT="${E2E_PBX_ARI_PORT:-38088}"
export E2E_BRIDGE_PORT="${E2E_BRIDGE_PORT:-33200}"
export E2E_CARRIER_CONTAINER="$PROJECT-sip-carrier-1"
export E2E_COTURN_CONTAINER="$PROJECT-coturn-1"
# coturn runs on the HOST network, so give it ports of its own: it must not meet a
# dev stack's relay on 3478 or its relay range. Loopback only (the dev default).
export E2E_TURN_PORT="${E2E_TURN_PORT:-33478}"
export TURN_PORT="$E2E_TURN_PORT"
export TURN_RELAY_MIN_PORT="${TURN_RELAY_MIN_PORT:-49300}"
export TURN_RELAY_MAX_PORT="${TURN_RELAY_MAX_PORT:-49400}"
export SIP_UDP_PORT="$E2E_SIP_EDGE_PORT"
export SIP_TCP_PORT="$E2E_SIP_EDGE_PORT"
export SIPS_PORT="$E2E_SIP_EDGE_TLS_PORT"
# What the edge writes into Record-Route and Path: the address THIS harness'
# client dials (#3013). Left unset it falls back to the first SIP_TLS_SANS name,
# which is not where a client on the host reaches the published port.
export SIP_EDGE_ADVERTISE="${SIP_EDGE_ADVERTISE:-${E2E_SIP_EDGE_HOST:-127.0.0.1}:$E2E_SIP_EDGE_TLS_PORT}"
export E2E_ARI_REST_URL="http://127.0.0.1:$E2E_PBX_ARI_PORT/ari"
export E2E_BRIDGE_URL="http://127.0.0.1:$E2E_BRIDGE_PORT"
# The registrar machinery under test: an explicit master secret (there is no
# fallback to HMAC_SECRET: the unit suite pins its absence), and a TURN secret
# so the e2e can verify the minted RFC 8489 credentials against it.
export SIP_REGISTRAR_SECRET="${SIP_REGISTRAR_SECRET:-registrar-e2e-$(openssl rand -hex 16)}"
export E2E_TURN_HOST="${E2E_TURN_HOST:-turn.example.org}"
export TURN_HOST="$E2E_TURN_HOST"
export E2E_TURN_SECRET="${E2E_TURN_SECRET:-$(openssl rand -hex 32)}"
export TURN_SECRET="$E2E_TURN_SECRET"
export ARI_PASSWORD="${ARI_PASSWORD:-e2e+ari/pass=$(openssl rand -hex 4)}"
export BRIDGE_SECRET="${BRIDGE_SECRET:-$(openssl rand -hex 32)}"
export HMAC_SECRET="$(openssl rand -hex 32)"
export SERVER_SECRET="$(openssl rand -hex 32)"
export SERVER_KEK="$(openssl rand -hex 32)"
# BAN_HASH_KEY and MESSAGING_HASH_KEY are secret files the app mounts, never env vars.
source "$ROOT/scripts/lib/server-hash-keys.sh"
ensure_hash_key_files "$ROOT/deploy/docker/secrets" 0444
export STORAGE_ACCESS_KEY="${STORAGE_ACCESS_KEY:-rustfsadmin}"
export STORAGE_SECRET_KEY="${STORAGE_SECRET_KEY:-rustfsadmin}"
export ADMIN_PUBKEY="$(bun -e "import { seedHexToPubkey, ADMIN_SEED } from './tests/api-helpers'; console.log(seedHexToPubkey(ADMIN_SEED))")"
export ADMIN_DECRYPTION_PUBKEY="$(bun -e "import { deriveAdminKeys } from './scripts/bootstrap-admin'; import { ADMIN_SEED } from './tests/api-helpers'; import { hexToBytes } from '@noble/hashes/utils.js'; console.log(deriveAdminKeys(hexToBytes(ADMIN_SEED)).decryptionPubkey)")"

source "$ROOT/deploy/docker/tests/telephony/sip-edge-env.sh"

COMPOSE=(docker compose -p "$PROJECT"
  -f deploy/docker/docker-compose.dev.yml
  -f deploy/docker/tests/telephony/docker-compose.carrier.yml
  -f deploy/docker/tests/telephony/docker-compose.ports.yml
  -f deploy/docker/tests/telephony/docker-compose.edge-e2e.yml
  --profile telephony)

cleanup() {
  if [[ "$KEEP" == false ]]; then
    "${COMPOSE[@]}" down --remove-orphans >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

"${COMPOSE[@]}" down --remove-orphans >/dev/null 2>&1 || true
if ss -ltnH "( sport = :$PORT )" | grep -q .; then
  echo "port $PORT is already in use — set E2E_WORKER_PORT or stop whatever holds it" >&2
  exit 1
fi
docker volume rm -f "${PROJECT}_asterisk-db" "${PROJECT}_asterisk-keys" "${PROJECT}_kamailio-keys" "${PROJECT}_sip-tls-anchor" "${PROJECT}_pgdata" "${PROJECT}_rustfsdata" >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --build --wait app asterisk kamailio sip-carrier sip-bridge coturn

status=0
bunx playwright test --config deploy/docker/tests/telephony/playwright.config.ts kamailio-edge.e2e.ts asterisk-register.e2e.ts kamailio-logs.e2e.ts kamailio-restart.e2e.ts "$@" || status=$?

# The same edge-log guarantee for a client that connects over IPv6, which a published port
# never presents to the container (self-contained: its own network and a throwaway Kamailio).
bash "$ROOT/deploy/docker/tests/telephony/run-kamailio-log-ipv6.sh" || status=$?

if [[ $status -ne 0 ]]; then
  for service in app asterisk kamailio coturn; do
    echo "── $service ──" >&2; "${COMPOSE[@]}" logs --no-color --tail 80 "$service" >&2 || true
  done
fi
exit $status
