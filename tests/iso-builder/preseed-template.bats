#!/usr/bin/env bats
# tests/iso-builder/preseed-template.bats
#
# Tests for preseed.cfg.template variable substitution.
# Verifies that envsubst correctly renders all required placeholders.

setup() {
  TEMPLATE="$(cd "$(dirname "$BATS_TEST_FILENAME")/../.." && pwd)/scripts/iso-builder/preseed.cfg.template"
}

# ── Rendering ────────────────────────────────────────────────────────

@test "all required variables are substituted" {
  result="$(
    HOSTNAME=test-host \
    USERNAME=deploy \
    LOCALE=en_US.UTF-8 \
    TIMEZONE=UTC \
    DISK=/dev/sda \
    UNLOCK_MODE=dropbear \
    SSH_PUBKEY_B64=dGVzdA== \
    STATIC_IP=dhcp \
    GATEWAY= \
    DNS=9.9.9.9 \
    envsubst '${HOSTNAME} ${USERNAME} ${LOCALE} ${TIMEZONE} ${DISK} ${UNLOCK_MODE} ${SSH_PUBKEY_B64} ${STATIC_IP} ${GATEWAY} ${DNS}' \
      < "$TEMPLATE"
  )"
  # No unreplaced placeholders should remain
  run bash -c "echo \"\$result\" | grep -oP '\\$\\{[A-Z_]+\\}' | head -1"
  [ -z "$output" ]
}

@test "HOSTNAME placeholder is replaced" {
  result="$(
    HOSTNAME=myserver \
    USERNAME=deploy LOCALE=en_US.UTF-8 TIMEZONE=UTC DISK=/dev/sda \
    UNLOCK_MODE=dropbear SSH_PUBKEY_B64=dGVzdA== STATIC_IP=dhcp GATEWAY= DNS=9.9.9.9 \
    envsubst '${HOSTNAME} ${USERNAME} ${LOCALE} ${TIMEZONE} ${DISK} ${UNLOCK_MODE} ${SSH_PUBKEY_B64} ${STATIC_IP} ${GATEWAY} ${DNS}' \
      < "$TEMPLATE"
  )"
  [[ "$result" =~ "myserver" ]]
}

@test "USERNAME placeholder is replaced" {
  result="$(
    USERNAME=customuser \
    HOSTNAME=host LOCALE=en_US.UTF-8 TIMEZONE=UTC DISK=/dev/sda \
    UNLOCK_MODE=dropbear SSH_PUBKEY_B64=dGVzdA== STATIC_IP=dhcp GATEWAY= DNS=9.9.9.9 \
    envsubst '${HOSTNAME} ${USERNAME} ${LOCALE} ${TIMEZONE} ${DISK} ${UNLOCK_MODE} ${SSH_PUBKEY_B64} ${STATIC_IP} ${GATEWAY} ${DNS}' \
      < "$TEMPLATE"
  )"
  [[ "$result" =~ "customuser" ]]
}

@test "LOCALE placeholder is replaced" {
  result="$(
    LOCALE=fr_FR.UTF-8 \
    HOSTNAME=host USERNAME=deploy TIMEZONE=UTC DISK=/dev/sda \
    UNLOCK_MODE=dropbear SSH_PUBKEY_B64=dGVzdA== STATIC_IP=dhcp GATEWAY= DNS=9.9.9.9 \
    envsubst '${HOSTNAME} ${USERNAME} ${LOCALE} ${TIMEZONE} ${DISK} ${UNLOCK_MODE} ${SSH_PUBKEY_B64} ${STATIC_IP} ${GATEWAY} ${DNS}' \
      < "$TEMPLATE"
  )"
  [[ "$result" =~ "fr_FR.UTF-8" ]]
}

@test "template file exists and is non-empty" {
  [ -f "$TEMPLATE" ]
  [ -s "$TEMPLATE" ]
}

@test "template contains expected preseed directives" {
  [[ "$(cat "$TEMPLATE")" =~ "d-i debian-installer/locale" ]]
  [[ "$(cat "$TEMPLATE")" =~ "d-i netcfg/get_hostname" ]]
  [[ "$(cat "$TEMPLATE")" =~ "d-i passwd/username" ]]
}

# ── Installer network (#3818) ────────────────────────────────────────
# The installer's own netcfg step must be static when --static-ip is set;
# otherwise a host without DHCP stalls at "Configure the network".

RENDER=""

render_preseed() {
  RENDER="$(cd "$(dirname "$BATS_TEST_FILENAME")/../.." && pwd)/scripts/iso-builder/render-preseed.sh"
  HOSTNAME=test-host USERNAME=deploy LOCALE=en_US.UTF-8 TIMEZONE=UTC \
  DISK=/dev/sda UNLOCK_MODE=dropbear SSH_PUBKEY_B64=dGVzdA== \
  PRESEED_TEMPLATE="$TEMPLATE" \
  bash "$RENDER"
}

@test "static mode renders all six installer netcfg directives (/24)" {
  STATIC_IP=192.0.2.10/24 GATEWAY=192.0.2.1 DNS=9.9.9.9,149.112.112.112 \
    run render_preseed
  [ "$status" -eq 0 ]
  [[ "$output" =~ "d-i netcfg/disable_autoconfig boolean true" ]]
  [[ "$output" =~ "d-i netcfg/get_ipaddress string 192.0.2.10" ]]
  [[ "$output" =~ "d-i netcfg/get_netmask string 255.255.255.0" ]]
  [[ "$output" =~ "d-i netcfg/get_gateway string 192.0.2.1" ]]
  [[ "$output" =~ "d-i netcfg/get_nameservers string 9.9.9.9 149.112.112.112" ]]
  [[ "$output" =~ "d-i netcfg/confirm_static boolean true" ]]
}

@test "static mode renders each netcfg directive exactly once" {
  STATIC_IP=192.0.2.10/24 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -eq 0 ]
  [ "$(grep -c 'netcfg/disable_autoconfig' <<<"$output")" -eq 1 ]
  [ "$(grep -c 'netcfg/get_ipaddress' <<<"$output")" -eq 1 ]
  [ "$(grep -c 'netcfg/confirm_static' <<<"$output")" -eq 1 ]
}

@test "static mode derives the netmask for /25 and /32" {
  STATIC_IP=192.0.2.10/25 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -eq 0 ]
  [[ "$output" =~ "d-i netcfg/get_netmask string 255.255.255.128" ]]
  STATIC_IP=192.0.2.10/32 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -eq 0 ]
  [[ "$output" =~ "d-i netcfg/get_netmask string 255.255.255.255" ]]
}

@test "static mode never falls back to DHCP and the address is not left as CIDR" {
  STATIC_IP=192.0.2.10/24 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "disable_autoconfig boolean false" ]]
  [[ ! "$output" =~ "netcfg/get_ipaddress string 192.0.2.10/" ]]
  # preserves the remaining installer behaviour
  [[ "$output" =~ "d-i netcfg/choose_interface select auto" ]]
  [[ "$output" =~ "d-i netcfg/get_hostname string test-host" ]]
}

@test "dhcp mode renders no static netcfg directives" {
  STATIC_IP=dhcp GATEWAY= DNS=9.9.9.9 run render_preseed
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "netcfg/disable_autoconfig" ]]
  [[ ! "$output" =~ "netcfg/get_ipaddress" ]]
  [[ ! "$output" =~ "netcfg/get_netmask" ]]
  [[ ! "$output" =~ "netcfg/get_gateway" ]]
  [[ ! "$output" =~ "netcfg/get_nameservers" ]]
  [[ ! "$output" =~ "netcfg/confirm_static" ]]
  [[ "$output" =~ "d-i netcfg/choose_interface select auto" ]]
}

@test "rendered preseed leaves no unreplaced placeholders in either mode" {
  STATIC_IP=192.0.2.10/24 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -eq 0 ]
  ! grep -qP '\$\{[A-Z_0-9]+\}' <<<"$output"
  STATIC_IP=dhcp GATEWAY= DNS=9.9.9.9 run render_preseed
  [ "$status" -eq 0 ]
  ! grep -qP '\$\{[A-Z_0-9]+\}' <<<"$output"
}

@test "static mode rejects malformed or incomplete values" {
  STATIC_IP=192.0.2.10 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -ne 0 ]
  STATIC_IP=192.0.2.10/33 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -ne 0 ]
  STATIC_IP=999.0.2.10/24 GATEWAY=192.0.2.1 DNS=9.9.9.9 run render_preseed
  [ "$status" -ne 0 ]
  STATIC_IP=192.0.2.10/24 GATEWAY= DNS=9.9.9.9 run render_preseed
  [ "$status" -ne 0 ]
  STATIC_IP=192.0.2.10/24 GATEWAY=notanip DNS=9.9.9.9 run render_preseed
  [ "$status" -ne 0 ]
  STATIC_IP=192.0.2.10/24 GATEWAY=192.0.2.1 DNS= run render_preseed
  [ "$status" -ne 0 ]
  STATIC_IP=192.0.2.10/24 GATEWAY=192.0.2.1 DNS=9.9.9.9,bogus run render_preseed
  [ "$status" -ne 0 ]
}

@test "builder image ships render-preseed.sh and build-inside.sh calls it" {
  root="$(cd "$(dirname "$BATS_TEST_FILENAME")/../.." && pwd)"
  grep -q '^COPY render-preseed.sh /usr/local/share/llamenos-iso/render-preseed.sh' "$root/scripts/iso-builder/Dockerfile"
  grep -q 'llamenos-iso/render-preseed.sh' "$root/scripts/iso-builder/build-inside.sh"
}
