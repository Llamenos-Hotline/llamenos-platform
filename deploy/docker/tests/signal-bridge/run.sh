#!/usr/bin/env bash
# Starts the real signal-bridge-filter on the real docker-compose.yml networks, with
# stubs in place of the bridge, the notifier and the app, and proves (#4281):
#
#   - the app cannot reach the bridge, nor the bridge the app: not by name, and not by any
#     of the other's addresses;
#   - through the filter the app gets each call it makes, and is refused every other route
#     of the pinned bridge, and encoded or decorated variants of the allowed ones;
#   - a send goes to one recipient with no named file, and the reply to it, failed or not,
#     names nobody;
#   - the bridge can deliver to the app's Signal webhook, and to nothing else;
#   - of what the bridge delivers, the app gets who sent it only with a message that has text
#     or a file; a receipt reaches it without the number, account ID or name of who sent it,
#     and nothing else reaches it at all.
#
# "Reached" is read from what the stubs logged, body included, not from a reply.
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

# The stub logs what reached it, with its body. As the bridge it answers a send the way
# signal-cli-rest-api 0.102 does (src/datastructs/datastructs.go, SendMessageResponse), and
# names the recipient both when it failed and when the send as a whole did not.
cat >"$WORK/stub" <<'STUB'
{
	admin off
	auto_https off
}
:8080, :3000 {
	log {
		output stdout
		format json
	}
	log_append <body {http.request.body}
	log_append <auth {http.request.header.Authorization}
	@fail expression `{http.request.uri.path} == "/v2/send" && {http.request.body}.contains("fail-this")`
	respond @fail `{"error":"Failed to send to +15550001111"}` 400
	respond /v2/send `{"timestamp":"1700000000001","errors":{"unregistered_users":["+15550001111"]}}` 201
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
echo "NOTIFIER_EDGE_SUBNET=10.$((RANDOM % 30 + 220)).$((RANDOM % 256)).0/28" >>"$WORK/env"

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
raw() { # raw <service> <host> <port> <method> <uri> [body]
  local body="${6:-}"
  # shellcheck disable=SC2016 # expanded by the container's shell
  docker exec -e H="$2" -e P="$3" -e M="$4" -e U="$5" -e B="$body" "${cid[$1]}" sh -c '
    { printf "%s %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n" "$M" "$U" "$H"
      printf "Authorization: Basic stub-credential\r\nContent-Type: application/json\r\n"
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
POST /v2/send {"number":"+15551234567","recipients":["x"],"base64_attachments":["data:image/png;base64,AAAA"]}
POST /v2/send {"number":"+15551234567","recipients":["x"],"message":"voice","base64_attachments":["data:audio/ogg; codecs=opus;base64,AAAA"]}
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
SEND='"number":"+15551234567","message":"m"'
mapfile -t send_refused <<EOF_SEND
{$SEND,"recipients":["a","b"]}
{$SEND,"recipients":[]}
{$SEND,"recipients":"a"}
{$SEND,"recipients":["a"],"recipient":"b"}
{$SEND,"recipients":["a"],"Recipients":["b","c"]}
{$SEND,"recipients":["a"],"recipients":["b","c"]}
{$SEND,"recipients":["a"],"mentions":[{"author":"b","start":0,"length":1}]}
{$SEND,"recipients":["a"],"base64_attachments":["data:image/png;filename=x.png;base64,AAAA"]}
{$SEND,"recipients":["a"],"base64_attachments":["data:image/png;FileName=x.png;base64,AAAA"]}
{$SEND,"recipients":["a"],"base64_attachments":["data:image/png;filename*=utf-8''x.png;base64,AAAA"]}
{$SEND,"recipients":["a"],"base64_attachments":["data:image/png;filename*0=x;filename*1=y;base64,AAAA"]}
{$SEND,"recipients":["a"],"base64_attachments":["data:image/png;base64,;filename=x.png;base64,AAAA"]}
{$SEND,"recipients":["a"],"base64_attachments":["data:image/png;base64,AAAA","data:image/png;filename=x.png;base64,AAAA"]}
{$SEND,"recipients":["a"],"Base64_Attachments":["data:image/png;filename=x.png;base64,AAAA"]}
not json
EOF_SEND

# What signal-cli 0.14.10 posts (src/main/java/org/asamk/signal/json/JsonMessageEnvelope.java
# and beside it). WHO is every field that says who sent it.
WHO='"source":"+15550001111","sourceNumber":"+15550001111","sourceUuid":"0a1b2c3d-who","sourceName":"Some Name","sourceDevice":2'
SERVER='"serverReceivedTimestamp":1700000000008,"serverDeliveredTimestamp":1700000000009'
received() { printf '{"jsonrpc":"2.0","method":"receive","params":{"envelope":{%s,"timestamp":1700000000005,%s,%s},"account":"+15551234567"}}' "$WHO" "$SERVER" "$1"; }
passed_on() { printf '{"jsonrpc":"2.0","method":"receive","params":{"account":"+15551234567","envelope":{"timestamp":1700000000005,%s}}}' "$1"; }
receipt() { printf '"receiptMessage":{"when":1700000000005,"isDelivery":%s,"isRead":%s,"isViewed":%s,"timestamps":[1700000000001,1700000000002]}' "$@"; }
TYPING='"typingMessage":{"action":"STARTED","timestamp":1700000000005}'
DATA='"dataMessage":{"timestamp":1700000000005,"message":"hello","attachments":[{"contentType":"image/png","id":"a.png","size":4}]}'
OTHERS='"expiresInSeconds":0,"quote":{"id":1,"authorNumber":"+15550002222"},"mentions":[{"number":"+15550002222","start":0,"length":1}],"contacts":[{"phone":[{"value":"+15550002222"}]}]'
# A dataMessage as signal-cli writes it: these four are always there, whatever it is about.
data() { printf '"dataMessage":{"timestamp":1700000000005,"message":%s,"expiresInSeconds":0,"isExpirationUpdate":%s,"isProfileKeyUpdate":%s,"hasProfileKey":true%s}' "$1" "${3:-false}" "${4:-false}" "${2:+,$2}"; }
PICTURE='"attachments":[{"contentType":"image/png","id":"a.png","size":4}]'
reaction() { printf '"reaction":{"emoji":"+","targetAuthor":"%s","targetAuthorNumber":"%s","targetAuthorUuid":"some-uuid","targetSentTimestamp":1700000000001,"isRemove":false}' "$1" "$1"; }
# name | what the bridge posts | what the app must get
delivered=(
  "a delivery receipt|$(received "$(receipt true false false)")|$(passed_on "$(receipt true false false)")"
  "a read receipt|$(received "$(receipt false true false)")|$(passed_on "$(receipt false true false)")"
  "a viewed receipt with extra fields|$(received "$(receipt false false true | sed 's/}$/,"sender":"+15550001111"}/'),$DATA")|$(passed_on "$(receipt false false true)")"
  "a message|$(received "$DATA")|$(passed_on "$WHO,$DATA")"
  "a message that names other people|$(received "${DATA%\}},$OTHERS}")|$(passed_on "$WHO,$DATA")"
  "a picture with no text|$(received "$(data null "$PICTURE")")|$(passed_on "$WHO,$(printf '"dataMessage":{"timestamp":1700000000005,"message":null,%s}' "$PICTURE")")"
  "text in a group, with a changed timer|$(received "$(data '"hello"' '"groupInfo":{"groupId":"g","groupName":"n","revision":1,"type":"DELIVER"}' true)")|$(passed_on "$WHO,\"dataMessage\":{\"timestamp\":1700000000005,\"message\":\"hello\",\"groupInfo\":{\"groupId\":\"g\",\"type\":\"DELIVER\"}}")"
)
# name | status the bridge gets | what it posts
undelivered=(
  "a receipt with no timestamps|400|$(received '"receiptMessage":{"when":1,"isDelivery":true,"isRead":false,"isViewed":false}')"
  "a receipt with a name for a timestamp|400|$(received '"receiptMessage":{"when":1,"isDelivery":true,"isRead":false,"isViewed":false,"timestamps":["+15550001111"]}')"
  "a receipt with a name for a flag|400|$(received '"receiptMessage":{"when":1,"isDelivery":"+15550001111","isRead":false,"isViewed":false,"timestamps":[1]}')"
  "a receipt that is not an object|400|$(received '"receiptMessage":"+15550001111"')"
  "something that is not JSON|400|+15550001111"
  "another JSON-RPC method|400|{\"jsonrpc\":\"2.0\",\"method\":\"other\",\"params\":{\"who\":\"+15550001111\"}}"
  "a changed timer|200|$(received "$(data null '' true)")"
  "a new profile key|200|$(received "$(data null '' false true)")"
  "a deleted message|200|$(received "$(data null '"remoteDelete":{"timestamp":1700000000001}')")"
  "a message deleted by a group admin|200|$(received "$(data null '"adminDelete":{"targetAuthor":"+15550002222","targetSentTimestamp":1}')")"
  "a message with nothing in it|200|$(received "$(data null)")"
  "a message with empty text|200|$(received "$(data '""')")"
  "a message with only spaces|200|$(received "$(data '" \n "')")"
  "a message with no attachments in its list|200|$(received "$(data null '"attachments":[]')")"
  "an attachment that cannot be fetched|200|$(received "$(data null '"attachments":[{"contentType":"image/png","id":null,"size":4}]')")"
  "a changed group|200|$(received "$(data null '"groupInfo":{"groupId":"g","groupName":"n","revision":2,"type":"UPDATE"}')")"
  "a group call|200|$(received "$(data null '"groupCallUpdate":{"eraId":"e"}')")"
  "a reaction to the hotline's message|200|$(received "$(data null "$(reaction +15551234567)")")"
  "a reaction to the sender's own message|200|$(received "$(data null "$(reaction +15550001111)")")"
  "a sticker on its own|200|$(received "$(data null '"sticker":{"packId":"p","stickerId":1}')")"
  "a contact card on its own|200|$(received "$(data null '"contacts":[{"phone":[{"value":"+15550002222"}]}]')")"
  "a quote with no text|200|$(received "$(data null '"quote":{"id":1,"authorNumber":"+15550002222","text":"t"}')")"
  "a new poll|200|$(received "$(data null '"pollCreate":{"question":"q","allowMultiple":false,"options":["a","b"]}')")"
  "a vote|200|$(received "$(data null '"pollVote":{"authorNumber":"+15550002222","targetSentTimestamp":1,"optionIndexes":[0],"voteCount":1}')")"
  "a closed poll|200|$(received "$(data null '"pollTerminate":{"targetSentTimestamp":1}')")"
  "a pinned message|200|$(received "$(data null '"pinMessage":{"targetAuthorNumber":"+15550002222","targetSentTimestamp":1}')")"
  "an unpinned message|200|$(received "$(data null '"unpinMessage":{"targetAuthorNumber":"+15550002222","targetSentTimestamp":1}')")"
  "a payment|200|$(received "$(data null '"payment":{"note":"n","receipt":"r"}')")"
  "a message that is not an object|200|$(received '"dataMessage":"+15550001111"')"
  "a typing indicator|200|$(received "$TYPING")"
  "a message the bridge could not decrypt|200|{\"jsonrpc\":\"2.0\",\"method\":\"receive\",\"params\":{\"envelope\":{$WHO,\"timestamp\":5},\"account\":\"+15551234567\",\"exception\":{\"message\":\"m\",\"type\":\"t\"}}}"
  "a sync message|200|$(received '"syncMessage":{"sentMessage":{"destinationNumber":"+15550001111"}}')"
  "a call|200|$(received '"callMessage":{"hangupMessage":{"id":1}}')"
  "an edit|200|$(received '"editMessage":{"targetSentTimestamp":1}')"
  "a story|200|$(received '"storyMessage":{"allowsReplies":true}')"
  "an envelope with nothing in it|200|$(received '"unknownMessage":null')"
  "an error of signal-cli's own|200|{\"jsonrpc\":\"2.0\",\"method\":\"receive\",\"params\":{\"account\":\"+15551234567\",\"exception\":{\"message\":\"+15550001111\"}}}"
)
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
for i in "${!send_refused[@]}"; do probe "send-$i" app signal-bridge-filter 8080 POST /v2/send "${send_refused[$i]}"; done
REPEATED='{"number":"+15551234567","recipients":["b","c"],"recipients":["x"],"message":"twice"}'
REBUILT='{"number":"+15551234567","recipients":["x"],"message":"twice"}'
probe repeated app signal-bridge-filter 8080 POST /v2/send "$REPEATED"
probe failed-send app signal-bridge-filter 8080 POST /v2/send '{"number":"+15551234567","recipients":["fail-this"],"message":"m"}'
for i in "${!hook_allowed[@]}"; do probe "hook-$i" signal-cli signal-bridge-filter 8081 POST "${hook_allowed[$i]}" "$(received "$DATA")"; done
for i in "${!delivered[@]}"; do
  IFS='|' read -r _ body _ <<<"${delivered[$i]}"
  probe "delivered-$i" signal-cli signal-bridge-filter 8081 POST "$HOOK?hub=delivered-$i" "$body"
done
for i in "${!undelivered[@]}"; do
  IFS='|' read -r _ _ body <<<"${undelivered[$i]}"
  probe "undelivered-$i" signal-cli signal-bridge-filter 8081 POST "$HOOK?hub=undelivered-$i" "$body"
done
for i in "${!hook_refused[@]}"; do
  read -r method uri <<<"${hook_refused[$i]}"
  probe "hook-refused-$i" signal-cli signal-bridge-filter 8081 "$method" "$uri"
done
settle

# One line per request a stub got (parsed in the filter's container, which has Bun): METHOD URI BODY AUTHORIZATION, tab-separated.
arrived() {
  docker logs "${cid[$1]}" 2>&1 | docker exec -i "${cid[signal-bridge-filter]}" bun -e '
    for (const line of (await Bun.stdin.text()).split("\n")) {
      if (!line.includes("\"handled request\"")) continue
      const { request, body, auth } = JSON.parse(line)
      console.log([request.method, request.uri, body, auth].join("\t"))
    }'
}
arrived signal-cli >"$WORK/at-bridge"
arrived app >"$WORK/at-app"
T=$'\t'
is_refused() { [[ "$(answer "$1" | status)" == "$2" && "$(answer "$1")" != *REACHED* ]] && echo yes; }
got() { grep -qxF -- "$2$T$3$T$4${T}Basic stub-credential" "$WORK/at-$1" && echo yes; } # got <who> <method> <uri> <body>

echo "== who can reach whom"
verdict "$(got bridge GET /v1/contacts/x '')" "the notifier reaches the bridge directly (the probe works)"
for t in signal-cli "${bridge_ips[@]}"; do verdict "$([[ -s "$WORK/to-bridge-$t" ]] || echo yes)" "the app cannot reach the bridge at $t"; done
for t in app "${app_ips[@]}"; do verdict "$([[ -s "$WORK/to-app-$t" ]] || echo yes)" "the bridge cannot reach the app at $t"; done

echo "== app -> bridge: allowed"
for i in "${!allowed[@]}"; do
  read -r method uri body <<<"${allowed[$i]}"
  verdict "$(got bridge "$method" "$uri" "$body")" "$method $uri $body reaches the bridge unchanged"
  [[ "$uri" == /v2/send ]] || verdict "$([[ "$(answer "allowed-$i")" == *"REACHED $method $uri" ]] && echo yes)" "$method $uri returns the bridge's answer"
done

echo "== app -> bridge: refused"
for i in "${!refused[@]}"; do verdict "$(is_refused "refused-$i" 404)" "${refused[$i]} is refused"; done
for i in "${!no_body[@]}"; do verdict "$(is_refused "body-$i" 413)" "POST ${no_body[$i]} with a body is refused"; done
verdict "$([[ "$(answer failed-send | status)" == 400 && "$(answer failed-send)" != *1555* ]] && echo yes)" "a failed send answers 400 without the bridge's text"

verdict "$([[ "$(answer allowed-1 | status)" == 201 && "$(answer allowed-1 | tail -n 1)" == '{"timestamp":"1700000000001"}' ]] && echo yes)" "a send answers its timestamp, without the recipients the bridge names"
verdict "$(got bridge POST /v2/send "$REBUILT")" "a send with a repeated field arrives rebuilt, with what was checked"
for i in "${!send_refused[@]}"; do verdict "$(is_refused "send-$i" 400)" "a send of ${send_refused[$i]} is refused"; done
# Whatever a refusal answered, nothing refused may have arrived: the control, the readiness
# loop's GET /v1/about, the allowed calls, the repeated field and the failed send are all.
expected="$( (printf 'GET\t/v1/contacts/x\t\n'; printf 'POST\t/v2/send\t{"number":"+15551234567","recipients":["fail-this"],"message":"m"}\n'
  printf 'POST\t/v2/send\t%s\n' "$REBUILT"
  for a in "${allowed[@]}"; do read -r method uri body <<<"$a"; printf '%s\t%s\t%s\n' "$method" "$uri" "$body"; done) | sort -u)"
verdict "$([[ "$(cut -f1-3 "$WORK/at-bridge" | sort -u)" == "$expected" ]] && echo yes)" "nothing else reached the bridge"

echo "== bridge -> app"
for i in "${!hook_allowed[@]}"; do verdict "$(got app POST "${hook_allowed[$i]}" "$(passed_on "$WHO,$DATA")")" "POST ${hook_allowed[$i]} reaches the app"; done
for i in "${!hook_refused[@]}"; do verdict "$(is_refused "hook-refused-$i" 404)" "${hook_refused[$i]} is refused"; done

echo "== what the app learns from a delivery"
for i in "${!delivered[@]}"; do
  IFS='|' read -r name _ want <<<"${delivered[$i]}"
  verdict "$([[ "$(answer "delivered-$i" | status)" == 200 ]] && got app POST "$HOOK?hub=delivered-$i" "$want")" "$name reaches the app as $want"
done
for i in "${!undelivered[@]}"; do
  IFS='|' read -r name want _ <<<"${undelivered[$i]}"
  verdict "$([[ "$(answer "undelivered-$i" | status)" == "$want" ]] && ! grep -qF "undelivered-$i$T" "$WORK/at-app" && echo yes)" "$name does not reach the app (answered $want)"
done
verdict "$([[ "$(grep -c receiptMessage "$WORK/at-app")" == 3 ]] && ! grep receiptMessage "$WORK/at-app" | grep -qE '15550001111|0a1b2c3d|Some Name|source' && echo yes)" "no receipt names who sent it"
verdict "$([[ "$(docker logs "${cid[signal-bridge-filter]}" 2>&1)" != *1555* ]] && echo yes)" "the filter logs no number"

echo "$checks checks, $failures failed"
[[ "$checks" -ge 159 ]] || { echo "::error::only $checks checks ran"; exit 2; }
[[ "$failures" == 0 ]]
