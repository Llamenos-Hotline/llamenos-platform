# shellcheck shell=bash
# The SIP edge's two secrets for one run of a telephony stack, generated each
# time and handed to the app and the edge by docker-compose.carrier.yml. Sourced
# by the run-*-e2e.sh launchers.
SIP_TRUNK_HEADER_SECRET="$(openssl rand -hex 32)"
SIP_EDGE_TOKEN="$(openssl rand -hex 32)"
export SIP_TRUNK_HEADER_SECRET SIP_EDGE_TOKEN
