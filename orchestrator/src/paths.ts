import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

/**
 * The single resolution point every fleet STATE path below derives from.
 * `FLEET_HOME` overrides `homedir()` — deliberately not a per-path override,
 * because this box runs both the real fleet and this test suite: a path that
 * resolved its own `homedir()` independently would silently escape the
 * override the moment someone added a new state file and forgot to route it
 * through here, and an isolation that some paths honour and others don't is
 * worse than no isolation at all (it looks safe while leaking). The test
 * suite points `FLEET_HOME` at a throwaway temp directory (see
 * `vitest.orchestrator.config.ts`) so nothing it does — including the
 * breaker-halt tests, which write the real halt file by design — can ever
 * touch `$HOME/.llamenos-fleet-disabled` on a box that is also running a
 * live fleet. Unset in production, this resolves to the real `homedir()`
 * exactly as before.
 */
function fleetHome(): string {
  return process.env['FLEET_HOME'] ?? homedir()
}

export const FLEET_DIR = join(fleetHome(), '.llamenos-fleet')
export const LOCK_FILE = join(FLEET_DIR, 'scheduler.lock')
export const LEDGER_FILE = join(FLEET_DIR, 'runs.jsonl')
export const HALT_REASON_FILE = join(FLEET_DIR, 'halt-reason.txt')
export const RESUMED_AT_FILE = join(FLEET_DIR, 'resumed-at')
export const LOG_FILE = join(FLEET_DIR, 'fleet.log')

/** Deliberately in `fleetHome()`, not `FLEET_DIR`: it must be creatable with
 *  `touch` by a human who does not know where the fleet keeps its state. */
export const HALT_FILE = join(fleetHome(), '.llamenos-fleet-disabled')

/**
 * Carries `GH_TOKEN` for the machine-user GitHub identity the fleet is meant
 * to dispatch and push under (#773). Deliberately derived from `FLEET_DIR`
 * (not `fleetHome()` directly) — the two systemd units
 * (`llamenos-fleet-tick.service`, `llamenos-fleet-digest.service`) and
 * `orchestrator/bin/llamenos-fleet` all hardcode `~/.llamenos-fleet/env`
 * (leading `-` on `EnvironmentFile=-%h/.llamenos-fleet/env` = missing file is
 * not fatal), so this constant MUST resolve to the same path or the
 * credential-permission guard in `checkFleetEnvFile` silently checks a file
 * nothing else reads or writes. `FLEET_DIR` already carries the
 * `.llamenos-fleet` segment — reusing it here, instead of re-deriving
 * `fleetHome() + '.llamenos-fleet'` a second time, is what keeps this one
 * source of truth. Until the file exists the fleet runs as whatever account
 * the ambient `gh`/git credentials belong to — see `fleet-env.ts`'s
 * `checkFleetEnvFile`, which `doctor` surfaces as a WARNING (not a failure)
 * for exactly that reason.
 */
export const FLEET_ENV_FILE = join(FLEET_DIR, 'env')

/**
 * Issue #838: the fleet's deterministic, always-visible reporting channel is
 * a single dedicated, pinned GitHub issue titled "Fleet digest" — created
 * once and remembered here so every later `digest`/`halt`/`resume` invocation
 * (each a separate process) resolves the SAME issue instead of searching or,
 * worse, creating a new one every pass. See `digest-issue.ts`.
 */
export const DIGEST_ISSUE_FILE = join(FLEET_DIR, 'digest-issue')

/**
 * Issue #838: "fleet PRs opened since the last digest" needs a persisted
 * high-water mark — the digest's own `hours` lookback window (default 12h)
 * is a display convenience for the existing sections, not a promise about
 * exactly when the last digest ran. Read before rendering, written after
 * (see `digest-issue.ts`'s `readLastDigestAt`/`writeLastDigestAt`).
 */
export const LAST_DIGEST_AT_FILE = join(FLEET_DIR, 'last-digest-at')

/**
 * #2742: the state `review-and-merge`'s runaway guards keep between
 * invocations — a per-PR in-flight lock and a per-head-SHA attempt ledger.
 * Each invocation is a separate process, so neither can live in memory. See
 * `review-and-merge-guards.ts`.
 */
export const REVIEW_AND_MERGE_DIR = join(FLEET_DIR, 'review-and-merge')

/**
 * The review volley's state (spec §5.1): the poller's snapshots and the
 * daemon's per-PR, per-expert records, in one SQLite file. Under `FLEET_DIR`,
 * so `FLEET_HOME` isolates it in tests like every other state path.
 */
export const VOLLEY_DIR = join(FLEET_DIR, 'volley')
export const VOLLEY_STORE_FILE = join(VOLLEY_DIR, 'volley.db')
/** One dir per sandboxed harness job (sandbox.ts): its HOME, worktree, pack and egress socket. */
export const VOLLEY_JOBS_DIR = join(VOLLEY_DIR, 'jobs')
/**
 * One dir per harness engine holding the volley's OWN model login
 * (`rv login <engine>`, logins.ts), bound into layer 1 in place of the
 * operator's. The operator's engine dirs are never mounted.
 */
export const VOLLEY_LOGINS_DIR = join(VOLLEY_DIR, 'logins')
/**
 * The daemon's own clone of the repository: the objects of every head it
 * judges, and the job worktrees' git dir. NOT under `FLEET_DIR`: the sandbox
 * refuses any mount inside it (a forbidden path), and a job worktree's gitdir
 * lives in this clone. `VOLLEY_REPO_DIR` overrides it;
 * `assertVolleyRepoOutsideFleet` refuses a value under `FLEET_DIR` at startup.
 */
export const VOLLEY_REPO_DIR = resolve(process.env['VOLLEY_REPO_DIR'] ?? join(fleetHome(), '.llamenos-volley', 'repo'))

/** Throws when the volley's clone sits at or under `FLEET_DIR` (or contains it), where no sandbox mount may be. */
export function assertVolleyRepoOutsideFleet(repoDir: string = VOLLEY_REPO_DIR, fleetDir: string = FLEET_DIR): void {
  const inside = (p: string, root: string): boolean => { const r = relative(root, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)) }
  if (inside(repoDir, fleetDir) || inside(fleetDir, repoDir)) {
    throw new Error(`VOLLEY_REPO_DIR ${repoDir} must not be under or contain FLEET_DIR ${fleetDir}: the sandbox refuses mounts there`)
  }
}
/** Pinned upstream skill repos and the materialised packs (skills.ts). */
export const VOLLEY_SKILLS_DIR = join(VOLLEY_DIR, 'skills')
/** The daemon's env file: paths and logins only, never a key (systemd `EnvironmentFile=`). */
export const VOLLEY_ENV_FILE = join(VOLLEY_DIR, 'env')

/**
 * A config path written as `~/...` (the roster's `keyFile`), resolved against
 * the same home `FLEET_DIR` is, so `FLEET_HOME` redirects it too. Any other
 * path is returned unchanged.
 */
export function resolveFleetHomePath(path: string): string {
  return path.startsWith('~/') ? join(fleetHome(), path.slice(2)) : path
}

/** #2738: the in-flight lock and per-head attempt ledger of a re-verification
 *  pass (`claimReentry`, reverify.ts). Its own directory, not shared with
 *  `review-and-merge`: the two keep separate allowances for the same head. */
export const REVERIFY_DIR = join(FLEET_DIR, 'reverify')

/**
 * `dispatch-one.sh` is NOT vendored into this repo. It lives at
 * `~/.claude/skills/supervising-dispatched-sessions/`, which is a symlink into
 * the `claude-skills` git repository — a real, separately-committed repo, not
 * an untracked local script. That means llamenos cannot pin a version of it:
 * a change committed to `claude-skills` takes effect on the very next dispatch
 * with no llamenos commit at all, and the fleet cannot run at all on a machine
 * where that repo is absent. Vendoring a duplicate here would just create a
 * second source of truth for one script, so instead `dependency.ts` verifies
 * this path is present, executable, reproducible (no uncommitted changes) and
 * carrying rules this repo can actually satisfy — see `checkDispatchDependency`.
 */
export const DISPATCH_SKILL_DIR = join(homedir(), '.claude', 'skills', 'supervising-dispatched-sessions')
export const DISPATCH_SCRIPT = join(DISPATCH_SKILL_DIR, 'dispatch-one.sh')
