#!/usr/bin/env bash
# Starts the real signal-bridge-filter on the real docker-compose.yml networks, with
# stubs in place of the bridge, the notifier and the app, and proves (#4281):
#
#   - the app cannot reach the bridge, nor the bridge the app: not by name, and not by any
#     of the other's addresses;
#   - through the filter the app gets each call it makes, and is refused every other route
#     of the pinned bridge, and encoded or decorated variants of the allowed ones;
#   - a failed send keeps its status and loses its text, which names the recipient;
#   - the bridge can deliver to the app's Signal webhook, and to nothing else.
#
# The notifier, which IS allowed to reach the bridge, runs the same probe as the app: if
# the probe itself were broken, that check would fail too, rather than all of them pass.
#
# Usage: deploy/docker/tests/signal-bridge/run.sh      Needs: Docker with Compose v2.
set -euo pipefail

DOCKER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROJECT="signal-bridge-test-$$"
WORK="$(mktemp -d)"
CADDY="$(sed -n 's/^    image: \(caddy:[^ ]*@sha256:[0-9a-f]\{64\}\)$/\1/p' "$DOCKER_DIR/docker-compose.yml" | sort -u)"
[[ "$(wc -l <<<"$CADDY")" == 1 && -n "$CADDY" ]] || { echo "FAIL: expected one pinned Caddy image in docker-compose.yml" >&2; exit 2; }

# The stub: says what reached it. As the bridge it fails a send to "fail" the way
# signal-cli-rest-api does, naming the recipient.
cat >"$WORK/stub" <<'STUB'
{
	admin off
	auto_https off
}
:8080, :3000 {
	@fail {
		path /v2/send
		header X-Stub-Fail 1
	}
	respond @fail `{"error":"Failed to send to +15550001111"}` 400
	respond "REACHED {method} {uri}" 200
}
STUB
# mktemp's directory is 0700 and the stubs run as nobody.
chmod 755 "$WORK"; chmod 644 "$WORK/stub"

cat >"$WORK/stubs.yml" <<YAML
x-stub: &stub
  image: $CADDY
  user: "65534:65534"
  cap_add: !override [NET_BIND_SERVICE]
  volumes: !override ["$WORK/stub:/etc/caddy/Caddyfile:ro"]
  environment: !reset {}
  tmpfs: !reset []
  healthcheck: !reset {}
  depends_on: !reset {}
  restart: "no"
services:
  signal-cli:
    <<: *stub
  signal-notifier:
    <<: *stub
    build: !reset null
  app:
    <<: *stub
    build: !reset null
    secrets: !reset []
YAML

# Compose interpolates the whole file, so the variables it insists on need some value.
grep -oE '\$\{[A-Z_0-9]+:\?' "$DOCKER_DIR/docker-compose.yml" | sort -u | sed -E 's/^\$\{(.*):\?$/\1=unused/' >"$WORK/env"
# Its own subnet: two Compose projects on one host cannot share the default one.
octets="10.$((RANDOM % 200 + 20)).$((RANDOM % 256))"
echo "WEB_NETWORK_SUBNET=$octets.0/24" >>"$WORK/env"
echo "WEB_NETWORK_IP_RANGE=$octets.128/25" >>"$WORK/env"

compose() {
  docker compose -p "$PROJECT" --env-file "$WORK/env" --profile signal \
    -f "$DOCKER_DIR/docker-compose.yml" -f "$WORK/stubs.yml" "$@"
}
cleanup() {
  compose down -v --timeout 1 >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

compose up -d --no-build --no-deps --quiet-pull signal-cli signal-notifier app signal-bridge-filter
declare -A cid
for service in app signal-cli signal-notifier signal-bridge-filter; do cid[$service]="$(compose ps -q "$service")"; done

failures=0
checks=0
verdict() { # verdict <ok?> <what>
  checks=$((checks + 1))
  if [[ "$1" == yes ]]; then echo "  ok    $2"; else echo "::error::$2"; failures=$((failures + 1)); fi
}

# One raw request from inside a container; prints the whole response, or nothing. Raw,
# because a client library would tidy the path before sending it. The sleep keeps the
# sending side open: Caddy takes a half-closed connection for a client that left.
raw() { # raw <service> <host> <port> <method> <uri> [body] [extra header]
  local body="${6:-}" extra="${7:-}"
  # shellcheck disable=SC2016 # expanded by the container's shell
  docker exec -e H="$2" -e P="$3" -e M="$4" -e U="$5" -e B="$body" -e X="$extra" "${cid[$1]}" sh -c '
    { printf "%s %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n" "$M" "$U" "$H"
      [ -z "$X" ] || printf "%s\r\n" "$X"
      printf "Content-Length: %s\r\n\r\n%s" "${#B}" "$B"
      sleep 1; } | nc -w 2 "$H" "$P" 2>/dev/null' </dev/null || true
}
# The same, in the background, into $WORK/<id>; `answer <id>` reads it after `settle`.
probes=0
probe() { # probe <id> <raw's arguments...>
  local id="$1"; shift
  raw "$@" >"$WORK/$id" &
  probes=$((probes + 1))
  ((probes % 16)) || wait
}
settle() { wait; }
answer() { cat "$WORK/$1"; }
status() { sed -n '1s/^HTTP\/1\.1 \([0-9]*\).*/\1/p'; }

for _ in $(seq 1 40); do
  [[ "$(raw app signal-bridge-filter 8080 GET /v1/about | status)" == 200 ]] && break
  sleep 0.25
done

addresses() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "${cid[$1]}"; }
read -ra bridge_ips <<<"$(addresses signal-cli)"
read -ra app_ips <<<"$(addresses app)"
[[ ${#bridge_ips[@]} -ge 2 && ${#app_ips[@]} -ge 2 ]] || { echo "::error::could not read the containers' addresses"; exit 2; }

N=%2B15551234567
HOOK=/api/messaging/signal/webhook
mapfile -t allowed <<EOF_ALLOWED
GET /v1/about
POST /v2/send {"number":"+15551234567","recipients":["x"],"message":"m"}
POST /v1/register/$N {"use_voice":true}
POST /v1/register/$N/verify/123456
POST /v1/register/$N/verify/123-456
POST /v1/unregister/$N
EOF_ALLOWED
mapfile -t refused <<EOF_REFUSED
GET /v1/search?numbers=$N
GET /v1/search/$N?numbers=$N
GET /v1/contacts/$N
GET /v1/contacts/$N/some-uuid
GET /v1/contacts/$N/some-uuid/avatar
PUT /v1/contacts/$N
POST /v1/contacts/$N/sync
GET /v1/identities/$N
PUT /v1/identities/$N/trust/$N
GET /v1/qrcodelink?device_name=x
GET /v1/qrcodelink/raw?device_name=x
POST /v1/devices/$N
GET /v1/devices/$N
DELETE /v1/devices/$N/2
DELETE /v1/devices/$N/local-data
GET /v1/accounts
GET /v1/accounts/$N
PUT /v1/accounts/$N/settings
POST /v1/accounts/$N/username
DELETE /v1/accounts/$N/username
POST /v1/accounts/$N/pin
DELETE /v1/accounts/$N/pin
POST /v1/accounts/$N/rate-limit-challenge
GET /v1/receive/$N
GET /v1/groups/$N
GET /v1/groups/$N/some-group
POST /v1/groups/$N
GET /v1/attachments
GET /v1/attachments/some-id
DELETE /v1/attachments/some-id
PUT /v1/profiles/$N
GET /v1/configuration
POST /v1/configuration
GET /v1/configuration/$N/settings
POST /v1/configuration/$N/settings
GET /v1/health
POST /v1/send
POST /v1/reactions/$N
DELETE /v1/reactions/$N
POST /v1/receipts/$N
PUT /v1/typing-indicator/$N
DELETE /v1/remote-delete/$N
POST /v1/polls/$N
GET /v1/sticker-packs/$N
GET /v1/plugins/x
GET /swagger/index.html
GET /
GET /v2/send
POST /v1/about
PUT /v2/send
GET /v1/about/
GET /v1/about?x=1
GET //v1/about
GET /V1/about
GET /v1/about/../contacts/$N
GET /v1/about/..%2fcontacts%2f$N
GET /v1/about%2f..%2fcontacts%2f$N
GET /v1/%61bout
GET /v1/about%0a
POST /v2/send/../../v1/devices/$N
POST /v1/register/$N/../../devices/$N
POST /v1/register/$N%2f..%2f..%2fdevices%2f$N
POST /v1/register/$N/verify/123456/x
POST /v1/register/uuid-or-name
EOF_REFUSED
mapfile -t hook_refused <<EOF_HOOK
GET $HOOK
POST $HOOK/../../../hubs
POST $HOOK?hub=a&x=1
POST /api/messaging/sms/webhook
POST /api/auth/login
GET /api/config
EOF_HOOK
hook_allowed=("$HOOK?hub=hub-1" "$HOOK")
no_body=("/v1/unregister/$N" "/v1/register/$N/verify/123456")

probe control signal-notifier signal-cli 8080 GET /v1/contacts/x
for t in signal-cli "${bridge_ips[@]}"; do probe "to-bridge-$t" app "$t" 8080 GET /v1/about; done
for t in app "${app_ips[@]}"; do probe "to-app-$t" signal-cli "$t" 3000 GET /api/health/live; done
for i in "${!allowed[@]}"; do
  read -r method uri body <<<"${allowed[$i]}"
  probe "allowed-$i" app signal-bridge-filter 8080 "$method" "$uri" "$body"
done
for i in "${!refused[@]}"; do
  read -r method uri <<<"${refused[$i]}"
  probe "refused-$i" app signal-bridge-filter 8080 "$method" "$uri"
done
for i in "${!no_body[@]}"; do
  probe "body-$i" app signal-bridge-filter 8080 POST "${no_body[$i]}" '{"delete_account":true,"pin":"1"}'
done
probe failed-send app signal-bridge-filter 8080 POST /v2/send '{}' 'X-Stub-Fail: 1'
for i in "${!hook_allowed[@]}"; do probe "hook-$i" signal-cli signal-bridge-filter 8081 POST "${hook_allowed[$i]}" '{}'; done
for i in "${!hook_refused[@]}"; do
  read -r method uri <<<"${hook_refused[$i]}"
  probe "hook-refused-$i" signal-cli signal-bridge-filter 8081 "$method" "$uri"
done
settle

is_refused() { [[ "$(answer "$1" | status)" == "$2" && "$(answer "$1")" != *REACHED* ]] && echo yes; }
reached() { [[ "$(answer "$1")" == *"REACHED $2" ]] && echo yes; }

echo "== who can reach whom"
verdict "$(reached control "GET /v1/contacts/x")" "the notifier reaches the bridge directly (the probe works)"
for t in signal-cli "${bridge_ips[@]}"; do verdict "$([[ -s "$WORK/to-bridge-$t" ]] || echo yes)" "the app cannot reach the bridge at $t"; done
for t in app "${app_ips[@]}"; do verdict "$([[ -s "$WORK/to-app-$t" ]] || echo yes)" "the bridge cannot reach the app at $t"; done

echo "== app -> bridge: allowed"
for i in "${!allowed[@]}"; do
  read -r method uri _ <<<"${allowed[$i]}"
  verdict "$(reached "allowed-$i" "$method $uri")" "$method $uri reaches the bridge unchanged"
done

echo "== app -> bridge: refused"
for i in "${!refused[@]}"; do verdict "$(is_refused "refused-$i" 404)" "${refused[$i]} is refused"; done
for i in "${!no_body[@]}"; do verdict "$(is_refused "body-$i" 413)" "POST ${no_body[$i]} with a body is refused"; done
verdict "$([[ "$(answer failed-send | status)" == 400 && "$(answer failed-send)" != *1555* ]] && echo yes)" "a failed send answers 400 without the bridge's text"

echo "== bridge -> app"
for i in "${!hook_allowed[@]}"; do verdict "$(reached "hook-$i" "POST ${hook_allowed[$i]}")" "POST ${hook_allowed[$i]} reaches the app"; done
for i in "${!hook_refused[@]}"; do verdict "$(is_refused "hook-refused-$i" 404)" "${hook_refused[$i]} is refused"; done

echo "$checks checks, $failures failed"
[[ "$checks" -ge 80 ]] || { echo "::error::only $checks checks ran"; exit 2; }
[[ "$failures" == 0 ]]
