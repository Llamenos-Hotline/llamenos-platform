#!/usr/bin/env bash
# scripts/update-image-digests.sh
#
# Usage: ./scripts/update-image-digests.sh
#
# Prints the digest each pinned tag points at in its registry today. It does NOT
# patch files: check the digest is the one you expect, then paste it into every
# site that names the tag — Compose, Ansible and Helm together.
# deploy/ansible/ci-guards/image-digests.toml fails CI on an unpinned image and on
# one tag pinned to two digests, across all three (#2149, #3587).
#
# The list is every reference those three deploy options pin, read from the guard,
# plus the Bun base images of the Dockerfiles (deploy/docker/Dockerfile,
# signal-notifier/Dockerfile, sip-bridge/Dockerfile, Dockerfile.build), which
# Dependabot is told to leave alone.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
pinned="$(python3 "$root/deploy/ansible/scripts/check-image-digests.py" --list)"

images=(
  "oven/bun:1.5.0-slim"
  "oven/bun:1.5.0"
)
while IFS= read -r ref; do
  name="${ref%@*}"
  # A digest-only pin names no tag to look up.
  [[ "${name##*/}" == *:* ]] && images+=("$name")
done <<<"$pinned"

for img in "${images[@]}"; do
  echo "Pulling $img..."
  docker pull "$img" --quiet
  digest=$(docker inspect --format='{{index .RepoDigests 0}}' "$img" 2>/dev/null || echo "NOT_FOUND")
  echo "  $img → $digest"
done
