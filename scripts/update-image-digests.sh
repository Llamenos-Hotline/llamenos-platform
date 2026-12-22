#!/usr/bin/env bash
# scripts/update-image-digests.sh
#
# Usage: ./scripts/update-image-digests.sh
#
# Prints current sha256 digests for all third-party images used in compose files.
# Copy/paste the output into the relevant compose file image lines.
#
# This is a documentation and convenience tool — it does NOT auto-patch files.
# Operators verify digests match expected values before committing.
#
# After running, update the image lines in:
#   - deploy/docker/docker-compose.dev.yml
#   - deploy/docker/docker-compose.yml
#   - deploy/docker/docker-compose.production.yml
#   - signal-notifier/Dockerfile (oven/bun:1.5.0-slim), sip-bridge/Dockerfile (oven/bun:1.5.0)
#   - the Ansible path: deploy/ansible/vars*.yml, roles/*/defaults/main.yml and the
#     `default('repo:tag@sha256:...')` fallbacks in the role/compose templates and playbooks
#   - the Helm chart: deploy/helm/llamenos/values.yaml (`image.tag: "<tag>@sha256:..."`)
# deploy/ansible/ci-guards/image-digests.toml fails CI on any Ansible/Helm image without a
# digest, and on one tag pinned to two digests, so update every site together (#2149).
set -euo pipefail

images=(
  "postgres:17-alpine"
  "caddy:2.9-alpine"
  "rustfs/rustfs:latest"
  "fedirz/faster-whisper-server:0.4.1"
  "andrius/asterisk:latest"
  # Not on Docker Hub (no "kamailio/kamailio" repository): the runtime images are on GHCR (#3147). Same tag and digest in compose, Ansible and Helm.
  "ghcr.io/kamailio/kamailio:5.8.8-bookworm"
  "coturn/coturn:4"
  "glitchtip/glitchtip:v4.1"
  "redis:7-alpine"
  "bbernhard/signal-cli-rest-api:0.102"
  "ollama/ollama:latest"
  "containrrr/watchtower:1.7.1"
  "tecnativa/docker-socket-proxy:latest"
  "oven/bun:1.5.0-slim"
  "oven/bun:1.5.0"
  # Ansible + Helm paths (#2149)
  "fedirz/faster-whisper-server:0.4.0-cpu"
  "andrius/asterisk:22.10.1_debian-trixie"
  "grafana/grafana-oss:11.5.2"
  "grafana/loki:3.4.2"
  "grafana/promtail:3.4.2"
  "prom/prometheus:v3.2.1"
  "prom/alertmanager:v0.28.1"
  "prom/node-exporter:v1.9.0"
  "quay.io/prometheuscommunity/postgres-exporter:v0.15.0"
  "curlimages/curl:8.12.1"
  "alpine:3.22"
)

for img in "${images[@]}"; do
  echo "Pulling $img..."
  docker pull "$img" --quiet
  digest=$(docker inspect --format='{{index .RepoDigests 0}}' "$img" 2>/dev/null || echo "NOT_FOUND")
  echo "  $img → $digest"
done
