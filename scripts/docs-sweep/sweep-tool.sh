#!/usr/bin/env bash
# sweep-tool.sh — the only shell command a headless docs-sweep session may run.
#
# The session reads repo content that could carry injected instructions, so its
# tool grants are its whole boundary. It gets exactly one Bash rule,
# `Bash(bash scripts/docs-sweep/sweep-tool.sh:*)`, and this script turns each
# subcommand into one fixed command line. Arguments are validated, never passed
# through as flags: git's `--output`, `--ext-diff`, `-c` and friends cannot be
# reached, and nothing here runs code the session can edit (it may write only
# documentation Markdown; see scripts/docs-sweep/write-bound.ts).
#
#   inventory              write $DOCS_SWEEP_OUT/inventory.json and slice-<area>.json
#   inventory-after        write $DOCS_SWEEP_OUT/inventory-after.json (no slices)
#   site-build             build the site (cd site && astro build)
#   status                 git status --short
#   diff [--stat] [PATH]   working-tree diff
#   log [N] [PATH]         last N (default 20, max 200) commits, one line each
#   log-s TEXT [PATH]      commits that added or removed TEXT (git log -S)
#   show SHA [PATH]        one commit: message and stat, or its patch to PATH
#   commit MSGFILE         stage every changed documentation file and commit it
#                          (Markdown inside the write bound of write-bound.ts; any
#                          other change in the tree makes the commit refuse)
#
# Environment (set by the launcher; the session cannot set it):
#   DOCS_SWEEP_OUT    absolute output directory (required)
#   DOCS_SWEEP_STATE  sweep state file (default ~/.llamenos-fleet/docs-sweep/state.json)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

die() { echo "sweep-tool: $*" >&2; exit 2; }

# Every git call: no hooks, no credential helper, no pager, no external diff or
# textconv driver, whatever the repository config says.
g() {
  LEFTHOOK=0 GIT_TERMINAL_PROMPT=0 GIT_EXTERNAL_DIFF= GIT_PAGER=cat \
    git -c core.hooksPath=/dev/null -c credential.helper= -c core.pager=cat \
        -c diff.external= -c core.fsmonitor= "$@"
}

out_dir() {
  local o="${DOCS_SWEEP_OUT:-}"
  [[ $o == /* ]] || die "DOCS_SWEEP_OUT must be an absolute directory"
  mkdir -p "$o"
  printf '%s' "$o"
}

# A repo-relative path argument: no option look-alikes, no escapes from the tree.
path_arg() {
  local p="$1"
  [[ -n $p && $p != -* && $p != /* && $p != *..* ]] || die "bad path: $p"
  printf '%s' "$p"
}

sha_arg() {
  [[ $1 =~ ^[0-9a-f]{7,40}$ ]] || die "bad commit: $1"
  printf '%s' "$1"
}

cmd="${1:-}"
shift || true
case "$cmd" in
  inventory)
    [[ $# -eq 0 ]] || die "inventory takes no arguments"
    o="$(out_dir)"
    bun scripts/docs-sweep/inventory.ts --out "$o/inventory.json" --slices "$o" \
      --state "${DOCS_SWEEP_STATE:-$HOME/.llamenos-fleet/docs-sweep/state.json}"
    ;;
  inventory-after)
    [[ $# -eq 0 ]] || die "inventory-after takes no arguments"
    o="$(out_dir)"
    bun scripts/docs-sweep/inventory.ts --out "$o/inventory-after.json" \
      --state "${DOCS_SWEEP_STATE:-$HOME/.llamenos-fleet/docs-sweep/state.json}"
    ;;
  site-build)
    [[ $# -eq 0 ]] || die "site-build takes no arguments"
    cd site && bunx --bun astro build
    ;;
  status)
    [[ $# -eq 0 ]] || die "status takes no arguments"
    g status --short
    ;;
  diff)
    stat=()
    if [[ ${1:-} == --stat ]]; then stat=(--stat); shift; fi
    [[ $# -le 1 ]] || die "diff takes at most one path"
    paths=()
    [[ $# -eq 1 ]] && paths=(-- "$(path_arg "$1")")
    g diff --no-ext-diff --no-textconv "${stat[@]}" "${paths[@]}"
    ;;
  log)
    n=20
    if [[ ${1:-} =~ ^[0-9]+$ ]]; then n="$1"; shift; fi
    (( n >= 1 && n <= 200 )) || die "log count must be 1-200"
    [[ $# -le 1 ]] || die "log takes at most one path"
    paths=()
    [[ $# -eq 1 ]] && paths=(-- "$(path_arg "$1")")
    g log --no-ext-diff --oneline -n "$n" "${paths[@]}"
    ;;
  log-s)
    [[ $# -ge 1 && $# -le 2 && -n $1 ]] || die "usage: log-s TEXT [PATH]"
    text="$1"
    path="."
    [[ $# -eq 2 ]] && path="$(path_arg "$2")"
    # -S<text> is one argv word: the text can never be read as an option.
    g log --no-ext-diff --oneline "-S${text}" -- "$path"
    ;;
  show)
    [[ $# -ge 1 && $# -le 2 ]] || die "usage: show SHA [PATH]"
    sha="$(sha_arg "$1")"
    if [[ $# -eq 2 ]]; then
      g show --no-ext-diff --no-textconv --format='%h %s%n%n%b' "$sha" -- "$(path_arg "$2")"
    else
      g show --no-ext-diff --no-textconv --stat --format='%h %s%n%n%b' "$sha"
    fi
    ;;
  commit)
    [[ $# -eq 1 ]] || die "usage: commit MSGFILE"
    o="$(out_dir)"
    msg="$(realpath -e -- "$1")" || die "no such message file: $1"
    [[ $msg == "$(realpath -e -- "$o")"/* ]] || die "the message file must be inside $o"
    # Only Markdown is the sweep's to commit. Anything else changed in the tree
    # is refused rather than left out silently.
    # NUL-delimited, so a name with spaces or quotes arrives verbatim. A rename
    # or copy entry ("XY new" NUL "old") carries a second path.
    paths=()
    while IFS= read -r -d '' entry; do
      paths+=("${entry:3}")
      if [[ ${entry:0:1} == [RC] || ${entry:1:1} == [RC] ]]; then
        IFS= read -r -d '' old
        paths+=("$old")
      fi
    done < <(g status --porcelain -z --untracked-files=all)
    other=()
    for f in "${paths[@]}"; do [[ $f == *.md ]] || other+=("$f"); done
    [[ ${#other[@]} -eq 0 ]] || die "refusing to commit: non-Markdown changes present:"$'\n'"$(printf '%s\n' "${other[@]}")"
    md=("${paths[@]}")
    [[ ${#md[@]} -gt 0 ]] || die "nothing to commit"
    # And only Markdown inside the documentation roots (write-bound.ts): a
    # CLAUDE.md or an agent definition is Markdown too, and never the sweep's.
    outside="$(printf '%s\0' "${md[@]}" | bun scripts/docs-sweep/write-bound.ts)" \
      || die "refusing to commit: changes outside the documentation write bound (path, reason):"$'\n'"$outside"
    g add -- "${md[@]}"
    g commit --no-verify -q -F "$msg"
    g log --oneline -1
    ;;
  *)
    die "unknown subcommand '${cmd}' (inventory, inventory-after, site-build, status, diff, log, log-s, show, commit)"
    ;;
esac
