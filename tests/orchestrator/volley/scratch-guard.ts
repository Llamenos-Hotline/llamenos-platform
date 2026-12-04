/**
 * The volley sandbox and egress suites create, rewrite and delete fixture
 * homes, job roots and worktrees. None of that may ever land in the real
 * home: run without the orchestrator vitest config, `FLEET_HOME` is unset and
 * fleet paths resolve into it. `assertScratchPath` throws for any path at or
 * under the real home (both `os.homedir()` and the passwd entry, resolved
 * through symlinks); the suites call it at module load for every root they
 * write under, and again on every path they create, write or delete.
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

function canonical(p: string): string {
  let head = resolve(p)
  const tail: string[] = []
  while (!existsSync(head)) {
    const up = dirname(head)
    if (up === head) return resolve(p)
    tail.unshift(head.slice(up.length + (up.endsWith(sep) ? 0 : 1)))
    head = up
  }
  return join(realpathSync(head), ...tail)
}

const REAL_HOMES = [...new Set([homedir(), userInfo().homedir].flatMap((h) => [resolve(h), canonical(h)]))]

export function assertScratchPath(p: string): string {
  for (const c of new Set([resolve(p), canonical(p)])) {
    for (const h of REAL_HOMES) {
      if (c === h || c.startsWith(h.endsWith(sep) ? h : h + sep)) {
        throw new Error(`test scratch guard: refusing to write or delete ${p}: it is under the real home ${h}`)
      }
    }
  }
  return p
}
