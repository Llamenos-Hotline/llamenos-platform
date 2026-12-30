import { lstatSync, statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'

/**
 * The release freeze (#4266): while it is set, the fleet arms no auto-merge,
 * so approved PRs do not move main under a release being cut. It is not the
 * halt switch — dispatch, review and the queue's own housekeeping carry on.
 *
 * The setting names a file; none is configured by default. Anything at that
 * path is a freeze, and removing it lifts the freeze. It is read at every
 * arm, so it reaches a pass already running. Closed direction: a configured
 * path that cannot be read, or that could never be read as written, counts as
 * set — "could not ask" is not "no freeze".
 */
export const RELEASE_FREEZE_SETTING = 'FLEET_RELEASE_FREEZE_FILE'

export type ReleaseFreeze =
  | { frozen: false }
  /** `why` names the setting and the operator's local path: for local output, never a PR. */
  | { frozen: true; why: string }

export function checkReleaseFreeze(env: NodeJS.ProcessEnv = process.env): ReleaseFreeze {
  const path = env[RELEASE_FREEZE_SETTING]
  if (path === undefined || path === '') return { frozen: false }
  const frozen = (because: string): ReleaseFreeze =>
    ({ frozen: true, why: `${RELEASE_FREEZE_SETTING}=${path} ${because}` })
  // A relative path would mean a different file from each working directory.
  if (!isAbsolute(path)) return frozen('is not an absolute path, so it cannot be read')
  try {
    lstatSync(path)
    return frozen('exists')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') return frozen(`cannot be read (${code ?? 'unknown error'})`)
  }
  // Absent means lifted only where the directory that would hold it is there.
  try {
    statSync(dirname(path))
    return { frozen: false }
  } catch (e) {
    return frozen(`is in a directory that cannot be read (${(e as NodeJS.ErrnoException).code ?? 'unknown error'})`)
  }
}

/** `llamenos-fleet status`'s line; the watchdog matches its `release freeze: set` prefix. */
export function releaseFreezeStatusLine(freeze: ReleaseFreeze): string {
  return freeze.frozen ? `release freeze: set — ${freeze.why}` : 'release freeze: none'
}

/** What the arming point throws. The tick quotes it on the PR, so it carries no path. */
export class ReleaseFrozenError extends Error {
  constructor() {
    super('a release freeze is set, so auto-merge is not armed until it is lifted')
    this.name = 'ReleaseFrozenError'
  }
}
