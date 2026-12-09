#!/usr/bin/env bash
# Llamenos First-Run Setup
#
# Generates .env secrets and starts the Docker Compose stack.
# Run from the deploy/docker/ directory:
#   cd deploy/docker && bash first-run.sh
#   cd deploy/docker && bash first-run.sh --secrets-only   # write secrets, start nothing
#
# Prerequisites: openssl; docker and docker compose unless --secrets-only

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "=== Llamenos First-Run Setup ==="
echo ""

SECRETS_ONLY=false
case "${1:-}" in
  "") ;;
  --secrets-only) SECRETS_ONLY=true ;;
  *)
    echo "Usage: bash first-run.sh [--secrets-only]" >&2
    exit 2
    ;;
esac

# Check prerequisites
REQUIRED_COMMANDS=(openssl)
if [ "$SECRETS_ONLY" = false ]; then
  REQUIRED_COMMANDS+=(docker)
fi
for cmd in "${REQUIRED_COMMANDS[@]}"; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "ERROR: '$cmd' is required but not found in PATH."
    exit 1
  fi
done

if [ "$SECRETS_ONLY" = false ] && ! docker compose version &>/dev/null; then
  echo "ERROR: 'docker compose' plugin is required."
  exit 1
fi

# The secrets to generate are read from the Compose files, never listed here: every
# variable Compose refuses to start without (`${NAME:?...}`) or hands to a
# secrets-preflight one-shot (#2147), kept when its name says it is a secret. The
# others are public keys and addresses only the operator knows.
required_secrets() {
  {
    grep -ohE '\$\{[A-Z0-9_]+:?\?' docker-compose.yml docker-compose.production.yml | tr -d '${:?'
    sed -n '/^  secrets-preflight-[a-z-]*:$/,/^$/s/^ *command: \[\(.*\)\]$/\1/p' docker-compose.yml |
      tr -d '" ' | tr ',' '\n'
  } | grep -E '_(PASSWORD|SECRET|KEY|KEK|TOKEN)$' | sort -u
}

# One role per secret, so one fresh value per name. Hex needs no escaping in a
# connection URL; the two RustFS credentials take the S3 lengths (20 and 40).
random_secret() {
  case "$1" in
    STORAGE_ACCESS_KEY) openssl rand -hex 10 ;;
    STORAGE_SECRET_KEY) openssl rand -hex 20 ;;
    *) openssl rand -hex 32 ;;
  esac
}

# Writes .env from .env.example with every required secret filled in. mktemp creates
# the file 0600 whatever the umask, before anything is written to it, and values
# reach it only through shell builtins: never the terminal, never a command line.
generate_env() {
  local secrets name line value tmp
  secrets="$(required_secrets)"
  for name in $secrets; do
    if ! grep -q "^${name}=" .env.example; then
      echo "ERROR: .env.example has no ${name}= line, so it cannot be generated." >&2
      exit 1
    fi
  done

  tmp="$(mktemp .env.XXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  while IFS= read -r line || [ -n "$line" ]; do
    name="${line%%=*}"
    if [ "$name" != "$line" ] && grep -qxF -- "$name" <<<"$secrets"; then
      value="$(random_secret "$name")"
      printf '%s=%s\n' "$name" "$value"
    else
      printf '%s\n' "$line"
    fi
  done <.env.example >"$tmp"
  # Renamed only once complete: an interrupted run leaves no half-filled .env.
  mv "$tmp" .env
  trap - EXIT
}

# Generate .env from template if missing
if [ -f .env ]; then
  echo ".env already exists — skipping secret generation."
  echo "To regenerate, remove .env and re-run this script."
  echo ""
else
  if [ ! -f .env.example ]; then
    echo "ERROR: .env.example not found. Are you in deploy/docker/?"
    exit 1
  fi

  generate_env

  echo "Generated .env (mode 0600) with random secrets. None is printed."
  echo "Keep an offline copy of that file: the secrets cannot be recovered."
  echo ""
  echo "IMPORTANT: You still need to set these manually:"
  echo "  - ADMIN_PUBKEY  (run 'bun run bootstrap-admin' to generate)"
  echo "  - ADMIN_DECRYPTION_PUBKEY (the SECOND key that same command prints —"
  echo "                   the admin's X25519 HPKE recipient. Required whenever"
  echo "                   ADMIN_PUBKEY is set, and a different value from it.)"
  echo "  - WEBHOOK_BASE_URL (the public https:// URL webhooks are delivered to)"
  echo "  - DOMAIN        (your domain name, default: localhost)"
  echo "  - ACME_EMAIL    (for Let's Encrypt TLS certificates)"
  echo ""
  if [ "$SECRETS_ONLY" = false ]; then
    echo "Edit .env now, then press Enter to continue (or Ctrl-C to abort)."
    read -r
  fi
fi

# A retired setting in .env reaches no container (Compose forwards only the current
# names), so nothing downstream can warn about it: an upgrade that leaves
# NOTIFIER_API_KEY_PREVIOUS set silently loses the previous token. Name it here, where
# it is visible, and stop before anything starts (#3559). Also run it by hand before an
# upgrade: `bash check-legacy-env.sh`.
bash ./check-legacy-env.sh .env

# The ban-list and messaging-thread hash keys are secret FILES, never .env entries
# (the app refuses them in the environment). Each is created once and never
# overwritten: they are in no backup, so regenerating one silently drops every ban
# (ban-hash-key) or splits every returning contact into a new thread
# (messaging-hash-key). Keep an offline copy of both.
source ../../scripts/lib/server-hash-keys.sh
for key in "${HASH_KEY_NAMES[@]}"; do
  if [ -s "secrets/$key" ]; then
    echo "secrets/$key already exists — keeping it."
  else
    ensure_hash_key_file "secrets/$key" 0444
    echo "Generated secrets/$key."
    echo "  It is deliberately NOT in .env and NOT in config backups. Keep an offline"
    echo "  copy: a rebuilt host without it loses what it keys, with no recovery."
    echo ""
  fi
done

if [ "$SECRETS_ONLY" = true ]; then
  exit 0
fi

# Validate required fields
source .env 2>/dev/null || true
if [ -z "${ADMIN_PUBKEY:-}" ]; then
  echo "WARNING: ADMIN_PUBKEY is not set in .env."
  echo "You will need to set it before the app is fully functional."
  echo "Generate one with: bun run bootstrap-admin"
  echo ""
elif [ -z "${ADMIN_DECRYPTION_PUBKEY:-}" ]; then
  # Not a warning: the app refuses to boot in this state, on purpose. Sealing
  # admin envelopes to ADMIN_PUBKEY (an Ed25519 signing key) succeeds and makes
  # every note permanently undecryptable, so a server that cannot name a real
  # X25519 recipient must not start (#1283).
  echo "ERROR: ADMIN_PUBKEY is set but ADMIN_DECRYPTION_PUBKEY is not."
  echo ""
  echo "These are two different keys. ADMIN_PUBKEY is Ed25519 (it verifies the"
  echo "admin's signatures); ADMIN_DECRYPTION_PUBKEY is X25519 (it is the HPKE"
  echo "recipient every note, message and hub key is encrypted to). The app will"
  echo "refuse to start without it rather than encrypt notes to a key that cannot"
  echo "decrypt them."
  echo ""
  echo "Run 'bun run bootstrap-admin' and copy BOTH printed public keys into .env."
  exit 1
fi

# Start stack
echo "Starting Docker Compose stack..."
docker compose up -d

# Wait for health
echo ""
echo "Waiting for services to become ready..."
MAX_WAIT=120
ELAPSED=0
until curl -sf http://localhost:3000/api/health/ready >/dev/null 2>&1; do
  if [ "$ELAPSED" -ge "$MAX_WAIT" ]; then
    echo ""
    echo "ERROR: Services did not become healthy within ${MAX_WAIT}s."
    echo "Check logs with: docker compose logs"
    exit 1
  fi
  sleep 2
  ELAPSED=$((ELAPSED + 2))
  printf "."
done

echo ""
echo ""
echo "=== Llamenos is running ==="
echo ""
echo "Health check: curl http://localhost:3000/api/health/ready"
echo ""
echo "Next steps:"
echo "  1. Set ADMIN_PUBKEY and ADMIN_DECRYPTION_PUBKEY in .env (if not already done)"
echo "  2. Restart with: docker compose restart app"
echo "  3. Open https://${DOMAIN:-localhost} in your browser"
echo "  4. Download the desktop app and log in with your admin key"
echo ""
