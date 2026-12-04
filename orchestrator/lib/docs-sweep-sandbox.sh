# docs-sweep-sandbox.sh — the docs-sweep session's sandbox and environment.
# Sourced by orchestrator/bin/llamenos-docs-sweep, and by launcher.test.ts, which
# runs the very argv built here to prove every path the session is told about
# (DOCS_SWEEP_*) is reachable inside the sandbox with the right writability.
#
# Inputs (set by the caller): HOME, WT, GIT_COMMON, OUT, STATE.
# Outputs: the arrays `clean_env` and `sandbox` (empty only when
# DOCS_SWEEP_NO_BWRAP=1; a missing bwrap is an error, never an empty array).
#
# Every env var below that names a path needs a matching bind. Adding one means
# adding its bind and its expectation in launcher.test.ts (the test fails on a
# path variable it does not know).

docs_sweep_build_env() {
  # No forge credentials and no fleet secrets reach the session.
  clean_env=(
    env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GH_HOST
    -u FLEET_REVIEW_APP_ID -u SSH_AUTH_SOCK
    GIT_TERMINAL_PROMPT=0 LEFTHOOK=0
    DOCS_SWEEP_OUT="$OUT" DOCS_SWEEP_STATE="$STATE" DOCS_SWEEP_WORKTREE="$WT"
  )
}

# The sandbox is not optional. Without bwrap the session would run with the
# operator's whole HOME writable, so a missing or unusable bwrap is a refusal,
# not a fallback. DOCS_SWEEP_NO_BWRAP=1 is the explicit, loud opt-out.
docs_sweep_require_sandbox() {
  if [ "${DOCS_SWEEP_NO_BWRAP:-0}" = 1 ]; then
    echo "llamenos-docs-sweep: DOCS_SWEEP_NO_BWRAP=1 - running WITHOUT the sandbox; only the tool rules and the commit gate bound the session" >&2
    return 0
  fi
  if ! command -v bwrap >/dev/null; then
    echo "llamenos-docs-sweep: bwrap is not installed; refusing to run the session unsandboxed (install bubblewrap, or set DOCS_SWEEP_NO_BWRAP=1 to accept that)" >&2
    return 1
  fi
  if ! bwrap --ro-bind / / true 2>/dev/null; then
    echo "llamenos-docs-sweep: bwrap cannot create a sandbox on this host; refusing to run the session unsandboxed (set DOCS_SWEEP_NO_BWRAP=1 to accept that)" >&2
    return 1
  fi
}

# Every file in the worktree that is loaded as agent instructions, at any
# depth (NUL-delimited): CLAUDE*.md, AGENTS*.md, agent definitions, and every
# .claude directory (the directory itself is listed; it is not descended).
# Keep in step with PROTECTED in scripts/docs-sweep/write-bound.ts.
docs_sweep_instruction_paths() {
  find "$WT" \( -name node_modules -o -name .git -o -name target \) -prune -o \
    \( -type d -name .claude -print0 -prune \) -o \
    \( -type f \( -name 'CLAUDE*.md' -o -name 'AGENTS*.md' -o -name '*.agent.md' \) -print0 \)
}

docs_sweep_build_sandbox() {
  sandbox=()
  [ "${DOCS_SWEEP_NO_BWRAP:-0}" = 1 ] && return 0
  docs_sweep_require_sandbox || return 1
  # Read-only root; an empty HOME holding only the Claude login and the bun
  # toolchain; read-write only where the run must write: the worktree, the
  # shared git dir (commits), the output directory, and Claude's own state.
  # The sweep state is read-only: the session reads the last sweep and the
  # rotation from it, and only the launcher (outside) records a sweep.
  sandbox=(
    bwrap --die-with-parent --unshare-all --share-net
    --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp
    --tmpfs "$HOME"
    --bind "$HOME/.claude" "$HOME/.claude"
    --bind "$HOME/.claude.json" "$HOME/.claude.json"
    --ro-bind "$HOME/.bun" "$HOME/.bun"
    --ro-bind "$HOME/.local/bin" "$HOME/.local/bin"
    --ro-bind "$HOME/.local/share/claude" "$HOME/.local/share/claude"
    --bind "$WT" "$WT"
    --bind "$GIT_COMMON" "$GIT_COMMON"
    --bind "$OUT" "$OUT"
    --ro-bind "$STATE" "$STATE"
  )
  # Read-only overlays on the writable binds above (later mounts win): what
  # the session may not rewrite even if a permission rule is wrong.
  #  - the worktree's instruction files (CLAUDE*.md, AGENTS*.md, agent
  #    definitions, every .claude directory);
  #  - the operator's global instruction and code-bearing paths under
  #    ~/.claude: CLAUDE.md, settings (hooks), agents, skills, commands,
  #    rules, output styles and plugins. A directory that does not exist yet is
  #    mounted as a read-only empty one, so the session cannot create it
  #    either; a missing file is covered by the permission rules only, because
  #    mounting over it would leave an empty file in the operator's HOME;
  #  - the shared git dir's hooks and config: commits need its objects and
  #    the worktree's index, not those, and the main checkout runs them.
  # Not covered, and not coverable without changing how the CLI logs in:
  # ~/.claude.json and the rest of ~/.claude, which the CLI writes on every
  # run. See orchestrator/README.md ("The docs sweep").
  local f
  while IFS= read -r -d '' f; do
    sandbox+=(--ro-bind "$f" "$f")
  done < <(docs_sweep_instruction_paths)
  for f in CLAUDE.md settings.json settings.local.json; do
    if [ -e "$HOME/.claude/$f" ]; then sandbox+=(--ro-bind "$HOME/.claude/$f" "$HOME/.claude/$f"); fi
  done
  for f in agents skills commands hooks rules output-styles plugins; do
    if [ -e "$HOME/.claude/$f" ]; then
      sandbox+=(--ro-bind "$HOME/.claude/$f" "$HOME/.claude/$f")
    else
      sandbox+=(--perms 0555 --tmpfs "$HOME/.claude/$f" --remount-ro "$HOME/.claude/$f")
    fi
  done
  if [ -e "$GIT_COMMON/hooks" ]; then
    sandbox+=(--ro-bind "$GIT_COMMON/hooks" "$GIT_COMMON/hooks")
  else
    sandbox+=(--perms 0555 --tmpfs "$GIT_COMMON/hooks" --remount-ro "$GIT_COMMON/hooks")
  fi
  if [ -e "$GIT_COMMON/config" ]; then sandbox+=(--ro-bind "$GIT_COMMON/config" "$GIT_COMMON/config"); fi
  sandbox+=(--chdir "$WT")
}
