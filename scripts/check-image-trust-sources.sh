#!/usr/bin/env bash
# scripts/check-image-trust-sources.sh — a Bun image must verify TLS against its selected
# root bundle, not also against the distro's certificate directory (#3543).
#
# Usage: scripts/check-image-trust-sources.sh <image>
#
# scripts/check-image-trust-store.sh judges a Bun service by its effective default roots.
# That is only the whole answer if nothing else feeds the store. Bun 1.4 also trusts, by
# default, whatever OpenSSL's default paths hold ($SSL_CERT_FILE, else /etc/ssl/cert.pem,
# and the hashed directory $SSL_CERT_DIR, else /etc/ssl/certs). The images select one
# current bundle explicitly; an accidental fallback to Debian would add every root the
# distro still ships after Mozilla dropped it.
#
# This asks the running runtime rather than reading its configuration: a throwaway CA is
# planted where the distro keeps roots, a server holding a certificate it signed listens
# inside the container, and fetch, WebSocket and node:tls connect to it with no network.
#
#   1. As the image ships:                every client MUST refuse.
#   2. With SSL_CERT_DIR=/etc/ssl/certs:  every client MUST accept (the planted CA is a
#                                         real trust source here, so 1 can fail).
#   3. With NODE_EXTRA_CA_CERTS:          every client MUST accept (the chain is sound, and
#                                         an operator can still add a private CA).
#   4. With SSL_CERT_FILE=throwaway CA:   every client MUST refuse a public SwissSign chain.
#                                         This proves the shipped BUN_OPTIONS still exclude
#                                         Bun's compiled-in SwissSign root, not just the distro.
#
# A network, DNS, timeout, expiry or hostname error is never a refusal in any case.
#
# Needs: docker, openssl. The fourth case needs outbound network access.
set -euo pipefail

self_test=0
if [ "${1:-}" = '--self-test' ]; then
  if [ $# -ne 1 ]; then
    echo "usage: $0 --self-test" >&2
    exit 2
  fi
  self_test=1
  image=''
elif [ $# -ne 1 ]; then
  echo "usage: $0 <image>" >&2
  exit 2
else
  image=$1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -subj '/CN=trust-source-probe-ca' -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -subj '/CN=localhost' -keyout "$work/leaf.key" -out "$work/leaf.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n' > "$work/leaf.ext"
openssl x509 -req -in "$work/leaf.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -set_serial 1 \
  -days 1 -extfile "$work/leaf.ext" -out "$work/leaf.pem" 2>/dev/null
hash=$(openssl x509 -in "$work/ca.pem" -noout -subject_hash)

# One "<client> accepted|refused" line per client. Anything that is not an untrusted-issuer
# failure is thrown: "could not connect", expiry and hostname mismatches must never read as
# proof that a root was excluded.
cat > "$work/probe.mjs" <<'EOF'
import { readFileSync } from 'node:fs'
import tls from 'node:tls'

const isCertificateVerificationError = (error) =>
  /UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|unable to verify|unable to get (?:local )?issuer|CERTIFICATE_VERIFY_FAILED|certificate verify failed/i.test(
    `${error?.code ?? ''} ${error?.message ?? error}`,
  )

if (process.env.TRUST_PROBE_SELF_TEST === '1') {
  const verificationErrors = [
    Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }),
    Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }),
    new Error('certificate verify failed'),
  ]
  const otherErrors = [
    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    new Error('fetch failed'),
    new Error('The operation timed out'),
    Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
    Object.assign(new Error('hostname mismatch'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
  ]
  for (const error of verificationErrors) {
    if (!isCertificateVerificationError(error)) throw new Error(`misclassified verification error: ${error}`)
  }
  for (const error of otherErrors) {
    if (isCertificateVerificationError(error)) throw new Error(`misclassified non-verification error: ${error}`)
  }
  console.log('certificate-failure classification: OK')
} else {
  const publicUrl = process.env.TRUST_PROBE_URL
  let server
  if (!publicUrl) {
    server = Bun.serve({
      hostname: 'localhost',
      port: 0,
      tls: { cert: readFileSync('/probe/leaf.pem', 'utf8'), key: readFileSync('/probe/leaf.key', 'utf8') },
      fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response('ok')),
      websocket: { message() {} },
    })
  }
  const url = publicUrl ?? `https://localhost:${server.port}/`
  const { hostname, port } = new URL(url)

  const clients = {
    fetch: () => fetch(url),
    WebSocket: () =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(url.replace('https:', 'wss:'))
        socket.onopen = () => resolve(socket.close())
        socket.onerror = (event) => reject(event.error ?? new Error(event.message))
      }),
    'node:tls': () =>
      new Promise((resolve, reject) => {
        const socket = tls.connect({ host: hostname, port: Number(port || 443), servername: hostname }, () =>
          resolve(socket.end()),
        )
        socket.on('error', reject)
      }),
  }

  try {
    for (const [name, connect] of Object.entries(clients)) {
      try {
        await connect()
        console.log(`${name} accepted`)
      } catch (error) {
        if (!isCertificateVerificationError(error)) throw error
        console.log(`${name} refused`)
      }
    }
  } finally {
    await server?.stop(true)
  }
}
EOF

if [ "$self_test" -eq 1 ]; then
  TRUST_PROBE_SELF_TEST=1 bun "$work/probe.mjs"
  exit
fi

chmod 755 "$work"
# Throwaway key, generated above, deleted on exit; the image's unprivileged user reads it.
chmod 644 "$work"/*

failures=0

# expect <accepted|refused> <what this run shows> <local|public> [extra docker run arguments...]
expect() {
  local want=$1 label=$2 mode=$3 out
  shift 3
  local network=(--network none)
  local environment=()
  if [ "$mode" = public ]; then
    network=()
    # Keep the image's BUN_OPTIONS and SSL_CERT_DIR. Replacing only the file leaves the
    # throwaway CA plus any compiled-in roots: accepting this chain exposes the latter.
    environment=(-e SSL_CERT_FILE=/probe/ca.pem -e "TRUST_PROBE_URL=$public_url")
  fi
  echo "   $label: every client must be $want"
  if ! out=$(docker run --rm "${network[@]}" --entrypoint bun \
    -v "$work:/probe:ro" \
    -v "$work/ca.pem:/etc/ssl/certs/$hash.0:ro" \
    -v "$work/ca.pem:/etc/ssl/cert.pem:ro" \
    "${environment[@]}" "$@" "$image" /probe/probe.mjs); then
    echo "  FAIL: the probe did not run to completion"
    failures=$((failures + 1))
    return
  fi
  printf '%s\n' "$out" | sed 's/^/     /'
  if [ "$(printf '%s\n' "$out" | grep -c " $want\$")" -ne 3 ]; then
    echo "  FAIL: $label: expected all three clients to be $want"
    failures=$((failures + 1))
  fi
}

public_url='https://www.swisssign.com/'
echo "== $image (trust sources)"
expect refused 'CA planted in the distro store, image as shipped' local
expect accepted 'control: the distro directory switched back on' local -e SSL_CERT_DIR=/etc/ssl/certs
expect accepted 'control: operator adds the CA with NODE_EXTRA_CA_CERTS' local -e NODE_EXTRA_CA_CERTS=/probe/ca.pem
expect refused "public SwissSign Gold CA - G2 chain ($public_url), only the throwaway CA selected" public

if [ "$failures" -gt 0 ]; then
  echo "== $image: $failures failure(s)"
  exit 1
fi
echo "== $image: OK"
