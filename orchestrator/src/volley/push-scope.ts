/**
 * The author push's write gate (final review I5): before the daemon pushes
 * what the author harness wrote, the staged change is checked the way
 * `fleet/verify` would check it, and refused outright on any of:
 *  - a secret: a never-write path or private-key bytes (`secretFinding`), or
 *    a credential-shaped string anywhere in a staged file's full content
 *    (the poster's `credentialLeak`, plus the repo's gitleaks rules when a
 *    local gitleaks is installed). Whole files, never the diff text: a
 *    content line that itself starts `+++` is not a diff header;
 *  - a supply-chain path (`GRANT_EXCLUDED_PATHS`: workflows, CI scripts,
 *    scanner configs), no exception carved out;
 *  - the volley's own configuration (`orchestrator/volley/`: the roster,
 *    the expert packs, the lockdown and egress files);
 *  - a trust anchor (`TRUST_ANCHOR_FILES`);
 *  - a path the PR does not already change and its lane does not own (an
 *    unscoped lane owns nothing, so only the PR's own paths).
 * The author's intermediate pushes run no CI of their own, and the final
 * CI-bearing push would run an edited same-repo workflow with the repo's
 * secrets, so nothing here waits for `fleet/verify`.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GRANT_EXCLUDED_PATHS, NEVER_WRITE_PATHS } from '../config.js'
import { matchesPath, type LaneScope } from '../fragments.js'
import { checkScope } from '../scope.js'
import { secretFinding, trustAnchorFinding } from '../write-gate.js'
import { credentialLeak } from './credential-scan.js'

/** The volley's own configuration: never written by a PR the volley reviews. */
export const VOLLEY_CONFIG_PREFIX = 'orchestrator/volley/'

export interface StagedChange {
  /** Every path the staged change adds, modifies or deletes. */
  paths: readonly string[]
  /** A staged file's bytes; undefined for a deletion. */
  contentOf(path: string): Uint8Array | undefined
}

/** Why the staged change must not be pushed, one line per finding; empty when it may. */
export function pushRefusals(change: StagedChange, prPaths: readonly string[], scope: LaneScope): string[] {
  const own = new Set(prPaths)
  const out: string[] = []
  for (const p of change.paths) {
    const content = change.contentOf(p)
    const secret = secretFinding(p, NEVER_WRITE_PATHS, content) ?? (content === undefined ? undefined : credentialLeak(Buffer.from(content).toString('utf8')))
    if (secret !== undefined) out.push(`${p}: secret (${secret})`)
    else if (GRANT_EXCLUDED_PATHS.some((g) => matchesPath(p, g))) out.push(`${p}: supply-chain path`)
    else if (p.startsWith(VOLLEY_CONFIG_PREFIX)) out.push(`${p}: the review volley's own configuration`)
    else if (trustAnchorFinding(p) !== undefined) out.push(`${p}: trust anchor`)
    else if (!own.has(p) && (scope.owned.length === 0 || checkScope([p], scope, []).strayed.length > 0)) {
      out.push(`${p}: not a path this PR changes, nor in its lane's scope`)
    }
  }
  return out
}

/**
 * The repo's gitleaks rules over the staged files' full contents, when a
 * gitleaks binary is installed; undefined when it finds nothing or there is
 * no binary (the pattern check in `pushRefusals` still ran). `config` is the
 * TRUSTED checkout's `.gitleaks.toml`, never the PR's own copy. A gitleaks
 * that fails to run refuses: an unreadable scan is no proof of a clean change.
 */
export async function gitleaksFinding(files: readonly Uint8Array[], opts: { bin: string | undefined; config: string }): Promise<string | undefined> {
  if (opts.bin === undefined || !existsSync(opts.bin) || files.length === 0) return undefined
  const dir = mkdtempSync(join(tmpdir(), 'volley-push-scan-'))
  try {
    // Numbered names: a PR path never steers the scan (no allowlisted path or extension).
    files.forEach((f, i) => writeFileSync(join(dir, `staged-${i}`), f, { mode: 0o600 }))
    const args = ['detect', '--no-git', '--no-banner', '--redact', '--exit-code', '3', '--source', dir, ...(existsSync(opts.config) ? ['--config', opts.config] : [])]
    const code = await new Promise<number>((resolve) => {
      execFile(opts.bin as string, args, { timeout: 120_000 }, (err) => resolve(err === null ? 0 : typeof err.code === 'number' ? err.code : -1))
    })
    if (code === 0) return undefined
    return code === 3 ? 'gitleaks found a secret in a staged file' : `gitleaks could not scan the staged files (exit ${code})`
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The local gitleaks binary, if any: `GITLEAKS_BIN`, else `gitleaks` on PATH. */
export function localGitleaks(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env['GITLEAKS_BIN'] !== undefined) return env['GITLEAKS_BIN']
  for (const dir of (env['PATH'] ?? '').split(':')) {
    if (dir !== '' && existsSync(join(dir, 'gitleaks'))) return join(dir, 'gitleaks')
  }
  return undefined
}
