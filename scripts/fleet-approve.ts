#!/usr/bin/env bun
/**
 * Approve (or request changes on) a PR AS the code owner, gated by the ONE
 * shared review predicate (#3868).
 *
 *   bun run scripts/fleet-approve.ts <pr>            # approve / request-changes / refuse
 *   bun run scripts/fleet-approve.ts --check <pr>    # evaluate only; exit 0 iff the predicate approves
 *   bun run scripts/fleet-approve.ts --check --head <sha> <pr>   # …and refuse unless <sha> is the live head
 *
 * The gate is the code-owner approval the ruleset requires on the last push
 * (`require_code_owner_review` + `require_last_push_approval`, owner
 * `rhonda-rodododo`), made mechanical: a PASS on this exact head covering the
 * computed review set (incl. supply-chain-reviewer for supply-chain paths),
 * and no outstanding blocking findings. This script refuses to approve
 * without that predicate.
 *
 * When the head's review has blocking findings (the fleet reviewer's
 * REQUEST_CHANGES on this head), it posts REQUEST_CHANGES AS the code owner
 * carrying the findings, so GitHub really blocks. Only that identity's later
 * predicate-gated APPROVE clears it — no stuck state.
 *
 * `--check` evaluates the predicate and writes NOTHING: it is how Dependabot
 * auto-approve keys on the predicate (never on a check name or conclusion).
 * The approval there is posted by the workflow's own token, not this script.
 *
 * The code-owner credential is read from the operator's keyring and
 * identity-checked before any write (review-gate.ts). It is NEVER placed in a
 * GitHub Actions workflow or secret: a same-repo PR head runs the PR's own
 * workflow file, so a code-owner token there would be exposed to the PR.
 */
import { defaultQueueFeedDeps, reviewCoverageFor } from '../orchestrator/src/queue-feed.js'
import {
  decideReviewGateAction, submitGateReviewAs, defaultGateReviewIo,
  gateApproveBody, gateChangesBody, GATE_APPROVER_LOGIN,
} from '../orchestrator/src/review-gate.js'
import { describeGhFailure } from '../orchestrator/src/gh.js'

const args = process.argv.slice(2)
const check = args.includes('--check')
const headIdx = args.indexOf('--head')
const expectedHead = headIdx === -1 ? undefined : args[headIdx + 1]
const prArg = args.find((a, i) => /^\d+$/.test(a) && i !== headIdx + 1)
const prNumber = Number(prArg)
if (prArg === undefined || !Number.isInteger(prNumber) || prNumber < 1) {
  console.error('usage: bun run scripts/fleet-approve.ts [--check [--head <sha>]] <pr>')
  process.exit(2)
}

const log = (msg: string): void => console.error(msg)
// enableAutoMerge is unused here — this script approves, it never arms.
const deps = defaultQueueFeedDeps(process.cwd(), async () => {}, log)

try {
  const pr = await deps.readPr(prNumber)
  if (pr === undefined) {
    console.error(`#${prNumber}: could not read the PR`)
    process.exit(2)
  }
  // The caller is about to act on a specific head (Dependabot auto-approve
  // binds its approval's commit_id to it): evaluating a different one would
  // approve a head nobody checked.
  if (expectedHead !== undefined && pr.headRefOid !== expectedHead) {
    console.error(`#${prNumber}: the live head is ${pr.headRefOid}, not the expected ${expectedHead} — refusing`)
    process.exit(1)
  }
  const files = await deps.readPrFiles(pr.number)
  if (files === undefined) {
    console.error(`#${prNumber}: could not read the PR's files`)
    process.exit(2)
  }
  const headTree = await deps.readHeadTree(pr.headRefOid)
  const coverage = await reviewCoverageFor(pr, files, headTree, deps)
  const reviews = await deps.readPrReviews(pr.number)
  const action = decideReviewGateAction({ coverage, reviews, headSha: pr.headRefOid })

  if (check) {
    // Evaluate only — never write. Exit 0 iff the predicate approves.
    if (action.kind === 'approve') {
      console.log(`#${prNumber}: review gate APPROVES (${action.via})`)
      process.exit(0)
    }
    console.error(`#${prNumber}: review gate does not approve — ${action.reason}`)
    process.exit(1)
  }

  if (action.kind === 'approve') {
    await submitGateReviewAs(defaultGateReviewIo(), pr.number, GATE_APPROVER_LOGIN, pr.headRefOid, 'APPROVE', gateApproveBody(action.via, pr.headRefOid))
    console.log(`#${prNumber}: APPROVED as ${GATE_APPROVER_LOGIN} on ${pr.headRefOid} — ${action.via}`)
    process.exit(0)
  }
  if (action.kind === 'request-changes') {
    await submitGateReviewAs(defaultGateReviewIo(), pr.number, GATE_APPROVER_LOGIN, pr.headRefOid, 'REQUEST_CHANGES', gateChangesBody(action.findings, pr.headRefOid))
    console.log(`#${prNumber}: REQUEST_CHANGES posted as ${GATE_APPROVER_LOGIN} on ${pr.headRefOid} — ${action.reason}`)
    process.exit(0)
  }
  console.error(`#${prNumber}: refused — ${action.reason}`)
  process.exit(1)
} catch (e) {
  console.error(`#${prNumber}: could not complete the gate action — ${describeGhFailure(e)}`)
  process.exit(2)
}
