#!/usr/bin/env bash
# The update feed for third-party image pins (#3587): every reference Compose,
# Ansible and Helm deploy, scanned for vulnerabilities that already have a fix.
# A pin does not move by itself, so this is how anyone hears it should.
#
# The list comes from deploy/ansible/scripts/check-image-digests.py --list, so a
# new image is scanned the day it is pinned.
#
# Exit 1: a pinned image has a fixable CRITICAL (the same bar as the image-scan
# job's gate on the images this repo builds), or an image could not be scanned —
# a pin naming a digest its registry does not serve lands here. Fixable HIGH is
# listed in the summary and does not fail.
set -euo pipefail

cd "$(dirname "$0")/../.."
refs="$(python3 deploy/ansible/scripts/check-image-digests.py --list)"
[ -n "$refs" ] || { echo "::error::no pinned image to scan"; exit 1; }

report="$(mktemp)"
trap 'rm -f "$report"' EXIT

critical=()
unscanned=()
rows=()
while IFS= read -r ref; do
  echo "== $ref"
  # --image-src remote: read the registry, so the digest scanned is the digest
  # pinned and no Docker daemon is involved.
  if ! trivy image --image-src remote --scanners vuln --severity CRITICAL,HIGH \
    --ignore-unfixed --quiet --format json --output "$report" "$ref"; then
    unscanned+=("$ref")
    rows+=("| \`${ref%@*}\` | not scanned | not scanned |")
    continue
  fi
  ids="$(jq -r '[.Results[]?.Vulnerabilities[]? | select(.Severity == "CRITICAL") | .VulnerabilityID] | unique | join(", ")' "$report")"
  high="$(jq -r '[.Results[]?.Vulnerabilities[]? | select(.Severity == "HIGH") | .VulnerabilityID] | unique | length' "$report")"
  [ -z "$ids" ] || critical+=("${ref%@*} ($ids)")
  rows+=("| \`${ref%@*}\` | ${ids:-none} | $high |")
done <<<"$refs"

{
  echo "### Pinned third-party images: vulnerabilities with a fix available"
  echo
  echo "| Image | CRITICAL | HIGH (count) |"
  echo "|---|---|---|"
  printf '%s\n' "${rows[@]}"
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"

# One annotation each, holding the whole set: GitHub keeps only ten per step, and
# the scheduled report reads these to tell a new finding from yesterday's.
join() { local IFS=';'; printf '%s' "$*"; }
[ "${#critical[@]}" -eq 0 ] || echo "::error title=pinned image with a fixable CRITICAL::$(join "${critical[@]}")"
[ "${#unscanned[@]}" -eq 0 ] || echo "::error title=pinned image not scanned::$(join "${unscanned[@]}")"
[ "${#critical[@]}" -eq 0 ] && [ "${#unscanned[@]}" -eq 0 ]
