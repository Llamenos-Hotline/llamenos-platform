# Set by BuildKit to the architecture being built (amd64/arm64); selects the
# per-architecture runtime stage at the bottom (see "simdutf kernel pin").
ARG TARGETARCH

# Builder and runtime are the same Bun release, pinned to the same image and
# digest as deploy/docker/Dockerfile's `deps` stage, and to the SAME Bun version
# as .mise.toml and every workflow's bun-version pin (#3865) — see that stage;
# scripts/ci/bun-version-pins.test.ts fails on any divergence.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS base
WORKDIR /app

# Install dependencies
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Copy source code (exclude test files via .dockerignore)
COPY src/ src/
COPY tsconfig.json tsconfig.build.json ./

# Type check (build config excludes test files)
RUN bunx tsc --noEmit --project tsconfig.build.json

# Build
RUN bun build src/index.ts --outdir dist --target bun

# Debian archive state: the cache key for the security upgrade below. Same
# mechanism as deploy/docker/Dockerfile's `debian-archive-state` stage (#2564):
# a cached `apt-get upgrade` layer never re-runs, so the mount of these signed
# release files is what makes it re-run when Debian publishes a fix.
FROM scratch AS debian-archive-state
ADD https://deb.debian.org/debian/dists/trixie/InRelease /trixie.InRelease
ADD https://deb.debian.org/debian/dists/trixie-updates/InRelease /trixie-updates.InRelease
ADD https://deb.debian.org/debian-security/dists/trixie-security/InRelease /trixie-security.InRelease

# BuildKit re-fetches these on each build so a rebuild picks up Mozilla removals.
# The runtime stage verifies the published checksum before selecting this bundle.
FROM scratch AS mozilla-root-store
ADD --chmod=0644 https://curl.se/ca/cacert.pem /cacert.pem
ADD https://curl.se/ca/cacert.pem.sha256 /cacert.pem.sha256

# Production stage.
#
# The runtime selects a current Mozilla bundle below for WORKER_WEBHOOK_URL, ARI and
# Kamailio JSON-RPC whenever an operator points them at https://. Bun 1.3.5 still
# trusted emSign ECC Root CA - G3 and accepted chains through the eMudhra intermediates
# whose private keys were disclosed on 2026-10-20 (#2582); 1.4.5 drops that root.
# Dependabot watches this directory; both trust-store scripts verify the result.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS runtime-base
WORKDIR /app

# Outstanding Debian security updates on top of the pinned base, as in
# deploy/docker/Dockerfile's app-base, plus espeak-ng for local TTS support
# (used when TTS_ENGINE=espeak).
RUN --mount=type=bind,from=debian-archive-state,target=/run/debian-archive-state \
    . /etc/os-release \
    && { [ "$VERSION_CODENAME" = trixie ] \
         || { echo "base is Debian $VERSION_CODENAME; update the debian-archive-state suites" >&2; exit 1; }; } \
    && apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends espeak-ng \
    && rm -rf /var/lib/apt/lists/*

COPY --from=base /app/dist/ dist/
COPY --from=base /app/package.json ./

# Shared environment variables (set at runtime)
ENV PBX_TYPE=asterisk
ENV BRIDGE_HOST=0.0.0.0
ENV BRIDGE_PORT=3000

# Asterisk defaults (override at runtime for other PBX types)
ENV ARI_URL=ws://asterisk:8088/ari/events
ENV ARI_REST_URL=http://asterisk:8088/ari
ENV ARI_USERNAME=llamenos
# ARI_PASSWORD must be set at runtime — no default (CWE-798)

# FreeSWITCH defaults (used when PBX_TYPE=freeswitch)
ENV ESL_HOST=freeswitch
ENV ESL_PORT=8021
# ESL_PASSWORD must be set at runtime

# Kamailio defaults (used when PBX_TYPE=kamailio)
ENV KAMAILIO_JSONRPC_URL=http://kamailio:5060/jsonrpc

# Worker/bridge secrets — must be set at runtime
# WORKER_WEBHOOK_URL=http://app:3000
# BRIDGE_SECRET=<random>

ENV STASIS_APP=llamenos

# Bun 1.4.5 and 1.5.0 still bundle roots Mozilla removed in December 2026.
# --use-openssl-ca excludes those bundled roots; select the verified current
# Mozilla bundle instead of Debian's deliberately stable one (#3543).
# A private CA goes in NODE_EXTRA_CA_CERTS. Both trust-store scripts verify this.
COPY --from=mozilla-root-store /cacert.pem /etc/ssl/llamenos-mozilla-roots.pem
COPY --from=mozilla-root-store /cacert.pem.sha256 /tmp/cacert.pem.sha256
RUN expected=$(awk '{print $1}' /tmp/cacert.pem.sha256) \
    && printf '%s  %s\n' "$expected" /etc/ssl/llamenos-mozilla-roots.pem | sha256sum -c - \
    && rm /tmp/cacert.pem.sha256
ENV BUN_OPTIONS=--use-openssl-ca \
    SSL_CERT_FILE=/etc/ssl/llamenos-mozilla-roots.pem \
    SSL_CERT_DIR=/nonexistent

# Drop root (#2152). This process holds ARI_PASSWORD and BRIDGE_SECRET and can
# fetch call recordings; with docker userns-remap off by default, container uid 0
# is host uid 0. The oven/bun base ships an unprivileged `bun` user. Nothing is
# written under /app at runtime and the bridge binds 3000 (> 1024), so nothing
# needs root; dist/ is root-owned and world-readable, which is all it needs.
USER bun

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://localhost:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["bun", "run", "dist/index.js"]

# simdutf kernel pin: Bun >= 1.4 picks its base64/UTF-8 kernel from CPUID and
# ships no scalar fallback, so on a VPS whose virtual CPU model hides SSE4.2
# (kvm64/qemu64) base64 and non-ASCII text silently come back empty — the
# BRIDGE_SECRET HMAC and every webhook body among them. Same pin, same
# reasoning and same exit condition as the "simdutf kernel pin" block in
# deploy/docker/Dockerfile.
FROM runtime-base AS runtime-amd64
ENV SIMDUTF_FORCE_IMPLEMENTATION=westmere

FROM runtime-base AS runtime-arm64

FROM runtime-${TARGETARCH}
