#!/usr/bin/env bash
set -euo pipefail

# Assembles self-contained supervisor agent definitions from:
#   1. Domain-specific fragment  (.claude/agents/fragments/<name>.md)
#   2. Shared worker rules       (.claude/agents/fragments/_worker-rules.md — every lane, one copy)
#   3. Shared supervisor skill   (.claude/agents/shared/SKILL.md)
#   4. Model routing guide       (.claude/agents/shared/model-routing.md)
#   5. Llamenos project rules    (.claude/agents/shared/prompt-rules-llamenos.md)
#   6. Worker prompt template    (.claude/agents/shared/prompt-template.md)
#
# Every input is in this repo — see .claude/agents/shared/README.md. There is
# deliberately no $HOME fallback: the operator's own skill copy carries machine-local
# paths and private tooling notes, so building from it either fails the leak check
# below or publishes them, and a build nobody else can run is a build nobody re-runs
# (#2559: #2557 changed _worker-rules.md and the six outputs silently kept the old rules).
#
#   7. The crypto reviewer from the volley's crypto expert prompt
#      (orchestrator/volley/experts/crypto/prompt.md)
#
# Output: .claude/agents/<name>.md (overwritten each run)
#
# Usage: bash .claude/agents/build-agents.sh          # regenerate in place
#        bash .claude/agents/build-agents.sh --check  # exit 1 if a committed output is stale
#
# Atomic (#1840): every output is assembled and leak-checked in a scratch directory
# first; the tree is written only when every lane passes, and a failing run names
# every offending SOURCE file and line in one go.
#        Run after editing any fragment or shared source file.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
FRAGMENTS_DIR="$SCRIPT_DIR/fragments"
SHARED_FRAGMENT="$FRAGMENTS_DIR/_worker-rules.md"
SKILL_DIR="$SCRIPT_DIR/shared"
CHECK_MODE=0
case "${1:-}" in
  "") ;;
  --check) CHECK_MODE=1 ;;
  *) echo "usage: $0 [--check]" >&2; exit 2 ;;
esac

# Verify shared worker-rules fragment exists — it is folded into every lane, so a
# missing file must hard-fail the build rather than silently ship lanes without it.
if [[ ! -f "$SHARED_FRAGMENT" ]]; then
  echo "ERROR: Shared worker-rules fragment not found: $SHARED_FRAGMENT" >&2
  exit 1
fi

SUPERVISORS=(
  desktop-supervisor
  ios-supervisor
  android-supervisor
  backend-supervisor
  shared-supervisor
  infra-supervisor
  mac-supervisor
)

# Verify every shared source exists — no fallback to a machine-local copy
for required in SKILL.md model-routing.md prompt-rules-llamenos.md prompt-template.md; do
  if [[ ! -f "$SKILL_DIR/$required" ]]; then
    echo "ERROR: Shared source not found: $SKILL_DIR/$required" >&2
    echo "It must be vendored in-repo — see .claude/agents/shared/README.md" >&2
    exit 1
  fi
done

# Verify fragments directory exists
if [[ ! -d "$FRAGMENTS_DIR" ]]; then
  echo "ERROR: Fragments directory not found: $FRAGMENTS_DIR" >&2
  exit 1
fi

# Every run assembles into a scratch directory first and writes NOTHING into the
# tree until every lane has passed the leak check below (#1840). A run that
# stopped at the first offender used to leave that lane's committed definition
# already rewritten and the rest untouched — a partial rebuild one `git commit -a`
# away from landing.
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

# An operator home or checkout path. The assembled output is committed to a public
# repo, so one in any source would publish the operator's OS username.
LEAK_RE='/(home|Users)/[A-Za-z0-9._-]+/|/media/[A-Za-z0-9._-]+/'
SHARED_SOURCES=("$SHARED_FRAGMENT" "$SKILL_DIR/SKILL.md" "$SKILL_DIR/model-routing.md" "$SKILL_DIR/prompt-rules-llamenos.md" "$SKILL_DIR/prompt-template.md")

built=0
leaks=""
for name in "${SUPERVISORS[@]}"; do
  fragment="$FRAGMENTS_DIR/$name.md"
  output="$BUILD_DIR/$name.md"

  if [[ ! -f "$fragment" ]]; then
    echo "SKIP: No fragment for $name at $fragment" >&2
    continue
  fi

  {
    # 1. Domain-specific fragment (includes YAML frontmatter)
    cat "$fragment"

    echo ""
    # 2. Shared worker rules (identical for every lane — one file, no per-lane copies)
    cat "$SHARED_FRAGMENT"

    echo ""
    echo "---"
    echo ""
    echo "# Supervisor Operating Manual"
    echo ""
    echo "Everything below is your complete operating manual. Do NOT read any other"
    echo "files or invoke any skills before starting work — everything you need is here."
    echo ""

    # 3. Core supervisor skill (strip a leading YAML frontmatter block only — a range
    #    sed over every `---` pair would also delete body text between two rules)
    echo "## Core Dispatch Protocol"
    echo ""
    awk 'NR == 1 && /^---$/ { fm = 1; next } fm && /^---$/ { fm = 0; next } !fm' "$SKILL_DIR/SKILL.md"

    echo ""
    echo "---"
    echo ""

    # 4. Model routing
    echo "## Model Routing Reference"
    echo ""
    cat "$SKILL_DIR/model-routing.md"

    echo ""
    echo "---"
    echo ""

    # 5. Llamenos project rules (for embedding in worker prompts)
    echo "## Llamenos Worker Rules (paste into every worker prompt)"
    echo ""
    cat "$SKILL_DIR/prompt-rules-llamenos.md"

    echo ""
    echo "---"
    echo ""

    # 6. Worker prompt template
    echo "## Worker Prompt Template"
    echo ""
    cat "$SKILL_DIR/prompt-template.md"

  } > "$output"

  # Report the SOURCE file and line, never the generated output: the output is a
  # file nobody may hand-edit, so pointing there sends the reader to the wrong place.
  # Collected, not fatal on the first hit, so one run names every offender.
  if grep -qE "$LEAK_RE" "$output"; then
    for src in "$fragment" "${SHARED_SOURCES[@]}"; do
      if hit="$(grep -nE "$LEAK_RE" "$src")"; then
        while IFS= read -r line; do
          leaks+="  $name <- ${src#"$SCRIPT_DIR"/}:$line"$'\n'
        done <<< "$hit"
      fi
    done
  fi

  built=$((built + 1))
done

# The crypto reviewer subagent for interactive sessions. Its one source is the
# review volley's crypto expert prompt, so the volley and interactive sessions
# review crypto against the same checklist; only the frontmatter and the
# output section below are added here. The body is also the instructions of
# the fleet/review gate's crypto profile (orchestrator/src/specialist.ts).
CRYPTO_SOURCE="$SCRIPT_DIR/../../orchestrator/volley/experts/crypto/prompt.md"
if [[ ! -f "$CRYPTO_SOURCE" ]]; then
  echo "ERROR: Crypto expert prompt not found: $CRYPTO_SOURCE" >&2
  exit 1
fi
{
  cat <<'FRONTMATTER'
---
name: crypto-security-reviewer
description: Reviews cryptographic code changes for security issues specific to the Llamenos crypto architecture. Use when modifying packages/crypto/, E2EE note/message/hub-key handling, sigchain/PUK/device-provisioning code, or any code touching HPKE/Ed25519/X25519/sigchain operations.
---

FRONTMATTER
  cat "$CRYPTO_SOURCE"
  cat <<'OUTPUT'

## Output

Report each finding as a Conventional Comment under its location, labelled by severity as above (HIGH `issue (blocking, crypto)`, MEDIUM `issue (crypto)` or `question (crypto)`, LOW `issue (non-blocking, crypto)`):

```
`<file>:<line>`
<label> (<decorations>): <one-line subject>

<the invariant it breaks, the file you read to confirm it, and the fix>
```

With no findings, say: "No crypto security issues found in the reviewed changes."
OUTPUT
} > "$BUILD_DIR/crypto-security-reviewer.md"
if hit="$(grep -nE "$LEAK_RE" "$CRYPTO_SOURCE")"; then
  while IFS= read -r line; do
    leaks+="  crypto-security-reviewer <- orchestrator/volley/experts/crypto/prompt.md:$line"$'\n'
  done <<< "$hit"
fi
built=$((built + 1))
OUTPUTS=("${SUPERVISORS[@]}" crypto-security-reviewer)

if [[ -n "$leaks" ]]; then
  echo "ERROR: operator-specific absolute paths in the agent sources — nothing was written:" >&2
  # Shared sources feed every lane; print each source line once, with every lane it reaches.
  printf '%s' "$leaks" | sort -u >&2
  echo "Fix each at its source (the file:line above) — use \$DISPATCH_REPO / \$WORKTREE_BASE / ~." >&2
  exit 1
fi

if [[ "$CHECK_MODE" == "1" ]]; then
  drift=0
  for name in "${OUTPUTS[@]}"; do
    committed="$SCRIPT_DIR/$name.md"
    generated="$BUILD_DIR/$name.md"
    [[ -f "$generated" ]] || continue
    if [[ ! -f "$committed" ]]; then
      echo "DRIFT DETECTED: $committed does not exist." >&2
      drift=1
    elif ! diff -u "$committed" "$generated" >&2; then
      echo "DRIFT DETECTED: $committed is out of sync with its sources (diff above)." >&2
      drift=1
    fi
  done
  if [[ "$drift" == "1" ]]; then
    echo "Run: bun run agents:build" >&2
    exit 1
  fi
  echo "Check passed: $built agent definitions match their sources."
  exit 0
fi

for name in "${OUTPUTS[@]}"; do
  [[ -f "$BUILD_DIR/$name.md" ]] || continue
  cp "$BUILD_DIR/$name.md" "$SCRIPT_DIR/$name.md"
  echo "BUILT: $SCRIPT_DIR/$name.md"
done

echo ""
echo "Done. $built agent definitions assembled."
