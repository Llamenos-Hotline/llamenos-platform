#!/usr/bin/env bash
# Prove, on the wire, that a FreeSWITCH volunteer leg is never sent the caller's number (#3694),
# and that the volunteer who answers it is joined to the caller (#3707).
#
# Starts ONE FreeSWITCH, configured as an operator who changed nothing
# (freeswitch-wire/freeswitch.xml), and runs freeswitch-wire/display-update.wire.ts and then
# volunteer-leg.wire.ts in a Bun container beside it. The harness plays the caller and the volunteer's phone, drives
# the real bridge code (EslClient + CommandHandler) over ESL, and records every SIP message
# the phone receives. See that file's header for the three scenarios, including the control
# that must see the leak a leg without the variable would have.
#
# Usage: deploy/docker/tests/telephony/run-freeswitch-wire.sh [--keep]
# Needs: Docker, and a network to pull two pinned images. No deployed or staging host, no
# real phone number: every number is in the reserved 555-01xx range.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
HERE="$ROOT/deploy/docker/tests/telephony"
KEEP=false
[[ "${1:-}" == "--keep" ]] && KEEP=true

# FreeSWITCH 1.11.3 and Bun, both pinned by digest. The image keeps its config under
# /etc/freeswitch (which the harness mounts over).
FS_IMAGE="safarov/freeswitch@sha256:f156e01a96d48944078ed7f0e24304be63ea15f6466cf607a0aeb6cb47761da7"
BUN_IMAGE="oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18"

# The ESL credential is generated for this run and never committed: the committed freeswitch.xml
# carries a placeholder, rendered into a temp dir that is mounted over it. WIRE_PBX_PASSWORD may be set to pin it.
WIRE_PBX_PASSWORD="${WIRE_PBX_PASSWORD:-$(openssl rand -hex 16)}"
[[ -n "$WIRE_PBX_PASSWORD" ]] || { echo "FAIL: WIRE_PBX_PASSWORD is empty and openssl produced nothing" >&2; exit 2; }
export WIRE_PBX_PASSWORD
RENDERED="$(mktemp -d)"

RUN_ID="ll-fs-wire-$$"
cleanup() {
  rm -rf "$RENDERED"
  if $KEEP; then echo "kept: network $RUN_ID, container $RUN_ID-fs" >&2; return; fi
  docker rm -f "$RUN_ID-fs" >/dev/null 2>&1 || true
  docker network rm "$RUN_ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$RUN_ID" >/dev/null
sed "s/@WIRE_PBX_PASSWORD@/$WIRE_PBX_PASSWORD/" "$HERE/freeswitch-wire/freeswitch.xml" >"$RENDERED/freeswitch.xml"
chmod 644 "$RENDERED/freeswitch.xml"
docker run -d --name "$RUN_ID-fs" --network "$RUN_ID" --network-alias freeswitch \
  -v "$RENDERED/freeswitch.xml:/etc/freeswitch/freeswitch.xml:ro" \
  --entrypoint freeswitch "$FS_IMAGE" \
  -nf -nonat -c -conf /etc/freeswitch -log /tmp -db /tmp -run /tmp >/dev/null

echo "== waiting for FreeSWITCH to take ESL connections"
for _ in $(seq 1 60); do
  if docker exec -e WIRE_PBX_PASSWORD "$RUN_ID-fs" sh -c 'fs_cli -p "$WIRE_PBX_PASSWORD" -x status' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ "${ready:-}" == 1 ]] || { docker logs "$RUN_ID-fs" 2>&1 | tail -20 >&2; echo "FAIL: FreeSWITCH did not come up" >&2; exit 2; }

echo "== running the wire harness"
docker run --rm --network "$RUN_ID" --network-alias harness -e FS_HOST=freeswitch -e WIRE_PBX_PASSWORD \
  -v "$ROOT:/repo:ro" -w /repo/deploy/docker/tests/telephony/freeswitch-wire \
  "$BUN_IMAGE" sh -c 'bun display-update.wire.ts && bun ../volunteer-leg.wire.ts'
