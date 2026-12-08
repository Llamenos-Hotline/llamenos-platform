#!/bin/sh
# One-shot secret preflight (#2147). Run by the `secrets-preflight-*` compose
# services; every service that consumes one of these secrets waits for it to
# exit 0 (`depends_on: ... condition: service_completed_successfully`).
#
# Usage: secrets-preflight.sh NAME [NAME...]
#   Each NAME is an environment variable of THIS container, passed through from
#   the operator's .env with NO default, so what is checked is what the service
#   would receive. Compose treats an empty variable as unset, so a `:-fallback`
#   on the consumer would otherwise start it on a public value; the consumer has
#   no fallback now and this is the point that says so, by name, before anything
#   starts.
#
# Refuses a value that is
#   - empty or unset,
#   - shorter than 32 characters (openssl rand -hex 16 is the shortest the
#     examples generate),
#   - a known placeholder (changeme, change-me, password, secret, example, ...),
#     or one that contains `changeme`/`change-me`/`placeholder`,
#   - made of fewer than 8 distinct characters (aaaa..., 0000...),
#   - for a *_PASSWORD, outside the URL-safe set [A-Za-z0-9._~-]: these are
#     embedded in a connection URL unescaped,
#   - for the SIP edge's two, outside [A-Za-z0-9_-]: they are written into a SIP
#     header, an Asterisk `match_header` and an HTTP header unescaped.
#
# Prints the NAME and the reason, never the value. POSIX sh: it runs in the
# postgres:alpine image (busybox), which has no bash.
set -eu

MIN_LENGTH=32
MIN_DISTINCT=8

if [ "$#" -eq 0 ]; then
  echo "secrets-preflight: no variable names given" >&2
  exit 2
fi

failed=0
for name in "$@"; do
  # Indirect lookup without eval of the value: the NAME is ours, the value is not.
  value=$(printenv "$name" || true)
  reason=""

  if [ -z "$value" ]; then
    reason="is empty or not set"
  else
    length=${#value}
    lower=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')
    distinct=$(printf '%s' "$value" | fold -w1 | sort -u | wc -l | tr -d ' ')
    case "$lower" in
      changeme|change-me|change_me|changeit|password|passw0rd|secret|example|default|placeholder|test|dev|admin|llamenos|letmein)
        reason="is a well-known placeholder" ;;
      *changeme*|*change-me*|*change_me*|*placeholder*|*replace-me*|*replaceme*|*your-secret*|*your_secret*)
        reason="contains a placeholder" ;;
      *)
        if [ "$length" -lt "$MIN_LENGTH" ]; then
          reason="is $length characters; at least $MIN_LENGTH are required"
        elif [ "$distinct" -lt "$MIN_DISTINCT" ]; then
          reason="has only $distinct distinct characters; it is not random"
        else
          case "$name" in
            *PASSWORD)
              if printf '%s' "$value" | grep -q '[^A-Za-z0-9._~-]'; then
                reason="contains a character that is not URL-safe ([A-Za-z0-9._~-]); it is embedded in a connection URL"
              fi ;;
            SIP_TRUNK_HEADER_SECRET|SIP_EDGE_TOKEN)
              if printf '%s' "$value" | grep -q '[^A-Za-z0-9_-]'; then
                reason="contains a character other than A-Z a-z 0-9 _ - ; it is written into a SIP or HTTP header"
              fi ;;
          esac
        fi ;;
    esac
  fi

  if [ -n "$reason" ]; then
    echo "secrets-preflight: REFUSING TO START: $name $reason." >&2
    echo "  Generate one with: openssl rand -hex 32   (then set $name in .env)" >&2
    failed=1
  else
    echo "secrets-preflight: $name ok"
  fi
done

exit "$failed"
