# shellcheck shell=bash
#
# The ONE place local development chooses SERVER_SECRET.
#
# Sourced by the server launcher (scripts/dev-bun.sh) and the test launcher
# (scripts/test-backend-bdd.sh). The suite opens what the server seals at rest
# straight from PostgreSQL (the audit chain's sealed details, tests/db-helpers.ts),
# so both must hold the same value. Resolution, identical for every caller:
#
#   1. the checkout's .env — the server launcher loads it over the environment
#   2. SERVER_SECRET already in the environment
#   3. the development constant below
#
# Dev-only: a deployed server's secret never comes from here.

DEV_SERVER_SECRET=0000000000000000000000000000000000000000000000000000000000000001

# dev_server_secret_export <checkout root>
dev_server_secret_export() {
  local from_dotenv=""
  if [[ -f "$1/.env" ]]; then
    from_dotenv="$(sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?SERVER_SECRET[[:space:]]*=[[:space:]]*//p" "$1/.env" \
      | tail -n 1 \
      | sed -E "s/[[:space:]]+\$//; s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/")"
  fi
  export SERVER_SECRET="${from_dotenv:-${SERVER_SECRET:-$DEV_SERVER_SECRET}}"
}
