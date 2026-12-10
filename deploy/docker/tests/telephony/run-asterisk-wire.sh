#!/usr/bin/env bash
# Measure, on the wire, whether an Asterisk volunteer leg is ever sent the caller's number (#3694),
# and prove the volunteer who answers it is joined to the caller (#3707).
#
# The Asterisk counterpart of run-freeswitch-wire.sh: one Asterisk (the image Dockerfile.asterisk
# builds on, pinned by digest) with a trunk endpoint written the way the app writes it, and
# asterisk-wire/display-update.wire.ts and then volunteer-leg.wire.ts in a Bun container beside it,
# driving the real AriClient and CommandHandler while a phone records every SIP message it is sent.
#
# Usage: deploy/docker/tests/telephony/run-asterisk-wire.sh [--keep]
# Needs: Docker, and a network to pull two pinned images. No deployed host, no real number.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
HERE="$ROOT/deploy/docker/tests/telephony"
KEEP=false
[[ "${1:-}" == "--keep" ]] && KEEP=true

AST_IMAGE="$(sed -n 's/^FROM \(andrius\/asterisk@sha256:[0-9a-f]\{64\}\).*/\1/p' "$ROOT/deploy/docker/Dockerfile.asterisk")"
[[ -n "$AST_IMAGE" ]] || { echo "FAIL: no andrius/asterisk pin found in Dockerfile.asterisk" >&2; exit 2; }
BUN_IMAGE="oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18"

# The ARI credential is generated for this run and never committed: the committed ari.conf carries a
# placeholder, rendered into a temp dir that is mounted over it. WIRE_PBX_PASSWORD may be set to pin it.
WIRE_PBX_PASSWORD="${WIRE_PBX_PASSWORD:-$(openssl rand -hex 16)}"
[[ -n "$WIRE_PBX_PASSWORD" ]] || { echo "FAIL: WIRE_PBX_PASSWORD is empty and openssl produced nothing" >&2; exit 2; }
export WIRE_PBX_PASSWORD
RENDERED="$(mktemp -d)"

RUN_ID="ll-ast-wire-$$"
cleanup() {
  rm -rf "$RENDERED"
  if $KEEP; then echo "kept: network $RUN_ID, container $RUN_ID-ast" >&2; return; fi
  docker rm -f "$RUN_ID-ast" >/dev/null 2>&1 || true
  docker network rm "$RUN_ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$RUN_ID" >/dev/null
MOUNTS=()
sed "s/@WIRE_PBX_PASSWORD@/$WIRE_PBX_PASSWORD/" "$HERE/asterisk-wire/ari.conf" >"$RENDERED/ari.conf"
chmod 644 "$RENDERED/ari.conf"
MOUNTS+=(-v "$RENDERED/ari.conf:/etc/asterisk/ari.conf:ro")
for f in pjsip.conf extensions.conf http.conf rtp.conf; do
  MOUNTS+=(-v "$HERE/asterisk-wire/$f:/etc/asterisk/$f:ro")
done
docker run -d --name "$RUN_ID-ast" --network "$RUN_ID" --network-alias asterisk "${MOUNTS[@]}" \
  "$AST_IMAGE" /usr/sbin/asterisk -f -U asterisk -p >/dev/null

echo "== waiting for ARI"
for _ in $(seq 1 60); do
  if docker exec -e WIRE_PBX_PASSWORD "$RUN_ID-ast" sh -c 'curl -sf -u "llamenos:$WIRE_PBX_PASSWORD" http://127.0.0.1:8088/ari/asterisk/info' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ "${ready:-}" == 1 ]] || { docker logs "$RUN_ID-ast" 2>&1 | tail -20 >&2; echo "FAIL: Asterisk did not come up" >&2; exit 2; }

echo "== running the wire harness"
docker run --rm --network "$RUN_ID" --network-alias harness -e AST_HOST=asterisk -e WIRE_PBX_PASSWORD \
  -v "$ROOT:/repo:ro" -w /repo/deploy/docker/tests/telephony/asterisk-wire \
  "$BUN_IMAGE" sh -c 'bun display-update.wire.ts && bun ../volunteer-leg.wire.ts'
