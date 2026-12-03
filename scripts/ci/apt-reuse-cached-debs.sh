#!/usr/bin/env bash
#
# Moves cached .debs into apt's archives directory ONLY when their bytes match
# the hash in the signed package index (#3313). Called by apt-install-bounded.sh
# inside a network attempt, after `apt-get update` and before `--download-only`.
#
#   apt-reuse-cached-debs.sh <cache-dir> <archives-dir> <print-uris-file> <result-file> -- <apt option>...
#
# WHY IT EXISTS
# -------------
# A .deb restored from actions/cache has no provenance beyond "whoever wrote that
# cache entry", and that is any job that ran on a ref allowed to save one.
# `dpkg -i` and `apt-get install ./x.deb` both install such a file unchecked
# (apt treats a local file as already trusted). Worse, dropping the files into
# /var/cache/apt/archives is NOT a check either: measured on apt 2.8.3
# (ubuntu:24.04), apt accepts a file there on its SIZE alone, and a same-size file
# with different bytes was installed by `apt-get install --no-download`.
#
# So the check is made here, against the one thing a cache writer cannot forge:
# the SHA256 in the `Packages` index, which `apt-get update --error-on=any` has
# just verified against the archive's signed InRelease. A file whose hash matches
# is moved into the archives directory and apt reuses it; a file that does not
# match, or that the index does not describe, is left out, so apt downloads it
# from the network exactly as on a cache miss. A rejection is recorded and the
# caller says so.
#
# The list of what to check is apt's own: `apt-get install --print-uris` names
# every archive the request needs, by the file name apt gives it. Cached files
# apt does not ask for are never looked at.
#
# <result-file> gets one line per decision (appended):
#   reused <name>
#   rejected <name> <expected-sha256> <actual-sha256>
#   unverifiable <name>          the index has no SHA256 for it
#   absent <name>                not in the cache; apt downloads it

set -euo pipefail
# A verifier that dies must say so in the log the caller reads (its `E:` line is
# what the attempt report quotes); it never degrades into "reuse everything".
trap 'echo "E: apt-reuse-cached-debs.sh failed at line ${LINENO} (exit $?) — no cached .deb after this point was checked or reused" >&2' ERR

if [ "$#" -lt 5 ] || [ "$5" != -- ]; then
  echo "usage: apt-reuse-cached-debs.sh <cache-dir> <archives-dir> <print-uris-file> <result-file> -- <apt option>..." >&2
  exit 2
fi
CACHE="$1"
ARCHIVES="$2"
URIS="$3"
RESULT="$4"
shift 5
APT_OPTS=("$@")

# Archive file names apt wants: field 2 of each `'<url>' <name> <size> <hash>` line.
mkdir -p -- "$ARCHIVES"

mapfile -t WANTED < <(awk "/^'/ { print \$2 }" "$URIS" | LC_ALL=C sort -u)

# Name -> "<package>=<version>" for the ones the cache holds. The file name is
# <package>_<version>_<arch>.deb with ':' in the version written as %3a.
declare -A SPEC_OF=()
SPECS=()
for name in "${WANTED[@]}"; do
  case "$name" in */* | "" | .*) continue ;; esac
  if [ ! -f "$CACHE/$name" ]; then
    echo "absent $name" >>"$RESULT"
    continue
  fi
  base="${name%.deb}"
  pkg="${base%%_*}"
  rest="${base#*_}"
  ver="${rest%%_*}"
  arch="${rest#*_}"
  ver="${ver//%3a/:}"
  ver="${ver//%3A/:}"
  SPEC_OF["$name"]="${pkg}_${ver}_${arch}"
  SPECS+=("${pkg}=${ver}")
done

if [ "${#SPECS[@]}" -eq 0 ]; then
  exit 0
fi

# "<package>_<version>_<arch> <sha256>" from the index apt just verified.
declare -A SHA_OF=()
while read -r key sha; do
  [ -n "$key" ] && SHA_OF["$key"]="$sha"
done < <(apt-cache "${APT_OPTS[@]}" show "${SPECS[@]}" 2>/dev/null | awk '
  BEGIN { RS = ""; FS = "\n" }
  {
    pkg = ver = arch = sha = ""
    for (i = 1; i <= NF; i++) {
      if ($i ~ /^Package: /)      { pkg = substr($i, 10) }
      else if ($i ~ /^Version: /) { ver = substr($i, 10) }
      else if ($i ~ /^Architecture: /) { arch = substr($i, 15) }
      else if ($i ~ /^SHA256: /)  { sha = substr($i, 9) }
    }
    if (pkg != "" && ver != "" && arch != "" && sha != "") print pkg "_" ver "_" arch, sha
  }')

for name in "${WANTED[@]}"; do
  key="${SPEC_OF[$name]:-}"
  [ -n "$key" ] || continue
  expected="${SHA_OF[$key]:-}"
  if [ -z "$expected" ]; then
    echo "unverifiable $name" >>"$RESULT"
    continue
  fi
  # Hash the COPY that apt will see, not the cache file: the cache directory is
  # not ours, and a file can change between a check and a move.
  tmp="$(mktemp "$ARCHIVES/.cached-deb.XXXXXX")"
  if ! cp -f -- "$CACHE/$name" "$tmp"; then
    rm -f -- "$tmp"
    echo "unverifiable $name" >>"$RESULT"
    continue
  fi
  actual="$(sha256sum -- "$tmp" | awk '{ print $1 }')"
  if [ "$actual" = "$expected" ]; then
    chmod 644 -- "$tmp"
    mv -f -- "$tmp" "$ARCHIVES/$name"
    echo "reused $name" >>"$RESULT"
  else
    rm -f -- "$tmp"
    echo "rejected $name $expected $actual" >>"$RESULT"
  fi
done
