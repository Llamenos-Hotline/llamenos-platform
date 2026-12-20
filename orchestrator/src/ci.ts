import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFile } from 'node:fs/promises'
import { UNSCOPED_LANE_ID, type Lane } from './config.js'
import type { AutomatedProvenance, VerifyInput, VerifyReport } from './verify.js'
import { changedFilesFrom } from './verify.js'
import { claimDigest, finalLine, outOfScopeFindings, requiredAdditionalReviewers, type PrClaim, type SecondOpinionInput, type SecondOpinionResult, type EngineFailureKind, type PartialReview } from './review.js'
import {
  diffHash, hasCacheKey, isClaimDigest, isTreeSha, reviewBinding, reviewSetTag, type CachedVerdict, type EarnedVerdict, type LastVerdictLookup, type ReviewCache, type ReviewCacheKey,
} from './review-cache.js'
import { join } from 'node:path'
import {
  buildGateTrace, fragmentRouteLines, laneScopeDeltaLines, reviewLanesLines, supplyChainWaiverLines, trustSnapshotLines,
} from './trace.js'
import { tierFor, type ImpactTier } from './impact.js'
import { isReviewerLabel, type ReviewerProfile, type ReviewerResolution } from './specialist.js'
import { KNOPE_RELEASE_BRANCH } from './roles/release.js'
import { releasePrShape } from './release-shape.js'
import type { AppRecordedVerdict } from './review-app-verdict.js'

const execFileAsync = promisify(execFile)

/**
 * The fleet's gates, expressed as the only thing GitHub can actually enforce:
 * two CI jobs named `fleet/verify` and `fleet/review`. Both run their full
 * logic on EVERY pull request, on GitHub's runners, against the PR's head
 * commit — never on the operator's laptop before the PR exists, and with no
 * branch-name opt-out.
 *
 * The migration is complete as of this commit: the ruleset requires both
 * checks, and `merge.ts`'s in-process gate — which nothing outside this
 * process was ever bound by — is deleted. What stops a merge now is GitHub. The previous design decided
 * "may this merge?" in-process and then ran the merge itself; GitHub knew
 * nothing about it, so anyone could merge a fleet PR on the repo's own CI
 * alone, which is what happened to the fleet's first live PR (#662).
 *
 * THE INVARIANT, and the reason this round exists: **the gate never executes
 * code from the commit it judges — it reads it.** The jobs check out the
 * PR's BASE commit, install from the BASE lockfile with `--ignore-scripts`,
 * and run this orchestrator from that trusted tree. The head commit is
 * fetched as an object and extracted with `git archive | tar` into a
 * directory with no `.git` — files, never a checkout, never a module path.
 *
 * The first version of this design checked out the head and ran
 * `bun install` plus the CLI from it. A PR editing `package.json` (an
 * install script) or `bun.lockb` (a postinstall) therefore got arbitrary
 * execution inside both gate jobs BEFORE any verdict was computed — enough
 * to force exit 0 on both and to read the review key out of the runner's
 * HOME. Neither file was code-owned, so no human would have seen it. The
 * judge was running the defendant's code; `fleet/review` itself caught it.
 *
 * Nothing here posts a commit status. An Actions job already IS a check run
 * named after the job, and that name is what the ruleset requires — posting a
 * same-named status on top would be a second copy of the same verdict, and
 * the `statuses: write` permission it needed is exactly what makes fork PRs
 * unmergeable. These functions return a verdict; the CLI turns it into an
 * exit code and prints the reason. Red job, red check, one fact.
 *
 * Check runs are per-commit, so the verified-commit pin the old merge path
 * enforced with a gh flag comes free: a push moves the head, and the new head
 * has no green check of its own. Fail-closed by construction — a job that
 * does not run leaves its required check missing, and the merge is blocked.
 */
export const VERIFY_JOB = 'fleet/verify'
export const REVIEW_JOB = 'fleet/review'
/**
 * The check run `review-and-merge` posts as the `llamenos-fleet-review` App
 * (#2816). It is NOT `fleet/review`, and must never be: the ruleset requires
 * `fleet/review` with `integration_id: any`, so a same-named run from a second
 * app is a SECOND carrier of the required context on the head, and the
 * context's verdict is the worst of its carriers (#2871: the App's PASS was
 * outvoted by the Actions carrier's `NO-VERDICT:unreviewed`). Under this name
 * it satisfies nothing; the Actions carrier READS it (`review-app-verdict.ts`)
 * and concludes — the head keeps exactly one `fleet/review`.
 */
export const REVIEW_RECORDED_JOB = `${REVIEW_JOB}/recorded`
/**
 * The check a review REQUEST is evaluated on (#2813/#2815): the caller job
 * `re-evaluate` in fleet-review-re-evaluate.yml, then the called workflow's
 * `fleet/review/re-evaluate` job. It carries no required name, so its result
 * never gates anything — which is why a failure HERE (a host problem) leaves
 * the carrier still reading its earlier `NO-VERDICT:*`, and the board must
 * read this check to tell "the gate could not ask" from "the code is wrong".
 * tests/orchestrator/required-context-creation.test.ts pins this to what the
 * workflows evaluate to.
 */
export const REVIEW_RE_EVALUATE_CHECK = `re-evaluate / ${REVIEW_JOB}/re-evaluate`

/**
 * The display name of the mandatory non-author review (`secondOpinion`),
 * which is in every review set and is never a reviewer PROFILE — profiles
 * (specialist.ts) run alongside it, never instead of it.
 */
export const GENERAL_REVIEWER = 'general'

/** One reviewer's verdict as the PR will show it — see `publishReport`. */
export interface ReviewReportEntry {
  reviewer: string
  verdict: 'PASS' | 'FAIL' | 'UNREADABLE'
  /** The reviewer's own text in full, findings included — never just the
   *  one-line `VERDICT:`, which is the whole defect this exists to fix. */
  body: string
}

/**
 * `fleet/review` runs when a review is REQUESTED from this account (#1158).
 * Requesting a review is a real, human-meaningful act that already means
 * "look at this now"; the `review` LABEL it replaces never meant that, which
 * is why release PRs could never satisfy the gate at all (#1114) — nothing
 * labelled them.
 */
export const REVIEW_REQUEST_LOGIN = 'llamenos-auto'

/** The operator's own login. Accepted on the knope release PR, and on any PR
 *  `REVIEW_REQUEST_LOGIN` itself authored — see `reviewTriggerLogins`. */
export const RELEASE_REVIEW_REQUEST_LOGIN = 'rhonda-rodododo'

/**
 * PR authors whose diffs get a real `fleet/review` CHECK but never a model
 * call — it concludes green immediately (`bot-authored` below).
 *
 * Matched on AUTHOR, never on branch name. `dependabot/**` is a convention
 * anyone with push access can imitate, so keying the skip on the branch would
 * hand a free review bypass to any human who names a branch `dependabot/x`.
 * The author of a Dependabot PR is set by GitHub and cannot be spoofed that
 * way. The PR author alone is NOT enough, though: the skip also requires every
 * commit on the branch to be a bot's (`commitsAllBotAuthored`, #2284).
 *
 * WHY SKIPPING IS DEFENSIBLE HERE, when a review normally is not optional:
 * the reviewer that refused #1273 made the argument itself — a model reading
 * a `bun.lock`/`Cargo.lock`/action-pin diff sees version numbers and hashes,
 * never the code the registry actually publishes. Supply-chain compromises
 * put the payload in the package, not the diff. So the model review buys
 * almost nothing on precisely this class of change, while costing a full
 * review cycle each time Dependabot force-pushes. The checkpoint that does
 * carry weight is a human pressing Merge, and that is untouched:
 * `require_extra_approval_for_unattributed_changes` still applies and
 * dependabot-auto-approve.yml deliberately does not auto-merge.
 */
export const REVIEW_SKIP_AUTHORS: readonly string[] = ['dependabot[bot]', 'dependabot']

/**
 * One commit on a PR, as `GET /repos/{r}/pulls/{n}/commits` reports it:
 * the GitHub LOGIN of its author and committer (`null` when the git email
 * maps to no account).
 */
export interface PrCommitIdentity {
  sha: string
  authorLogin: string | null | undefined
  committerLogin: string | null | undefined
  /** GitHub's `commit.verification.verified` — a signature GitHub checked. */
  verified: boolean | null | undefined
}

/**
 * GitHub's own committer identity for every commit made through its API or
 * web UI. Dependabot's commits are made that way, so on a genuine Dependabot
 * commit the AUTHOR is `dependabot[bot]` and the COMMITTER is `web-flow`
 * (measured on #2278). It is accepted as a committer ONLY alongside a bot
 * author: it is equally the committer of a human's "Update branch" click or
 * web edit, and there the author is the human.
 */
const WEB_FLOW_COMMITTER = 'web-flow'

/** The API returns at most 250 commits, 100 per page; the gate reads one page. */
export const PR_COMMITS_PAGE_SIZE = 100

/**
 * Is EVERY commit on the PR a bot's? The bot-authored skip is only as good as
 * this: keyed on the PR author alone, anyone could push onto a Dependabot
 * branch and ride its skip (#2040 carried three `llamenos-auto` commits
 * through unreviewed; #2254 the same).
 *
 * A commit counts only when its author is in `REVIEW_SKIP_AUTHORS` AND its
 * committer is too (or `web-flow`, see above). Both matter: author is
 * whoever the commit CLAIMS to be from, committer is whoever recorded it, and
 * a bot-authored commit committed by a human (a cherry-pick, an amend) is a
 * human's change. MERGE COMMITS are deliberately not exempted: a merge is the
 * one place a human can alter content with no diff of its own (conflict
 * resolution), and nothing here can prove a merge introduced nothing. It
 * costs the common case nothing — Dependabot's rebase rewrites its commits
 * (bot author, `web-flow` committer), it never creates a merge — and a human
 * "Update branch" click on a bot PR is the one thing that now gets a review.
 *
 * Every commit must also carry a signature GitHub verified (Dependabot's
 * do): author and committer are plain git fields any pusher can write, so
 * without it an unsigned commit claiming to be Dependabot would pass.
 *
 * The list must contain `headSha` — the PR commit this run actually judges:
 * the judged head itself, or in a merge group the PR head the group was built
 * from (`prHeadBehind`). The list is a live read and a push can land between
 * the gate's checkout and it; a list that does not contain the judged head
 * describes some other tree, so it proves nothing about this one.
 *
 * Fails closed: no commits, an unresolvable login, an unverified commit, a
 * list that omits the judged head, or a possibly-truncated list all answer
 * "not all bot". The reason is for the log.
 *
 * Limit, stated: someone able to use GitHub's commit API could still obtain a
 * verified commit under Dependabot's identity. This closes the way the hole
 * is actually hit — a commit pushed under its own identity — not that
 * impersonation. The PR-author check it sits beside has the same property.
 */
export function commitsAllBotAuthored(
  commits: readonly PrCommitIdentity[] | undefined,
  headSha: string,
): { ok: true } | { ok: false; reason: string } {
  if (commits === undefined) return { ok: false, reason: 'the PR\'s commits could not be read' }
  if (commits.length === 0) return { ok: false, reason: 'the PR\'s commit list is empty' }
  if (commits.length >= PR_COMMITS_PAGE_SIZE) {
    return { ok: false, reason: `the PR has ${commits.length}+ commits, more than one page — cannot show every one is a bot's` }
  }
  if (!commits.some((c) => c.sha === headSha)) {
    return { ok: false, reason: `the commit list does not include the judged head ${headSha.slice(0, 8)} — it was read for a different push` }
  }
  const isBot = (login: string) => REVIEW_SKIP_AUTHORS.some((a) => a.toLowerCase() === login)
  for (const c of commits) {
    const author = loginOf(c.authorLogin ?? undefined)
    const committer = loginOf(c.committerLogin ?? undefined)
    const short = c.sha.slice(0, 8)
    if (author === undefined || committer === undefined) {
      return { ok: false, reason: `commit ${short} has no resolvable ${author === undefined ? 'author' : 'committer'} login` }
    }
    if (c.verified !== true) return { ok: false, reason: `commit ${short} has no GitHub-verified signature` }
    if (!isBot(author)) return { ok: false, reason: `commit ${short} is authored by ${author}, not a bot` }
    if (!isBot(committer) && committer !== WEB_FLOW_COMMITTER) {
      return { ok: false, reason: `commit ${short} is committed by ${committer}, not a bot` }
    }
  }
  return { ok: true }
}

/**
 * Does the commit the merge queue built hold `prHead` merged onto the group's
 * base, and nothing else? Compared by TREE, so content and not file names
 * answers: another entry's edit to a file this PR also touches is caught. The
 * queue squashes, and `git merge-tree` reproduces the tree it builds.
 *
 * `prHead` may be missing from the base checkout, so it is fetched by sha.
 * Throws when git cannot answer.
 */
async function mergeGroupHoldsOnly(
  ctx: Pick<CiContext, 'repoDir' | 'baseSha' | 'headSha'>,
  prHead: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const git = async (...args: string[]): Promise<string> =>
    (await execFileAsync('git', ['-C', ctx.repoDir, ...args], { maxBuffer: 32 * 1024 * 1024 })).stdout.trim()
  try {
    await git('cat-file', '-e', `${prHead}^{commit}`)
  } catch {
    await git('fetch', '--quiet', '--no-tags', 'origin', prHead)
  }
  let merged: string
  try {
    merged = await git('merge-tree', '--write-tree', '--no-messages', ctx.baseSha, prHead)
  } catch (e) {
    return { ok: false, reason: `PR head ${prHead.slice(0, 8)} could not be merged onto the group base ${ctx.baseSha.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}` }
  }
  const group = await git('rev-parse', '--verify', `${ctx.headSha}^{tree}`)
  if (merged === group) return { ok: true }
  const differing = changedFilesFrom(await git('diff', '--name-only', '--no-renames', merged, group))
  return {
    ok: false,
    reason: `the merge group ${ctx.headSha.slice(0, 8)} is not PR head ${prHead.slice(0, 8)} merged onto its base ` +
      `${ctx.baseSha.slice(0, 8)} — they differ in ${differing.join(', ')}`,
  }
}

/**
 * The PR commit that a run's judged head stands for. On `pull_request` that is
 * the judged head itself. A `merge_group` run judges a commit the QUEUE built,
 * which is in no PR's commit list, so it stands for the PR's own head — and
 * only once the group is shown to hold that head and nothing else (#3599).
 */
async function prHeadBehind(input: {
  ctx: Pick<CiContext, 'repoDir' | 'baseSha' | 'headSha'>
  eventName: string | undefined
  prHead: string | undefined
}): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> {
  const { ctx, eventName, prHead } = input
  if (eventName !== 'merge_group') return { ok: true, sha: ctx.headSha }
  if (prHead === undefined) return { ok: false, reason: 'the PR\'s head could not be read, so nothing ties this merge group to it' }
  try {
    const only = await mergeGroupHoldsOnly(ctx, prHead)
    return only.ok ? { ok: true, sha: prHead } : only
  } catch (e) {
    return { ok: false, reason: `the merge group could not be compared with PR head ${prHead.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/**
 * Is this lane-less PR automation — and so entitled to the supply chain its
 * branch name could never earn it? (#3308)
 *
 * A PR whose branch is not `fleet/<lane>/<item>` has no lane and owns no
 * supply-chain path, so `fleet/verify` refuses it every one. That is the
 * default and it must stay the default: the branch name is the one string the
 * author picks, and the hole this closes was "pick a name that is not a lane".
 * Two kinds of PR are not authors at all and are admitted on evidence the
 * sender cannot pick:
 *
 *  - knope's release PR, by `releasePrShape`: the branch AND a diff that is
 *    only a version swap in files `knope.toml` lists. A diff that stops
 *    looking like one is refused again, so the name alone grants nothing.
 *  - a Dependabot PR, by IDENTITY: the PR's author and EVERY commit on it a
 *    bot's, each carrying a signature GitHub verified (`commitsAllBotAuthored`).
 *    The same evidence the review gate asks before it skips a model review.
 *    In a merge group those commits are the PR's behind the queue entry, and
 *    the group must hold nothing but them (`prHeadBehind`).
 *
 * Fails closed in every direction: an unwired lookup, a throw, an unreadable
 * `knope.toml`, PR head or commit list is `undefined`, which is the strict case.
 */
export async function automatedProvenance(input: {
  ctx: Pick<CiContext, 'branch' | 'repoDir' | 'baseSha' | 'headSha'>
  /** `GITHUB_EVENT_NAME`, which the runner sets. */
  eventName: string | undefined
  /** The PR's head from the live PR read — never derived from a branch name. */
  prHead: string | undefined
  diff: () => Promise<string>
  changedFiles: () => Promise<readonly string[]>
  knopeConfig?: (() => Promise<string>) | undefined
  prAuthor?: string | undefined
  prCommits?: (() => Promise<readonly PrCommitIdentity[] | undefined>) | undefined
  log(msg: string): void
}): Promise<AutomatedProvenance | undefined> {
  const { ctx, log } = input
  if (ctx.branch === KNOPE_RELEASE_BRANCH && input.knopeConfig !== undefined) {
    try {
      const shape = releasePrShape({
        branch: ctx.branch, diff: await input.diff(), changedFiles: await input.changedFiles(),
        knopeToml: await input.knopeConfig(),
      })
      if (shape.ok) {
        return {
          kind: 'release-pr',
          reason: `knope's release PR, a pure version swap ${shape.from} → ${shape.to} in ${shape.files.length} knope-versioned files`,
        }
      }
      log(`the "${KNOPE_RELEASE_BRANCH}" branch is NOT a version-only release diff, so it is refused the supply chain: ${shape.reason}`)
    } catch (e) {
      log(`could not establish the release shape (fail closed): ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const author = loginOf(input.prAuthor)
  if (author !== undefined && REVIEW_SKIP_AUTHORS.some((a) => a.toLowerCase() === author)) {
    let commits: readonly PrCommitIdentity[] | undefined
    try {
      commits = input.prCommits === undefined ? undefined : await input.prCommits()
    } catch (e) {
      log(`reading the PR's commits threw (fail closed): ${e instanceof Error ? e.message : String(e)}`)
    }
    const behind = await prHeadBehind(input)
    const allBot = behind.ok ? commitsAllBotAuthored(commits, behind.sha) : behind
    if (allBot.ok) {
      return { kind: 'bot-authored', reason: `authored by ${author}, every commit a bot's with a GitHub-verified signature` }
    }
    log(`authored by ${author} but refused the supply chain: ${allBot.reason}`)
  }
  return undefined
}

/**
 * The `pull_request` ACTIONS that put a head in front of the merge gate with
 * no review request attached: `opened` (a head the gate has never seen) and
 * `synchronize` (the head moved — a push, a force-push, a rebase, or the
 * "Update branch" button). They are exactly the actions on which every OTHER
 * required context (`ci-status`, `gitleaks`, `CodeQL`, `fleet/verify`) is
 * created, and tests/orchestrator/required-context-creation.test.ts fails if
 * `fleet-review.yml` stops triggering on any of them. `reopened` is NOT one
 * (#2816): over an unchanged head it created a second carrier of every
 * required context, so no carrier workflow triggers on it and
 * `carriers-on-reopen.yml` reports a reopened head that has none.
 *
 * `opened` joined `synchronize` in #2806. Before that the only
 * route to a FIRST `fleet/review` on a PR was a review request, and the only
 * automatic review request is CODEOWNERS — so a PR touching only paths no
 * entry owns (#2805: a Dependabot bump of `deploy/docker/Dockerfile`) got no
 * request, no Fleet Review run, and no `fleet/review` check run at all. A
 * required context that does not exist is never satisfied, so the PR sat
 * BLOCKED indefinitely with every visible check green. On `opened` the gate
 * now concludes on its own terms — `bot-authored`, `release-pr`, `low-tier`
 * green; `unreviewed` red, naming whom to ask — and a later review request
 * replaces that with a real verdict.
 *
 * `fleet-review.yml` triggers on `synchronize` (#1284) for ONE reason: `fleet/review`
 * is a required context under `strict_required_status_checks_policy`, and a
 * check run attaches to the commit it ran on. A rebase moves the head, the
 * earned verdict stays on the OLD sha, and the new head carries no
 * `fleet/review` at all — a permanent block that only a manual
 * remove-then-re-add of the reviewer could clear.
 *
 * It may REPUBLISH a verdict the PR already earned; it may never START one.
 * `isRepublishOnlyEvent` is that rule, and `decideReviewGate` enforces it
 * structurally rather than relying on a synchronize payload happening to
 * carry no `requested_reviewer`.
 *
 * What it republishes is bounded by the TREE (#2014). A push over an
 * unchanged tree republishes that tree's verdict (`cache-hit`) — a rebase
 * that changes nothing costs nothing. A push onto a tree no verdict covers
 * can conclude green on NO account: a FAIL this PR last earned stays a red
 * (`carried`), and a PASS earned on another tree is reported as exactly that
 * and fails closed (`tree-changed`). It used to carry the PASS green — "if
 * there's a review there's a review" (#1284) — and that is how #1975 sat
 * CLEAN and queueable with no verdict for the code it would merge. A review
 * for another tree is not a review of this one; request one.
 */
export const REVIEW_REPUBLISH_ACTIONS = ['opened', 'synchronize'] as const

/**
 * The event name of the operator's manual dispatch — `fleet-review.yml`'s
 * `workflow_dispatch` trigger, carrying a `pr_number` input.
 *
 * It is a REAL review trigger and never a bypass: it reaches `run-engine`
 * like any review request, runs the full review set, and can return FAIL. It
 * is accepted with no reviewer login to check because triggering a
 * `workflow_dispatch` at all needs write access to this repository.
 *
 * WHAT IT IS NOT is a second route to a green gate, and #1471 was briefed on
 * the belief that it was. A dispatch's check run attaches to the commit, but
 * the check SUITE a `workflow_dispatch` creates on a branch is not associated
 * with the PULL REQUEST, so that check run never enters the PR's
 * status-check rollup — measured on #1372, #1378 and #1184, each of whose
 * heads carries a dispatch SUCCESS while the rollup still shows an older
 * `pull_request` FAILURE. So a dispatch is how you GET a verdict; only
 * `review_requested` CLEARS the context. `reviewNotRequestedAdvice` must
 * therefore never offer it as the recovery, and a rail pins that.
 */
export const REVIEW_DISPATCH_EVENT = 'workflow_dispatch'

export interface ReviewRequestEvent {
  /** `github.event_name`. */
  eventName: string
  /** `github.event.action` — which `pull_request` action fired. The event
   *  NAME alone cannot tell `review_requested` from `synchronize`, and the
   *  two mean opposite things here: one asks for a review, the other only
   *  moves the head under one already given. */
  action?: string | undefined
  /** `github.event.requested_reviewer.login` — `undefined` when the request
   *  named a TEAM (`requested_team`) rather than a user, and on every event
   *  that is not `review_requested`. */
  requestedReviewer: string | undefined
  /** `github.event.requested_team.slug` — set INSTEAD of `requestedReviewer`
   *  when the request named a team. Never a trigger (see `reviewRequestFor`);
   *  carried only so the refusal can say so, rather than a team request
   *  failing with advice that never mentions it. */
  requestedTeam?: string | undefined
  /** The PR's AUTHOR, who can never be its trigger (see
   *  `reviewTriggerLogins`). `github.event.pull_request.user.login` where the
   *  event has a PR payload; the live PR read otherwise, since
   *  `workflow_dispatch` has no payload at all (see
   *  `reviewRequestEventFromEnv`). Absent only narrows: with no author the
   *  stand-in route below stays shut, and a request for
   *  `REVIEW_REQUEST_LOGIN` rests on GitHub's own refusal to request a PR's
   *  author, exactly as it did before the author was known here. */
  prAuthor?: string | undefined
  /** The PR's head branch, for the release-PR exception. */
  branch: string
}

/** GitHub logins are case-insensitive; `undefined` for an absent or blank one. */
function loginOf(raw: string | undefined): string | undefined {
  const login = (raw ?? '').trim().toLowerCase()
  return login.length === 0 ? undefined : login
}

/**
 * The users a review may be requested from to run `fleet/review` on THIS PR:
 * never empty, and never the PR's own author.
 *
 * `REVIEW_REQUEST_LOGIN` on every PR it did not write. On a PR it DID write,
 * GitHub refuses the request outright (422 "Review cannot be requested from
 * pull request author"), so the operator stands in for it — without that,
 * such a PR had no route to a verdict at all and could never merge (#1232,
 * live on #1183). The knope release PR accepts the operator as well, since
 * they are who actually reads it, whoever the release automation ran as.
 *
 * Deliberately NOT "either login, whenever it is not the author". CODEOWNERS
 * names `rhonda-rodododo` on every high-impact path, so GitHub requests that
 * login automatically when almost any PR opens; accepting it everywhere
 * would start a full model review on every dependabot PR the moment it is
 * opened — the trigger-on-`opened` fleet-review.yml's invariant 2 forbids,
 * re-entering through CODEOWNERS. The operator counts only where the fleet's
 * own identity cannot be asked.
 */
export function reviewTriggerLogins(pr: Pick<ReviewRequestEvent, 'prAuthor' | 'branch'>): [string, ...string[]] {
  const author = loginOf(pr.prAuthor)
  if (author === REVIEW_REQUEST_LOGIN) return [RELEASE_REVIEW_REQUEST_LOGIN]
  if (pr.branch === KNOPE_RELEASE_BRANCH && author !== RELEASE_REVIEW_REQUEST_LOGIN) {
    return [REVIEW_REQUEST_LOGIN, RELEASE_REVIEW_REQUEST_LOGIN]
  }
  return [REVIEW_REQUEST_LOGIN]
}

/**
 * Whether this event may only REPUBLISH an existing verdict — never start a
 * new review. True for exactly one thing: a `pull_request` whose action is in
 * `REVIEW_REPUBLISH_ACTIONS` (`synchronize`, #1284; `opened`, #2806).
 *
 * This is the whole of what makes adding those actions to `fleet-review.yml`
 * safe against the quota burn their absence originally prevented — `opened`
 * was once banned because every run was a model call, and on `opened`
 * CODEOWNERS also requests a reviewer, so one PR would have paid twice. A push is
 * not a request, so `reviewRequestFor` already refuses it — but that refusal
 * rests on a `synchronize` payload happening to carry no
 * `requested_reviewer`, which is GitHub's schema, not this repo's rule.
 * `decideReviewGate` therefore asks THIS question directly and refuses
 * `run-engine` outright, so no future change to who counts as a trigger can
 * quietly turn every push into a model call.
 */
export function isRepublishOnlyEvent(e: Pick<ReviewRequestEvent, 'eventName' | 'action'>): boolean {
  if (e.eventName !== 'pull_request') return false
  const action = (e.action ?? '').trim()
  return (REVIEW_REPUBLISH_ACTIONS as readonly string[]).includes(action)
}

/** `reviewRequestFor`'s answer: a request, or the reason this event is not one. */
export type ReviewRequestDecision =
  | { requested: true }
  | { requested: false; reason: string }

/**
 * Whether THIS event is the one asking for a review. On a `pull_request` the
 * only thing that decides it is WHO was asked — never a label, and never a
 * push. On a `workflow_dispatch` the write access the event itself required
 * decides it (`REVIEW_DISPATCH_EVENT`), because a dispatch has no reviewer
 * login to name and the operator typing a PR number is the act.
 *
 * Fail closed in both directions this can be got wrong: an unrecognised
 * event name is not a request, and a request naming anyone else (a human
 * colleague, a team, the PR's own author) is not a request either. It is
 * deliberately NOT a job-level `if:` in the workflow: a job instantiated on
 * an event and then skipped by `if:` satisfies branch protection exactly
 * like a green check (#848), so "this review request was not for us" has to
 * become a real, reported conclusion on `fleet/review`, never a skip — and
 * the reason goes with it, so the red check says what to do next.
 *
 * A TEAM is never a trigger. GitHub refuses a request naming the PR's author
 * but accepts one naming a team the author belongs to: on #1183 the
 * operator requested `review-agent-team`, whose only member is
 * `llamenos-auto`, on a PR `llamenos-auto` wrote. Accepting teams would let
 * a PR's author ask itself for its own review.
 */
export function reviewRequestFor(e: ReviewRequestEvent): ReviewRequestDecision {
  // The operator's manual escape hatch IS a request (#1471). It carries no
  // reviewer login to check and needs none: `workflow_dispatch` cannot be
  // triggered without write access to this repository, so somebody with
  // write access typing this PR's number is the "look at this now" the
  // reviewer login stands for on the `review_requested` path. It reaches
  // `run-engine` and runs the real review set — see `REVIEW_DISPATCH_EVENT`.
  if (e.eventName === REVIEW_DISPATCH_EVENT) return { requested: true }
  if (e.eventName !== 'pull_request') {
    // An event name this function does not recognise is still a refusal —
    // fail closed — but the reason now names the one trigger that is always
    // reachable, instead of stopping at "not a review request" and leaving
    // the reader with nothing to press. `(no event)` in particular used to
    // be a dead end for a run that WAS a dispatch, only one whose stale
    // head YAML never said so (see `reviewRequestEventFromEnv`).
    return {
      requested: false,
      reason: `\`${e.eventName || '(no event)'}\` is not a review request — \`review_requested\` starts a ` +
        `review, and so does a \`${REVIEW_DISPATCH_EVENT}\` of fleet-review.yml with this PR's number`,
    }
  }
  // Stated explicitly, ahead of the reviewer check, so the log of a push
  // says what actually happened. Without this the refusal would read "this
  // review request named no user" — true of the payload, and useless to the
  // human looking at it, who did not request anything.
  if (isRepublishOnlyEvent(e)) {
    return {
      requested: false,
      reason: `\`${(e.action ?? '').trim()}\` is not a review request — \`fleet/review\` carries forward the ` +
        'verdict this PR last earned for this tree, but never starts a new review on an open, reopen or push',
    }
  }
  const login = loginOf(e.requestedReviewer)
  if (login === undefined) {
    const team = (e.requestedTeam ?? '').trim()
    return {
      requested: false,
      reason: team.length === 0
        ? 'this review request named no user'
        : `this review was requested from the team \`${team}\`, and a team is never a trigger — GitHub accepts ` +
          "a team request even when the PR's own author is on that team, so it cannot stand for a non-author review",
    }
  }
  const triggers = reviewTriggerLogins(e)
  if (triggers.includes(login)) return { requested: true }
  return {
    requested: false,
    reason: `\`${login}\` is not a review trigger on this PR (author \`${loginOf(e.prAuthor) ?? 'unknown'}\`, ` +
      `branch \`${e.branch}\`) — only ${triggers.map((t) => `\`${t}\``).join(' or ')} is`,
  }
}

/** `reviewRequestFor`, as the yes/no alone. */
export function reviewIsRequested(e: ReviewRequestEvent): boolean {
  return reviewRequestFor(e).requested
}

/**
 * The raw review-request fields `fleet-review.yml`'s gate step hands over in
 * `env:`, uninterpreted — `reviewRequestFor` judges them. The one reader of
 * those variable names, so the workflow and the gate cannot disagree on one.
 *
 * Two of those fields have a FALLBACK, both for the same reason: this gate
 * runs BASE code against the PR's own HEAD copy of the workflow (#1464), and
 * a `workflow_dispatch` has no `pull_request` payload. See each field.
 */
export function reviewRequestEventFromEnv(
  env: NodeJS.ProcessEnv,
  branch: string,
  livePrAuthor?: string | undefined,
): ReviewRequestEvent {
  return {
    // `GITHUB_EVENT_NAME` is the fallback, and it is not belt-and-braces: it
    // is the only one of these the RUNNER sets, so it is the only one a
    // stale `FLEET_REVIEW_*` block cannot omit. The gate executes the PR's
    // own HEAD copy of `fleet-review.yml` against a BASE checkout of this
    // module (#1464), so an open PR whose branch predates
    // `FLEET_REVIEW_EVENT_NAME` hands this reader nothing and the event
    // reads as `(no event)` — which refused seven of #1471's eight
    // dispatches outright, naming "no event" on a run GitHub had already
    // told the runner was a `workflow_dispatch`. Preferring the explicit
    // variable keeps the workflow the statement of intent; falling back to
    // the runner's own value keeps the decision honest when the workflow
    // copy is too old to make one. Never fail-open: with no event name from
    // either source this stays '' and `reviewRequestFor` refuses.
    eventName: firstNonBlank(env['FLEET_REVIEW_EVENT_NAME'], env['GITHUB_EVENT_NAME']) ?? '',
    action: env['FLEET_REVIEW_EVENT_ACTION'],
    requestedReviewer: env['FLEET_REVIEW_REQUESTED_REVIEWER'],
    requestedTeam: env['FLEET_REVIEW_REQUESTED_TEAM'],
    // `workflow_dispatch` carries no `pull_request` payload, so
    // `github.event.pull_request.user.login` is empty on every dispatch and
    // the author is simply unknown from the event. `livePrAuthor` is the
    // same PR read `runReviewGate` already makes for the labels
    // (`readPrFacts`) — no extra round trip — and it matters because the
    // author is what decides who may be asked (`reviewTriggerLogins`):
    // without it, the advice a red check prints defaulted to
    // `REVIEW_REQUEST_LOGIN`, which on a PR `REVIEW_REQUEST_LOGIN` itself
    // authored is the PR's OWN AUTHOR — a request GitHub answers 422. That
    // is the second half of #1471: the dead end told you to walk into a
    // wall. The event payload still WINS where it has one, so nothing about
    // the `review_requested` path now depends on an API call.
    prAuthor: firstNonBlank(env['FLEET_REVIEW_PR_AUTHOR'], livePrAuthor),
    branch,
  }
}

/** The first of these that is set and not all whitespace; `undefined` if none
 *  is. Blank is treated as absent throughout this module (see `loginOf`),
 *  because `env:` renders an unset `${{ ... }}` context path as ''. */
function firstNonBlank(...values: readonly (string | undefined)[]): string | undefined {
  return values.find((v) => (v ?? '').trim().length > 0)
}

/**
 * The advice a red `not-requested` check prints: why this event did not
 * count is `reviewRequestFor`'s job, and this is what to DO about it.
 *
 * `alreadyRequested` is the PR's LIVE `requested_reviewers` list. When the
 * login we are about to tell the reader to request is already on it, "request
 * a review from X" is a guaranteed no-op and must say so (#1471): GitHub
 * re-adds a CODEOWNER's request the instant it is removed, the DELETE answers
 * 200 with the PR object, the follow-up POST no-ops on an already-requested
 * login, and NO `review_requested` event is emitted. `requested_reviewers`
 * cannot distinguish "requested just now" from "requested last week and never
 * re-fired", so every command in that sequence reports success while nothing
 * happens — which is exactly how eight PRs sat red with the check telling
 * each reader to run the one loop that cannot terminate.
 *
 * `undefined` means the live list could not be read, which is not the same as
 * empty: say nothing about it rather than claim the re-request will work.
 *
 * The recovery this names for the pending case is the one measured working on
 * #1471: a review SUBMITTED by the requested reviewer clears the request list
 * (CODEOWNERS does not undo a submitted review the way it undoes a REST
 * DELETE), after which a fresh POST is a true add and DOES emit
 * `review_requested`. `--comment`, never an approving review — a comment asserts
 * nothing about the code, so it clears the list without standing in for the
 * gate's verdict.
 */
export function reviewNotRequestedAdvice(input: {
  pr: string
  branch: string
  ask: string
  isAuthorStandIn: boolean
  alreadyRequested: readonly string[] | undefined
}): string[] {
  const { pr, branch, ask, isAuthorStandIn, alreadyRequested } = input
  // Deliberately NOT a `gh workflow run fleet-review.yml` suggestion. A
  // dispatch does run the real review and does write a `fleet/review` check
  // run on the head — but a check suite created by a `workflow_dispatch` on a
  // branch is not associated with the PULL REQUEST, so that check run never
  // enters the PR's status-check rollup and cannot clear (or fail) the
  // required context. Measured on three of #1471's PRs at once: #1372's head
  // carries a `pull_request` FAILURE and a later `workflow_dispatch` SUCCESS,
  // and the rollup surfaces only the FAILURE; same on #1378 and #1184 (whose
  // head carries TWO dispatch successes and still shows a four-day-old red).
  // Naming it here would replace one dead end with another, which is the
  // whole defect this function exists to stop.
  const pending = alreadyRequested?.some((l) => loginOf(l) === loginOf(ask)) === true
  if (pending) {
    return [
      `review not requested — \`${ask}\` is ALREADY a requested reviewer on this PR, so requesting one again ` +
        'does nothing: GitHub emits no `review_requested` event for a login it already has, and re-adds a ' +
        "CODEOWNER's request the instant you remove it (the DELETE answers 200 with the PR object and changes " +
        'nothing, while every command in the sequence reports success). That recovery cannot start a review ' +
        'here (#1471).',
      `check it rather than trust it: gh api repos/<owner>/<repo>/issues/${pr}/events ` +
        '--jq \'[.[] | select(.event|test("review_request"))] | last\' — if the newest review-request event ' +
        'is not from just now, nothing fired and `reviewRequests` is telling you nothing.',
      `the recovery that DOES work, as \`${ask}\`'s identity: submit a comment review (` +
        `gh pr review ${pr} --comment --body "procedural: clearing the request to re-trigger the gate" — ` +
        'never an APPROVING review, which asserts the code is good and which the ruleset would count; a ' +
        'comment asserts nothing about the code), which genuinely empties the ' +
        'requested-reviewer list, then re-add it (`gh api --method POST repos/<owner>/<repo>/pulls/' +
        `${pr}/requested_reviewers -f 'reviewers[]=${ask}') — that POST is a true add, emits ` +
        '`review_requested`, and the run it starts enters this PR\'s status-check rollup. ' +
        'Measured on #1378 and applied to six PRs on #1471.',
      'a `workflow_dispatch` of fleet-review.yml WILL run the real review, but its check run is not associated ' +
        `with PR #${pr} and so never enters this PR's status-check rollup — it cannot clear this context. ` +
        'Use it only to GET a verdict (debugging, evidence), never as the recovery.',
    ]
  }
  return [
    isAuthorStandIn
      ? `review not requested — this PR's author cannot be asked to review it, so request a review from ` +
        `\`${ask}\` to run the non-author review`
      : `review not requested — request a review from \`${ask}\` to run the non-author review`,
    requestEmitsEventNote(ask, branch, alreadyRequested),
  ]
}

/**
 * Only claimed when the requested-reviewer list was actually READ and the
 * login was absent from it. `undefined` means the read failed, which cannot
 * rule out the no-op `reviewNotRequestedAdvice` describes — so say nothing
 * rather than promise an event will fire.
 */
function requestEmitsEventNote(ask: string, branch: string, alreadyRequested: readonly string[] | undefined): string {
  return alreadyRequested === undefined
    ? "(could not read this PR's requested reviewers, so whether that request will emit an event is unknown — " +
      'check `issues/<n>/events` after making it)'
    : `\`${ask}\` is not currently requested on this PR, so that request will emit an event and start the ` +
      `review (branch \`${branch}\`).`
}

/**
 * The workflow a review request STARTS (#3058). Not `fleet-review.yml`: that
 * file's `pull_request` runs are the head's carriers, and `review_requested`
 * reaches it only through `workflow_call` from this one (#2815), so a reader
 * who looks for the run in `fleet-review.yml`'s own list finds none and
 * concludes the request was inert — #3058 did exactly that, on #3051, whose
 * request at 10:11:05Z started a run of this workflow at 10:11:07Z.
 */
export const REVIEW_RERUN_WORKFLOW = 'fleet-review-re-evaluate.yml'

/**
 * What to DO when this head has no verdict of its own (`unreviewed`,
 * `tree-changed`, `carried`): the remedy is a review request, and the advice
 * must be one that can run. Where the login is ALREADY requested, a second
 * request emits no event (#1471), so it is the same dead end
 * `reviewNotRequestedAdvice` already refuses to send a reader into — and
 * these three outcomes used to print "request a review" unconditionally.
 */
export function reviewRerequestAdvice(input: {
  pr: string
  branch: string
  ask: string
  isAuthorStandIn: boolean
  alreadyRequested: readonly string[] | undefined
}): string[] {
  const { branch, ask, alreadyRequested } = input
  if (alreadyRequested?.some((l) => loginOf(l) === loginOf(ask)) === true) return reviewNotRequestedAdvice(input)
  return [
    `request a review from \`${ask}\` and this check goes green on the verdict it earns`,
    requestEmitsEventNote(ask, branch, alreadyRequested),
    `that review runs as \`Fleet Review Re-evaluate\` (${REVIEW_RERUN_WORKFLOW}), not as a fleet-review.yml ` +
      'run — look for it there — and it re-runs this check on the verdict it earns',
  ]
}

/**
 * A PR whose branch is not `fleet/<lane>/<item>` has no lane, so there is no
 * owned-path scope to hold it to — but NEVER-WRITE still binds everyone (no
 * PR may add a secret), and the non-author review still runs. `checkScope`
 * gives exactly that for an empty `owned` list, which is the same rail
 * guards.test.ts already asserts ("never-write binds even an unrestricted
 * lane"). It also owns NO supply-chain path (#3308): a lane-less branch is the
 * most restricted case, so it is refused every `GRANT_EXCLUDED_PATHS` file
 * unless `automatedProvenance` shows the PR is automation — or the PR is on the
 * fragment route (#3537, `judgeFragmentChange`): its only grant-excluded files
 * are lane-scope fragments and their byte-identical rendered definitions.
 *
 * There is deliberately no opt-out and no discriminator. An earlier revision
 * passed non-fleet branches trivially, which was wrong twice over: the user's
 * policy is green CI plus a non-author review for ALL work, and author login
 * could not have distinguished the two anyway — the fleet pushes with the
 * operator's own GitHub account.
 */
export const UNSCOPED_LANE: Lane = {
  id: UNSCOPED_LANE_ID,
  mode: 'off',
  cap: 0,
  // `verifierFor` (review.ts) resolves the PRIMARY reviewer via
  // `reviewPrimaryEngine()` regardless of this value (kimi by default since
  // the 2026-10-04 availability reorder; `FLEET_REVIEW_PRIMARY=claude` flips
  // it back; whichever engine runs first, the other is its cannot-run
  // fallback — see the comment above `verifierFor`) — this field stays
  // `claude` only because `Lane.engine` still means "who authored this",
  // and a human PR has no fleet author at all.
  engine: 'claude',
  requireLabel: '',
  vetoLabels: [],
  scope: { owned: [], notOwned: [] },
}

/**
 * The CI secret this job's `FLEET_REVIEW_API_KEY` env var reads from — kept
 * as a required repo secret for two reasons that have nothing to do with
 * authenticating the reviewer itself (see `VERIFIER_ENV_ALLOWLIST`'s doc
 * comment in review.ts: `claude` authenticates via the self-hosted runner's
 * own logged-in session under `HOME`, not this key):
 *   1. it is still the operator's explicit "review is enabled for this
 *      repo" toggle — the same UX as before #812, so absence still FAILS
 *      the job rather than skipping or passing it;
 *   2. `fleet-review.yml`'s job needing an explicit `secrets.*` reference is
 *      what keeps CodeQL's cache-poisoning query treating this job as
 *      privileged (`isPrivileged()`) and therefore out of scope for that
 *      specific query — see the "the job that executes the judged commit's
 *      code cannot be reached by a cache-write event" rail in
 *      guards.test.ts for the mechanism. Dropping this secret reference
 *      would put `fleet/review` back in scope for that query, since its
 *      trigger includes `workflow_dispatch` (one of the events with
 *      default-branch cache-write access) and its steps run `bun`
 *      (a poisonable command by CodeQL's own model) — an unrelated
 *      regression this secret reference exists to keep closed.
 */
export const REVIEW_KEY_ENV = 'FLEET_REVIEW_API_KEY'

/** `ok` becomes the job's exit code; `summary` is printed, and is the whole
 *  reason a reader needs for why the job is the colour it is. */
export interface CiVerdict { ok: boolean; summary: string }

/**
 * What `runReviewCi` concluded, as ONE token rather than as prose (#1230).
 *
 * The job's exit code carries only pass/fail, and `summary` is prose written
 * for a human — so before this existed, `fleet-review.yml` could not tell a
 * reviewer rejecting the diff from a scope refusal or an unparseable verdict
 * without reading its own log, and the "Assert this run reached a real
 * verdict" step reported every real FAIL as `review-did-not-run`. Every
 * return path of `runReviewCi` names exactly one of these; the workflow's
 * "Name this run's outcome" step maps each to its title.
 *
 *  - `pass` / `fail`: every reviewer produced a parsed verdict; `fail` if
 *    any of them rejected the diff. A FAIL alongside an UNREADABLE is still
 *    `fail` — a reviewer DID read the diff and reject it, so re-running it
 *    unchanged is not the fix.
 *  - `unreadable`: no reviewer rejected the diff, but at least one produced
 *    no verdict that could be read (or never ran).
 *  - `budget-exhausted`: a reviewer spent its whole turn budget without
 *    reaching a verdict, and nothing could be salvaged from it either.
 *  - `review-quota-exhausted`: the shared Fable ISO-week reservation budget
 *    refused the spawn, or its state could not be verified; no process ran.
 *  - `incomplete` (#3226): a reviewer stopped before it had read the whole
 *    diff (its transcript proves it — `diff-unread`/`brief-unread`), on a
 *    wall clock or a turn count rather than on a finding. A HOLD: it names no
 *    defect, so it is never `fail`, and re-requesting the same diff is not the
 *    whole remedy — a diff past one session's reach is reviewed in chunks
 *    (`REVIEW_CHUNK_MAX_PARTS`, review-diff.ts).
 *  - `verdict-missing` (#3226): a reviewer read the WHOLE diff and wrote a
 *    review that ended without a `VERDICT:` line, and a re-ask for it gave
 *    none. Also a hold, and the reading is done — the check says so.
 *  - `partial-fail` / `partial-pass`: a reviewer ran out of turns, and the
 *    salvage call recovered what it HAD concluded (review.ts's
 *    `PartialReview`). `partial-fail` is a real finding on a real part of
 *    the diff and fails the check as a rejection would. `partial-pass` is
 *    "nothing wrong in the part I read" — published, and still red: it is
 *    not the claim a PASS makes, and reporting it as success would be the
 *    fail-open shape of #1584/#1587/#1588. Neither is ever cached: both
 *    carry `verdict: 'UNREADABLE'`, which the cache already excludes.
 *  - `cache-pass` / `cache-fail`: a prior substantive verdict for this exact
 *    tree, this exact PR title and description, and this exact review set
 *    (#2014, #2336), restated. A verdict that faulted the description clears
 *    by correcting the description and re-requesting — never by perturbing
 *    the tree to bust a hash (#2332, #1895).
 *  - `scope`: the mechanical pre-check refused the diff — a file outside the
 *    lane's scope, secret material, or a check that could not run — so no
 *    reviewer was asked. (A trust-anchor change is not among them since #3189:
 *    that review moved to the release boundary.)
 *  - `review-set-unresolved`, `unknown-lane`, `review-disabled`,
 *    `export-unsafe`: refused before any reviewer ran, for the reason named.
 */
export const REVIEW_CI_RESULTS = [
  'pass', 'fail', 'unreadable', 'budget-exhausted', 'review-quota-exhausted', 'incomplete', 'verdict-missing', 'partial-fail', 'partial-pass',
  'cache-pass', 'cache-fail',
  'scope', 'review-set-unresolved', 'unknown-lane', 'review-disabled', 'export-unsafe',
] as const
export type ReviewCiResult = (typeof REVIEW_CI_RESULTS)[number]

export interface ReviewCiVerdict extends CiVerdict { result: ReviewCiResult }

/**
 * Where `runReviewCi` writes its `ReviewCiResult` when no `recordResult` is
 * injected — set by `fleet-review.yml`'s "Review" step. A FILE named by an
 * explicit variable, not `$GITHUB_OUTPUT`: every test in this repository also
 * runs inside an Actions step where `GITHUB_OUTPUT` is always set, and a
 * write keyed on that would leak into whichever CI step ran the tests.
 */
export const REVIEW_RESULT_FILE_ENV = 'FLEET_REVIEW_RESULT_FILE'

export function reviewResultRecorder(env: NodeJS.ProcessEnv): (result: ReviewCiResult) => Promise<void> {
  const file = env[REVIEW_RESULT_FILE_ENV] ?? ''
  return async (result) => {
    if (file.length === 0) return
    await writeFile(file, `${result}\n`)
  }
}

/**
 * The machine-readable half of every outcome title `fleet-review.yml`'s
 * "Name this run's outcome" step produces (#1230) — an INTERFACE: tooling
 * matches on these, so renaming one is a breaking change.
 *
 * A title is `<TOKEN> — <human detail>`. The token is everything before the
 * first space; the detail is prose and may change freely. The class before
 * the colon says what a reader should do:
 *
 *  - `PASS:` — the check concluded success.
 *  - `REJECTED:` — a reviewer read this diff and rejected it. Fix the code.
 *    `REJECTED:partial` is the same instruction on narrower evidence: the
 *    reviewer ran out of turns, and the finding it had already made stands.
 *  - `NO-VERDICT:` — the check is red because the gate fails closed, and
 *    NOTHING judged the diff. Act on the named cause; do not edit the code
 *    on review grounds, and do not read it as a rejection.
 *
 * `NO-VERDICT:partial-pass` deliberately does NOT get a `PASS:` name, even
 * though a reviewer did look at part of the diff and found nothing. A
 * `PASS:` token means "the check concluded success" to every reader and
 * every grep, and this check is red; #1564 is the live incident where an
 * outcome that formed no verdict was given a green `PASS:` name and read as
 * a pass. The class whose contract actually fits is `NO-VERDICT:` — act on
 * the named cause, do not read it as a rejection — with the detail line
 * saying what WAS reviewed and what was not.
 *
 * No token is a prefix or a substring of another (pinned in
 * tests/orchestrator/review-outcome-titles.test.ts), so a grep for one never
 * matches a different outcome.
 *
 * There is exactly ONE `unclassified` token and it is a `NO-VERDICT:` one
 * (#1588). There used to be a `PASS:unclassified` as well, reached from a
 * `*) token="PASS:unclassified"` default in the naming step — so any outcome
 * nobody had named concluded a GREEN required context. `bot-authored` had no
 * case at all, and all four open Dependabot PRs were green that way with no
 * model call ever made. The default for a gate has to point the other way:
 * an outcome the naming step cannot name is `NO-VERDICT:unclassified` and
 * fails the check, so a new gate branch fails closed until somebody
 * deliberately classifies it. Seeing it means the vocabulary needs a new
 * entry, never that anything was judged.
 */
export const REVIEW_OUTCOME_TOKENS = [
  'PASS:reviewed', 'PASS:cached', 'PASS:app-recorded', 'PASS:low-tier', 'PASS:bot-authored', 'PASS:release-pr',
  'REJECTED:reviewed', 'REJECTED:cached', 'REJECTED:carried', 'REJECTED:partial',
  'NO-VERDICT:not-requested', 'NO-VERDICT:unreviewed', 'NO-VERDICT:tree-changed',
  'NO-VERDICT:carry-unreadable', 'NO-VERDICT:review-set-unresolved', 'NO-VERDICT:scope',
  'NO-VERDICT:unreadable', 'NO-VERDICT:budget-exhausted', 'NO-VERDICT:review-quota-exhausted', 'NO-VERDICT:partial-pass',
  'NO-VERDICT:review-incomplete', 'NO-VERDICT:verdict-missing',
  'NO-VERDICT:did-not-run', 'NO-VERDICT:report-missing',
  'NO-VERDICT:engine-quota', 'NO-VERDICT:engine-auth', 'NO-VERDICT:engine-misconfigured',
  'NO-VERDICT:engine-unavailable', 'NO-VERDICT:engine-unreadable', 'NO-VERDICT:base-stale',
  'NO-VERDICT:unknown-lane', 'NO-VERDICT:review-disabled', 'NO-VERDICT:export-unsafe',
  'NO-VERDICT:gate-error', 'NO-VERDICT:base-predates-gate', 'NO-VERDICT:setup-failed',
  'NO-VERDICT:unclassified',
] as const
export type ReviewOutcomeToken = (typeof REVIEW_OUTCOME_TOKENS)[number]

function isReviewOutcomeToken(s: string): s is ReviewOutcomeToken {
  return (REVIEW_OUTCOME_TOKENS as readonly string[]).includes(s)
}

/**
 * The token a `fleet/review` outcome title leads with, or `undefined` when
 * there is no title or it does not start with a known token. `undefined`
 * means UNKNOWN — never a verdict of any kind; read the check's conclusion
 * and its log instead.
 */
export function reviewOutcomeToken(title: string | null | undefined): ReviewOutcomeToken | undefined {
  const token = (title ?? '').split(' ', 1)[0] ?? ''
  return isReviewOutcomeToken(token) ? token : undefined
}

/**
 * The annotation title `fleet-review.yml`'s "Name this run's outcome" step
 * publishes its `<TOKEN> — <detail>` line under. That annotation is the ONLY
 * place the outcome lives on the check run: the job deliberately holds no
 * `checks: write`, so the check run's `output.title` (REST) / `title`
 * (GraphQL) is null on every `fleet/review` run, pass or fail. #2473: `board`
 * read the token from that never-populated title, so its red-token
 * REQUEST_REVIEW branch could never fire — an empty title is
 * indistinguishable, to the code, from "no red token".
 */
export const REVIEW_OUTCOME_ANNOTATION = `${REVIEW_JOB} outcome`

/** The two fields of a check-run annotation the outcome reader needs. The
 *  REST and GraphQL (`CheckRun.annotations`) shapes both carry them under
 *  these names. */
export interface CheckRunAnnotation {
  title?: string | null
  message?: string | null
}

/**
 * What a reader learned about the outcome ONE `fleet/review` check run
 * recorded. Three states, and the third is not optional (#2488, #2490):
 *
 *  - `read: true` + `message` — the run's `fleet/review outcome` annotation,
 *    `<TOKEN> — <detail>`; pass it to `reviewOutcomeToken` for the token;
 *  - `read: true` + `message: undefined` — every annotation was read and
 *    none named an outcome: the run never named one;
 *  - `read: false` + `detail` — the reader could not tell. A failed read, or
 *    an annotation list cut off before an outcome was found. This is
 *    "cannot decide", never "no token": folding it into the second state is
 *    the absent-read-as-fine shape that hid #2473.
 */
export type ReviewOutcomeRead =
  | { read: true; message: string | undefined }
  | { read: false; detail: string }

/**
 * The ONE reader of "what outcome did `fleet/review` record on this check
 * run" — `board` and `pr-why` both go through it, so the annotation's name
 * and shape are known in exactly one place. `complete` says whether
 * `annotations` is the run's WHOLE list: a page that was cut off can only
 * prove presence, so an absent outcome on it is `read: false`, not
 * "none named". A caller whose read FAILED outright must build its own
 * `read: false` rather than pass an empty list here.
 */
export function reviewOutcomeFromAnnotations(
  annotations: readonly CheckRunAnnotation[],
  list: { complete: boolean },
): ReviewOutcomeRead {
  const raw = annotations.find((a) => a.title === REVIEW_OUTCOME_ANNOTATION)?.message
  const message = raw === null || raw === undefined || raw.length === 0 ? undefined : raw
  if (message === undefined && !list.complete) {
    return { read: false, detail: `the annotation list was cut off by its page before a "${REVIEW_OUTCOME_ANNOTATION}" annotation was found` }
  }
  return { read: true, message }
}

/**
 * `realDispatch` (cli.ts) builds every fleet branch as `fleet/<lane>/<item>`.
 * ONE regex for that grammar, used by everything that reads a fleet branch —
 * deriving the lane (CI, to load its real scope) and the item (cli.ts, to
 * link the PR to its issue) from the branch NAME rather than from a label, a
 * ledger row, or a worker's own status report, which is the only source that
 * is both authoritative and available with no state of its own.
 */
const FLEET_BRANCH_RE = /^fleet\/([^/]+)\/([^/]+)$/

/**
 * The one WRITER of that grammar, next to the one reader. `buildArgs`
 * (engines.ts) passes this to `dispatch-one.sh --branch`, and `realDispatch`
 * (cli.ts) verifies the worktree and PR head against it — neither may spell
 * the format out itself. Issue #812: the dispatcher used to name the branch
 * after the worker (`fleet-shared-704`), which this regex does not
 * recognise, so the fleet skipped verify/review for the PR and CI treated it
 * as a non-fleet branch with no lane scope.
 *
 * Throws rather than returning a branch its own reader would reject: a lane
 * or item id containing `/` (or an empty one) would otherwise produce a
 * branch every consumer above treats as "not a fleet branch".
 */
export function fleetBranchFor(laneId: string, itemId: string): string {
  const branch = `fleet/${laneId}/${itemId}`
  if (laneIdFromBranch(branch) !== laneId || itemIdFromBranch(branch) !== itemId) {
    throw new Error(`lane "${laneId}" / item "${itemId}" cannot form a fleet branch (fleet/<lane>/<item>)`)
  }
  return branch
}

export function laneIdFromBranch(branch: string): string | undefined {
  return FLEET_BRANCH_RE.exec(branch)?.[1]
}

/**
 * The pre-#812 branch spelling (`fleet-<lane>-<item>`, same grammar the
 * worker NAME and tmux session use — see `nameFor` in cli.ts). Some PRs
 * opened before #812's fix still live on it. Issues
 * #705/#724/#729/#775/#784/#785 each burned three worker attempts
 * rediscovering a PR that was already open and simply waiting on the review
 * gate; a pre-dispatch "does an open PR already exist" check that only
 * looked at the canonical `fleet/<lane>/<item>` grammar would miss every one
 * of them. Never used to WRITE a branch — only to check whether one already
 * has an open PR before dispatching a brand new worker attempt.
 */
export function legacyFleetBranchFor(laneId: string, itemId: string): string {
  return `fleet-${laneId}-${itemId}`
}

export function itemIdFromBranch(branch: string): string | undefined {
  return FLEET_BRANCH_RE.exec(branch)?.[2]
}

/**
 * The out-of-scope findings a reviewer reported, rendered for the check's own
 * summary — or `undefined` when there are none, which is the common case and
 * leaves the check output byte-identical to what it was before #1664.
 *
 * WHY THE CHECK SUMMARY, AND NOT ONLY THE PR COMMENT. The reviewer's full
 * text already reaches the PR as a comment (`publishReport` →
 * `writeReviewReport` → the `fleet-review/publish` job), and that is where a
 * human reads a finding. But that comment is written by a SEPARATE job from
 * an artifact, and `writeReviewReport` is deliberately non-fatal: a report
 * that cannot be written must not also cost the PR its verdict. So the
 * comment alone is a channel that can fail quietly — and a finding that is
 * only in a channel that can fail quietly is a finding that can be dropped.
 * The summary this returns is composed by `composeReviewSet`, which is the
 * SAME composition both producers of the `fleet/review` check use — the CI
 * gate (`CiVerdict.summary`, this job's own stdout and the check's log) and
 * `review-and-merge.ts` (the check-run's `output.summary`). Each is written
 * by the process that produced the verdict, so a green `fleet/review` with
 * findings behind it cannot read as clean on either channel, and the comment
 * channel and the check channel fail independently.
 *
 * WHY NOT AUTO-FILE AN ISSUE. It was considered and rejected on two grounds.
 * First authority: this process holds `pull-requests: read` and cannot write
 * to GitHub at all — on purpose, because it runs a model next to the review
 * key (see `writeReviewReport`). Giving it `issues: write` to file a model's
 * unreviewed prose would widen the one boundary that makes the review job
 * safe to hold that key, to buy a convenience. Second accuracy: these are
 * model findings nobody has triaged, in a PUBLIC repository, and an
 * auto-filed issue per review run is a backlog of unverified claims that
 * nobody owns. A human reading the comment and filing the real ones keeps the
 * triage step where triage belongs, and the finding is durable in the
 * meantime because it sits on both the PR and the check.
 */
export function outOfScopeSummary(
  entries: readonly { reviewer: string; findings: readonly string[] }[],
): string | undefined {
  const withFindings = entries.filter((e) => e.findings.length > 0)
  const total = withFindings.reduce((n, e) => n + e.findings.length, 0)
  if (total === 0) return undefined
  const lines = withFindings.flatMap((e) => e.findings.map((f) => `- ${e.reviewer}: ${f}`))
  return `${total} OUT-OF-SCOPE FINDING${total === 1 ? '' : 'S'} — present at the base commit, not introduced ` +
    'by this diff, and so NOT grounds for rejecting it (#1664). This PR cannot fix them in scope; ' +
    'file each one as its own issue so it does not die with this check.\n\n' +
    `${lines.join('\n')}`
}

/** The one line `parseVerdict` judged — the reviewer's final non-empty line,
 *  selected by the same function (`finalLine`), so the printed summary and the
 *  job's exit code can never name different verdicts. Never an invented
 *  summary and never a search of its own. */
export function verdictSummary(text: string): string {
  return finalLine(text) ?? '(no reviewer output)'
}

export interface CiContext {
  /** The PR's HEAD branch name — `github.head_ref`. Used only to derive the
   *  lane; it is a NAME, never something that gets checked out. */
  branch: string
  /** The BASE checkout: trusted git history, trusted orchestrator code,
   *  trusted `node_modules`. Every decision is computed from here. */
  repoDir: string
  /** `git archive <headSha> | tar -x` of the commit under judgement — its
   *  files, with no `.git` and nothing executed. */
  headDir: string
  /** LHS of the diff range: the commit the PR is based on. */
  baseSha: string
  /** RHS of the diff range: the commit under judgement, fetched into the
   *  base checkout as an object. */
  headSha: string
  /** For the reviewer's prompt only. */
  pr: string
}

export interface CiDeps {
  ctx: CiContext
  lanes(): Promise<Lane[]>
  verify(input: VerifyInput): Promise<VerifyReport>
  /** Injected so the export-not-a-checkout invariant below is testable
   *  without a filesystem. */
  pathExists(p: string): boolean
  /** The job log — the durable record of what the gate saw. */
  log(msg: string): void
}

export interface VerifyCiDeps extends CiDeps {
  /**
   * Is this lane-less PR automation (`automatedProvenance`)? Asked ONLY when the
   * branch names no lane, and `undefined` — the default, and what an omitted
   * lookup means — is the strict case: the PR owns no supply-chain path and is
   * refused every one (#3308).
   */
  automated?(): Promise<AutomatedProvenance | undefined>
}

export interface ReviewCiDeps extends CiDeps {
  /** `undefined`/empty when the repo secret is not configured. */
  apiKey: string | undefined
  prDiff(): Promise<string>
  secondOpinion(input: SecondOpinionInput): Promise<SecondOpinionResult>
  /**
   * `decideReviewSet`, wired to a LIVE read of the PR — decided HERE, from
   * scratch, never handed in.
   *
   * An earlier revision of #1158 had the gate step resolve the set once and
   * pass it to this one through a `FLEET_REVIEW_PROFILES` env var. That was
   * a fail-open: on a `pull_request` event the workflow file is the PR's
   * OWN copy, so a PR could set that variable to the empty string and the
   * crypto reviewer would silently never run — and the resulting
   * general-only PASS would be recorded as a reusable cache entry for a set
   * nobody approved. Base code decides what to review, or the decision is
   * the defendant's to make.
   */
  reviewSet(changedFiles: readonly string[]): Promise<ReviewSetDecision>
  resolveProfile(name: string): Promise<ReviewerResolution>
  /**
   * `stripReviewerControlFiles` (review.ts) over the export, awaited ONCE
   * before any reviewer starts. Required, not optional: it is a security
   * control, and an unwired one would be a silent fail-open.
   *
   * `secondOpinion` strips the snapshot itself on the CI path, which was
   * enough while it was the only reader. It is not enough now that profiles
   * read the SAME directory concurrently (#1158) — a strip racing a reader
   * is a reader that may see `.claude/`, `AGENTS.md` or a symlink out of the
   * export, which is exactly what the strip exists to prevent. Hoisting it
   * here makes the ordering a fact rather than a timing accident;
   * `secondOpinion`'s own strip then finds nothing left to do.
   */
  stripExport(dir: string): Promise<void>
  /**
   * Exports the DIFF RANGE'S BASE as a second read-only tree, from the base
   * checkout (`ctx.repoDir`, trusted git history) at `ctx.baseSha`. The
   * reviewer gets it as context and never as the thing under judgement —
   * review.ts's `reviewFilesSection` explains why that second tree is a
   * TURN-BUDGET fix: a symbol this diff removes is absent from the head tree
   * by definition, so "what used to reference it" is unanswerable from the
   * head alone and a reviewer asking it greps until its budget ends (#1485).
   *
   * OPTIONAL, and the one dependency here that is deliberately allowed to
   * fail soft. If it is unwired or throws, the review runs exactly as it did
   * before this existed: one tree, one grant, a prompt that names only the
   * head. Missing CONTEXT is a worse review; missing a security control
   * (`stripExport`) is an unsafe one. Only the second may stop the gate.
   */
  exportBase?(repoDir: string, sha: string): Promise<{ dir: string; cleanup(): Promise<void> }>
  /**
   * The PR's own stated intent — title and body — read LIVE from the PR, for
   * the `## Pull request` section of every reviewer's prompt
   * (`prClaimSection`, review.ts). `undefined` means the read FAILED, and
   * the prompt then says plainly that no claim was stated (#1696).
   *
   * OPTIONAL and fail-soft, for the same reason as `exportBase` above: a
   * missing claim is a WORSE review (the reviewer is back to judging "does
   * the diff do what the PR claims" against a bare PR number), never an
   * UNSAFE one. Only a missing security control may stop the gate.
   *
   * PART OF THE REVIEW CACHE KEY (#2336), via `claimDigest`. It used not to
   * be, on the reasoning that an edited description does not change the code
   * under judgement — but the reviewer judges the description too: it is
   * told to FAIL one that misstates the diff, and does. #2332 was FAILed for
   * exactly that, had its body corrected with the tree untouched, and the
   * re-request replayed the cached FAIL in 23 seconds with no new verdict,
   * leaving the PR no legitimate way out. A verdict is a judgement of (tree,
   * claim); the cache now says so. Read ONCE, before the lookup, so the key
   * and every reviewer's prompt describe the same read. Unreadable means no
   * key: nothing looked up, nothing recorded (`hasCacheKey`).
   */
  prClaim?(): Promise<PrClaim | undefined>
  /** Runs ONE resolved profile, read-only, against the same export. The
   *  claim travels to the profile too — see `buildProfileReviewPrompt`'s own
   *  comment for why the profile half is the load-bearing one (#1696). */
  profileReview(
    profile: ReviewerProfile, diff: string, changedFiles: readonly string[], claim?: PrClaim, baseDir?: string,
  ): Promise<SecondOpinionResult>
  /**
   * Hands every reviewer's FULL text somewhere the PR itself will show it.
   * Required, not optional, and the reason is a measured failure: two real
   * reviews ran on #1117 and `pulls/1117/reviews` and
   * `issues/1117/comments` were both EMPTY — the gate wrote a check run and
   * a job log and nothing else, so both substantive findings existed only
   * inside Actions logs and had to be dug out with `gh run view --log`.
   * Anyone opening the PR saw a red check with no reason on it. A red check
   * whose reason lives only in a log is not reviewable.
   *
   * This job is read-only by design (it runs a model next to the review
   * key), so it cannot post anything itself: it WRITES the report, and the
   * separate `fleet-review/publish` job — the only thing here with
   * `pull-requests: write` — posts it and only then clears the labels.
   */
  publishReport(entries: readonly ReviewReportEntry[]): Promise<void>
  /**
   * The cache for a given review-set namespace (`reviewSetTag`). Omitted
   * disables caching outright — every call reviews fresh, exactly like
   * before this existed, so every pre-existing test and call site that
   * never heard of a review cache is unaffected.
   */
  cacheFor?(scope: string | undefined): ReviewCache
  /**
   * The head commit's tree sha — the review cache's KEY (#2014; see
   * `ReviewCacheKey.headTree`). `ciHeadTree` in production. Omitted, or
   * failing, means there is no key: the cache is neither read nor written,
   * so the engine runs. Never a guessed tree.
   */
  headTree?(): Promise<string>
  /**
   * Where this run's `ReviewCiResult` is written for the workflow to read
   * (#1230). Omitted means `reviewResultRecorder(process.env)`, which writes
   * only when `FLEET_REVIEW_RESULT_FILE` is set — i.e. inside the "Review"
   * step and nowhere else. Never fatal: the result only NAMES the outcome,
   * and a run that could not record it must still conclude on its verdict.
   */
  recordResult?(result: ReviewCiResult): Promise<void>
}

// ---------------------------------------------------------------------------
// The review SET — which reviews `fleet/review` runs for this PR (#1158).
// ---------------------------------------------------------------------------

export type ReviewSetDecision =
  | { ok: true; profiles: string[]; fromLabels: string[]; reasons: string[] }
  | { ok: false; reason: string }

export interface ReviewSetDeps {
  /** The PR's labels, read LIVE. `undefined` means the read FAILED — never
   *  an empty list standing in for "could not look", which is the whole
   *  reason the two are different values. */
  labels: readonly string[] | undefined
  /** Every path the diff touches, from the trusted base checkout. */
  changedFiles: readonly string[]
  /** The PR's title and body, concatenated — the "and from the PR itself"
   *  half of the decision. */
  description: string
  /** `resolveReviewerLabel` against the BASE checkout's agent registry
   *  (specialist.ts), injected rather than imported so this module does not
   *  reach into the filesystem. */
  resolve(name: string): Promise<ReviewerResolution>
}

/**
 * The reviews to run, from the PR's LABELS and from the PR ITSELF.
 *
 * A label ending `-reviewer` names a profile explicitly — the ask, and the
 * thing the job clears once that review has passed. The PR's own content
 * names profiles nobody remembered to ask for: `requiredAdditionalReviewers`
 * (review.ts) puts the crypto reviewer on any crypto diff, by changed path
 * OR by the PR's own prose. Labels are a hint and an override, never the
 * only input — that is the whole point of #1158's second decision.
 *
 * Fail CLOSED, every direction, because the alternative is a PR that looks
 * reviewed and was not: unreadable labels, a malformed `-reviewer` label, an
 * unknown profile, an unreadable agent registry — each REFUSES, and the
 * refusal fails the required check. None of them may become "no review
 * needed".
 *
 * The general non-author review is not in `profiles`: it is mandatory for
 * every diff and is never something a label or a path can add or remove.
 */
export async function decideReviewSet(deps: ReviewSetDeps): Promise<ReviewSetDecision> {
  if (deps.labels === undefined) {
    return {
      ok: false,
      reason: 'the PR\'s labels could not be read, so the reviews it asks for are unknown — ' +
        'refusing to treat an unreadable worklist as an empty one',
    }
  }
  const fromLabels = deps.labels.filter(isReviewerLabel)
  const fromContent = requiredAdditionalReviewers([...deps.changedFiles], deps.description)
  const wanted = [...new Set([...fromLabels, ...fromContent])].sort()

  const reasons: string[] = []
  for (const name of wanted) {
    const resolved = await deps.resolve(name)
    if (!resolved.ok) {
      return {
        ok: false,
        reason: fromLabels.includes(name)
          ? `the "${name}" label asks for a review that cannot be run: ${resolved.reason}`
          : `this PR's own content asks for the "${name}" review, which cannot be run: ${resolved.reason}`,
      }
    }
    const why: string[] = []
    if (fromLabels.includes(name)) why.push('requested by label')
    if (fromContent.includes(name)) why.push('required by the PR\'s own content')
    reasons.push(`${name} (${why.join('; ')})`)
  }
  return { ok: true, profiles: wanted, fromLabels, reasons }
}

/**
 * `undefined` ONLY when the branch parses as a fleet branch but names a lane
 * that does not exist — a real misconfiguration that must fail, not be
 * quietly downgraded to the unscoped check. A branch that is not a fleet
 * branch at all resolves to `UNSCOPED_LANE` and is verified like anything
 * else.
 */
async function resolveLane(deps: CiDeps): Promise<Lane | undefined> {
  const laneId = laneIdFromBranch(deps.ctx.branch)
  if (laneId === undefined) return UNSCOPED_LANE
  // A scope-only fragment is grantable, never a PR's own lane: `fleet/mac/…`
  // stays "unknown lane" (#2600).
  return (await deps.lanes()).find((l) => l.id === laneId && l.scopeOnly !== true)
}

/**
 * The supervisor's explicit queue-admission signal (#1894). The queue guard
 * step in `.github/workflows/fleet-verify.yml` rejects a merge_group entry
 * for any fleet-dispatched PR (`fleet/<lane>/<item>` branch) that carries
 * neither an armed auto-merge NOR this label — the two ways the supervisor,
 * and only the supervisor, sends a fleet PR to the queue
 * (`enableAutoMerge` in cli.ts; `review-and-merge`'s merge step). The label
 * string is duplicated byte-for-byte in that workflow step's bash, and
 * tests/orchestrator/queue-guard-merge-group.test.ts pins the two to agree:
 * a rename here without a rename there would make review-and-merge's
 * clearance invisible to the guard and eject the operator's own merges.
 */
export const QUEUE_CLEARED_LABEL = 'queue-cleared'

/**
 * Asserted, never assumed. A `.git` inside the head directory means someone
 * changed the workflow to CHECK OUT the commit under judgement instead of
 * exporting it — restoring exactly the hole this design closed, silently and
 * with both jobs still green. Refusing here makes that edit fail loudly on
 * its own PR.
 */
export function headDirRefusal(deps: Pick<CiDeps, 'ctx' | 'pathExists'>): CiVerdict | undefined {
  if (!deps.pathExists(join(deps.ctx.headDir, '.git'))) return undefined
  return {
    ok: false,
    summary: `refusing to judge: ${deps.ctx.headDir} contains a .git — the commit under ` +
      'judgement must be exported as data (git archive), never checked out',
  }
}

/** The diff range, taken entirely inside the trusted base checkout. */
function rangeFor(ctx: CiContext): Pick<VerifyInput, 'worktree' | 'base' | 'branch'> {
  return { worktree: ctx.repoDir, base: ctx.baseSha, branch: ctx.headSha }
}

/** `fleet/verify` — scope, impact, and diff-targeted tests against
 *  `origin/main...HEAD`. */
export async function runVerifyCi(deps: VerifyCiDeps): Promise<CiVerdict> {
  const refusal = headDirRefusal(deps)
  if (refusal !== undefined) return refusal

  const lane = await resolveLane(deps)
  if (lane === undefined) return { ok: false, summary: `unknown lane in branch ${deps.ctx.branch}` }

  // A lane-less PR owns no supply-chain path (#3308). Whether it is nonetheless
  // automation is asked once, here, and only of a PR whose branch names no lane:
  // a lane PR is judged against its lane's grant and an unwired lookup is the
  // strict case.
  let automated: AutomatedProvenance | undefined
  if (lane === UNSCOPED_LANE && deps.automated !== undefined) {
    try {
      automated = await deps.automated()
    } catch (e) {
      deps.log(`could not establish whether ${deps.ctx.branch} is automation (fail closed): ${e instanceof Error ? e.message : String(e)}`)
    }
    if (automated !== undefined) deps.log(`supply-chain refusal lifted for ${automated.kind}: ${automated.reason}`)
  }
  const provenance = automated === undefined ? {} : { automated }

  // PHASE 1 — trusted only. git runs in the base checkout; scope, never-write
  // and impact are pure functions over the file list it returns. No code from
  // the commit under judgement has executed, or can, at this point.
  const gate = await deps.verify({
    ...rangeFor(deps.ctx), lane, allLanes: await deps.lanes(), skipTests: true, ...provenance,
  })
  deps.log(`gate (no code from the commit under judgement executed): ${buildGateTrace({ report: gate })}`)
  if (!gate.passed) {
    return {
      ok: false,
      summary: [
        buildGateTrace({ report: gate }), ...gate.reasons.map((r) => `- ${r}`), ...reviewLanesLines(gate),
        ...supplyChainWaiverLines(gate), ...fragmentRouteLines(gate), ...laneScopeDeltaLines(gate), ...trustSnapshotLines(gate),
      ].join('\n'),
    }
  }

  // PHASE 2 — the ONLY place the judged commit's code runs, and running it is
  // unavoidable: these are its own tests. It happens AFTER the verdict above
  // was computed and printed, in a separate process, against the export — so
  // it can only AND into the result, never revise it. This job holds no
  // secrets for that code to reach.
  const withTests = await deps.verify({
    ...rangeFor(deps.ctx), lane, allLanes: await deps.lanes(), testDir: deps.ctx.headDir, ...provenance,
  })
  return {
    ok: withTests.passed,
    summary: [
      buildGateTrace({ report: withTests }),
      ...(withTests.testResults ?? []).map((r) => `- ${r}`),
      ...withTests.reasons.map((r) => `- ${r}`),
      ...reviewLanesLines(withTests),
      ...supplyChainWaiverLines(withTests),
      ...fragmentRouteLines(withTests),
      ...laneScopeDeltaLines(withTests),
      ...trustSnapshotLines(withTests),
    ].join('\n'),
  }
}

// ---------------------------------------------------------------------------
// Composing N reviewers into ONE verdict (#1637).
// ---------------------------------------------------------------------------

/** One reviewer's contribution to a composed verdict. */
export interface ComposedReviewer {
  name: string
  verdict: 'PASS' | 'FAIL' | 'UNREADABLE'
  /** The one-line form the composed summary leads with. */
  headline: string
  /** The reviewer's own text in full. */
  text: string
  failureKind: EngineFailureKind | undefined
  partial: PartialReview | undefined
}

export interface ComposedReview {
  ok: boolean
  /** The single verdict the whole SET composes to — what a producer of the
   *  `fleet/review` check posts as its conclusion. `PASS` only when every
   *  member passed; `FAIL` when any member substantively failed; otherwise
   *  `UNREADABLE`. */
  verdict: 'PASS' | 'FAIL' | 'UNREADABLE'
  summary: string
  result: ReviewCiResult
  results: ComposedReviewer[]
}

/**
 * THE composition rule for a review set, in ONE function: ANY FAIL FAILS,
 * and an UNREADABLE is a failure too, so a profile's verdict can never be
 * outranked by the general reviewer's PASS.
 *
 * Shared, deliberately, by both producers of the `fleet/review` check —
 * `runReviewCi` below (the CI gate) and `review-and-merge.ts`'s operator
 * command (#1637). Those two post the SAME check-run name against the same
 * commit, so a divergence between them is a verdict that means one thing
 * when CI produced it and another when the operator did. `decideReviewSet`
 * already has exactly one implementation for the same reason; this is its
 * other half — deciding WHAT to review and composing WHAT THEY SAID are the
 * two places the two paths could drift, and neither has a second copy.
 *
 * Pure: `names` positionally matches `settled`, and a REJECTED entry is that
 * reviewer's own UNREADABLE rather than an opaque crash — which is why every
 * caller must use `Promise.allSettled`, so one reviewer throwing cannot
 * discard the verdicts of the others.
 */
export function composeReviewSet(
  names: readonly string[],
  settled: readonly PromiseSettledResult<SecondOpinionResult>[],
): ComposedReview {
  const results: ComposedReviewer[] = settled.map((s, i) => {
    const name = names[i] as string
    // The general reviewer says "review unavailable"/"review misconfigured",
    // exactly as it did before this job learned to batch — that wording is
    // what an operator scans a red check for. A profile says its own name.
    const who = name === GENERAL_REVIEWER ? 'review' : name
    if (s.status === 'rejected') {
      const detail = s.reason instanceof Error ? s.reason.message : String(s.reason)
      return { name, verdict: 'UNREADABLE' as const, headline: `${who} unavailable: ${detail}`, text: detail, failureKind: undefined, partial: undefined }
    }
    const r = s.value
    // UNREADABLE and FAIL both fail, but they are different facts and the
    // summary says which: "the reviewer could not be run" is not "the
    // reviewer found a problem". Within UNREADABLE, `failureKind` draws one
    // more distinction: `'engine-misconfigured'` (a `--model`/engine id the
    // reviewer refuses outright) is a MISCONFIGURATION — a defect retrying
    // will never fix — not an AVAILABILITY problem, which is what
    // "unavailable" implies to a human reading the check. #866 hit exactly
    // this: the engine was reachable and ran, and still produced an opaque
    // `review unavailable: {"name":"UnknownError",...}` for what was,
    // underneath, a bad model id — the wrong diagnostic sent whoever read
    // it looking for an outage that was never happening.
    //
    // A PARTIAL review (review.ts's `PartialReview`) is still UNREADABLE as
    // far as the gate is concerned, but "ran out of turns" undersells it: a
    // reviewer that ran out AFTER finding something has told us a fact about
    // the code, and the headline says which part of the diff that fact
    // covers. The verdict itself is in the text's final line, which
    // `verdictSummary` picks up — stamped `VERDICT (partial):`, never
    // `VERDICT:`.
    const unreadablePrefix = r.failureKind === 'engine-misconfigured' ? `${who} misconfigured`
      : r.partial !== undefined ? `${who} ran out of turns \u2014 PARTIAL ${r.partial.verdict}, not a full review`
      : r.failureKind === 'budget-exhausted' ? `${who} ran out of turns`
      : r.failureKind === 'review-quota-exhausted' ? `${who} weekly Fable quota exhausted`
      : r.failureKind === 'brief-too-large' ? `${who} brief too large`
      : r.failureKind === 'brief-unread' ? `${who} did not read the whole brief`
      : r.failureKind === 'diff-unread' ? `${who} did not finish reading the diff (a hold, not a finding)`
      : r.failureKind === 'verdict-missing' ? `${who} read the whole diff but wrote no verdict line (a hold, not a finding)`
      : `${who} unavailable`
    const headline = r.verdict === 'UNREADABLE'
      ? `${unreadablePrefix}: ${verdictSummary(r.text)}`
      : verdictSummary(r.text)
    return { name, verdict: r.verdict, headline, text: r.text, failureKind: r.failureKind, partial: r.partial }
  })

  const ok = results.every((r) => r.verdict === 'PASS')
  // A set of exactly one is the general reviewer on its own — the ordinary
  // case — and its summary is spelled EXACTLY as it was before this job
  // learned to batch, so the common check output did not change shape for a
  // feature most PRs never use. More than one gets a roll-call line first
  // (which reviewer said what, scannable without scrolling) and then every
  // reviewer's full text under its own heading.
  //
  // Out-of-scope findings (#1664) are hoisted to the TOP, directly under the
  // verdict line or roll-call — not left buried in the reviewer's prose.
  // Under `DIFF_SCOPE_CONTRACT` these are findings the reviewer judged
  // pre-existing and therefore did NOT reject for, so this is the one place a
  // GREEN check has something a human still has to act on; it has to be the
  // first thing read, not the last. When there are none — the common case —
  // `outOfScopeSummary` returns `undefined` and this output is unchanged.
  const outOfScope = outOfScopeSummary(results.map((r) => ({ reviewer: r.name, findings: outOfScopeFindings(r.text) })))
  const banner = outOfScope === undefined ? '' : `${outOfScope}\n\n`
  const summary = results.length === 1
    ? `${(results[0] as { headline: string }).headline}\n\n${banner}${(results[0] as { text: string }).text}`
    : `${results.length} reviews — ${results.map((r) => `${r.name}: ${r.verdict}`).join(', ')}\n\n${banner}` +
      results.map((r) => `### ${r.name}\n\n${r.headline}\n\n${r.text}`).join('\n\n---\n\n')
  // A substantive rejection outranks an UNREADABLE beside it: somebody DID
  // read this diff and reject it, so the outcome to report is "fix the
  // code", not "re-run the reviewer" — see `REVIEW_CI_RESULTS`.
  // A substantive FAIL still outranks everything. Among the non-FAIL
  // failures, an exhausted budget is reported as itself: it is the one whose
  // remedy is NOT "re-request" (that re-runs the same diff under the same
  // budget), so collapsing it into `unreadable` hands the reader advice that
  // cannot work.
  //
  // The two PARTIAL outcomes sit between a substantive FAIL and a bare
  // exhaustion, in that order, for the same "report the most actionable true
  // thing" reason the rest of this ladder follows. A full FAIL outranks a
  // partial one (it rests on the whole diff); a partial FAIL outranks a
  // partial PASS (a found problem outranks a narrow absence of one); and
  // both outrank `budget-exhausted`, which is the case where even the
  // salvage call came back with nothing. None of them is ever `ok`: `ok` is
  // computed above from `verdict === 'PASS'`, and a partial review's verdict
  // is UNREADABLE by construction (`toSecondOpinion`), so there is no path
  // from here to a green check — which is the point.
  const result: ReviewCiResult = ok
    ? 'pass'
    : results.some((r) => r.verdict === 'FAIL') ? 'fail'
    : results.some((r) => r.partial?.verdict === 'FAIL') ? 'partial-fail'
    : results.some((r) => r.partial?.verdict === 'PASS') ? 'partial-pass'
    : results.some((r) => r.failureKind === 'budget-exhausted') ? 'budget-exhausted'
    : results.some((r) => r.failureKind === 'review-quota-exhausted') ? 'review-quota-exhausted'
    : results.some((r) => r.failureKind === 'verdict-missing') ? 'verdict-missing'
    : results.some((r) => r.failureKind === 'diff-unread' || r.failureKind === 'brief-unread') ? 'incomplete'
    : 'unreadable'
  // The one verdict the SET composes to. `PASS` iff `ok`, so a producer that
  // posts this can never post green on a set that did not all pass; a
  // substantive FAIL is reported as a FAIL and everything else as
  // UNREADABLE, which is the same two-way distinction `result` draws above
  // in more detail.
  const verdict = ok ? 'PASS' as const : results.some((r) => r.verdict === 'FAIL') ? 'FAIL' as const : 'UNREADABLE' as const
  return { ok, verdict, summary, result, results }
}

/**
 * `fleet/review` — the non-author review of EVERY pull request, produced on
 * the runner against the exact head commit from a `.git`-less snapshot the
 * reviewers only ever READ.
 *
 * One job, one check, N reviews (#1158). The general non-author review
 * (`secondOpinion`) is mandatory and always runs; every reviewer PROFILE in
 * this run's review set (`decideReviewSet`) runs CONCURRENTLY WITH it, in
 * this same job and against the same export — never as its own GitHub job
 * and never as its own required-looking check. Composition rule, unchanged
 * from the per-specialist design it replaces: ANY FAIL FAILS, and an
 * UNREADABLE is a FAIL, so a profile's verdict can never be outranked by
 * the general reviewer's PASS.
 *
 * Concurrency is `Promise.allSettled`, deliberately: one reviewer throwing
 * must not discard the verdicts of the others, and a thrown reviewer is
 * recorded as UNREADABLE for itself rather than as an opaque job crash.
 *
 * Scope is re-checked but tests are NOT re-run: `fleet/verify` runs them, and
 * twice doubles every fleet PR's CI cost for no extra signal. The scope
 * re-check is the invariant `secondOpinion` already enforces by throwing — a
 * review may only downgrade a mechanical pass, never rescue a failure — so a
 * diff that failed scope gets no review at all.
 *
 * Every return names its `ReviewCiResult`, recorded for the workflow before
 * this returns (#1230) — see `ReviewCiDeps.recordResult`. A run that THROWS
 * records nothing, which the workflow reads as "no result": the review did
 * not run to a conclusion, which is exactly what a throw means.
 */
export async function runReviewCi(deps: ReviewCiDeps): Promise<ReviewCiVerdict> {
  const verdict = await reviewCiVerdict(deps)
  try {
    await (deps.recordResult ?? reviewResultRecorder(process.env))(verdict.result)
  } catch (e) {
    deps.log(
      `could not record the review result "${verdict.result}" (non-fatal — this run's own verdict still stands; ` +
      `its outcome title will say no result was produced): ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  return verdict
}

async function reviewCiVerdict(deps: ReviewCiDeps): Promise<ReviewCiVerdict> {
  const refusal = headDirRefusal(deps)
  if (refusal !== undefined) return { ...refusal, result: 'export-unsafe' }

  if (deps.apiKey === undefined || deps.apiKey.length === 0) {
    return {
      ok: false,
      summary: `review unavailable: ${REVIEW_KEY_ENV} is not configured on this repository`,
      result: 'review-disabled',
    }
  }
  const lane = await resolveLane(deps)
  if (lane === undefined) return { ok: false, summary: `unknown lane in branch ${deps.ctx.branch}`, result: 'unknown-lane' }

  const report = await deps.verify({
    ...rangeFor(deps.ctx),
    lane,
    allLanes: await deps.lanes(),
    skipTests: true,
  })
  if (!report.passed) {
    return {
      ok: false,
      summary: `no review requested: ${report.reasons.join('; ') || 'mechanical verification failed'}`,
      result: 'scope',
    }
  }

  // Decided HERE, in base code, from the PR's live labels and its own
  // content — never taken from the workflow step that invoked this process
  // (see `reviewSet`). The gate step decides the same thing separately, to
  // choose whether to spend a review at all; neither trusts the other.
  // Fails CLOSED both times.
  const set = await deps.reviewSet(report.changedFiles)
  if (!set.ok) return { ok: false, summary: `review set refused: ${set.reason}`, result: 'review-set-unresolved' }
  const profiles: ReviewerProfile[] = []
  for (const name of set.profiles) {
    const resolved = await deps.resolveProfile(name)
    if (!resolved.ok) return { ok: false, summary: `review set refused: ${resolved.reason}`, result: 'review-set-unresolved' }
    profiles.push(resolved.profile)
  }

  const diff = await deps.prDiff()

  // Read ONCE and shared by every reviewer in the batch, so the generalist
  // and every profile judge the diff against the SAME stated intent — two
  // reviewers disagreeing because they read the PR at different moments
  // would be the worst possible shape for this. Read BEFORE the cache, which
  // is keyed on it (#2336): the key must describe the very text the
  // reviewers are shown, never a second read that could have moved.
  // Fail-soft: an unreadable claim is `undefined` and the prompt says so (see
  // `ReviewCiDeps.prClaim`) — and with no claim there is no cache key.
  const claim = await deps.prClaim?.().catch(() => undefined)
  if (claim === undefined) {
    deps.log(`no PR title/body available for pr=${deps.ctx.pr} — every reviewer is told plainly that ` +
      'this PR stated no claim, rather than being shown a bare PR number as if it were one; ' +
      'the review cache is neither read nor written for this run')
  }

  // Exactly one review per PR per JUDGED (TREE, CLAIM) per REVIEW SET
  // (#2014, #2336). Keyed by the head's tree sha (`review-cache.ts`), never
  // the head SHA — a no-op rebase still hits — and never the diff text,
  // which a rebase onto a moved `main` leaves identical while changing the
  // code under judgement; AND by the PR's title and body as the reviewer
  // reads them, because the reviewer judges those too and a corrected
  // description must be judged afresh; namespaced by `reviewSetTag` so a
  // PASS produced by the general reviewer alone can never be re-published as
  // one that also included a profile that never ran.
  //
  // A lookup failure and a genuine cache miss are DELIBERATELY the same
  // thing here — `cached === undefined` — because both mean "run the
  // engine": see `artifactReviewCache`'s use of `ghJson`, which already
  // returns `undefined` rather than throwing. The `try` below exists only
  // because the cache is an injected interface, not `ghJson` itself, and
  // a future or test implementation of it could still throw; the fail-safe
  // direction must hold even then.
  const cacheKey: ReviewCacheKey = {
    pr: deps.ctx.pr, diffHash: diffHash(diff), headTree: await readHeadTree(deps),
    claimDigest: claim === undefined ? undefined : claimDigest(claim),
  }
  const exactScope = reviewSetTag(profiles.map((p) => p.agent))
  const cache = hasCacheKey(cacheKey) ? deps.cacheFor?.(exactScope) : undefined
  if (cache !== undefined) {
    let cached: CachedVerdict | undefined
    try {
      cached = await cache.lookup(cacheKey)
    } catch (e) {
      deps.log(`review cache lookup threw — running the engine (fail safe): ${e instanceof Error ? e.message : String(e)}`)
      cached = undefined
    }
    if (cached !== undefined) {
      deps.log(
        `review cache hit (${cached.verdict}) for PR ${deps.ctx.pr} ` +
        `(tree ${cacheKey.headTree}, claim ${cacheKey.claimDigest?.slice(0, 12)}) — re-publishing instead of invoking the engine`,
      )
      // Re-published verdicts still reach the PR: a cached result must read
      // as a review, not as a bare status (see `publishReport`).
      await deps.publishReport([{ reviewer: GENERAL_REVIEWER, verdict: cached.verdict, body: cached.text }])
      return {
        ok: cached.verdict === 'PASS',
        summary: cached.text,
        result: cached.verdict === 'PASS' ? 'cache-pass' : 'cache-fail',
      }
    }
  }

  // ONCE, and before any reviewer starts — see `stripExport`'s doc comment
  // for why this may not be left to `secondOpinion` now that the export has
  // concurrent readers. A strip that cannot run at all fails the check:
  // handing a reviewer an unstripped tree is not a review worth having.
  try {
    await deps.stripExport(deps.ctx.headDir)
  } catch (e) {
    return {
      ok: false,
      summary: 'review unavailable: could not strip agent configuration from the PR head export — ' +
        `refusing to hand any reviewer an unstripped tree: ${e instanceof Error ? e.message : String(e)}`,
      result: 'export-unsafe',
    }
  }

  // The BASE tree, for context the head tree cannot carry (see
  // `exportBase`). `git archive | tar -x` from the base checkout, so it is
  // as `.git`-less and as non-executing as the head export; stripped by the
  // same `stripExport` for the same reason, because a commit already on the
  // base branch is trusted HISTORY, not trusted CONTENT. Best-effort
  // throughout: any failure logs and reviews without it.
  let baseExport: { dir: string; cleanup(): Promise<void> } | undefined
  if (deps.exportBase !== undefined) {
    try {
      baseExport = await deps.exportBase(deps.ctx.repoDir, deps.ctx.baseSha)
      await deps.stripExport(baseExport.dir)
    } catch (e) {
      deps.log(
        `could not export the base tree at ${deps.ctx.baseSha} (reviewing with the head tree ` +
        `alone, as before): ${e instanceof Error ? e.message : String(e)}`,
      )
      if (baseExport !== undefined) {
        // A strip that failed leaves a tree no reviewer may read. Drop it
        // rather than hand it over unstripped.
        await baseExport.cleanup().catch(() => {})
        baseExport = undefined
      }
    }
  }

  // The batch. `snapshotDir`, never `worktree`: the export already exists,
  // so this job runs no git and creates nothing. Zero execution of the
  // judged commit's code anywhere in this job — which is what lets it hold
  // the key, and what every reviewer in this batch inherits.
  const names = [GENERAL_REVIEWER, ...profiles.map((p) => p.agent)]
  const settled = await Promise.allSettled([
    deps.secondOpinion({
      authorEngine: lane.engine, pr: deps.ctx.pr, snapshotDir: deps.ctx.headDir,
      baseDir: baseExport?.dir, diff, report, claim,
    }),
    ...profiles.map((p) => baseExport === undefined
      ? deps.profileReview(p, diff, report.changedFiles, claim)
      : deps.profileReview(p, diff, report.changedFiles, claim, baseExport.dir)),
  ])
  // Every reviewer has finished (`allSettled` never rejects), so the base
  // tree has no readers left. Removed here rather than in a `finally`
  // wrapping the rest of this function: nothing below it reads the export,
  // and a leaked 76MB directory per review would accumulate on a long-lived
  // self-hosted runner.
  if (baseExport !== undefined) await baseExport.cleanup().catch(() => {})

  const composed = composeReviewSet(names, settled)
  const results = composed.results
  const verdict: ReviewCiVerdict = { ok: composed.ok, summary: composed.summary, result: composed.result }

  // Only a FRESH, SUBSTANTIVE verdict this process itself just produced is
  // ever recorded — never a cache hit being re-published (that would just
  // re-upload the identical artifact for no benefit), and never one where
  // ANY member of the set came back UNREADABLE.
  //
  // That last condition is the whole safety property of caching FAILs
  // (#1158). A parsed PASS/FAIL means every reviewer looked and decided; an
  // UNREADABLE means at least one could not look at all — a bad model id,
  // an outage, exhausted quota, a response with no verdict line. Pinning
  // that to a diff hash would hold the PR red until someone pushed a commit,
  // for a reason that had already gone away. One UNREADABLE poisons the
  // whole record, not just its own reviewer's: the set's composed verdict is
  // not a judgement of the diff if part of it never ran.
  const substantive = results.every((r) => r.verdict !== 'UNREADABLE')
  if (substantive && deps.cacheFor !== undefined && hasCacheKey(cacheKey)) {
    // Recorded under the exact review set AND under the
    // general-reviewer-only namespace. Both directions are load-bearing,
    // and both exist because the review set for one diff CHANGES between
    // runs — this job clears the labels it acted on, and a human can add or
    // remove one at any time.
    //
    //   - A PASS: "every member of a SUPERSET passed" implies "every member
    //     of any subset passed", and the general reviewer is in every set,
    //     so this is sound proof for a later, smaller set. Without it the
    //     very next invocation after a label clear computes a smaller set,
    //     the namespace shifts, the lookup misses, and a review request
    //     aimed at somebody else turns an already-green, fully-reviewed PR
    //     red on `not-requested`.
    //   - A FAIL: NOT sound in the same way — the failure may have been the
    //     profile's, and a general-only run might legitimately pass. It is
    //     recorded anyway, deliberately, because the alternative is worse
    //     and is a fail-OPEN: a reviewer FAILS on diff D, somebody removes
    //     the label, the namespace shrinks, the FAIL is orphaned, and D
    //     goes GREEN with the defect still in it. A substantive FAIL is a
    //     fact about the DIFF; removing a label does not un-find a defect.
    //     The cost is a diff that stays red until it is actually changed,
    //     which is the direction a merge gate is supposed to err in.
    const scopes: (string | undefined)[] = exactScope === undefined ? [undefined] : [exactScope, undefined]
    for (const scope of scopes) {
      try {
        await deps.cacheFor(scope).record(cacheKey, { verdict: verdict.ok ? 'PASS' : 'FAIL', text: verdict.summary })
      } catch (e) {
        deps.log(`review cache record failed (non-fatal — this run's own verdict still stands): ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  await deps.publishReport(results.map((r) => ({ reviewer: r.name, verdict: r.verdict, body: r.text })))

  return verdict
}

/**
 * What `fleet-review.yml`'s "Decide whether to run the review engine" step
 * calls, before installing anything. The job carries NO job-level `if:` at
 * all and always reaches a real conclusion (#848: a job instantiated on an
 * event and then skipped by `if:` satisfies branch protection exactly like a
 * green check); this function is the whole decision, and its outcome becomes
 * that step's exit code:
 *
 *  - `review-set-unresolved` — checked FIRST, ahead of everything: the
 *    PR's labels could not be read, or a review the PR asks for (by label
 *    or by its own content) does not resolve to a known agent. FAILS the
 *    job. First because every later branch would otherwise be deciding
 *    against a review set it does not actually know, and "we could not work
 *    out what to review" must never become "nothing needed reviewing".
 *  - `cache-hit` — a prior SUBSTANTIVE verdict exists for this exact head
 *    TREE, this exact PR title and description (`claimDigest`, #2336), AND
 *    this exact review set (`reviewSetTag`). No model call either
 *    way: a cached PASS concludes the job successfully, a cached FAIL
 *    concludes it red with the original verdict restated (#1158 — a rebase
 *    that does not change the tree must not re-spend a review to reach the
 *    same conclusion; 10 and 8 runs on two failing PRs in one 12-hour
 *    window). The TREE, not the diff (#2014): #1975's diff survived a rebase
 *    onto a newer `main` byte-for-byte, and its PASS for the old tree was
 *    re-published as a green check on a tree nobody had judged. And the
 *    DESCRIPTION alongside the tree (#2336): every reviewer is told to FAIL
 *    a description that misstates the diff, so a verdict is a judgement of
 *    both — #2332's description-caused FAIL replayed against the corrected
 *    description for as long as the key held the tree alone, a rejection no
 *    legitimate edit could clear.
 *    Reached regardless of who the review was requested from, which is what
 *    makes a second review request on an already-reviewed PR cheap and
 *    non-destructive instead of a wasted re-review or (the old bug) a
 *    silently-satisfied skip. Namespacing by the review set is what stops a
 *    general-reviewer-only PASS from standing in for a set that also
 *    includes a profile that never ran. An UNREADABLE is never cached, so an
 *    infrastructure failure is always retried.
 *  - `low-tier` — no cached PASS, no reviewer profile in the set, and `tierFor`
 *    (impact.ts) classifies every changed file as Tier 0 or Tier 1: no
 *    executable content, or instructions/tooling that already earns a
 *    code-owner review on its own. Concludes the job successfully with no
 *    model call, regardless of `requested` — checked BEFORE the request
 *    check below, deliberately: a
 *    docs-only PR must conclude a real, auditable success rather than sit
 *    red forever waiting on a review it was never going to need. The tier
 *    and the file-level reasons are logged (and printed to the job's own
 *    stdout by `runReviewGate`, cli.ts) so the decision is auditable from
 *    the check's own output, not just from reading this file's source.
 *  - `app-recorded` (#2884) — a republish-only event with nothing cached for
 *    this tree, on a head the `llamenos-fleet-review` GitHub App recorded a
 *    PASS on as a `fleet/review` check run (`review-and-merge`, run locally,
 *    cannot write the artifact the cache reads). Republished as a PASS — the
 *    escape hatch for a PR whose review cannot be re-requested, made to
 *    reach the required context instead of being outvoted by this carrier's
 *    own `unreviewed`. Consulted AFTER the cache (a cached FAIL for this tree
 *    still wins) and BEFORE the three reds below; a recorded FAIL, no record,
 *    or an unreadable one changes nothing.
 *  - `carried` / `tree-changed` / `unreviewed` / `carry-unreadable` — a
 *    PUSH (#1284, `republishOnly`) with nothing cached for this exact tree.
 *    A push is not a review request, so it never starts a review — and
 *    nothing cached means no verdict covers this head, so it never concludes
 *    green either: `carried` restates a FAIL this PR last EARNED
 *    (`lastEarnedVerdict`), naming the head it was earned on, and is red;
 *    `tree-changed` is the PASS case and is RED too (#2014): that PASS judged
 *    another tree, and a required context green on a verdict for different
 *    code is the bypass #1975 was. `unreviewed` is a PR no review has ever
 *    been earned on, and is RED (#1564): nothing has judged this diff, and a
 *    required context satisfied by a run that formed no verdict is a false
 *    green. Every one of them clears the same way: request a review, which
 *    judges this tree, and every later push over the same tree hits
 *    `cache-hit`.
 *    `carry-unreadable` is the same direction for a different cause: the
 *    history could not be read, and "could not look" must never become
 *    "there was nothing to find" — that would carry a PR's FAIL into a green.
 *  - `not-requested` — no cached PASS, Tier 2 (a real review is needed), and
 *    this event did not ask us for one: the review was requested from
 *    somebody else, from a team, or this is not a review-request event at
 *    all (`reviewRequestFor`). Fails the job outright. A `fleet/review` nobody has asked for is not a passing
 *    review, and the old design's mistake was ever treating "not asked for"
 *    as anything other than a fail-closed red check.
 *  - `run-engine` — no cached PASS, Tier 2, the review WAS requested of us,
 *    and this is not a republish-only event. Carries the resolved review set
 *    (`profiles`) into `review-ci`, and the labels to clear once it passes
 *    (`clearLabels`).
 *
 * WHY A PUSH REACHES THIS FUNCTION AT ALL (#1284). `fleet/review` is a
 * required context under `strict_required_status_checks_policy`, so the
 * check has to EXIST on the current head; a rebase moves the head and
 * strands the earned verdict on the old sha. That is a different question
 * from whether a review is WARRANTED, which only a changed tree makes true.
 * Every branch above answers the first question on a push without answering
 * the second: `cache-hit` republishes the verdict this exact tree already
 * earned, `low-tier` and `bot-authored` conclude green on their own terms,
 * and everything else reports the PR's last earned verdict — red, because
 * it was earned on another tree — or, where none was ever earned, says so
 * and fails closed (#1564).
 * `run-engine` is unreachable on a push by construction.
 *
 * `runReviewCi` itself resolves the same set and opens with the identical
 * cache lookup — so a direct call to it from anywhere else stays correct on
 * its own — at the cost of one redundant lookup on the `run-engine` path.
 * That redundancy is cheap and never a correctness risk: both reads hit the
 * same cache with the same key and the same namespace.
 */
export type ReviewGateOutcome =
  | { kind: 'review-set-unresolved'; cacheKey: ReviewCacheKey; reason: string }
  | { kind: 'cache-hit'; cacheKey: ReviewCacheKey; verdict: CachedVerdict; profiles: string[] }
  | { kind: 'low-tier'; cacheKey: ReviewCacheKey; tier: ImpactTier; reasons: string[] }
  | { kind: 'bot-authored'; cacheKey: ReviewCacheKey; author: string; reason: string }
  | { kind: 'release-pr'; cacheKey: ReviewCacheKey; from: string; to: string; files: string[] }
  | { kind: 'app-recorded'; cacheKey: ReviewCacheKey; checkRunId: number; url: string }
  | { kind: 'carried'; cacheKey: ReviewCacheKey; earned: EarnedVerdict & { verdict: 'FAIL' } }
  | { kind: 'tree-changed'; cacheKey: ReviewCacheKey; earned: EarnedVerdict & { verdict: 'PASS' } }
  | { kind: 'unreviewed'; cacheKey: ReviewCacheKey }
  | { kind: 'carry-unreadable'; cacheKey: ReviewCacheKey; reason: string }
  | { kind: 'not-requested'; cacheKey: ReviewCacheKey }
  | { kind: 'run-engine'; cacheKey: ReviewCacheKey; profiles: string[]; clearLabels: string[] }

export interface ReviewGateDeps {
  ctx: CiContext
  prDiff(): Promise<string>
  /** The changed-file list this diff touches — `tierFor`'s input, and half
   *  of `decideReviewSet`'s. A separate read from `prDiff()` rather than
   *  derived from its text (see `ciChangedFiles`'s own comment on why a
   *  diff-text scan is not enough). */
  changedFiles(): Promise<string[]>
  /** The cache for one review-set namespace — the namespace is not known
   *  until the set has been decided, which is why this is a factory. */
  cacheFor(scope: string | undefined): ReviewCache
  /**
   * The head commit's tree sha — the cache KEY (#2014). `ciHeadTree` in
   * production. Omitted or failing means no key: the cache is not read, so
   * nothing can be a `cache-hit`, and the gate decides as on a miss.
   */
  headTree?(): Promise<string>
  /**
   * The PR's title and body — the cache key's claim half (#2336; see
   * `ReviewCiDeps.prClaim`). The SAME live read the review set's
   * `description` comes from, in production. Omitted, failing or
   * `undefined` means no key: nothing can be a `cache-hit`, and the gate
   * decides as on a miss — so a description nobody could read is never
   * matched against one a reviewer judged.
   */
  prClaim?(): Promise<PrClaim | undefined>
  /**
   * Whether THIS event asked US for a review — `reviewRequestFor` over the
   * workflow's own event fields. Computed by the caller so this function has
   * exactly one job: set first, cache second, tier third, request fourth.
   */
  requested: boolean
  /**
   * Whether this event may only REPUBLISH a verdict, never start one —
   * `isRepublishOnlyEvent` over the workflow's own event fields (#1284).
   *
   * `true` makes `run-engine` UNREACHABLE: a push that reaches the bottom of
   * this function carries the PR's last earned verdict forward
   * (`lastVerdict`), never a model call — whatever `requested` says. That is
   * the structural half of the guarantee fleet-review.yml's invariant 2
   * states — `requested` being false on a push is the incidental half, true
   * only because GitHub's `synchronize` payload carries no
   * `requested_reviewer`.
   */
  republishOnly: boolean
  /**
   * The verdict this PR last EARNED, on any head — `lastEarnedVerdict`
   * (review-cache.ts) with the live read wired. Asked ONLY on a push that
   * reached the bottom of the gate, so a review request never pays for it.
   * Absent on a push fails closed (`carry-unreadable`): an unwired lookup
   * must never read as "no verdict was ever earned", which is a green.
   */
  lastVerdict?: (() => Promise<LastVerdictLookup>) | undefined
  /**
   * The verdict the `llamenos-fleet-review` GitHub App recorded as a
   * `fleet/review` check run on THIS head (`review-app-verdict.ts`, #2884) —
   * the other home of a verdict, written by `review-and-merge` from the
   * operator's machine, which cannot write the artifact this gate otherwise
   * reads. Asked only on a republish-only event that found no cached verdict
   * for the head's tree, and only a `pass` changes anything: `none` and
   * `unreadable` fall through to exactly the verdict this gate would have
   * reached without it. Omitted, the gate behaves as it did before.
   * Called with the BINDING this head's PASS must carry — the review set and
   * the PR description as the gate reads them now (`reviewBinding`) — so a PASS
   * that judged a narrower set, or another description, is never believed.
   */
  appRecordedVerdict?: ((binding: string) => Promise<AppRecordedVerdict>) | undefined
  /**
   * The BASE checkout's `knope.toml` text — what `releasePrShape` reads the
   * list of knope-versioned files from. Absent or failing means no release
   * path: the PR gets the ordinary gate, never a guessed list.
   */
  knopeConfig?: (() => Promise<string>) | undefined
  /** The PR's author login — `FLEET_REVIEW_PR_AUTHOR`, the same field
   *  `reviewRequestFor` already consumes. Present so the gate can recognise
   *  an automated dependency PR by IDENTITY rather than by branch name. */
  prAuthor?: string | undefined
  /**
   * Every commit on the PR, by identity — asked ONLY when the PR author alone
   * would earn the `bot-authored` skip. Absent or throwing means the skip
   * does not apply (`commitsAllBotAuthored` fails closed): an unwired lookup
   * must never read as "all bot".
   */
  prCommits?: (() => Promise<readonly PrCommitIdentity[] | undefined>) | undefined
  /** `decideReviewSet` with its live PR read already wired — injected so
   *  this function needs no `gh` and no filesystem of its own. */
  reviewSet(changedFiles: readonly string[]): Promise<ReviewSetDecision>
  log(msg: string): void
}

/**
 * What each gate outcome means about whether ANYTHING judged the diff —
 * and, through `reviewGateFailsClosed`, what the gate's exit code must be.
 *
 *  - `judged` — a verdict about a diff exists. `cache-hit` is a verdict for
 *    THIS exact tree; `carried` is a FAIL this PR earned for an earlier head
 *    (#1394's deliberate republish, so a rebase never leaves the head with
 *    no `fleet/review` at all — always red, since only a FAIL is carried);
 *    `run-engine` is a verdict being formed right now, by the later steps,
 *    whose own exit code decides the job.
 *  - `no-review-needed` — a deliberate, stated decision that this diff needs
 *    no model review: no reviewable content (`low-tier`), or an automated
 *    dependency bump (`bot-authored`), or knope's own version-bump PR
 *    (`release-pr`, release-shape.ts). Green, with its reason printed into
 *    the check's own output.
 *  - `no-verdict` — NOTHING judged this diff, and nothing decided it did not
 *    need judging. These MUST be red. `tree-changed` is here, not under
 *    `judged`: a PASS for another tree is no verdict about this one (#2014).
 *
 * #1564 is why this table exists and why the exit code is derived from it
 * rather than written out branch by branch. `unreviewed` — a push to a PR no
 * review has ever been earned on — used to exit 0 and be named
 * `PASS:unreviewed`: a required context satisfied by a run that made no
 * model call and formed no verdict. On #1549 that SUCCESS is what the PR's
 * `statusCheckRollup` resolved `fleet/review` to (the dispatched run that
 * really reviewed the diff, and REJECTED it, is not PR-associated and so
 * never enters the rollup), and `mergeStateStatus` read CLEAN on a PR
 * carrying two HIGH crypto findings.
 *
 * So the fix is not a branch: a gate outcome under which no reviewer formed
 * a verdict is red BECAUSE of its standing here, whatever its branch prints.
 * A new outcome added to `ReviewGateOutcome` does not compile until it is
 * classified, and `tests/orchestrator/review-no-verdict-is-red.test.ts`
 * drives the shipped naming script over every `no-verdict` member to prove
 * none of them can be named with a `PASS:` token.
 *
 * This is #1495's invariant applied to the gate itself: a success signal
 * must be distinguishable from an absent one.
 */
export type ReviewGateStanding = 'judged' | 'no-review-needed' | 'no-verdict'

export const REVIEW_GATE_STANDING: Record<ReviewGateOutcome['kind'], ReviewGateStanding> = {
  'cache-hit': 'judged',
  'app-recorded': 'judged',
  'carried': 'judged',
  'run-engine': 'judged',
  'tree-changed': 'no-verdict',
  'low-tier': 'no-review-needed',
  'bot-authored': 'no-review-needed',
  'release-pr': 'no-review-needed',
  'review-set-unresolved': 'no-verdict',
  'unreviewed': 'no-verdict',
  'carry-unreadable': 'no-verdict',
  'not-requested': 'no-verdict',
}

/**
 * Whether this gate outcome must make the `review-gate` step FAIL — true for
 * every `no-verdict` outcome, and the single place that question is answered.
 *
 * `judged` is not the same as "green": a carried or cached FAIL is judged and
 * red, and `run-engine` defers to the review steps. Those reds are decided by
 * the verdict; this one is decided by its absence.
 */
export function reviewGateFailsClosed(kind: ReviewGateOutcome['kind']): boolean {
  return REVIEW_GATE_STANDING[kind] === 'no-verdict'
}

export async function decideReviewGate(deps: ReviewGateDeps): Promise<ReviewGateOutcome> {
  const diff = await deps.prDiff()
  const claim = await deps.prClaim?.().catch((e: unknown) => {
    deps.log(`could not read the PR title/body — the review cache is not consulted (fail safe): ${e instanceof Error ? e.message : String(e)}`)
    return undefined
  })
  const cacheKey: ReviewCacheKey = {
    pr: deps.ctx.pr, diffHash: diffHash(diff), headTree: await readHeadTree(deps),
    claimDigest: claim === undefined ? undefined : claimDigest(claim),
  }
  const changedFiles = await deps.changedFiles()

  // FIRST, ahead of the cache, the tier and the request: work out WHAT this
  // PR is asking to have reviewed. Fail closed — an unanswerable review set
  // is a red check, never an empty one.
  const set = await deps.reviewSet(changedFiles)
  if (!set.ok) {
    deps.log(`review set unresolved for pr=${cacheKey.pr}: ${set.reason}`)
    return { kind: 'review-set-unresolved', cacheKey, reason: set.reason }
  }
  deps.log(set.profiles.length === 0
    ? `review set for pr=${cacheKey.pr}: ${GENERAL_REVIEWER} only`
    : `review set for pr=${cacheKey.pr}: ${GENERAL_REVIEWER}, ${set.reasons.join(', ')}`)

  // The knope release PR: a real check, concluded green, with no model call
  // and no review — the operator's standing ruling (#1944). It is decided
  // BEFORE the cache and the content-derived profiles on purpose:
  //  - knope force-pushes `release` on every merge to main, each time onto a
  //    tree no verdict covers, and a push can never start a review, so
  //    without this the PR is `tree-changed` red forever;
  //  - the PR body is knope's changelog, and its prose is what pulls the
  //    crypto reviewer into the set (#1944 resolved to "general,
  //    crypto-security-reviewer (required by the PR's own content)") — for a
  //    diff proven to be nothing but version strings that is noise.
  // A LABEL is not noise: somebody deliberately asked for a reviewer, so a
  // labelled release PR (`set.fromLabels`) gets the ordinary gate. The match
  // is `releasePrShape` — branch AND a diff that is only a version swap in
  // files knope.toml itself lists — so a non-release PR cannot reach this
  // line's green, and a release PR that stops looking like one goes red
  // again rather than green.
  if (set.fromLabels.length === 0 && deps.knopeConfig !== undefined) {
    try {
      const shape = releasePrShape({
        branch: deps.ctx.branch, diff, changedFiles, knopeToml: await deps.knopeConfig(),
      })
      if (shape.ok) {
        deps.log(`pr=${cacheKey.pr} is knope's release PR (${shape.from} → ${shape.to}, ${shape.files.length} changed files, all knope-versioned or the changelog) — no model review`)
        return { kind: 'release-pr', cacheKey, from: shape.from, to: shape.to, files: shape.files }
      }
      if (deps.ctx.branch === KNOPE_RELEASE_BRANCH) {
        deps.log(`pr=${cacheKey.pr} is on the "${KNOPE_RELEASE_BRANCH}" branch but is NOT a version-only release diff: ${shape.reason}`)
      }
    } catch (e) {
      deps.log(`could not read knope.toml — pr=${cacheKey.pr} gets the ordinary gate: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // Identical fail-safe direction as `runReviewCi`: a lookup failure and a
  // genuine miss are indistinguishable on purpose, because both mean "this
  // is not yet a known-good diff" — see `artifactReviewCache`'s own doc.
  //
  // No tree or no claim, no lookup (#2014, #2336): the key IS the pair, and
  // a lookup without either could only match by accident. Decided as a miss.
  const cache = deps.cacheFor(reviewSetTag(set.profiles))
  let cached: CachedVerdict | undefined
  try {
    cached = hasCacheKey(cacheKey) ? await cache.lookup(cacheKey) : undefined
  } catch (e) {
    deps.log(`review cache lookup threw — treating pr=${cacheKey.pr} as a miss (fail safe): ${e instanceof Error ? e.message : String(e)}`)
    cached = undefined
  }
  if (cached !== undefined) {
    deps.log(`reused ${cached.verdict} verdict for pr=${cacheKey.pr} tree ${cacheKey.headTree} claim ${cacheKey.claimDigest?.slice(0, 12)} — no engine call`)
    return { kind: 'cache-hit', cacheKey, verdict: cached, profiles: set.profiles }
  }

  // Automated dependency PRs: a real check, concluded green, with no model
  // call — placed AFTER the review-set resolution above so that a profile
  // somebody deliberately put on the PR still wins, exactly as it outranks
  // the tier heuristic below. An unlabelled Dependabot bump skips; one a
  // human labelled `review:crypto` does not.
  //
  // This exists because the review was not merely expensive on these PRs, it
  // was unreachable: `fleet-review.yml` fires only on `review_requested`, and
  // Dependabot force-pushes on every rebase. The push orphans the verdict,
  // GitHub emits no new event because the reviewer is ALREADY requested, and
  // the required `fleet/review` context stays absent forever. Six bumps sat
  // unmergeable for a day in exactly that state, each showing an "active"
  // review that could never complete.
  const skipAuthor = loginOf(deps.prAuthor)
  //
  // The PR author is necessary but NOT sufficient: anyone can push onto a
  // bot's branch, and those commits would ride the skip unreviewed. So the
  // skip also requires every commit on the branch to be a bot's
  // (`commitsAllBotAuthored`). The commit list is read only here, after the
  // cheap author test, so no other PR pays for it; any doubt falls through to
  // the ordinary gate below.
  if (skipAuthor !== undefined && set.profiles.length === 0 &&
      REVIEW_SKIP_AUTHORS.some((a) => a.toLowerCase() === skipAuthor)) {
    let commits: readonly PrCommitIdentity[] | undefined
    try {
      commits = deps.prCommits === undefined ? undefined : await deps.prCommits()
    } catch (e) {
      deps.log(`reading the commits of pr=${cacheKey.pr} threw (fail closed): ${e instanceof Error ? e.message : String(e)}`)
      commits = undefined
    }
    const allBot = commitsAllBotAuthored(commits, deps.ctx.headSha)
    if (allBot.ok) {
      const reason = `authored by ${skipAuthor} — automated dependency update, every commit a bot's, no model review`
      deps.log(`pr=${cacheKey.pr} ${reason} (a human still merges it)`)
      return { kind: 'bot-authored', cacheKey, author: skipAuthor, reason }
    }
    deps.log(`pr=${cacheKey.pr} is authored by ${skipAuthor} but gets the ordinary review gate: ${allBot.reason}`)
  }

  // Ordered here — after the cache check, before the request check — per
  // the operator rule this implements: ceremony should scale with impact. A
  // diff with no reviewable content (Tier 0/1) must conclude a real success
  // on its own, never wait on someone to request a model review it will
  // never need.
  //
  // ANY profile in the set overrides that, whichever input put it there. A
  // label is somebody deciding this particular diff needs a particular pair
  // of eyes; a content-derived profile is the PR's own paths or prose
  // saying the same thing. Neither may be dropped by a tier heuristic
  // WITHOUT A WORD, which is what a `low-tier` green would be — and the
  // operator's rule is explicit: a PR that is plainly a crypto change gets
  // the crypto review whether or not anyone remembered the label.
  const { tier, reasons } = tierFor(changedFiles)
  if (tier < 2 && set.profiles.length > 0) {
    deps.log(
      `pr=${cacheKey.pr} is tier ${tier}, but ${set.profiles.join(', ')} is in its review set — ` +
      'a named reviewer outranks the tier',
    )
  }
  if (tier < 2 && set.profiles.length === 0) {
    deps.log(`no reviewable content (tier ${tier}) for pr=${cacheKey.pr} — ${reasons.join('; ') || 'no changed files'}`)
    return { kind: 'low-tier', cacheKey, tier, reasons }
  }

  // A push reaching this line is a head that MOVED onto a tree no verdict
  // covers — or one whose PR description changed since its verdict (#2336),
  // which a push can only report, never re-judge (an unchanged tree and
  // description hit the cache above; a Dependabot bump or a
  // docs-only push concluded green above too). Crucially, `run-engine` is out of reach
  // from here, whatever `requested` says: this is the structural guarantee
  // that adding `synchronize` to `fleet-review.yml` (#1284) can never become
  // the every-push model call that trigger was originally banned for.
  //
  // A push is not a review request, so it starts nothing — and it cannot
  // conclude green either, because nothing judged this tree (#2014). A FAIL
  // this PR last earned is carried forward as the red it was. A PASS is not:
  // it judged other code, and #1975 merged-to-CLEAN on exactly that — a
  // green required context with no verdict for the tree it would land. "No
  // verdict was EVER earned" is red for the same reason (#1564). Each says
  // why and whom to ask; a requested review judges this tree.
  if (deps.republishOnly) {
    // The cache above holds the verdicts an Actions run EARNED. A verdict
    // `review-and-merge` earned lives in a check run the App posted against
    // this exact head (#2884), and the carrier used to be blind to it: it
    // concluded `unreviewed`, and the required context — the worst of its
    // carriers — stayed red under a recorded PASS. Consulted after the
    // cache, so a FAIL cached for this tree and description still wins, and
    // only a PASS changes anything: every other answer falls through.
    if (deps.appRecordedVerdict !== undefined && isClaimDigest(cacheKey.claimDigest)) {
      let recorded: AppRecordedVerdict
      try {
        recorded = await deps.appRecordedVerdict(reviewBinding(reviewSetTag(set.profiles), cacheKey.claimDigest))
      } catch (e) {
        recorded = { kind: 'unreadable', reason: e instanceof Error ? e.message : String(e) }
      }
      if (recorded.kind === 'pass') {
        deps.log(`pr=${cacheKey.pr} head ${deps.ctx.headSha} carries a PASS recorded by the review App (${recorded.url}) — republishing it`)
        return { kind: 'app-recorded', cacheKey, checkRunId: recorded.checkRunId, url: recorded.url }
      }
      deps.log(`no App-recorded PASS for pr=${cacheKey.pr}: ${recorded.reason}`)
    }
    const last: LastVerdictLookup = deps.lastVerdict === undefined
      ? { kind: 'unreadable', reason: 'no lookup for the last earned verdict was wired into this gate' }
      : await deps.lastVerdict()
    const moved = `the head of pr=${cacheKey.pr} is tree ${cacheKey.headTree ?? '(unreadable)'} with description ` +
      `${cacheKey.claimDigest?.slice(0, 12) ?? '(unreadable)'}, a pair no cached verdict covers`
    if (last.kind === 'found') {
      const { earned } = last
      if (earned.verdict === 'PASS') {
        deps.log(`${moved} — the PASS earned on ${earned.headSha} judged another tree, so it does not cover this ` +
          'head; a push never starts a review, so failing closed until one is requested')
        return { kind: 'tree-changed', cacheKey, earned: { ...earned, verdict: 'PASS' } }
      }
      deps.log(`${moved} — carrying forward the FAIL earned on ${earned.headSha}; a push never starts a review`)
      return { kind: 'carried', cacheKey, earned: { ...earned, verdict: 'FAIL' } }
    }
    if (last.kind === 'none') {
      deps.log(`${moved} — no review has ever been earned on this PR, and a push never starts one; ` +
        'failing closed rather than concluding a green nothing judged')
      return { kind: 'unreviewed', cacheKey }
    }
    deps.log(`${moved} — could not read the verdict this PR last earned: ${last.reason}`)
    return { kind: 'carry-unreadable', cacheKey, reason: last.reason }
  }

  if (!deps.requested) {
    // Whom to ask instead depends on who wrote the PR (`reviewTriggerLogins`)
    // — the caller has the event and says so; naming one fixed login here
    // told #1183's author to request itself (#1232).
    deps.log(`review not requested for pr=${cacheKey.pr} sha256:${cacheKey.diffHash.slice(0, 12)}… — no engine call`)
    return { kind: 'not-requested', cacheKey }
  }

  return { kind: 'run-engine', cacheKey, profiles: set.profiles, clearLabels: set.fromLabels }
}

/**
 * The head's tree from `deps.headTree`, or `undefined` — never a guess.
 * `undefined` for an unwired dep, a throw, or anything that is not a tree
 * id; every caller then treats the cache as absent (#2014).
 */
async function readHeadTree(deps: { headTree?: (() => Promise<string>) | undefined; log(msg: string): void }): Promise<string | undefined> {
  if (deps.headTree === undefined) return undefined
  try {
    const tree = (await deps.headTree()).trim()
    if (isTreeSha(tree)) return tree
    deps.log(`head tree read returned "${tree}", not a tree id — the review cache is not consulted (fail safe)`)
  } catch (e) {
    deps.log(`could not read the head tree — the review cache is not consulted (fail safe): ${e instanceof Error ? e.message : String(e)}`)
  }
  return undefined
}

/** `undefined` when the workflow did not supply a branch — a CI entry point
 *  with no idea what it is judging must refuse, not guess. */
export function ciContextFromEnv(env: NodeJS.ProcessEnv, repoDir: string): CiContext | undefined {
  const branch = env['FLEET_CI_BRANCH'] ?? ''
  const headDir = env['FLEET_CI_HEAD_DIR'] ?? ''
  const headSha = env['FLEET_CI_HEAD_SHA'] ?? ''
  const baseSha = env['FLEET_CI_BASE_SHA'] ?? ''
  if (branch.length === 0 || headDir.length === 0 || headSha.length === 0 || baseSha.length === 0) return undefined
  return { branch, repoDir, headDir, headSha, baseSha, pr: env['FLEET_CI_PR'] ?? '(unknown)' }
}

/**
 * `git diff` flags that make the text a function of the two commits ALONE.
 *
 * This text WAS the review cache's key when these flags were added (#1170).
 * It is not any more: since #2014 and #2336 the lookup key is the head's
 * TREE and the PR's title and description (`ReviewCacheKey.headTree` /
 * `.claimDigest`, review-cache.ts), and `diffHash` of this text is only
 * logged and written into the verdict record for continuity — explicitly NOT
 * part of the lookup. The flags stay because that recorded hash is how a
 * log line or a verdict record names the diff under judgement: a hash that
 * varied with the machine would let two records disagree about whether they
 * judged the same diff, which is the ambiguity #1170 was.
 *
 * `--full-index` is the one that was live. Without it the `index a1b2c3d..`
 * line carries blob ids abbreviated to `core.abbrev=auto`, whose width
 * grows with the clone's OBJECT COUNT: 8 hex digits below 65,536 objects, 9
 * above. The review box's persistent clone held 61,899 objects on
 * 2026-09-30, so every cached verdict was one width change from missing at
 * once — and a hosted runner's fresh clone and the box's grown one could
 * disagree about the same diff. #1170's PASS was recorded under the 8-digit
 * text; the same two commits in a clone with 101k objects hashed to a
 * different key and missed.
 *
 * The rest pin the output against a runner's own git config — prefixes,
 * colour, an external or textconv diff driver — which the operator's `HOME`
 * on the review box may set and a hosted runner never does.
 */
export const CI_DIFF_FLAGS: readonly string[] = [
  '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/',
]

/**
 * The head commit's TREE sha — what `git cat-file -p <head>` names as
 * `tree`, and the GitHub API as `.commit.tree.sha` — read in the trusted
 * base checkout over the fetched head object. The review cache's key
 * (#2014): the code a merge would land, independent of which commit carries
 * it.
 */
export async function ciHeadTree(ctx: CiContext): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', ctx.repoDir, 'rev-parse', '--verify', '--quiet', `${ctx.headSha}^{tree}`])
  return stdout.trim()
}

/** Read inside the trusted base checkout, over the fetched head object.
 *  `...` (merge-base), never `..`: against a moved base the two-dot form
 *  reports files the PR never touched. `review-and-merge` reads its diff
 *  through this too (#3481), so a PR above the GitHub diff API's size
 *  ceiling is reviewed from the same bytes the CI gate would hash. */
export async function ciDiff(ctx: Pick<CiContext, 'repoDir' | 'baseSha' | 'headSha'>): Promise<string> {
  const { stdout } = await execFileAsync(
    'git', ['-C', ctx.repoDir, 'diff', ...CI_DIFF_FLAGS, `${ctx.baseSha}...${ctx.headSha}`],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  return stdout
}

/**
 * The changed-file LIST, not the diff text — `decideReviewGate`'s tier check
 * (`tierFor`, impact.ts) needs every touched path, including a binary file's
 * (no `+++`/`---` header a text-diff scan could find). A separate `git
 * diff --name-only` call, matching `verifyMechanical`'s own (verify.ts), is
 * simpler and more robust than parsing `ciDiff`'s unified-diff text for file
 * headers — this is the same trusted base checkout either call runs in, so
 * the extra `git` invocation costs nothing in trust, only one more process.
 */
export async function ciChangedFiles(ctx: CiContext): Promise<string[]> {
  const { stdout } = await execFileAsync(
    'git', ['-C', ctx.repoDir, 'diff', '--name-only', `${ctx.baseSha}...${ctx.headSha}`],
    { maxBuffer: 32 * 1024 * 1024 },
  )
  return changedFilesFrom(stdout)
}
