# Set by BuildKit to the architecture being built (amd64/arm64); selects the
# per-architecture runtime stage at the bottom (see "simdutf kernel pin").
ARG TARGETARCH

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

# The production runtime, pinned to the SAME image and digest as
# deploy/docker/Dockerfile's `app-base`, and to the SAME Bun version as
# .mise.toml and every workflow's bun-version pin (#3865) — see that file's
# `deps` stage; scripts/ci/bun-version-pins.test.ts fails on any divergence.
#
# The runtime selects a current Mozilla bundle below. Bun 1.3.5 still trusted
# emSign ECC Root CA - G3 and accepted chains through the eMudhra intermediates
# whose private keys were disclosed on 2026-10-20 (#2582); 1.4.5 drops that root.
# Dependabot watches this directory; both trust-store scripts verify the result.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS runtime-base
# Outstanding Debian security updates on top of the pinned base, as in
# deploy/docker/Dockerfile's app-base.
RUN --mount=type=bind,from=debian-archive-state,target=/run/debian-archive-state \
    . /etc/os-release \
    && { [ "$VERSION_CODENAME" = trixie ] \
         || { echo "base is Debian $VERSION_CODENAME; update the debian-archive-state suites" >&2; exit 1; }; } \
    && apt-get update && apt-get upgrade -y \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY tsconfig.json ./
COPY src/ ./src/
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
# Drop root (#2152). This process holds the bearer token, the at-rest key and
# DATABASE_URL; with docker userns-remap off by default, container uid 0 is host
# uid 0. The oven/bun base ships an unprivileged `bun` user. The sidecar writes
# nothing to disk (state lives in PostgreSQL) and binds 3100 (> 1024), so
# root-owned, world-readable files under /app are all it needs.
USER bun
EXPOSE 3100
CMD ["bun", "run", "src/index.ts"]

# simdutf kernel pin: Bun >= 1.4 picks its base64/UTF-8 kernel from CPUID and
# ships no scalar fallback, so on a VPS whose virtual CPU model hides SSE4.2
# (kvm64/qemu64) every base64 encode returns empty — postgres.js's SCRAM proof
# among them. Same pin, same reasoning and same exit condition as the
# "simdutf kernel pin" block in deploy/docker/Dockerfile.
FROM runtime-base AS runtime-amd64
ENV SIMDUTF_FORCE_IMPLEMENTATION=westmere

FROM runtime-base AS runtime-arm64

FROM runtime-${TARGETARCH}
