#!/bin/sh
# Start Kamailio with a TLS certificate in place.
#
# The TLS listener (kamailio.cfg listen=tls:…:5061) needs a certificate and a
# key. Kamailio is the SIP edge in the full deployment — asterisk publishes no
# ports — so this is the certificate a volunteer's client actually verifies,
# and the one whose public trust anchor the app publishes in
# /api/telephony/sip-token. sip-tls-cert.sh generates it (covering every name
# in SIP_TLS_SANS, since the client checks the hostname too) and exports that
# anchor. A missing openssl leaves the TLS listener unbound and Kamailio still
# serves UDP/TCP.
#
# CONFIGURABLE PATHS
#
#   KAMAILIO_TLS_CERT_FILE  certificate PEM         (default /etc/kamailio/cert.pem)
#   KAMAILIO_TLS_KEY_FILE   private key PEM         (default: same file as the
#                                                    certificate — a combined
#                                                    cert+key PEM)
#
# The defaults reproduce the previous hardcoded behaviour byte for byte. Point
# them at a real certificate to serve one instead — in particular at the
# Let's Encrypt material Caddy already holds for DOMAIN, which is the
# encouraged production arrangement:
#
#   KAMAILIO_TLS_CERT_FILE=/etc/llamenos/sip-tls/certificates/\
#     acme-v02.api.letsencrypt.org-directory/<domain>/<domain>.crt
#   KAMAILIO_TLS_KEY_FILE=…/<domain>.key
#   SIP_TLS_CA_FILE=            # publish no anchor; the chain is public
#
# See .env.example ("Telephony: SIP TLS trust") for the full recipe, including
# the read-only mount and why a renewal needs `kamcmd tls.reload`.
#
# tls.cfg is RENDERED, not mounted: it holds the two paths literally and has no
# variable expansion of its own, so the values can only reach Kamailio by
# substitution. /etc/kamailio is the image's own directory (only individual
# files are bind-mounted into it), so writing there is fine.
set -eu

cert_file="${KAMAILIO_TLS_CERT_FILE:-/etc/kamailio/cert.pem}"
key_file="${KAMAILIO_TLS_KEY_FILE:-$cert_file}"

/bin/sh /usr/local/share/llamenos/sip-tls-cert.sh \
  "$cert_file" \
  "$key_file" \
  "${SIP_TLS_ANCHOR_OUT:-/var/lib/llamenos/sip-tls/kamailio.pem}"

# Substitution is done with `sed` rather than `envsubst`: the pinned image
# ships no gettext-base, and a missing envsubst would silently emit a tls.cfg
# with empty paths. The `|` delimiter keeps absolute paths readable, and paths
# containing `|` are not a case worth supporting.
template=/usr/local/share/llamenos/tls.cfg.template
rendered=/etc/kamailio/tls.cfg
sed -e "s|@KAMAILIO_TLS_CERT_FILE@|${cert_file}|g" \
    -e "s|@KAMAILIO_TLS_KEY_FILE@|${key_file}|g" \
    "$template" >"$rendered"
chmod 644 "$rendered"
echo "llamenos-sip-tls: Kamailio TLS certificate=$cert_file key=$key_file" >&2

# ── Listeners ───────────────────────────────────────────────────────────────
#
# kamailio.cfg `include_file`s this. Every listener carries an `advertise`
# address, because Kamailio writes the listener's address into Record-Route and
# Path, and a wildcard bind advertises "0.0.0.0": the client then addresses its
# ACK/BYE to 0.0.0.0:5061 (its own loopback on Linux), TLS verification fails
# against a certificate with no such name, and no dialog completes (#3013).
#
#   SIP_EDGE_ADVERTISE  host[:port] a CLIENT dials for TLS — the name or address
#                       on the certificate (SIP_TLS_SANS), and the PUBLISHED
#                       port, which is not 5061 when compose maps it elsewhere.
#                       Default: the first SIP_TLS_SANS entry, port
#                       SIP_EDGE_TLS_PUBLISHED_PORT (default 5061).
#   SIP_PBX_ADVERTISE   host[:port] the PBX and carriers dial for UDP/TCP 5060:
#                       the name Kamailio has on the network they share.
#                       Default: kamailio:5060.
#
# With no usable value Kamailio does not start, rather than start on a wildcard
# advertisement that looks fine and breaks every call.
edge="${SIP_EDGE_ADVERTISE:-}"
if [ -z "$edge" ]; then
  first_san="${SIP_TLS_SANS%%,*}"
  first_san="$(printf '%s' "$first_san" | tr -d ' ')"
  [ -n "$first_san" ] && edge="${first_san}:${SIP_EDGE_TLS_PUBLISHED_PORT:-5061}"
fi
pbx="${SIP_PBX_ADVERTISE:-kamailio:5060}"
case "$edge" in
  ''|0.0.0.0*|*://*|*' '*) echo "llamenos-sip-edge: SIP_EDGE_ADVERTISE='$edge' is not a usable client-facing host[:port]" >&2; exit 1 ;;
esac
case "$pbx" in
  ''|0.0.0.0*|*://*|*' '*) echo "llamenos-sip-edge: SIP_PBX_ADVERTISE='$pbx' is not a usable host[:port]" >&2; exit 1 ;;
esac
# host[:port] -> host and port, each defaulted. IPv6 literals are not supported
# here (the stack is IPv4).
edge_host="${edge%%:*}"; edge_port=5061
case "$edge" in *:*) edge_port="${edge#*:}" ;; esac
pbx_host="${pbx%%:*}"; pbx_port=5060
case "$pbx" in *:*) pbx_port="${pbx#*:}" ;; esac
{
  echo "listen=udp:0.0.0.0:5060 advertise ${pbx_host}:${pbx_port}"
  echo "listen=tcp:0.0.0.0:5060 advertise ${pbx_host}:${pbx_port}"
  echo "listen=tls:0.0.0.0:5061 advertise ${edge_host}:${edge_port}"
  # Without an alias a request addressed to the advertised name is not
  # "myself", so loose_route() will not consume a Route naming it.
  echo "alias=${edge_host}"
  echo "alias=${pbx_host}"
} >/etc/kamailio/listen.cfg
chmod 644 /etc/kamailio/listen.cfg
echo "llamenos-sip-edge: clients dial tls ${edge_host}:${edge_port}; PBX dials ${pbx_host}:${pbx_port}" >&2

# ── Carrier sources ─────────────────────────────────────────────────────────
#
# The edge is where a carrier is authenticated (kamailio.cfg route[CARRIER]): an
# initial request on UDP/TCP 5060 is relayed to the PBX only if it comes from the
# PBX or from an address listed here, and a carrier's request is stamped with the
# header the PBX identifies the trunk by. Behind this proxy the PBX only ever
# sees Kamailio's own address, so it cannot make that call itself.
#
#   SIP_CARRIER_SOURCES  comma- or space-separated source addresses of the
#                        carrier: IPv4 addresses, IPv4 CIDRs, or hostnames
#                        (resolved ONCE, when the edge starts — prefer addresses
#                        in production; a carrier that changes its addresses
#                        needs the edge restarted). The SAME list the operator
#                        names as `inboundMatch` when it creates the SIP trunk.
#                        Never the edge or the PBX itself, and never a prefix
#                        shorter than /8: that is "everyone".
#
# Empty = no carrier is accepted, and the trunk takes no call. A malformed entry
# stops Kamailio rather than start with a list nobody wrote; a hostname that does
# not resolve is skipped with a warning, so a DNS outage does not take the
# client edge down with it (the carrier fails closed).
carrier_list=/etc/kamailio/carrier-addresses.list
carrier_count=0
{
  echo "# Generated by kamailio-entrypoint.sh from SIP_CARRIER_SOURCES. Do not edit."
  echo "# groupid address netmask port tag — group 1 is the carrier (kamailio.cfg)"
} >"$carrier_list.tmp"
is_octets() {
  # four dot-separated decimal octets, each 0-255
  _oldifs="$IFS"; IFS=.; set -- $1; IFS="$_oldifs"
  [ "$#" -eq 4 ] || return 1
  for _o in "$@"; do
    case "$_o" in ''|*[!0-9]*) return 1 ;; esac
    [ "${#_o}" -le 3 ] && [ "$_o" -le 255 ] || return 1
  done
}
add_carrier() {
  echo "1 $1 $2 0 carrier" >>"$carrier_list.tmp"
  carrier_count=$((carrier_count + 1))
}
for entry in $(printf '%s' "${SIP_CARRIER_SOURCES:-}" | tr ',' ' '); do
  addr="${entry%%/*}"
  mask=32
  case "$entry" in */*) mask="${entry#*/}" ;; esac
  case "$mask" in ''|*[!0-9]*) echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry' has a bad prefix length" >&2; exit 1 ;; esac
  if [ "$mask" -lt 8 ] || [ "$mask" -gt 32 ]; then
    echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry': the prefix length must be 8-32 (a shorter prefix is every address, not a carrier)" >&2
    exit 1
  fi
  if is_octets "$addr"; then
    case "$addr" in 0.*|127.*) echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry' is not a carrier address" >&2; exit 1 ;; esac
    add_carrier "$addr" "$mask"
    continue
  fi
  case "$entry" in */*) echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry': a CIDR must be an IPv4 network" >&2; exit 1 ;; esac
  # Digits and dots that are not four octets are a mistyped address, not a hostname.
  case "$addr" in *[!0-9.]*) ;; *) echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry' is neither an IPv4 address nor a hostname" >&2; exit 1 ;; esac
  case "$addr" in *[!A-Za-z0-9.-]*|.*|-*) echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry' is neither an IPv4 address nor a hostname" >&2; exit 1 ;; esac
  # The edge and the PBX are never the carrier: naming either would make
  # everything they relay (or everything that can reach them) the trunk.
  case "$addr" in kamailio|asterisk|localhost|"$pbx_host"|"$edge_host") echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry' names the edge or the PBX, which is never a carrier" >&2; exit 1 ;; esac
  resolved="$(getent ahostsv4 "$addr" 2>/dev/null | awk '{print $1}' | sort -u)"
  if [ -z "$resolved" ]; then
    echo "llamenos-sip-edge: WARNING: carrier host '$addr' does not resolve; it is NOT accepted" >&2
    continue
  fi
  for ip in $resolved; do
    case "$ip" in 0.*|127.*) echo "llamenos-sip-edge: SIP_CARRIER_SOURCES entry '$entry' resolves to $ip, which is not a carrier address" >&2; exit 1 ;; esac
    add_carrier "$ip" 32
  done
done
mv "$carrier_list.tmp" "$carrier_list"
chmod 644 "$carrier_list"
echo "llamenos-sip-edge: $carrier_count carrier source address(es) accepted on 5060 from SIP_CARRIER_SOURCES" >&2

# The image's own command (compose clears CMD when it overrides the entrypoint),
# its output filtered as below.
# ── Log hygiene (#1173) ─────────────────────────────────────────────────────
#
# A log line that says where a client connected from is a record of who was
# reachable, from where, and when — what the adversaries here seize or subpoena.
# kamailio.cfg writes none (no log statement prints a source address), but the
# daemon itself does, at WARNING and ERROR where it cannot be turned off without
# turning off the errors an operator needs:
#
#   WARNING: <core> tcp_do_connect(): <client address>:<port>: could not find ...
#   ERROR:   tls tls_h_read_f(): src addr: <client address>:<port>
#
# A client reaching the edge over IPv6 is logged the same way. Kamailio's tls module
# writes it with its port run on, unbracketed (`src addr: fd00:3789:1::3:33808`,
# measured against the pinned image), which cannot be told from a further address
# group; other lines may bracket it (`[2001:db8::1]:port`).
#
# So the daemon's output goes through a filter that replaces every IPv4 address
# (0.0.0.0, the wildcard it binds, excepted) and every IPv6 address (full,
# `::`-compressed, loopback; the `[::]` wildcard holds no address and is kept) with
# <addr>. IPv4 ports and everything else are kept; the IPv6 expression takes the
# whole token, so an unbracketed IPv6 client's port goes with its address. It is
# applied after the IPv4 one, so an IPv4-mapped `::ffff:a.b.c.d` loses both halves.
# Through a FIFO rather than a pipe, so that Kamailio is still
# this process (`exec`): it is PID 1 and takes the container's signals itself.
# The filter ends when the daemon does, because the FIFO closes.
# sip-edge-state.test.ts runs this exact expression.
log_fifo=/tmp/kamailio-log.fifo
rm -f "$log_fifo"
mkfifo "$log_fifo"
sed -u -E -e 's/\b0\.0\.0\.0\b/@wildcard@/g' \
  -e 's/\b[0-9]{1,3}(\.[0-9]{1,3}){3}\b/<addr>/g' \
  -e 's/@wildcard@/0.0.0.0/g' \
  -e 's/([0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]+|(([0-9A-Fa-f]{1,4}:){1,7}|:)(:[0-9A-Fa-f]{1,4}){1,7}[0-9A-Fa-f]*|([0-9A-Fa-f]{1,4}:){1,7}:/<addr>/g' <"$log_fifo" &

exec kamailio -DD -E -m "${SHM_MEMORY:-64}" -M "${PKG_MEMORY:-8}" -f /etc/kamailio/kamailio.cfg >"$log_fifo" 2>&1
