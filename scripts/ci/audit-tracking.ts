/**
 * audit-tracking.ts — the tracking-issue lifecycle behind the 7-day deadline (#3796).
 *
 * The scheduled audit (`.github/workflows/audit.yml`) calls `syncTracking`. Per tooling-only
 * `high` advisory it keeps exactly ONE issue, labelled `audit-deadline` and titled with the
 * advisory id; the deadline is that issue's creation date plus 7 days (audit-policy.ts reads
 * it back from GitHub's own `created_at`, which nobody can edit).
 *
 *   advisory present, no issue          create
 *   advisory present, issue closed      REOPEN the same issue — closing by hand must not restart the clock
 *   advisory present, body out of date  update
 *   advisory gone (or now blocking)     close, and drop the label so the gate stops counting it
 *
 * `planSync` is pure and tested; the `gh api` calls that carry the plan out are below it.
 */
import { spawnSync } from 'node:child_process'
import { DEADLINE_DAYS, TRACKING_LABEL, deadlineOf, type Finding } from './audit-policy'

const DAY_MS = 86_400_000

export interface SyncIssue {
  readonly number: number
  readonly ghsa: string
  readonly state: 'open' | 'closed'
  readonly createdAt: string
  readonly body: string
}

export type SyncAction =
  | { readonly kind: 'create'; readonly ghsa: string; readonly title: string; readonly body: string }
  | { readonly kind: 'update'; readonly number: number; readonly ghsa: string; readonly body: string }
  | { readonly kind: 'reopen'; readonly number: number; readonly ghsa: string; readonly body: string }
  | { readonly kind: 'close'; readonly number: number; readonly ghsa: string; readonly why: 'fixed' | 'now-blocks-directly' }

export const trackingTitle = (ghsa: string): string => `Dependency advisory ${ghsa} (tooling-only, high): fix within ${DEADLINE_DAYS} days`

const isoDay = (d: Date): string => d.toISOString().slice(0, 10)

export function renderIssueBody(ghsa: string, findings: readonly Finding[], deadline: Date): string {
  const rows = [...new Set(findings.map((f) => `- \`${f.pkg}\` in \`${f.tree}\` — ${f.title || 'no title'} (vulnerable ${f.range || 'range unknown'})`))].sort()
  return [
    `Opened by the scheduled dependency audit (\`.github/workflows/audit.yml\`). Do not edit; it is rewritten on every run.`,
    '',
    `**Advisory:** https://github.com/advisories/${ghsa}`,
    `**Scope:** tooling only — reachable from no production dependency, so it ships in no server image and no client bundle.`,
    `**Fix deadline:** ${isoDay(deadline)} (${DEADLINE_DAYS} days after this issue was opened).`,
    '',
    'Affected:',
    ...rows,
    '',
    'What happens next:',
    `- Until the deadline, merges are unaffected, except a PR that changes a manifest or lockfile: it fails while this advisory is present.`,
    `- After the deadline, the dependency audit fails **every** merge until the advisory is fixed.`,
    `- Upgrade the tool to a patched version. Closing this issue by hand does not stop the clock: it is reopened while the advisory is still reported, and closes itself once it is not.`,
    `- A \`critical\` advisory never waits: it blocks immediately, and is not tracked here.`,
  ].join('\n')
}

export interface SyncInput {
  readonly findings: readonly Finding[]
  readonly allowlist: ReadonlySet<string>
  readonly existing: readonly SyncIssue[]
  readonly now: Date
}

export function planSync(input: SyncInput): SyncAction[] {
  const allow = new Set([...input.allowlist].map((s) => s.toLowerCase()))
  const byGhsa = new Map<string, Finding[]>()
  for (const f of input.findings) {
    if (f.scope !== 'tooling' || f.severity !== 'high' || allow.has(f.ghsa.toLowerCase())) continue
    byGhsa.set(f.ghsa, [...(byGhsa.get(f.ghsa) ?? []), f])
  }
  const blockingDirectly = new Set(
    input.findings.filter((f) => f.scope === 'production' || f.severity === 'critical').map((f) => f.ghsa.toLowerCase()),
  )

  const issuesFor = (ghsa: string): SyncIssue[] =>
    input.existing.filter((i) => i.ghsa.toLowerCase() === ghsa.toLowerCase()).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))

  const actions: SyncAction[] = []
  for (const [ghsa, findings] of byGhsa) {
    const keep = issuesFor(ghsa)[0]
    if (!keep) {
      const deadline = new Date(input.now.getTime() + DEADLINE_DAYS * DAY_MS)
      actions.push({ kind: 'create', ghsa, title: trackingTitle(ghsa), body: renderIssueBody(ghsa, findings, deadline) })
      continue
    }
    const body = renderIssueBody(ghsa, findings, deadlineOf(keep))
    if (keep.state === 'closed') actions.push({ kind: 'reopen', number: keep.number, ghsa, body })
    else if (keep.body !== body) actions.push({ kind: 'update', number: keep.number, ghsa, body })
  }

  const wanted = new Set([...byGhsa.keys()].map((g) => g.toLowerCase()))
  for (const i of input.existing) {
    if (i.state !== 'open' || wanted.has(i.ghsa.toLowerCase())) continue
    actions.push({ kind: 'close', number: i.number, ghsa: i.ghsa, why: blockingDirectly.has(i.ghsa.toLowerCase()) ? 'now-blocks-directly' : 'fixed' })
  }
  return actions
}

// ── effects ────────────────────────────────────────────────────────────────

function gh(args: readonly string[], input?: string): string {
  const r = spawnSync('gh', [...args], { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 4).join(' ')} failed (exit ${r.status}): ${r.stderr}`)
  return r.stdout
}

/** Every issue carrying the tracking label, open and closed. A read failure throws: the sync must not guess. */
export function listTrackingIssues(repo: string): { raw: string; issues: SyncIssue[] } {
  const raw = gh(['api', '--paginate', `repos/${repo}/issues?labels=${TRACKING_LABEL}&state=all&per_page=100`, '--jq', '.[]'])
  const issues: SyncIssue[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    const i = JSON.parse(line) as Record<string, unknown>
    if (i.pull_request) continue
    const ghsa = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i.exec(String(i.title))?.[0]
    if (!ghsa) throw new Error(`#${String(i.number)} carries the ${TRACKING_LABEL} label but its title names no advisory`)
    issues.push({
      number: Number(i.number),
      ghsa: `GHSA-${ghsa.slice(5).toLowerCase()}`,
      state: i.state === 'closed' ? 'closed' : 'open',
      createdAt: String(i.created_at),
      body: typeof i.body === 'string' ? i.body : '',
    })
  }
  return { raw, issues }
}

const field = (name: string, value: string): string[] => ['-f', `${name}=${value}`]

export function applySync(repo: string, actions: readonly SyncAction[]): void {
  if (actions.length === 0) return
  gh(['label', 'create', TRACKING_LABEL, '--repo', repo, '--color', 'b60205', '--description', 'Tooling-only dependency advisory with a fix deadline (#3796)', '--force'])
  for (const a of actions) {
    switch (a.kind) {
      case 'create':
        gh(['api', '-X', 'POST', `repos/${repo}/issues`, ...field('title', a.title), ...field('body', a.body), '-f', `labels[]=${TRACKING_LABEL}`])
        break
      case 'update':
        gh(['api', '-X', 'PATCH', `repos/${repo}/issues/${a.number}`, ...field('body', a.body)])
        break
      case 'reopen':
        gh(['api', '-X', 'PATCH', `repos/${repo}/issues/${a.number}`, ...field('state', 'open'), ...field('body', a.body)])
        gh(['api', '-X', 'POST', `repos/${repo}/issues/${a.number}/comments`, ...field('body', `Reopened: ${a.ghsa} is still reported by the audit, so the original deadline stands.`)])
        break
      case 'close':
        gh(['api', '-X', 'POST', `repos/${repo}/issues/${a.number}/comments`, ...field('body', a.why === 'fixed' ? `${a.ghsa} is no longer reported by the audit. Closing.` : `${a.ghsa} is no longer a tooling-only high (it now reaches production or is critical), so the audit blocks directly. Closing.`)])
        // Drop the label first: the gate counts every labelled issue, open or closed.
        gh(['api', '-X', 'DELETE', `repos/${repo}/issues/${a.number}/labels/${TRACKING_LABEL}`])
        gh(['api', '-X', 'PATCH', `repos/${repo}/issues/${a.number}`, ...field('state', 'closed'), ...field('state_reason', 'completed')])
        break
    }
  }
}
