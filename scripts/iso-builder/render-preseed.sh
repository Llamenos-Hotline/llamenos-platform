#!/bin/bash
# render-preseed.sh — render preseed.cfg.template to stdout.
#
# Called by build-inside.sh (inside the builder image) and by the bats tests.
# Required env: HOSTNAME USERNAME LOCALE TIMEZONE DISK UNLOCK_MODE
#               SSH_PUBKEY_B64 STATIC_IP DNS    (GATEWAY required when static)
# Optional env: PRESEED_TEMPLATE (default: preseed.cfg.template beside this
#               script, or the image path /usr/local/share/llamenos-iso/).
#
# STATIC_IP is "dhcp" or CIDR (e.g. 192.0.2.10/24). When it is a CIDR the
# installer's OWN network step (netcfg) is rendered static, so a host with no
# DHCP during installation does not stall at "Configure the network". The
# installed system and the dropbear initramfs are configured separately by
# late-command.sh / dropbear-setup.sh from the same values (#3818).
set -euo pipefail

die() {
  echo "render-preseed.sh: $*" >&2
  exit 2
}

valid_ip() {
  local ip="$1" octet
  local IFS='.'
  # shellcheck disable=SC2086
  set -- $ip
  [ $# -eq 4 ] || return 1
  for octet in "$@"; do
    [[ "$octet" =~ ^[0-9]{1,3}$ ]] || return 1
    [ "$((10#$octet))" -le 255 ] || return 1
  done
  return 0
}

# Prefix length (0-32) -> dotted-quad netmask.
cidr_to_netmask() {
  local prefix="$1" i bits octets=()
  for i in 0 1 2 3; do
    bits=$((prefix - 8 * i))
    if [ "$bits" -ge 8 ]; then
      octets+=(255)
    elif [ "$bits" -le 0 ]; then
      octets+=(0)
    else
      octets+=($((256 - (1 << (8 - bits)))))
    fi
  done
  local IFS='.'
  echo "${octets[*]}"
}

for var in HOSTNAME USERNAME LOCALE TIMEZONE DISK UNLOCK_MODE SSH_PUBKEY_B64 STATIC_IP DNS; do
  [ -n "${!var:-}" ] || die "required env var $var is unset"
done
GATEWAY="${GATEWAY:-}"

NETCFG_STATIC=""
if [ "$STATIC_IP" != "dhcp" ]; then
  ip="${STATIC_IP%/*}"
  prefix="${STATIC_IP#*/}"
  [ "$ip" != "$STATIC_IP" ] || die "invalid STATIC_IP '$STATIC_IP' (want CIDR, e.g. 192.0.2.10/24)"
  valid_ip "$ip" || die "invalid STATIC_IP address '$ip'"
  [[ "$prefix" =~ ^[0-9]{1,2}$ ]] && [ "$((10#$prefix))" -le 32 ] \
    || die "invalid STATIC_IP prefix '$prefix' (want 0-32)"
  [ -n "$GATEWAY" ] || die "GATEWAY is required when STATIC_IP is set"
  valid_ip "$GATEWAY" || die "invalid GATEWAY '$GATEWAY'"

  nameservers=""
  IFS=',' read -r -a dns_entries <<< "$DNS"
  [ "${#dns_entries[@]}" -ge 1 ] || die "DNS must list at least one server"
  for entry in "${dns_entries[@]}"; do
    valid_ip "$entry" || die "invalid DNS server '$entry'"
    nameservers="${nameservers:+$nameservers }$entry"
  done

  netmask="$(cidr_to_netmask "$((10#$prefix))")"
  NETCFG_STATIC="d-i netcfg/disable_autoconfig boolean true
d-i netcfg/get_ipaddress string ${ip}
d-i netcfg/get_netmask string ${netmask}
d-i netcfg/get_gateway string ${GATEWAY}
d-i netcfg/get_nameservers string ${nameservers}
d-i netcfg/confirm_static boolean true"
fi

if [ -z "${PRESEED_TEMPLATE:-}" ]; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$here/preseed.cfg.template" ]; then
    PRESEED_TEMPLATE="$here/preseed.cfg.template"
  else
    PRESEED_TEMPLATE=/usr/local/share/llamenos-iso/preseed.cfg.template
  fi
fi

export HOSTNAME USERNAME LOCALE TIMEZONE DISK UNLOCK_MODE SSH_PUBKEY_B64 \
  STATIC_IP GATEWAY DNS NETCFG_STATIC
# shellcheck disable=SC2016  # envsubst takes a literal list of ${VAR} names
envsubst '${HOSTNAME} ${USERNAME} ${LOCALE} ${TIMEZONE} ${DISK} ${UNLOCK_MODE} ${SSH_PUBKEY_B64} ${STATIC_IP} ${GATEWAY} ${DNS} ${NETCFG_STATIC}' \
  < "$PRESEED_TEMPLATE"
