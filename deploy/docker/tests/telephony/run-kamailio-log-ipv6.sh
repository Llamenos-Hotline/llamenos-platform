#!/usr/bin/env bash
# Live proof that the Kamailio log filter (#1173, #3147 V-A) redacts an IPv6 client.
#
# kamailio-logs.e2e.ts reads the real edge's log, but Docker publishes a port through
# a proxy that presents every client to the container as an IPv4 gateway, so an IPv6
# source address never reaches it there. This script gives the pinned image a client
# that really connects over IPv6 (a user-defined dual-stack bridge) and reads what
# the daemon writes, through the SAME sed expressions the entrypoint runs (taken
# from deploy/docker/kamailio/kamailio-entrypoint.sh, not copied):
#
#   1. unfiltered, the daemon's log names the client's IPv6 address (so the run can fail);
#   2. filtered, no part of that address or of its port survives, the line is kept as
#      `src addr: <addr>`, and the wildcard listeners it binds are still printed.
#
# Needs Docker with IPv6 on user-defined networks (default) and openssl. Self-contained: no
# compose stack, no secrets; the certificate and config are throwaway.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
# KAMAILIO_ENTRYPOINT lets a mutation of the filter be run, to see this script fail.
ENTRYPOINT="${KAMAILIO_ENTRYPOINT:-$ROOT/deploy/docker/kamailio/kamailio-entrypoint.sh}"
IMAGE="$(sed -n 's|^[[:space:]]*image: \(ghcr.io/kamailio/kamailio:[^ ]*\).*|\1|p' "$ROOT/deploy/docker/docker-compose.dev.yml" | head -1)"
[[ -n "$IMAGE" ]] || { echo "FAIL: found no pinned kamailio image in docker-compose.dev.yml" >&2; exit 2; }

RUN_ID="kamlog6-$$"
WORK="$(mktemp -d)"
NET="$RUN_ID"
cleanup() {
  docker rm -f "$RUN_ID-edge" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# The filter, exactly as the entrypoint runs it: every `-e '...'` of its sed call.
mapfile -t EXPRESSIONS < <(grep -oE "^(sed -u -E )?[[:space:]]*-e 's/.*/g'" "$ENTRYPOINT" | sed -E "s/^(sed -u -E )?[[:space:]]*-e //; s/^'//; s/'\$//")
[[ ${#EXPRESSIONS[@]} -ge 4 ]] || { echo "FAIL: read ${#EXPRESSIONS[@]} filter expressions from the entrypoint, expected at least 4" >&2; exit 2; }
SED_ARGS=(-u -E); for e in "${EXPRESSIONS[@]}"; do SED_ARGS+=(-e "$e"); done

openssl req -x509 -newkey rsa:2048 -nodes -keyout "$WORK/key.pem" -out "$WORK/cert.pem" -days 1 -subj /CN=edge.test >/dev/null 2>&1
chmod 644 "$WORK"/*.pem
cat >"$WORK/kamailio.cfg" <<'CFG'
debug=2
log_stderror=yes
fork=no
children=2
listen=tls:[::]:5061
listen=tcp:[::]:5060
enable_tls=yes
loadmodule "tls.so"
modparam("tls", "config", "/etc/kamailio/tls.cfg")
loadmodule "sl.so"
loadmodule "pv.so"
loadmodule "xlog.so"
request_route {
  xlog("L_WARN", "refused $rm\n");
  sl_send_reply("403", "Forbidden");
  exit;
}
CFG
cat >"$WORK/tls.cfg" <<'CFG'
[server:default]
method = TLSv1.2+
verify_certificate = no
require_certificate = no
private_key = /etc/kamailio/key.pem
certificate = /etc/kamailio/cert.pem
CFG

docker network create --ipv6 --subnet "fd00:$(printf '%04x' $((RANDOM % 65536))):1::/64" "$NET" >/dev/null
docker run -d --name "$RUN_ID-edge" --network "$NET" -v "$WORK:/etc/kamailio:ro" --entrypoint kamailio "$IMAGE" -DD -E -f /etc/kamailio/kamailio.cfg >/dev/null
for _ in $(seq 1 30); do docker logs "$RUN_ID-edge" 2>&1 | grep -q 'OpenSSL loaded private keys in child: 2' && break; sleep 0.5; done

EDGE6="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.GlobalIPv6Address}}{{end}}' "$RUN_ID-edge")"
[[ -n "$EDGE6" ]] || { echo "FAIL: the edge has no IPv6 address on $NET" >&2; exit 2; }

# A client that speaks plaintext at the TLS port from its own IPv6 address: the
# server's handshake fails and the daemon logs `src addr: <client>`.
CLIENT_OUT="$(docker run --rm --network "$NET" --entrypoint bash "$IMAGE" -c '
  exec 3<>/dev/tcp/'"$EDGE6"'/5061
  printf "REGISTER sip:x SIP/2.0\r\n\r\n" >&3
  sleep 1
  getent ahostsv6 "$(hostname)" | head -1 | cut -d" " -f1')"
CLIENT6="$(printf '%s' "$CLIENT_OUT" | tail -1)"
[[ "$CLIENT6" == fd00:* ]] || { echo "FAIL: could not learn the client's IPv6 address (got '$CLIENT_OUT')" >&2; exit 2; }
sleep 1

RAW="$(docker logs "$RUN_ID-edge" 2>&1)"
FILTERED="$(printf '%s\n' "$RAW" | sed "${SED_ARGS[@]}")"

status=0
if ! printf '%s\n' "$RAW" | grep -q "src addr: ${CLIENT6}:"; then
  echo "FAIL: the unfiltered log never named the client ($CLIENT6): the run cannot show redaction" >&2; status=1
fi
CLIENT_PORT="$(printf '%s\n' "$RAW" | sed -n "s/.*src addr: ${CLIENT6}:\([0-9]*\)\$/\1/p" | head -1)"
for needle in "$CLIENT6" "$EDGE6" "${CLIENT6}:${CLIENT_PORT:0:1}" "${CLIENT_PORT:-no-port-found}"; do
  if printf '%s\n' "$FILTERED" | grep -qF -- "$needle"; then
    echo "FAIL: the filtered log still contains $needle:" >&2; printf '%s\n' "$FILTERED" | grep -F -- "$needle" | head -3 >&2; status=1
  fi
done
printf '%s\n' "$FILTERED" | grep -q 'tls_h_read_f(): src addr: <addr>$' || { echo "FAIL: the filtered log has no 'src addr: <addr>' line (a silent log proves nothing)" >&2; status=1; }
printf '%s\n' "$FILTERED" | grep -qE '(set_verification|tcp_init)\(\)' || { echo "FAIL: the filter removed the daemon's own diagnostics" >&2; status=1; }

if [[ $status -eq 0 ]]; then
  echo "PASS: client $CLIENT6 (edge $EDGE6) is named by the daemon and absent after the filter"
  printf '%s\n' "$FILTERED" | grep -E 'src addr|dst addr'
fi
exit $status
