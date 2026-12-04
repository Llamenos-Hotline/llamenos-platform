import { REPO, commitSha, describeGhFailure, ghJson } from './gh.js'
import { checkHalt } from './killswitch.js'
import { defaultMissingChecksDeps } from './missing-checks.js'
import { defaultQueueFeedDeps } from './queue-feed.js'
import type { CoverageDeps, PatchFile, QueueEntry, SweepPr } from './review-recorded-sweep.js'

/**
 * The live wiring of the verdict recorder (`review-recorded-sweep.ts`): one
 * `gh` read per dep, nothing decided here. The two ports that write (`ready`,
 * `post`) are INJECTED — see `verdictRecorderPorts` in review-and-merge.ts for
 * why this file may not hold them.
 */

const MERGE_QUEUE_ENTRIES_QUERY = `
query($owner: String!, $repo: String!, $branch: String!) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: $branch) {
      entries(first: 50) {
        totalCount
        nodes { state position pullRequest { number } baseCommit { oid } headCommit { oid } }
      }
    }
  }
}
`.trim()

interface EntriesResponse {
  data?: { repository?: { mergeQueue?: { entries?: { totalCount?: number; nodes?: {
    state?: string; position?: number
    pullRequest?: { number?: number } | null
    baseCommit?: { oid?: string } | null
    headCommit?: { oid?: string } | null
  }[] | null } } | null } | null } | null
  errors?: unknown
}

interface RawPatchFile {
  filename?: string; status?: string; previous_filename?: string; patch?: string; sha?: string; changes?: number
}

const toPatchFile = (f: RawPatchFile): PatchFile[] => (typeof f.filename === 'string'
  ? [{
      filename: f.filename,
      status: f.status ?? '',
      ...(f.previous_filename !== undefined ? { previousFilename: f.previous_filename } : {}),
      ...(f.patch !== undefined ? { patch: f.patch } : {}),
      ...(f.sha !== undefined ? { sha: f.sha } : {}),
      changes: f.changes ?? 0,
    }]
  : [])

const SHA_RE = /^[0-9a-f]{40}$/
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

export function defaultRecordedSweepDeps(
  repoRoot: string,
  ports: Pick<CoverageDeps, 'recorderReady' | 'post'>,
  log: (msg: string) => void,
): CoverageDeps {
  const [owner, repoName] = REPO.split('/')
  const feed = defaultQueueFeedDeps(repoRoot, async () => { throw new Error('the verdict recorder never arms auto-merge') }, log)
  const readCheckRuns = defaultMissingChecksDeps().fetchCheckRuns
  const toSweepPr = (data: {
    number: number; headRefOid: string; headRefName: string; baseRefName: string; isDraft: boolean
    labels: { name: string }[]; title?: string; body?: string | null; author?: { login?: string | null } | null
  }): SweepPr => ({
    number: data.number,
    headRefOid: data.headRefOid,
    headRefName: data.headRefName,
    baseRefName: data.baseRefName,
    isDraft: data.isDraft,
    labels: (data.labels ?? []).map((l) => l.name),
    claim: { title: data.title ?? '', body: data.body ?? '' },
    description: `${data.title ?? ''}\n\n${data.body ?? ''}`,
    author: data.author?.login ?? undefined,
  })
  const PR_FIELDS = 'number,headRefOid,headRefName,baseRefName,isDraft,labels,title,body,author'

  return {
    checkHalt,
    recorderReady: ports.recorderReady,
    post: ports.post,
    readPrCommits: feed.readPrCommits,
    readPrDiff: feed.readPrDiff,
    readKnopeToml: feed.readKnopeToml,
    resolveReviewer: feed.resolveReviewer,
    log,
    readCheckRuns,
    listOpenPrs: async (branch) => {
      const data = await ghJson<Parameters<typeof toSweepPr>[0][]>(
        ['pr', 'list', '--state', 'open', '--base', branch, '--limit', '200', '--json', PR_FIELDS], 60_000,
        (d) => log(`record-verdicts: listing open PRs failed: ${d}`),
      )
      return data?.map(toSweepPr)
    },
    readPr: async (pr) => {
      const data = await ghJson<Parameters<typeof toSweepPr>[0]>(
        ['pr', 'view', String(pr), '--json', PR_FIELDS], 30_000,
        (d) => log(`record-verdicts: reading PR #${pr} failed: ${d}`),
      )
      return data === undefined ? undefined : toSweepPr(data)
    },
    readPrPatchFiles: async (pr) => {
      const pages = await ghJson<RawPatchFile[][]>(
        ['api', '--paginate', '--slurp', `repos/${REPO}/pulls/${Number(pr)}/files?per_page=100`], 60_000,
        (d) => log(`record-verdicts: reading PR #${pr}'s files failed: ${d}`),
      )
      return pages?.flat().flatMap(toPatchFile)
    },
    readCompareFiles: async (base, head) => {
      let b: string, h: string
      try {
        // `head` is always a commit; `base` is a commit or a branch name. Both
        // end up in a URL path, so neither may be anything that could walk it.
        h = commitSha(head)
        b = SHA_RE.test(base) ? base : BRANCH_RE.test(base) && !base.includes('..') ? encodeURIComponent(base) : commitSha(base)
      } catch (e) {
        log(`record-verdicts: refusing to compare ${base}...${head}: ${describeGhFailure(e)}`)
        return undefined
      }
      const pages = await ghJson<{ files?: RawPatchFile[] }[]>(
        ['api', '--paginate', '--slurp', `repos/${REPO}/compare/${b}...${h}?per_page=100`], 60_000,
        (d) => log(`record-verdicts: comparing ${b.slice(0, 12)}...${h.slice(0, 12)} failed: ${d}`),
      )
      return pages?.flatMap((p) => p.files ?? []).flatMap(toPatchFile)
    },
    listQueueEntries: async (branch) => {
      const raw = await ghJson<EntriesResponse>([
        'api', 'graphql',
        '-f', `query=${MERGE_QUEUE_ENTRIES_QUERY}`,
        '-f', `owner=${owner ?? ''}`,
        '-f', `repo=${repoName ?? ''}`,
        '-f', `branch=${branch}`,
      ], 60_000, (d) => log(`record-verdicts: reading the merge queue for ${branch} failed: ${d}`))
      if (raw === undefined || raw.errors !== undefined) return undefined
      const queue = raw.data?.repository?.mergeQueue
      if (queue === undefined) return undefined
      if (queue === null) return null
      const nodes = queue.entries?.nodes ?? []
      // An incomplete listing is "cannot decide": a group past the first page
      // would otherwise never be recorded and read as simply absent.
      if (typeof queue.entries?.totalCount === 'number' && queue.entries.totalCount > nodes.length) return undefined
      const entries: QueueEntry[] = []
      for (const n of nodes) {
        if (typeof n?.pullRequest?.number !== 'number') return undefined
        const oid = (c: { oid?: string } | null | undefined): string | undefined => (typeof c?.oid === 'string' && SHA_RE.test(c.oid) ? c.oid : undefined)
        entries.push({ pr: n.pullRequest.number, state: n.state ?? '', baseCommit: oid(n.baseCommit), headCommit: oid(n.headCommit) })
      }
      return entries
    },
    listRecentGroupHeads: async (branch) => {
      const runs = await feed.listMergeGroupRuns(branch)
      if (runs === undefined) return undefined
      const seen = new Set<string>()
      return [...runs]
        .filter((r) => r.headBranch.startsWith(`gh-readonly-queue/${branch}/`))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .flatMap((r) => (seen.has(r.headSha) ? [] : (seen.add(r.headSha), [r.headSha])))
    },
  }
}

