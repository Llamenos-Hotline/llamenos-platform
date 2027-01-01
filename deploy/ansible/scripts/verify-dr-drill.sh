#!/usr/bin/env bash
#
# Proves that the disaster recovery drill passes on good backups and FAILS when the
# backed-up secrets do not belong to the backed-up data (#2176).
#
# Boots the app image as a throwaway deployment (PostgreSQL, RustFS and the app, with
# known secrets and data sealed under them), backs it up with the real backup roles,
# and runs the real playbooks/dr-test.yml:
#
#   - once on matching backups: it must pass;
#   - once per secret with that ONE secret replaced where a recovery would take it
#     from (the config backup, or vars.yml for the two file-only keys): it must fail
#     at the key check and name that secret;
#   - `unreadable`: on a config backup that does not decrypt. It must fail saying the
#     check did not finish, and blame no secret;
#   - `regenerated`: after the deployment itself has booted with other hash-only keys
#     (HMAC_SECRET, messaging-hash-key) and been backed up again with them, as after a
#     lost key was generated anew. Every backup agrees with every other, so only the
#     original fingerprint shows it: the drill must fail and name both.
#
# After every run: no secret in the drill's output, and nothing of the drill left on
# the host. Touches no real host: localhost, a scratch directory and its own containers.
#
# Requirements: docker, ansible-playbook, age, age-keygen.
#
# Usage:
#   deploy/ansible/scripts/verify-dr-drill.sh <app-image> [case...]
#   cases: match HMAC_SECRET SERVER_SECRET SERVER_KEK BAN_HASH_KEY MESSAGING_HASH_KEY unreadable regenerated
set -euo pipefail

IMAGE="${1:?usage: verify-dr-drill.sh <app-image> [case...]}"
shift
CASES=("$@")
[ "${#CASES[@]}" -gt 0 ] || CASES=(match HMAC_SECRET SERVER_SECRET SERVER_KEK BAN_HASH_KEY MESSAGING_HASH_KEY unreadable regenerated)

ANSIBLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for tool in docker ansible-playbook age age-keygen; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "missing required tool: ${tool}" >&2; exit 2; }
done

SCRATCH="$(mktemp -d -t llamenos-drill-XXXXXX)"
PROJECT="drill$(basename "${SCRATCH}" | tr -dc 'a-z0-9' | tail -c 6)"
APP_DIR="${SCRATCH}/app"
SERVICES="${APP_DIR}/services"
INVENTORY="${SCRATCH}/inventory.yml"
# The drill makes its scratch directory with Ansible's tempfile module, which honours TMPDIR.
DRILL_TMP="${SCRATCH}/drill-tmp"

log() { echo "[dr-drill] $*"; }
compose() { local svc="$1"; shift; docker compose -f "${SERVICES}/${svc}/docker-compose.yml" "$@"; }

cleanup() {
  local rc=$?
  for svc in app rustfs postgres; do
    if [ -f "${SERVICES}/${svc}/docker-compose.yml" ]; then
      compose "${svc}" down -v --remove-orphans >/dev/null 2>&1 || true
    fi
  done
  docker network rm "${PROJECT}-net" >/dev/null 2>&1 || true
  rm -rf "${SCRATCH}"
  if [ "${rc}" -eq 0 ]; then log "PASSED"; else log "FAILED (exit ${rc})" >&2; fi
}
trap cleanup EXIT

hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

declare -A SECRET WRONG
for name in HMAC_SECRET SERVER_SECRET SERVER_KEK BAN_HASH_KEY MESSAGING_HASH_KEY; do
  SECRET[$name]="$(hex 32)"
  WRONG[$name]="$(hex 32)"
done
PG_PASSWORD="$(hex 12)"
STORAGE_KEY="$(hex 8)"
STORAGE_SECRET="$(hex 16)"
# The images the drill itself defaults to.
image_default() { sed -n "s/^ *$1:.*default('\([^']*\)').*/\1/p" "${ANSIBLE_DIR}/playbooks/dr-test.yml"; }
PG_IMAGE="$(image_default dr_postgres_image)"
RUSTFS_IMAGE="$(image_default dr_rustfs_image)"

mkdir -p "${SERVICES}"/{postgres,rustfs,app} "${APP_DIR}"/{scripts,backups,secrets} "${DRILL_TMP}"
age-keygen -o "${SCRATCH}/backup-key.txt" 2>/dev/null

cat > "${SERVICES}/postgres/docker-compose.yml" <<YML
name: ${PROJECT}-postgres
services:
  postgres:
    image: ${PG_IMAGE}
    environment: { POSTGRES_USER: llamenos, POSTGRES_PASSWORD: ${PG_PASSWORD}, POSTGRES_DB: llamenos }
    volumes: [pgdata:/var/lib/postgresql/data]
    networks: [net]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U llamenos -d llamenos"]
      interval: 2s
      retries: 40
volumes: { pgdata: }
networks: { net: { external: true, name: ${PROJECT}-net } }
YML
cat > "${SERVICES}/rustfs/docker-compose.yml" <<YML
name: ${PROJECT}-rustfs
services:
  rustfs:
    image: ${RUSTFS_IMAGE}
    command: server /data
    environment: { RUSTFS_ACCESS_KEY: "${STORAGE_KEY}", RUSTFS_SECRET_KEY: "${STORAGE_SECRET}" }
    volumes: [data:/data]
    networks: [net]
    healthcheck:
      test: ["CMD", "curl", "-sf", "http://localhost:9000/health"]
      interval: 2s
      retries: 40
volumes: { data: }
networks: { net: { external: true, name: ${PROJECT}-net } }
YML
cat > "${SERVICES}/app/docker-compose.yml" <<YML
name: ${PROJECT}-app
services:
  app:
    image: ${IMAGE}
    env_file: .env.app
    volumes: ["${APP_DIR}/secrets:/run/secrets:ro"]
    networks: [net]
    healthcheck:
      test: ["CMD", "bun", "-e", "fetch('http://localhost:3000/api/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 3s
      timeout: 10s
      retries: 80
networks: { net: { external: true, name: ${PROJECT}-net } }
YML

# write_env [NAME VALUE]: the app's .env as roles/llamenos-app leaves it, with one secret replaced.
write_env() {
  local -A env=()
  local name
  for name in HMAC_SECRET SERVER_SECRET SERVER_KEK; do env[$name]="${SECRET[$name]}"; done
  [ "$#" -eq 0 ] || env[$1]="$2"
  cat > "${SERVICES}/app/.env.app" <<ENV
ENVIRONMENT=staging
HOTLINE_NAME=DR drill source
DATABASE_URL=postgresql://llamenos:${PG_PASSWORD}@postgres:5432/llamenos
STORAGE_ENDPOINT=http://rustfs:9000
STORAGE_ACCESS_KEY=${STORAGE_KEY}
STORAGE_SECRET_KEY=${STORAGE_SECRET}
HMAC_SECRET=${env[HMAC_SECRET]}
SERVER_SECRET=${env[SERVER_SECRET]}
SERVER_KEK=${env[SERVER_KEK]}
ENV
}
write_env
printf '%s\n' "${SECRET[BAN_HASH_KEY]}" > "${APP_DIR}/secrets/ban-hash-key"
printf '%s\n' "${SECRET[MESSAGING_HASH_KEY]}" > "${APP_DIR}/secrets/messaging-hash-key"
chmod 755 "${SCRATCH}" "${APP_DIR}" "${APP_DIR}/secrets"
chmod 444 "${APP_DIR}"/secrets/*

log "starting a throwaway deployment of ${IMAGE}"
docker network create "${PROJECT}-net" >/dev/null
compose postgres up -d --wait >/dev/null 2>&1
compose rustfs up -d --wait >/dev/null 2>&1
compose app up -d --wait >/dev/null 2>&1 || { compose app logs --tail 40; exit 1; }

# Data sealed under each of the two sealing secrets, written with the app's own code, and a ban.
compose app exec -T app bun -e "
  import { SQL } from 'bun'
  import { randomBytes } from 'node:crypto'
  import { sealUserName, sealAuditKeyForServer, banHash } from '/app/apps/worker/lib/crypto'
  const sql = new SQL(process.env.DATABASE_URL)
  const pubkey = 'ab'.repeat(32)
  const banKey = (await Bun.file('/run/secrets/ban-hash-key').text()).trim()
  await sql\`INSERT INTO users (pubkey, name_sealed) VALUES (\${pubkey}, \${sealUserName('Drill Volunteer', pubkey, process.env.SERVER_KEK)})\`
  await sql\`INSERT INTO audit_user_keys (user_pubkey, encrypted_key) VALUES (\${pubkey}, \${sealAuditKeyForServer(randomBytes(32), pubkey, Buffer.from(process.env.SERVER_SECRET, 'hex'))})\`
  await sql\`INSERT INTO bans (id, phone_hash, banned_by, banned_at) VALUES ('drill', \${banHash('+12125550187', { kind: 'platform' }, banKey)}, \${pubkey}, now())\`
  // The Signal notifier's schema, which its sidecar creates: the drill must count its tables too.
  await sql\`CREATE SCHEMA signal_notifier\`
  await sql\`CREATE TABLE signal_notifier.signal_contacts (identifier_hash TEXT PRIMARY KEY, ciphertext TEXT NOT NULL)\`
  await sql.end()
" >/dev/null

cat > "${INVENTORY}" <<INV
all:
  hosts:
    localhost:
      ansible_connection: local
      ansible_python_interpreter: "{{ ansible_playbook_python }}"
      llamenos_disk_encrypted: true
INV

# write_vars [NAME VALUE]: the vault's half of the secrets, with one replaced.
write_vars() {
  local ban="${SECRET[BAN_HASH_KEY]}" messaging="${SECRET[MESSAGING_HASH_KEY]}"
  if [ "${1:-}" = BAN_HASH_KEY ]; then ban="$2"; fi
  if [ "${1:-}" = MESSAGING_HASH_KEY ]; then messaging="$2"; fi
  cat > "${SCRATCH}/vars.yml" <<VARS
app_dir: "${APP_DIR}"
deploy_user: "$(id -un)"
deploy_group: "$(id -gn)"
llamenos_app_image: "${IMAGE}"
llamenos_postgres_image: "${PG_IMAGE}"
backup_enabled: true
backup_age_public_key: "$(age-keygen -y "${SCRATCH}/backup-key.txt")"
backup_age_private_key_path: "${SCRATCH}/backup-key.txt"
backup_rclone_remote: ""
ban_hash_key: "${ban}"
messaging_hash_key: "${messaging}"
dr_project_name: "${PROJECT}-scratch"
ansible_become: false
VARS
}
write_vars

play() {
  (cd "${ANSIBLE_DIR}" && TMPDIR="${DRILL_TMP}" ANSIBLE_ROLES_PATH="${ANSIBLE_DIR}/roles" \
    ansible-playbook -i "${INVENTORY}" -e "@${SCRATCH}/vars.yml" "$@")
}

log "backing it up with the real backup roles"
play playbooks/verify-dr-drill-backup.yml > "${SCRATCH}/backup.log" 2>&1 || { cat "${SCRATCH}/backup.log"; exit 1; }
# The drill needs neither the source app nor its key files: a recovery has neither.
compose app down >/dev/null 2>&1
SOURCE_TABLES="$(compose postgres exec -T postgres psql -U llamenos -d llamenos -tAc \
  "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')")"

# Boot the deployment with other hash-only keys, as if they had been lost and regenerated,
# and back the database up again.
regenerate_hash_keys() {
  write_env HMAC_SECRET "${WRONG[HMAC_SECRET]}"
  chmod 644 "${APP_DIR}/secrets/messaging-hash-key"
  printf '%s\n' "${WRONG[MESSAGING_HASH_KEY]}" > "${APP_DIR}/secrets/messaging-hash-key"
  compose app up -d --wait >/dev/null 2>&1 || { compose app logs --tail 40; exit 1; }
  compose app down >/dev/null 2>&1
  rm -f "${APP_DIR}"/backups/postgres/daily/*
  "${APP_DIR}/scripts/backup-postgres.sh" > /dev/null
}

failures=0
fail() { log "FAIL [$1]: $2" >&2; failures=$((failures + 1)); }

for case in "${CASES[@]}"; do
  # The secrets the drill must blame.
  blamed=("${case}")
  out="${SCRATCH}/${case}.log"
  write_env; write_vars
  case "${case}" in
    match) ;;
    HMAC_SECRET | SERVER_SECRET | SERVER_KEK) write_env "${case}" "${WRONG[$case]}" ;;
    BAN_HASH_KEY | MESSAGING_HASH_KEY) write_vars "${case}" "${WRONG[$case]}" ;;
    unreadable) blamed=() ;;
    regenerated)
      blamed=(HMAC_SECRET MESSAGING_HASH_KEY)
      regenerate_hash_keys
      write_vars MESSAGING_HASH_KEY "${WRONG[MESSAGING_HASH_KEY]}"
      ;;
    *) echo "unknown case: ${case}" >&2; exit 2 ;;
  esac
  # One config backup, so the drill cannot pick another case's.
  rm -f "${APP_DIR}"/backups/config/daily/*
  "${APP_DIR}/scripts/backup-config.sh" > /dev/null
  if [ "${case}" = unreadable ]; then
    for archive in "${APP_DIR}"/backups/config/daily/*.age; do echo 'not an age file' > "${archive}"; done
  fi

  log "running the drill: ${case}"
  rc=0
  # The most a real run could print: whatever no_log misses shows up at -vvv.
  play playbooks/dr-test.yml -vvv > "${out}" 2>&1 || rc=$?

  if [ "${case}" = match ]; then
    [ "${rc}" -eq 0 ] || { fail "${case}" "the drill failed on matching backups"; tail -60 "${out}"; }
    grep -qs '"secrets_match_data": true' "${APP_DIR}"/dr-results/*.json || fail "${case}" "the result does not record the key check"
    grep -qs "\"tables_restored\": ${SOURCE_TABLES}," "${APP_DIR}"/dr-results/*.json \
      || fail "${case}" "the drill did not count all ${SOURCE_TABLES} tables: $(grep -hs tables_restored "${APP_DIR}"/dr-results/*.json)"
  elif [ "${rc}" -eq 0 ]; then
    fail "${case}" "the drill PASSED"
  else
    # What the drill blamed, against what it had to.
    actual="$(grep -oE 'FAIL [A-Z_]+:' "${out}" | sort -u | tr -d '\n' || true)"
    expected="$([ "${#blamed[@]}" -eq 0 ] || printf 'FAIL %s:\n' "${blamed[@]}" | sort -u | tr -d '\n')"
    if [ "${#blamed[@]}" -eq 0 ]; then headline='The secrets check did not finish'; else headline='The secrets do not match the data'; fi
    if [ "${actual}" != "${expected}" ]; then
      fail "${case}" "the drill blamed '${actual}', not '${expected}'"
      tail -60 "${out}"
    elif ! grep -qF "${headline}" "${out}"; then
      fail "${case}" "the drill did not say '${headline}'"
      tail -60 "${out}"
    else
      log "failed as it must: ${headline}. $(grep -m1 -oE '(FAIL|NOT RUN)[A-Z_ ]*: [^"\\]*' "${out}")"
    fi
  fi

  for name in "${!SECRET[@]}"; do
    if grep -qF -e "${SECRET[$name]}" -e "${WRONG[$name]}" "${out}"; then fail "${case}" "the drill printed ${name}"; fi
  done
  [ -z "$(find "${DRILL_TMP}" -mindepth 1 -print -quit)" ] || fail "${case}" "the drill left files behind: $(find "${DRILL_TMP}" -mindepth 1 | head -3)"
  [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=${PROJECT}-scratch")$(docker volume ls -q --filter "label=com.docker.compose.project=${PROJECT}-scratch")" ] \
    || fail "${case}" "the drill left containers or volumes behind"
done

[ "${failures}" -eq 0 ] || exit 1
