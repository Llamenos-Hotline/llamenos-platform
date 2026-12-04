# docs-sweep-sandbox.sh — the docs-sweep session's sandbox and environment.
# Sourced by orchestrator/bin/llamenos-docs-sweep, and by launcher.test.ts, which
# runs the very argv built here to prove every path the session is told about
# (DOCS_SWEEP_*) is reachable inside the sandbox with the right writability.
#
# Inputs (set by the caller): HOME, WT, GIT_COMMON, OUT, STATE.
# Outputs: the arrays `clean_env` and `sandbox` (empty when bwrap is not used).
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

docs_sweep_build_sandbox() {
  sandbox=()
  if [ "${DOCS_SWEEP_NO_BWRAP:-0}" != 1 ] && command -v bwrap >/dev/null; then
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
      --chdir "$WT"
    )
  fi
}
