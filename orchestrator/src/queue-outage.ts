import {
  failedJobs, isFailureClass, ownDiffFailures,
  type AttemptJob, type PlatformFlags,
} from './queue-attempt.js'

/**
 * Branch-level failure correlation (#2585): telling "this PR's diff broke a
 * shard" from "this shard is broken for everyone".
 *
 * The attribution in queue-attempt.ts is per PR: a failed job on a shard the
 * diff schedules is `own-diff`, "a defect to fix, not a retry". That is right
 * when it is true and wrong when the break is MAIN's — #2576 (Xcode updated
 * itself and rejected `project.yml`) failed the iOS shards of a release PR that
 * changed only version files, and the feed told whoever read it to go and find
 * an iOS defect in a changelog. Reported per PR, one break looks like four
 * unrelated defects.
 *
 * THE TEST USED, stated because the issue demands it: a PR's failure is
 * called shared only when **at least two current-head PRs whose changed-file
 * sets are disjoint failed the same workflow, the same job AND the same
 * concrete failing step** in their last queue attempts. Each term closes a way
 * to be wrong:
 *
 *  - the same SHARD is not enough: a shard has dozens of steps, and two
 *    unrelated defects can both fail `ios-e2e`;
 *  - DISJOINT diffs are what makes the two failures independent witnesses — a
 *    file both PRs touch is a candidate cause for both;
 *  - CURRENT head only: a verdict about an earlier head says nothing about this
 *    one (the same head-age rule queue-feed applies; an age that cannot be read
 *    excludes the PR here, because the closed direction for a claim is the
 *    opposite of the closed direction for a skip);
 *  - a job that failed with NO failed step (a runner that vanished, a startup
 *    failure) has no concrete step and corroborates nothing.
 *
 * What it can still get wrong, and why that is acceptable: a PR queued BEHIND
 * another stacks on it, so its group runs the earlier PR's change too; two
 * disjoint PRs where one is stacked on the other can fail one step because of
 * one of them. The action does not depend on the label — a correlated PR is
 * skipped exactly as an `own-diff` PR is, never armed — so the worst outcome is
 * a wrong sentence, and the sentence says "not provably this PR's defect", not
 * "not its defect".
 *
 * A PR is relabelled only when EVERY own-diff job it failed is explained by a
 * corroborated step. One genuine failure beside a shared one keeps it
 * `own-diff`: the shared break does not excuse the defect next to it.
 *
 * A HOST/TOOLCHAIN condition is a stronger claim and needs more: two DISTINCT
 * self-hosted runners failing the same step within 60 s of each other. One
 * runner failing twice is one machine; a GitHub-hosted runner is not a host
 * this project controls; a runner or a time the API did not report is not
 * corroboration. Runner identities are used only to count how many there were
 * and are never printed — no message, log line or comment names one.
 *
 * A blocking issue/PR is named only on explicit evidence: the correlated
 * failures' own failure annotations carry `fleet-outage-tracker: #<n>`, the
 * SAME number from at least two distinct PRs. A number one PR printed names
 * nothing, and two different numbers name nothing.
 *
 * This module is pure. The reads that gather its evidence are queue-feed's.
 */

/** Two failures of one step on distinct hosts closer than this are one event. */
export const HOST_CORROBORATION_WINDOW_SEC = 60

/** One failed job of one PR's last queue attempt, down to its failing step. */
export interface StepFailure {
  workflow: string
  job: string
  /** The step that concluded in failure; `undefined` when the job failed with
   *  none recorded — such a failure is never corroborated. */
  step: string | undefined
  runner: string | undefined
  selfHosted: boolean
  /** When that step ended (ISO). */
  at: string | undefined
  /** The job's node id — its annotations are read by it. */
  nodeId: string
}

/** A PR that is admissible evidence: current head, readable non-empty diff. */
export interface OutageSubject {
  pr: number
  files: readonly string[]
  failures: readonly StepFailure[]
}

export interface OutageFinding {
  pr: number
  /** The disjoint PRs that failed the same step(s), ascending. */
  peers: number[]
  /** `job › step`, for each corroborated failure. */
  steps: string[]
  cause: 'host' | 'undetermined'
  /** Node ids of the correlated failures, by PR — where a tracker is read. */
  observations: { pr: number; nodeId: string }[]
}

const failureKey = (f: StepFailure): string | undefined =>
  f.step === undefined ? undefined : `${f.workflow}\u0000${f.job}\u0000${f.step}`

/**
 * The failed jobs of an attempt that the PR's own diff schedules, each with
 * the step it failed on. A job the diff cannot schedule failed for a sibling's
 * sake and is not this PR's evidence of anything.
 */
export function stepFailuresOf(jobs: readonly AttemptJob[], flags: PlatformFlags): StepFailure[] {
  const scheduled = new Set(ownDiffFailures(failedJobs(jobs).map((j) => j.name), flags))
  const out: StepFailure[] = []
  for (const job of failedJobs(jobs)) {
    if (!scheduled.has(job.name)) continue
    const failed = job.steps.filter((st) => st.conclusion !== '' && isFailureClass(st.conclusion))
    const base = {
      workflow: job.workflowPath, job: job.name, runner: job.runnerName,
      selfHosted: job.labels?.includes('self-hosted') === true, nodeId: job.nodeId,
    }
    if (failed.length === 0) out.push({ ...base, step: undefined, at: undefined })
    for (const st of failed) out.push({ ...base, step: st.name, at: st.completedAt })
  }
  return out
}

const disjoint = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length === 0 || b.length === 0) return false // an unread diff proves nothing
  const seen = new Set(a)
  return !b.some((f) => seen.has(f))
}

/** Two failures of one step on distinct self-hosted runners, 60 s apart at most. */
function hostCorroborated(failures: readonly StepFailure[]): boolean {
  const hosts = failures.filter((f) => f.selfHosted && f.runner !== undefined && f.at !== undefined && !Number.isNaN(Date.parse(f.at)))
  return hosts.some((a, i) => hosts.slice(i + 1).some((b) =>
    a.runner !== b.runner && Math.abs(Date.parse(a.at ?? '') - Date.parse(b.at ?? '')) <= HOST_CORROBORATION_WINDOW_SEC * 1000))
}

/**
 * Whether `pr`'s own-diff failures are all part of a break shared with
 * disjoint PRs. `ownJobs` is the job names its verdict was `own-diff` on.
 * `undefined` is the answer to everything uncertain: it leaves the verdict as
 * it was.
 */
export function findOutage(pr: number, ownJobs: readonly string[], subjects: readonly OutageSubject[]): OutageFinding | undefined {
  const me = subjects.find((s) => s.pr === pr)
  if (me === undefined || ownJobs.length === 0) return undefined
  const witnesses = subjects.filter((s) => s.pr !== pr && disjoint(me.files, s.files))

  const peers = new Set<number>()
  const steps = new Set<string>()
  const observations: { pr: number; nodeId: string }[] = []
  const corroborated: StepFailure[] = []
  for (const job of ownJobs) {
    const mine = me.failures.filter((f) => f.job === job)
    if (mine.length === 0) return undefined
    for (const f of mine) {
      const key = failureKey(f)
      const agreeing = key === undefined ? [] : witnesses.filter((w) => w.failures.some((x) => failureKey(x) === key))
      if (agreeing.length === 0) return undefined
      steps.add(`${f.job} › ${f.step ?? ''}`)
      observations.push({ pr, nodeId: f.nodeId })
      corroborated.push(f)
      for (const w of agreeing) {
        peers.add(w.pr)
        for (const x of w.failures.filter((x) => failureKey(x) === key)) {
          observations.push({ pr: w.pr, nodeId: x.nodeId })
          corroborated.push(x)
        }
      }
    }
  }
  return {
    pr,
    peers: [...peers].sort((a, b) => a - b),
    steps: [...steps],
    cause: hostCorroborated(corroborated) ? 'host' : 'undetermined',
    observations,
  }
}

/** The marker a failing step prints to name what tracks the break. */
const OUTAGE_TRACKER_RE = /fleet-outage-tracker: #(\d+)/g

/** Every tracker reference in a job's failure annotations. */
export function outageTrackerRefs(messages: readonly string[]): number[] {
  return messages.flatMap((m) => [...m.matchAll(OUTAGE_TRACKER_RE)].map((x) => Number(x[1])))
}

/**
 * The one issue/PR the correlated failures name, as `#n` — or `undefined`.
 * Explicit evidence means the same single reference from at least two
 * distinct PRs; anything less is a guess and is not printed.
 */
export function resolveBlocker(refsByPr: ReadonlyMap<number, readonly number[]>): string | undefined {
  const all = new Set([...refsByPr.values()].flat())
  if (all.size !== 1) return undefined
  const [ref] = [...all]
  const naming = [...refsByPr.values()].filter((refs) => refs.includes(ref ?? -1)).length
  return naming >= 2 ? `#${ref}` : undefined
}

const list = (prs: readonly number[]): string => prs.map((n) => `#${n}`).join(', ')

/** The skip reason. Names the correlated PRs and the step; never a runner. */
export function describeOutage(finding: OutageFinding, runLabel: string, blocker: string | undefined): string {
  const peers = list(finding.peers)
  const what = finding.steps.length === 1 ? `the step ${finding.steps[0]}` : `the steps ${finding.steps.join('; ')}`
  const cause = finding.cause === 'host'
    ? ' Two distinct self-hosted runners failed it within 60 s of each other — a host/toolchain condition, not a code defect.'
    : ''
  const tracked = blocker === undefined ? '' : ` Tracked by ${blocker}.`
  return `its last queue attempt (${runLabel}) failed ${what}, which also failed in the last queue attempt of ${peers} — ` +
    `PR(s) whose diffs share no file with it. A break shared across independent diffs, not provably this PR's defect;` +
    ` it is not armed until the break clears.${cause}${tracked}`
}
