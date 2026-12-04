/**
 * The single required `fleet/review` verdict (spec §8, amendments A2, A3).
 *
 * It passes iff, on the PR's current head, every required expert's latest
 * opinionated review is APPROVED (its own, or carried forward to this head)
 * and no blocking thread is open, nor any PR-level block (`PrBlock`: a blocking
 * finding with no diff line, held until its expert or the operator clears
 * it). A blocking thread is cleared only when its
 * own expert or the operator resolved it, or it was downgraded: one the author
 * resolved still blocks (`blocksMerge`). COMMENTED reviews never become an
 * opinion (`ExpertState.lastOpinion` cannot hold one). An escalated expert
 * fails the gate until the operator resets it.
 *
 * Exemptions come from the caller's `Selection` as-is (`selectExperts`; the
 * release-PR shape is decided upstream). `release-pr` and `bot-authored` pass
 * with no experts; `review-and-merge` is the operator's escape hatch and passes
 * outright. `low-tier`'s lite `engineering` is ADVISORY, matching today's lite
 * rule: its silence passes, but its CHANGES_REQUESTED, an open blocking
 * thread, or its escalation fails the gate.
 * A review queued for the current head (`reviewPending`) fails the gate until
 * it posts, so an approval carried to a head is never green while that
 * head's own review is still owed.
 * An expert summoned by `/review x` (in the state, not the selection) is
 * required on top of any selection, exempt or not.
 *
 * For a merge-group sha the caller passes the entry's OWN PR state (§8): the
 * verdict is that PR's gate, judged on that PR's head.
 *
 * A passing verdict means "reviewed", never "may enter the queue" (A2):
 * nothing here arms, enables auto-merge or enqueues.
 */
import { approvedOn, blocksMerge, type ExpertState, type PrState } from './router.js'
import type { Exemption, Selection } from './roster.js'

export interface GateVerdict {
  pass: boolean
  title: string
  summary: string
  exemption?: Exemption
}

const short = (sha: string): string => sha.slice(0, 7)

function describeExpert(name: string, es: ExpertState | undefined): string {
  if (es === undefined) return `${name}: no state`
  if (es.escalated) return `${name}: escalated`
  const op = es.lastOpinion
  if (op === undefined) return `${name}: no opinion yet`
  const carried = es.carriedTo !== undefined && es.carriedTo !== op.sha ? `, carried to ${short(es.carriedTo)}` : ''
  const state = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', DISMISSED: 'dismissed' }[op.state]
  return `${name}: ${state} ${short(op.sha)}${carried}`
}

/** Compute the `fleet/review` verdict for this PR state and selection. */
export function computeGate(st: PrState, selection: Selection): GateVerdict {
  const { exemption } = selection
  const selectedInState = Object.keys(st.experts).filter((n) => st.experts[n]?.selected === true)
  // Exempt: the selection's experts (low-tier's lite expert) are advisory, and
  // only experts summoned beyond it are required. Otherwise all are required.
  const advisory = exemption === undefined ? [] : selection.experts
  const required = [...new Set(exemption === undefined ? [...selection.experts, ...selectedInState] : selectedInState)]
    .filter((n) => !advisory.includes(n))
  const everyone = [...advisory, ...required]
  const blockingOpen = st.threads.filter(blocksMerge)
  const prBlocks = st.prBlocks ?? []

  const summary = [
    `head ${short(st.head)}`,
    ...everyone.map((n) => `- ${describeExpert(n, st.experts[n])}`),
    `blocking threads open: ${blockingOpen.length}`,
    ...(prBlocks.length === 0 ? [] : [`PR-level blocks open: ${prBlocks.length}`, ...prBlocks.map((b) => `- ${b.expert}: ${b.finding}`)]),
    ...Object.entries(selection.reasons).map(([k, why]) => `- ${k}: ${why}`),
  ].join('\n')
  const fail = (title: string): GateVerdict => ({ pass: false, title, summary })

  if (exemption === 'review-and-merge') {
    return { pass: true, title: `${exemption}: ${selection.reasons[exemption] ?? 'operator escape hatch'}`, summary, exemption }
  }

  const escalated = everyone.filter((n) => st.experts[n]?.escalated === true)
  if (escalated.length > 0) return fail(`escalated: ${escalated.join(', ')}`)
  if (blockingOpen.length > 0) return fail(`blocking threads open: ${blockingOpen.length}`)
  if (prBlocks.length > 0) return fail(`PR-level blocks open: ${prBlocks.length}`)
  const objecting = advisory.filter((n) => st.experts[n]?.lastOpinion?.state === 'CHANGES_REQUESTED')
  if (objecting.length > 0) return fail(`changes requested: ${objecting.join(', ')}`)
  // A review queued for this head may still find something: nothing passes until it posts.
  const pending = everyone.filter((n) => st.experts[n]?.reviewPending === st.head)
  if (pending.length > 0) return fail(`review pending: ${pending.join(', ')}`)
  const awaiting = required.filter((n) => !approvedOn(st.experts[n], st.head))
  if (awaiting.length > 0) return fail(`awaiting approval: ${awaiting.join(', ')}`)

  if (required.length === 0) {
    // Fail closed: a reviewed PR with nobody to review it is a selection bug.
    if (exemption === undefined) return fail('no experts selected')
    return { pass: true, title: `${exemption}: ${selection.reasons[exemption] ?? exemption}`, summary, exemption }
  }
  return { pass: true, title: `reviewed: ${required.join(', ')}`, summary }
}
