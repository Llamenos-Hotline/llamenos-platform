# Multi-stage Dockerfile for Llamenos (Bun self-hosted mode)
#
# Builds:
#   Stage 1: Install JS dependencies
#   Stage 2: Build Rust crypto library (.so) for bun:ffi
#   Stage 3 (`app`): Production image (API-only — desktop clients connect to this);
#     `app-base` plus a per-arch runtime pin (`app-amd64` / `app-arm64`)
#   Stage 4-6 (`static`): Caddy image for docker-compose.production.yml's
#     `caddy` service (built SPA + custom rate-limiting Caddy binary)
#
# EVERY consumer of this file MUST pass an explicit stage (`--target` /
# compose `build.target` / build-push-action `target:`). Docker builds the
# LAST stage when none is given, and that is `static` (Caddy) — not `app`.
# Call sites: deploy/docker/docker-compose.yml (app), docker-compose.production.yml
# (caddy), .github/workflows/{docker,release,ci,security-audit}.yml.
#
# Bun runs TypeScript natively — no esbuild transpilation step needed.

# Set automatically by BuildKit to the architecture being built (amd64/arm64).
# Declared in global scope so the `app` alias stage below can select the
# per-architecture runtime variant (see "simdutf kernel pin").
ARG TARGETARCH

# Stage 1: Install runtime deps
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS deps
# One Bun version everywhere (#3865): this runtime base, .mise.toml and CI's
# installer (.github/actions/setup-bun) pin the SAME version, enforced by
# scripts/ci/bun-version-pins.test.ts. Tests run on the Bun that ships.
# Digest pinned; refresh it with scripts/update-image-digests.sh and bump
# every pin together in one PR.
WORKDIR /app
COPY package.json bun.lock ./
# The lockfile names these (`patchedDependencies`); the install fails without them.
COPY scripts/ci/patches/ scripts/ci/patches/
# Copy workspace package.json stubs so bun can resolve the workspace graph from the
# lockfile. Without these, --frozen-lockfile fails because the lockfile references
# workspace packages. Without the lockfile, some @aws-sdk versions freshly downloaded
# from npm carry workspace:^ refs for @smithy deps, which fail to resolve in a non-monorepo
# Docker context. Using --frozen-lockfile with these stubs avoids re-resolution entirely.
COPY packages/crypto/package.json packages/crypto/package.json
COPY packages/i18n/package.json packages/i18n/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/test-specs/package.json packages/test-specs/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY src/client/package.json src/client/package.json
COPY site/package.json site/package.json
COPY scripts/ci/check-server-production-deps.ts scripts/ci/check-server-production-deps.ts
# The marketing site and bundled client share the lockfile but are not server
# runtime workspaces. Peer-only packages are omitted so an optional tooling peer
# cannot re-enter through a retained runtime package. The guard measures and
# checks the installed tree used by the final image, not just the manifests.
RUN bun install --frozen-lockfile --production --ignore-scripts --omit=peer \
    --filter '!llamenos-site' --filter '!@llamenos/client' \
    && bun scripts/ci/check-server-production-deps.ts /app/node_modules

# Stage 2: Build Rust crypto FFI (.so)
FROM rust:1-slim@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578 AS rust-builder
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY packages/crypto/ packages/crypto/
RUN cargo build --release --manifest-path packages/crypto/Cargo.toml --features server \
    && mkdir -p packages/crypto/dist/server \
    && cp packages/crypto/target/release/libllamenos_core.so packages/crypto/dist/server/

# Debian archive state — the cache key for `apt-get upgrade` below (#2564).
# A RUN layer is cached on its command text and parent layer alone, so once
# BuildKit has cached the upgrade (locally, or in CI's gha cache) it never
# re-runs: the archive gains a fix, the layer still holds the old package, and
# image-scan stays red on a vulnerability the Dockerfile already "upgrades"
# away (zlib1g 1:1.3.dfsg+really1.3.1-1+b1 → +deb13u1). BuildKit re-fetches a
# remote ADD on every build and keys it on the CONTENT, so mounting these
# signed release files into the upgrade step re-runs it exactly when Debian
# publishes to one of the suites the base image's apt sources name, and keeps
# it cached otherwise. The suite list must match the base image's sources —
# the upgrade step asserts the codename, so a base-image move to a new Debian
# release fails the build instead of keying on a dead suite.
FROM scratch AS debian-archive-state
ADD https://deb.debian.org/debian/dists/trixie/InRelease /trixie.InRelease
ADD https://deb.debian.org/debian/dists/trixie-updates/InRelease /trixie-updates.InRelease
ADD https://deb.debian.org/debian-security/dists/trixie-security/InRelease /trixie-security.InRelease

# BuildKit re-fetches these on each build so a rebuild picks up Mozilla removals.
# The runtime stage verifies the published checksum before selecting this bundle.
FROM scratch AS mozilla-root-store
ADD --chmod=0644 https://curl.se/ca/cacert.pem /cacert.pem
ADD https://curl.se/ca/cacert.pem.sha256 /cacert.pem.sha256

# Stage 3: Production
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS app-base
# Same Bun version as .mise.toml / CI (#3865) — see the `deps` stage comment;
# scripts/ci/bun-version-pins.test.ts fails on any divergence.

# Apply outstanding Debian security updates on top of the pinned base.
# The base digest above is the newest published for the `1.5.0-slim` tag, so a
# digest bump cannot pick these up: when Debian publishes a security update the
# upstream image lags it, and security-audit.yml's image-scan gate (fail on
# FIXABLE CRITICAL) goes red on a base the tag can't move off. Upgrading here
# rebases onto the current debian-security archive (this landed for perl-base
# 5.40.1-6 → 5.40.1-6+deb13u1: CVE-2026-13221, CVE-2026-42496, CVE-2026-8376).
# The `debian-archive-state` mount is what makes this re-run when the archive
# moves rather than once per cache lifetime — see that stage.
#
# espeak-ng is the one package added: the worker speaks every IVR prompt an
# operator did not upload on the self-hosted PBXs (IvrSpeechService, #1347),
# offline (ivr-speech/voices.ts lists the locales). ~30 MB; no recommends (no audio
# output devices — it only ever writes WAV to a pipe).
RUN --mount=type=bind,from=debian-archive-state,target=/run/debian-archive-state \
    . /etc/os-release \
    && { [ "$VERSION_CODENAME" = trixie ] \
         || { echo "base is Debian $VERSION_CODENAME; update the debian-archive-state suites" >&2; exit 1; }; } \
    && apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends espeak-ng \
    && rm -rf /var/lib/apt/lists/*

# Create non-root user. The ids are pinned because files outlive the image: the outage
# export volume (and the Ansible export directory) is owned by number, so an id that
# moved with a base-image change would leave the new container unable to write it.
# The Helm chart's runAsUser/runAsGroup/fsGroup must name these same numbers;
# deploy/docker/runtime-ids.sh reads them from the line below for the chart check
# (helm-validate.yml) and the image smoke, so keep this one `RUN` line's shape.
RUN groupadd -r -g 999 llamenos && useradd -r -u 999 -g llamenos -d /app -s /sbin/nologin llamenos

WORKDIR /app

# Copy runtime dependencies with correct ownership
COPY --chown=llamenos:llamenos package.json ./
COPY --chown=llamenos:llamenos --from=deps /app/node_modules/ node_modules/

# Copy source with correct ownership (Bun runs TS directly — no bundled output)
COPY --chown=llamenos:llamenos src/ src/
COPY --chown=llamenos:llamenos apps/worker/ apps/worker/
COPY --chown=llamenos:llamenos packages/shared/ packages/shared/
COPY --chown=llamenos:llamenos packages/i18n/ packages/i18n/
COPY --chown=llamenos:llamenos packages/protocol/ packages/protocol/
COPY --chown=llamenos:llamenos packages/crypto/package.json packages/crypto/package.json
COPY --chown=llamenos:llamenos packages/crypto/ffi.ts packages/crypto/ffi.ts
COPY --chown=llamenos:llamenos tsconfig.json ./

# Copy native crypto library from Rust build with correct ownership
COPY --chown=llamenos:llamenos --from=rust-builder /build/packages/crypto/dist/server/libllamenos_core.so packages/crypto/dist/server/

# Copy Drizzle SQL migrations + migration runner with correct ownership
COPY --chown=llamenos:llamenos drizzle/migrations/ drizzle/migrations/
COPY --chown=llamenos:llamenos scripts/run-migrations.ts scripts/run-migrations.ts
COPY --chown=llamenos:llamenos scripts/lib/migration-statements.ts scripts/lib/migration-statements.ts
# Pre-deploy migration safety gate, run from this image before it replaces the
# running one (deploy/ansible/playbooks/update.yml, --target): it judges exactly
# the migration files this image will apply. docs/runbooks/migrations.md.
COPY --chown=llamenos:llamenos scripts/check-migration-safety.ts scripts/check-migration-safety.ts
COPY --chown=llamenos:llamenos scripts/lib/migration-graph.ts scripts/lib/migration-graph.ts
# The destructive half of a reset release (#3068, #3263): the deploy runs it only
# after the gate above has printed `reset-release: pending` for an operator who
# acknowledged it. It refuses without --erase-all-application-data.
COPY --chown=llamenos:llamenos scripts/reset-app-database.ts scripts/reset-app-database.ts
# Startup invariant check for Bun's native text layer (run by the entrypoint)
COPY --chown=llamenos:llamenos scripts/verify-runtime.ts scripts/verify-runtime.ts
# Operator lookup: a provider's call id -> the ref our logs carry in its place (#2333)
COPY --chown=llamenos:llamenos scripts/provider-ref.ts scripts/provider-ref.ts
# The disaster recovery drill's one-shot check that the backed-up secrets open the
# backed-up data (deploy/ansible/playbooks/dr-test.yml, #2176). The notifier's cipher
# comes with it: its contacts are in the same database dump.
COPY --chown=llamenos:llamenos scripts/verify-backup-keys.ts scripts/verify-backup-keys.ts
COPY --chown=llamenos:llamenos signal-notifier/src/crypto.ts signal-notifier/src/crypto-labels.json signal-notifier/src/

# Copy entrypoint (runs migrations then starts the app)
COPY --chown=llamenos:llamenos deploy/docker/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Serve a minimal download page for browsers hitting the root URL
COPY --chown=llamenos:llamenos deploy/docker/download-page/ public/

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

# Mount point of the outage export (OUTAGE_EXPORT_DIR, #2170). A fresh named volume
# takes its ownership from this directory; without it the volume is root's and the app,
# whose root filesystem is read-only, could write nowhere.
RUN install -d -o llamenos -g llamenos /var/lib/llamenos/outage-export

# Switch to non-root user
USER llamenos

# Environment defaults
ENV PLATFORM=bun \
    PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD bun -e "fetch('http://localhost:3000/api/health/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))" || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD []

# ── simdutf kernel pin (amd64) ────────────────────────────────────────────
# Bun >= 1.4.0 bundles simdutf 9.0.0 for all base64 / UTF-8 work — including
# Bun.SQL's SCRAM-SHA-256 client proof, Buffer, TextDecoder and JSON. simdutf
# picks its SIMD kernel from CPUID, and Bun's x64 build ships NO scalar
# fallback kernel. On a VM whose virtual CPU model hides SSE4.2 in CPUID
# (`kvm64`/`qemu64`, still the default CPU model on many KVM/Proxmox/OpenStack
# VPS hosts) the hardware still executes SSE4.2 — so Bun itself starts — but
# simdutf finds no usable kernel and falls back to its "unsupported" stub,
# whose operations return 0 / empty. The observed result: an empty SCRAM proof
# (PostgreSQL: "Malformed proof in client-final-message"), base64 encodes that
# never return (the entrypoint hangs at "Running database migrations..."), and
# non-ASCII strings silently decoded as "".
#
# Forcing the SSE4.2 (`westmere`) kernel is safe on every host this image can
# run on: Bun 1.4's own x64 build executes SSE4.2 unconditionally at startup,
# so a CPU that cannot run the westmere kernel cannot run Bun at all. The cost
# on hosts with honest CPUID is using the SSE4.2 kernel instead of AVX2/AVX-512
# for text/base64 — negligible at this service's request sizes. It is set as
# image ENV (not in the entrypoint) so that EVERY bun process in the container
# gets it: the HEALTHCHECK, `docker exec … bun …` admin commands, and the app.
#
# arm64 is unaffected (simdutf treats NEON as always present), so arm64 images
# get no override. scripts/verify-runtime.ts (run by the entrypoint) fails the
# container loudly if the text layer is ever broken again — e.g. a future Bun
# renaming the `westmere` kernel — and scripts/image-smoke.sh exercises the
# built image on a CPUID-masked KVM guest before every release.
#
# Exit condition: drop this override once upstream Bun ships simdutf's
# fallback kernel (or otherwise stops selecting the stub on SSE4.2-capable
# CPUs); scripts/image-smoke.sh --cpu kvm64 with the override removed must pass.
FROM app-base AS app-amd64
ENV SIMDUTF_FORCE_IMPLEMENTATION=westmere

FROM app-base AS app-arm64

# The target every consumer builds (`--target app` / compose `target: app`).
FROM app-${TARGETARCH} AS app

# ─────────────────────────────────────────────────────────────────────────
# Stages below build the `static` target consumed by
# docker-compose.production.yml's `caddy` service (Tier 4 split-origin
# Caddy: see deploy/docker/Caddyfile.production).

# Stage 4: Install full JS deps (incl. devDependencies) for the SPA build.
# Separate from the `deps` stage above, which installs --production only.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS frontend-deps
WORKDIR /app
COPY package.json bun.lock ./
COPY scripts/ci/patches/ scripts/ci/patches/
COPY packages/crypto/package.json packages/crypto/package.json
COPY packages/i18n/package.json packages/i18n/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/test-specs/package.json packages/test-specs/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY src/client/package.json src/client/package.json
COPY site/package.json site/package.json
RUN bun install --frozen-lockfile --ignore-scripts

# Stage 5: Build the SPA (Vite) served at /srv/app by the `static` image.
# The client imports Zod schemas straight from packages/protocol/schemas
# (via the @protocol alias) — no protocol codegen step is required for
# this build, unlike the native (iOS/Android) clients.
FROM frontend-deps AS frontend-builder
COPY index.html vite.config.ts tsconfig.json ./
COPY public/ public/
COPY src/client/ src/client/
COPY packages/shared/ packages/shared/
COPY packages/i18n/ packages/i18n/
COPY packages/protocol/ packages/protocol/
ARG BUILD_VERSION=dev
ARG BUILD_COMMIT=local
ARG BUILD_TIME=
ENV GITHUB_SHA=${BUILD_COMMIT}
RUN bun run build

# Stage 6: Custom Caddy binary with the caddy-ratelimit plugin.
# Caddyfile.production's `rate_limit` directive (auth/register throttling —
# see CLAUDE.md's "Call spam mitigation" / network-level rate limiting
# requirement) is NOT part of stock Caddy; it ships only via this plugin,
# built with xcaddy. Without this stage Caddy refuses to start with
# "unrecognized directive: rate_limit".
# Digest bump (issue #650, 2026-09-20): refreshes the Alpine package layer
# (curl/c-ares/libcrypto3/libssl3 CVEs) under the same 2.11.4 tag — same Caddy
# version, no behavior change. See the `static` stage below for the matching bump.
FROM caddy:2.11.9-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS caddy-builder
# Module floor (#3270, 2026-12-01): Caddy 2.11.9 resolves golang.org/x/net
# v0.60.0, which carries CVE-2026-78661 (HIGH, x/net/html DoS via crafted HTML
# input; fixed in 0.62.0). No Caddy release resolves >= 0.62.0 yet, so the build
# replaces the module. Trivy reads the replacement from the binary's build info
# (`usr/bin/caddy (gobinary)` reports 0 with --ignore-unfixed). Validated with
# `caddy validate` against Caddyfile.production and `caddy list-modules`
# showing http.handlers.rate_limit. Drop the --replace once the builder image's
# Caddy resolves golang.org/x/net >= 0.62.0.
# Module floors (#3484, 2026-12-06): Caddy 2.11.9 also resolves
# golang.org/x/crypto v0.58.0 (GO-2026-5932; fixed in v0.60.0) and
# go.opentelemetry.io/otel trace, sdk and sdk/log at v1.46.0 / v0.22.0
# (CVE-2026-128085, medium; fixed in 1.47.0). Trivy reads each replacement
# from the binary's build info. The whole otel set Caddy embeds moves together
# (`go version -m /usr/bin/caddy | grep opentelemetry` lists it), because the
# metric, log, trace and exporter modules are released in lockstep. v1.48.0 is the newest release; otel/log,
# sdk/log and stdoutlog went stable at v1.48.0, while the otlplog exporters
# (v0.24.0) and the prometheus exporter (v0.70.0) are still v0.x. Drop the
# otel replaces once the builder image's Caddy resolves otel >= 1.47.0, and the
# x/crypto replace once it resolves golang.org/x/crypto >= v0.60.0.
# Still open: github.com/go-jose/go-jose/v3 v3.0.5 (CVE-2026-116587, HIGH) has
# no fixed upstream version, so --ignore-unfixed does not report it.
RUN xcaddy build --with github.com/mholt/caddy-ratelimit \
      --replace go.opentelemetry.io/otel=go.opentelemetry.io/otel@v1.48.0 \
      --replace go.opentelemetry.io/otel/trace=go.opentelemetry.io/otel/trace@v1.48.0 \
      --replace go.opentelemetry.io/otel/metric=go.opentelemetry.io/otel/metric@v1.48.0 \
      --replace go.opentelemetry.io/otel/sdk=go.opentelemetry.io/otel/sdk@v1.48.0 \
      --replace go.opentelemetry.io/otel/sdk/metric=go.opentelemetry.io/otel/sdk/metric@v1.48.0 \
      --replace go.opentelemetry.io/otel/sdk/log=go.opentelemetry.io/otel/sdk/log@v1.48.0 \
      --replace go.opentelemetry.io/otel/log=go.opentelemetry.io/otel/log@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetricgrpc=go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetricgrpc@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp=go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/otlp/otlptrace=go.opentelemetry.io/otel/exporters/otlp/otlptrace@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc=go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp=go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/stdout/stdoutmetric=go.opentelemetry.io/otel/exporters/stdout/stdoutmetric@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/stdout/stdouttrace=go.opentelemetry.io/otel/exporters/stdout/stdouttrace@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/stdout/stdoutlog=go.opentelemetry.io/otel/exporters/stdout/stdoutlog@v1.48.0 \
      --replace go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc=go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc@v0.24.0 \
      --replace go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp=go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp@v0.24.0 \
      --replace go.opentelemetry.io/otel/exporters/prometheus=go.opentelemetry.io/otel/exporters/prometheus@v0.70.0 \
      --replace golang.org/x/crypto=golang.org/x/crypto@v0.60.0 \
      --replace golang.org/x/net=golang.org/x/net@v0.62.0

# Stage 7 (`static`): Caddy image serving the built SPA. Matches the
# `caddy:2.11.4-alpine` base pinned in docker-compose.yml, with the custom
# rate-limiting binary swapped in and the SPA baked into /srv/app.
# Digest bump (issue #650, 2026-09-20): see caddy-builder stage above — same
# tag, refreshed Alpine layer. Trivy re-scan of this stage went from 23 fixable
# HIGH (curl/c-ares/libcrypto3/libssl3) to 0 on the OS layer; the xcaddy-built
# binary's own Go-module findings are unaffected by an Alpine digest bump — they
# come from Caddy's resolved dependency set, not the Alpine base. See the
# caddy-builder stage for the module floor that clears them.
#
# Patched-package floors (#3266, 2026-12-01). When the newest published
# caddy:*-alpine image still ships a package with a fixable HIGH/CRITICAL
# advisory, the fixed package is installed explicitly from the Alpine repo of
# the base's release. The `>=` constraint makes the build fail loudly if the
# repo ever stops offering a fixed version, rather than silently shipping the
# old one. Bumping the digest is always preferred over a floor: add one only
# when no newer base carries the fix, and drop it once one does.
#
# libcrypto3/libssl3: CVE-2026-124709 (HIGH, openssl DoS via a memory leak in
# QUIC stream handling) is fixed in 3.5.9-r2. The pinned digest below is the
# newest caddy:2.11.9-alpine (and caddy:alpine) image, Alpine 3.24.4, and ships
# 3.5.9-r0; Alpine 3.24's main repo carries 3.5.10-r0, which satisfies the
# floor. Drop both pins once a caddy base image ships libcrypto3/libssl3
# >= 3.5.9-r2.
#
# busybox/busybox-binsh/ssl_client: CVE-2026-140044 (HIGH) is fixed in
# 1.37.0-r32. The same pinned digest (still the newest caddy:2.11.9-alpine,
# caddy:2.11-alpine, caddy:2-alpine and caddy:alpine image, re-checked
# 2026-12-02 for #3302) ships all three subpackages at 1.37.0-r31; Alpine
# 3.24's main repo carries 1.37.0-r32. Drop all three pins once a caddy base
# image ships them at >= 1.37.0-r32.
#
# zlib: CVE-2026-4738 (medium) is fixed in 1.4-r0. The same pinned digest
# ships zlib 1.3.2-r1; Alpine 3.24's main repo carries 1.4-r0. Drop the pin
# once a caddy base image ships zlib >= 1.4-r0.
#
# The earlier brotli-libs (CVE-2026-111497) and curl/libcurl (CVE-2026-92392)
# floors were dropped here: this base ships brotli-libs 1.2.1-r0 and
# curl/libcurl 8.23.0-r0, which met their stated removal condition.
FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS static
RUN apk add --no-cache 'libcrypto3>=3.5.9-r2' 'libssl3>=3.5.9-r2' \
    'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32' \
    'zlib>=1.4-r0'
COPY --from=caddy-builder /usr/bin/caddy /usr/bin/caddy
COPY --from=frontend-builder /app/dist/client /srv/app
# NOTE: /srv/crypto (the Tier-4 sandboxed-crypto-iframe origin referenced by
# Caddyfile.production's {$CRYPTO_DOMAIN} block) is intentionally left
# empty. The crypto-sandbox/ app that's supposed to be baked in here was
# developed on an unmerged branch (commit a294b15a5, "tier 4 PR-B") and
# never landed on main — there is no source in this tree to build. Do not
# fabricate placeholder content: crypto.$CRYPTO_DOMAIN will 404 until that
# app is merged. See the PR that added this comment for full context.
RUN mkdir -p /srv/crypto
