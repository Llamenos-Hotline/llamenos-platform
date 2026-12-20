#!/usr/bin/env bun
/**
 * Deletes CI image versions older than 14 days from the internal CI packages (#3797).
 *
 *     GH_TOKEN=... bun scripts/ci/prune-ci-images.ts [--dry-run]
 *
 * The CI packages are `llamenos-ci-<name>` (the images backend-images.yml pushes) and
 * `llamenos-ci-cache` (BuildKit's layer cache). It never touches any other package, and in
 * particular never the release package: a name is deleted from only if it is in
 * {@link CI_PACKAGES}.
 *
 * What is kept, beyond anything younger than {@link RETENTION_DAYS}:
 *   - every version carrying the tag `sha-<commit>` for a commit a workflow run that has not
 *     finished is testing (queued, waiting, in progress), so a merge-queue run that is still
 *     going, or waiting for a re-run, never loses an image it pinned by digest;
 *   - in the cache package, every TAGGED version: the cache tags move, so the tagged version is
 *     the live cache however old its upload. Only untagged cache layers age out.
 *
 * Deleting a package version needs `packages: write` AND the package's "Manage Actions access" to
 * grant this repository the Admin role. A 403 is reported with that instruction, never swallowed.
 */
import { spawnSync } from 'node:child_process'

export const RETENTION_DAYS = 14
export const CI_PACKAGES = [
  'llamenos-ci-backend',
  'llamenos-ci-sip-bridge',
  'llamenos-ci-signal-notifier',
  'llamenos-ci-asterisk',
  'llamenos-ci-cache',
] as const
const CACHE_PACKAGE = 'llamenos-ci-cache'
/** Workflows whose runs pin backend images (they call backend-images.yml). */
export const IMAGE_USING_WORKFLOWS = ['ci.yml', 'main-canary.yml', 'android-nightly.yml'] as const
export const ACTIVE_RUN_STATUSES = ['queued', 'waiting', 'in_progress', 'requested', 'pending'] as const

export interface PackageVersion {
  id: number
  created_at: string
  metadata?: { container?: { tags?: string[] } }
}

/** The versions to delete from `pkg`, given the commits still under test. Pure: no I/O. */
export function selectVersionsToDelete(
  pkg: string,
  versions: readonly PackageVersion[],
  activeShas: ReadonlySet<string>,
  now: Date,
): PackageVersion[] {
  if (!(CI_PACKAGES as readonly string[]).includes(pkg)) {
    throw new Error(`refusing to prune '${pkg}': it is not one of the CI packages ${CI_PACKAGES.join(', ')}`)
  }
  const cutoff = now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000
  return versions.filter((v) => {
    const created = Date.parse(v.created_at)
    if (!Number.isFinite(created)) return false // an unreadable date is never a reason to delete
    if (created >= cutoff) return false
    const tags = v.metadata?.container?.tags ?? []
    if (tags.some((t) => t.startsWith('sha-') && activeShas.has(t.slice(4)))) return false
    if (pkg === CACHE_PACKAGE && tags.length > 0) return false
    return true
  })
}

function gh(args: string[]): string {
  const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.status !== 0) {
    const text = `${r.stderr}${r.stdout}`
    if (/HTTP 403|HTTP 404/.test(text)) {
      throw new Error(
        `${text.trim()}\nDeleting package versions needs the repository to hold the Admin role on the package: GitHub -> ` +
          `Packages -> <package> -> Package settings -> Manage Actions access (operator-side).`,
      )
    }
    throw new Error(text.trim())
  }
  return r.stdout
}

function paginate<T>(path: string): T[] {
  const out = gh(['api', '--paginate', '--slurp', path])
  return (JSON.parse(out) as T[][]).flat()
}

function activeShasFor(repo: string): Set<string> {
  const shas = new Set<string>()
  for (const wf of IMAGE_USING_WORKFLOWS) {
    for (const status of ACTIVE_RUN_STATUSES) {
      for (const run of paginate<{ workflow_runs: { head_sha: string }[] }>(
        `repos/${repo}/actions/workflows/${wf}/runs?status=${status}&per_page=100`,
      )) {
        for (const r of run.workflow_runs) shas.add(r.head_sha)
      }
    }
  }
  return shas
}

function main(): void {
  const dryRun = process.argv.includes('--dry-run')
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set')
  const owner = repo.split('/')[0]!
  const ownerKind = JSON.parse(gh(['api', `users/${owner}`])).type === 'Organization' ? 'orgs' : 'users'
  const active = activeShasFor(repo)
  console.log(`${active.size} commit(s) still under test are kept`)
  let deleted = 0
  for (const pkg of CI_PACKAGES) {
    const base = `${ownerKind}/${owner}/packages/container/${pkg}/versions`
    let versions: PackageVersion[]
    try {
      versions = paginate<PackageVersion>(`${base}?per_page=100`)
    } catch (e) {
      // A package that has never been pushed to does not exist yet; nothing to prune.
      if (/HTTP 404/.test(String(e))) { console.log(`${pkg}: no such package yet`); continue }
      throw e
    }
    const doomed = selectVersionsToDelete(pkg, versions, active, new Date())
    console.log(`${pkg}: ${versions.length} version(s), ${doomed.length} older than ${RETENTION_DAYS} days and unreferenced`)
    for (const v of doomed) {
      if (dryRun) { console.log(`  would delete ${pkg} version ${v.id} (${v.created_at})`); continue }
      gh(['api', '-X', 'DELETE', `${base}/${v.id}`])
      deleted++
    }
  }
  console.log(dryRun ? 'dry run: nothing deleted' : `deleted ${deleted} version(s)`)
}

if (import.meta.main) main()
