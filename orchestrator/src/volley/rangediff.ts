/**
 * Approval carry-forward across head moves (spec §5.2, amendment A5).
 *
 * When a PR's head moves, an expert's earlier approval stands unless the PR's
 * OWN changes, within that expert's area, changed. A PR's own change to a
 * path is `git diff base...head -- path`, the diff from the merge base, so an
 * integrator merge from main and a rebase onto a newer base drop out.
 *
 * Each path's id is the sha256 of that diff's raw bytes, all of them: the
 * `index <old>..<new>` blob ids and the `@@` hunk headers (line numbers)
 * included (rulings R17, R18). `git patch-id` is not used: it ignores hunk
 * headers, so the same one-line edit made in two blocks with identical
 * surroundings (enable in `test`, then in `prod`) would share an id and carry
 * the approval over. The blob ids stay because a binary delta carries no
 * context: the same delta bytes against a different base make different
 * content. The cost, accepted as the safe direction: a rebase onto a base
 * that changed the SAME file voids approvals concerned with that file. A
 * rebase onto a base that changed other files leaves the diff bytes
 * identical, and every approval carries.
 *
 * The ids are stored with every verdict (`patchIds`), and carry-forward
 * compares stored maps (`changedSince`): after a force-push the old base and
 * head may be gone from the repo, so nothing here may need them again.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { concernsExpert, type Expert } from './roster.js'

const MAX_BUFFER = 256 * 1024 * 1024

/**
 * Every git option that changes diff bytes is pinned here, so the user's git
 * config cannot change an id between the verdict that recorded it and the head
 * move that compares it. `--no-renames` makes a rename a delete plus an add:
 * both paths count as changed, the conservative reading. `--binary` gives a
 * binary file a patch carrying its content. `--no-replace-objects` and
 * `core.useReplaceRefs=false` keep `refs/replace/` from swapping in other
 * objects.
 */
export const DIFF_ARGS = [
  '--no-replace-objects', '-c', 'core.useReplaceRefs=false', '-c', 'core.quotepath=off', '-c', 'diff.suppressBlankEmpty=false',
  'diff', '--no-ext-diff', '--no-color', '--no-textconv', '--no-renames', '--binary',
  '--diff-algorithm=myers', '--indent-heuristic', '--unified=3', '--inter-hunk-context=0', '--no-relative',
  '--src-prefix=a/', '--dst-prefix=b/', '--ignore-submodules=none',
]

/** Env vars that would inject config, an external diff driver, or another
 *  repository, object store, index or ref namespace than `-C repoDir`'s own. */
const STRIPPED_ENV = new Set([
  'GIT_DIFF_OPTS', 'GIT_EXTERNAL_DIFF', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
])

/** The child env. Paths after `--` are literal paths, never pathspec globs or magic. */
const GIT_ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_CONFIG') && !STRIPPED_ENV.has(k))),
  GIT_LITERAL_PATHSPECS: '1',
}

/** Run git and return its stdout as raw bytes, never round-tripped through a
 *  text decoding. */
export function git(repoDir: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repoDir, ...args], { env: GIT_ENV, maxBuffer: MAX_BUFFER, encoding: 'buffer' },
      (err, stdout) => (err === null ? resolve(stdout) : reject(err)))
  })
}

const UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Each path changed in `base...head`, mapped to the sha256 of its diff (see
 * the module doc). A path that is not valid UTF-8 is refused (a thrown error),
 * never decoded into a different path. The map has no prototype, so a path
 * named `__proto__` is an own key like any other.
 */
export async function patchIds(repoDir: string, base: string, head: string): Promise<Record<string, string>> {
  const range = `${base}...${head}`
  const paths = UTF8.decode(await git(repoDir, [...DIFF_ARGS, '--name-only', '-z', range, '--'])).split('\0').filter((p) => p !== '')
  const ids: Record<string, string> = Object.create(null) as Record<string, string>
  for (const path of paths) {
    const diff = await git(repoDir, [...DIFF_ARGS, range, '--', path])
    if (diff.length === 0) throw new Error(`git diff ${range} listed ${path} but gave no diff for it`)
    ids[path] = createHash('sha256').update(diff).digest('hex')
  }
  return ids
}

/** Paths added to, removed from, or with a different id in `current`, sorted. */
export function changedSince(recorded: Readonly<Record<string, string>>, current: Readonly<Record<string, string>>): string[] {
  const paths = new Set([...Object.keys(recorded), ...Object.keys(current)])
  const own = (ids: Readonly<Record<string, string>>, p: string): string | undefined => (Object.hasOwn(ids, p) ? ids[p] : undefined)
  return [...paths].filter((p) => own(recorded, p) !== own(current, p)).sort()
}

/** `changedSince` for two heads still in the repo, both against `base`. */
export async function changedBetweenHeads(repoDir: string, base: string, oldHead: string, newHead: string): Promise<string[]> {
  const [before, after] = await Promise.all([patchIds(repoDir, base, oldHead), patchIds(repoDir, base, newHead)])
  return changedSince(before, after)
}

/**
 * Does `expert`'s approval carry over these changed paths? True iff none of
 * them concerns it, by the same per-path test glob selection makes
 * (`concernsExpert`). Any change in its area voids the approval, however
 * small: `minChangedLines` decides whether a PR needs an expert, not whether
 * a change escapes one already reviewing it.
 */
export function carries(changed: readonly string[], expert: Expert): boolean {
  return !changed.some((path) => concernsExpert(path, expert))
}
