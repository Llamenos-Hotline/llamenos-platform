/**
 * write-bound.ts — where the docs-sweep session may write, as data.
 *
 * The sweep runs unattended with prompts disabled and reads repo content that
 * could carry injected instructions. In this repo configuration is also
 * Markdown (CLAUDE.md, agent definitions, skills), so "Markdown" is not a
 * boundary: the sweep may rewrite documentation, and only documentation.
 *
 * Three independent layers enforce this one list:
 *   1. the launcher's permission rules (orchestrator/bin/llamenos-docs-sweep)
 *      allow Edit/Write on WRITE_ROOTS and deny them on PROTECTED;
 *   2. the sandbox mounts every file the tree holds that matches PROTECTED
 *      read-only (orchestrator/lib/docs-sweep-sandbox.sh);
 *   3. `sweep-tool.sh commit` refuses any changed path `refused()` names, so
 *      even a write that got through is never committed.
 * scripts/docs-sweep/launcher.test.ts pins layer 1 to this file and tries to
 * cross layers 2 and 3.
 *
 * The roots are an allowlist: a new config-shaped Markdown file somewhere new
 * is outside it and fails closed. PROTECTED is defence in depth for a file
 * that a root would otherwise reach.
 *
 * CLI: NUL-separated repo-relative paths on stdin; every refused path is
 * printed as `<path>\t<reason>`; exit 1 if any was refused.
 */

/** Repo-relative globs the session may edit. Anchored at the repo root. */
export const WRITE_ROOTS: readonly string[] = [
  'docs/**/*.md',
  'site/src/content/**/*.md',
  'deploy/**/*.md',
  'README.md',
  'DEVELOPMENT.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  // Component READMEs only: the other Markdown under these trees includes
  // agent instructions and briefs (orchestrator/*.agent.md, nested CLAUDE.md).
  'apps/**/README.md',
  'packages/**/README.md',
  'sip-bridge/**/README.md',
  'signal-notifier/**/README.md',
  'orchestrator/README.md',
  'tests/**/README.md',
]

/**
 * Files that are loaded as instructions or policy, at any depth. They win over
 * WRITE_ROOTS. The sweep reads them and reports what is stale; an operator
 * edits them.
 */
export const PROTECTED: readonly string[] = [
  '**/CLAUDE*.md',
  '**/AGENTS*.md',
  '**/*.agent.md',
  '**/SKILL.md',
  '.claude/**',
  '**/.claude/**',
  '.github/**',
]

const matchesAny = (patterns: readonly string[], path: string): boolean => patterns.some((p) => new Bun.Glob(p).match(path))

/** Why the sweep may not write `path`, or null when it may. */
export function refused(path: string): string | null {
  if (path.startsWith('/') || path.split('/').includes('..')) return 'not a repo-relative path'
  if (matchesAny(PROTECTED, path)) return 'agent instructions or policy (report it, an operator edits it)'
  if (!matchesAny(WRITE_ROOTS, path)) return 'outside the documentation roots'
  return null
}

/** `Edit(...)`/`Write(...)` rules for a set of repo-relative globs under `prefix`. */
export function editRules(prefix: string, patterns: readonly string[]): string[] {
  return patterns.flatMap((p) => [`Edit(${prefix}/${p})`, `Write(${prefix}/${p})`])
}

if (import.meta.main) {
  const input = await Bun.stdin.text()
  const paths = input.split('\0').filter((p) => p !== '')
  let bad = 0
  for (const p of paths) {
    const why = refused(p)
    if (why) {
      console.log(`${p}\t${why}`)
      bad++
    }
  }
  process.exit(bad === 0 ? 0 : 1)
}
