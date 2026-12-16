#!/bin/sh
# The ONE rule for "a domain and an ACME contact address that Let's Encrypt will
# accept" (#1803, #3585). Two deploy paths ask the question and must give the
# same answer, so neither carries its own copy of the rule:
#
#   - Ansible: playbooks/tasks/assert-acme-email.yml and assert-domain.yml
#     (imported by playbooks/preflight.yml) run `email` and `domain` below.
#   - Docker Compose: the `tls-preflight` one-shot in docker-compose.yml runs
#     `compose`; Caddy does not start until it exits 0.
#
# Why a property and not a literal. The old preflight refused exactly one
# string, the placeholder in vars.example.yml. Any other placeholder passed, and
# a deployed host then spent ~54 hours unable to obtain a certificate:
#
#   HTTP 400 urn:ietf:params:acme:error:invalidContact - Error validating
#   contact(s) :: contact email has forbidden domain "example.org"
#
# Every container reported healthy and the app answered 200 on its health
# probes, while :443 aborted every TLS handshake because Caddy held no
# certificate for any name. `acme_ca` is pinned to Let's Encrypt with no
# fallback issuer and the Android client hard-fails any chain that does not lead
# to ISRG Root X1/X2, so there is no degraded mode: it is total.
#
# What the CA enforces, and what this therefore refuses:
#   - an address that is not `local@domain`, or whose domain is not a dotted
#     LDH hostname (an internationalised name must be written in punycode);
#   - an RFC 2606 reserved name. Let's Encrypt refuses example.com / .net /
#     .org outright, and the `.test`, `.example`, `.invalid` and `.localhost`
#     TLDs cannot resolve to a mail exchanger or to a validated host;
#   - the vars.example.yml placeholder (yourdomain.org).
#
# Usage:
#   tls-identity-check.sh email  ADDRESS   an ACME contact address
#   tls-identity-check.sh domain NAME      a public hostname a certificate is for
#   tls-identity-check.sh compose          judge the Compose environment (below)
#
# `email` and `domain` print the problem, as one sentence, on stderr; `compose`
# prefixes each with the variable it is about. Neither ever prints a value that
# passed. Exit: 0 accepted, 1 refused, 2 usage.
#
# `compose` reads DOMAIN (empty means localhost, as in docker-compose.yml),
# APP_DOMAIN, API_DOMAIN, CRYPTO_DOMAIN, DOWNLOADS_DOMAIN and UPDATES_DOMAIN
# (production overlay; empty means not in use) and ACME_EMAIL from the
# environment. `localhost` is the one name allowed there without a contact
# address: Caddy issues it from its own internal CA and never calls Let's
# Encrypt. Any other name is a public one, so ACME_EMAIL must then be valid.
#
# POSIX sh: it runs in the postgres:alpine image (busybox), which has no bash.
set -eu

# domain_problem NAME -> prints the reason on stdout and returns 1, or returns 0.
# NAME is lower-cased by the caller. `context` is "email" or "domain" and only
# changes the wording of the reserved-name reasons.
domain_problem() {
  d=$1
  context=$2
  if printf '%s' "$d" | grep -Eq '(^|[.])example[.](com|net|org)$'; then
    if [ "$context" = email ]; then
      printf 'the domain "%s" is reserved by RFC 2606 and Let'\''s Encrypt refuses it ("contact email has forbidden domain").' "$d"
    else
      printf 'the domain "%s" is reserved by RFC 2606, so no certificate authority will issue for it.' "$d"
    fi
    return 1
  fi
  if printf '%s' "$d" | grep -Eq '[.](test|example|invalid|localhost)$'; then
    if [ "$context" = email ]; then
      printf 'the domain "%s" is in a TLD reserved by RFC 2606, which can never have a mail exchanger, so Let'\''s Encrypt cannot validate it.' "$d"
    else
      printf 'the domain "%s" is in a TLD reserved by RFC 2606, which never resolves on the public internet, so Let'\''s Encrypt cannot validate it.' "$d"
    fi
    return 1
  fi
  if printf '%s' "$d" | grep -Eq '(^|[.])yourdomain[.]org$'; then
    printf 'the domain "%s" is the placeholder from vars.example.yml.' "$d"
    return 1
  fi
  # Dotted LDH labels, the last of which starts with a letter (so an IP address
  # is not a hostname). `localhost` and other dotless names fail here too.
  if ! printf '%s' "$d" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?([.][a-z0-9]([a-z0-9-]*[a-z0-9])?)*[.][a-z]([a-z0-9-]*[a-z0-9])?$'; then
    printf 'the domain "%s" is not a dotted hostname of letters, digits and hyphens (an internationalised domain must be written in punycode, xn--...; an IP address is not a hostname).' "$d"
    return 1
  fi
  return 0
}

# email_problem ADDRESS -> prints the reason on stdout and returns 1, or returns 0.
email_problem() {
  v=$1
  if [ -z "$v" ]; then
    printf 'the value is empty or not set.'
    return 1
  fi
  # local@domain: one @, neither side empty, no whitespace, control character,
  # comma (a second address) or <>" (a display-name form).
  local_part=${v%%@*}
  rest=${v#*@}
  malformed=
  case "$v" in
    *[[:space:][:cntrl:]]* | *,* | *'<'* | *'>'* | *'"'*) malformed=1 ;;
  esac
  [ "$local_part" != "$v" ] || malformed=1
  [ -n "$local_part" ] || malformed=1
  [ -n "$rest" ] || malformed=1
  case "$rest" in
    *@*) malformed=1 ;;
  esac
  if [ -n "$malformed" ]; then
    printf 'it is not of the form local@domain.'
    return 1
  fi
  lowered=$(printf '%s' "$rest" | tr '[:upper:]' '[:lower:]')
  domain_problem "$lowered" email
}

# hostname_problem NAME -> as above, for a name a certificate is requested for.
hostname_problem() {
  v=$1
  if [ -z "$v" ]; then
    printf 'the value is empty or not set.'
    return 1
  fi
  case "$v" in
    *[[:space:][:cntrl:]]*)
      printf 'it contains whitespace or a control character.'
      return 1 ;;
  esac
  lowered=$(printf '%s' "$v" | tr '[:upper:]' '[:lower:]')
  domain_problem "$lowered" domain
}

# Print NAME: reason on stderr, never the value of anything accepted.
refuse() {
  printf 'tls-identity: REFUSING TO START: %s %s\n' "$1" "$2" >&2
}

compose_check() {
  failed=0
  public=0

  domain=$(printenv DOMAIN || true)
  [ -n "$domain" ] || domain=localhost
  for name in DOMAIN APP_DOMAIN API_DOMAIN CRYPTO_DOMAIN DOWNLOADS_DOMAIN UPDATES_DOMAIN; do
    if [ "$name" = DOMAIN ]; then
      value=$domain
    else
      value=$(printenv "$name" || true)
    fi
    [ -n "$value" ] || continue
    if [ "$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')" = localhost ]; then
      continue
    fi
    public=1
    if reason=$(hostname_problem "$value"); then
      echo "tls-identity: $name ok"
    else
      refuse "$name" "$reason"
      failed=1
    fi
  done

  email=$(printenv ACME_EMAIL || true)
  if [ "$public" = 1 ] || [ -n "$email" ]; then
    if reason=$(email_problem "$email"); then
      echo "tls-identity: ACME_EMAIL ok"
    else
      refuse ACME_EMAIL "$reason"
      if [ "$public" = 1 ]; then
        echo "  Let's Encrypt rejects the registration (urn:ietf:params:acme:error:invalidContact)" >&2
        echo "  and Caddy then never obtains a certificate: every container still reports healthy," >&2
        echo "  but :443 aborts every TLS handshake. Set ACME_EMAIL in .env to an address at a" >&2
        echo "  domain you control." >&2
      fi
      failed=1
    fi
  else
    echo "tls-identity: only localhost is served; Caddy uses its own CA, no ACME contact needed"
  fi
  return "$failed"
}

if [ "$#" -lt 1 ]; then
  echo "usage: tls-identity-check.sh email ADDRESS | domain NAME | compose" >&2
  exit 2
fi

case "$1" in
  email)
    [ "$#" -eq 2 ] || { echo "usage: tls-identity-check.sh email ADDRESS" >&2; exit 2; }
    if reason=$(email_problem "$2"); then exit 0; fi
    echo "$reason" >&2
    exit 1 ;;
  domain)
    [ "$#" -eq 2 ] || { echo "usage: tls-identity-check.sh domain NAME" >&2; exit 2; }
    if reason=$(hostname_problem "$2"); then exit 0; fi
    echo "$reason" >&2
    exit 1 ;;
  compose)
    [ "$#" -eq 1 ] || { echo "usage: tls-identity-check.sh compose" >&2; exit 2; }
    if compose_check; then exit 0; fi
    exit 1 ;;
  *)
    echo "usage: tls-identity-check.sh email ADDRESS | domain NAME | compose" >&2
    exit 2 ;;
esac
