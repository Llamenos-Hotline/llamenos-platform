import { isBlocking } from '../protocol.js'
import { fpComments, threadHistory, toThreadState, type Identities, type Snapshot, type ThreadEvent } from '../poller.js'
import { blocksMerge, type ThreadState } from '../router.js'
import type { Store, ThreadOutcome } from '../store.js'

/**
 * Where an expert comment ended up (the scorecard's precision input). The
 * operator's 👎 on any of the expert's comments in the thread is the
 * false-positive flag, and it outranks every other end state: a "fixed" false
 * positive still counts against precision.
 */
export type Outcome = ThreadOutcome

/**
 * Classify one thread. `threadMap` is the daemon's thread -> fix-commit map
 * (`rv apply-fixes`), `fpReactions` the 👎-flagged comment ids (`fpComments`).
 *
 *  - `operator-fp`: the operator flagged an expert comment of the thread.
 *  - `downgraded`: a thread that blocked when posted and no longer does, by the expert's own later word.
 *  - `open`: a blocker nobody with authority (its expert, the operator) cleared.
 *  - Otherwise the thread is cleared, and the evidence says how: a daemon fix
 *    commit or the author's `resolved:` reply is `fixed`; `deferred:` is
 *    `deferred`; `disagree:` or a bare clearing by the expert or the operator
 *    is `accepted-dispute` (the comment was withdrawn without a change).
 *
 * `escalated` (the expert gave up on the PR with the thread open) is not a
 * thing a thread's history shows; `recordSnapshotOutcomes` assigns it.
 */
export function classifyThread(
  t: ThreadState, history: ThreadEvent[], threadMap: Record<string, string>, fpReactions: ReadonlySet<string>,
): Outcome {
  const expertComments = history.filter((e) => e.by === 'expert')
  if (expertComments.some((e) => fpReactions.has(e.commentId))) return 'operator-fp'

  // `t.blocking` already follows the expert's later words (`toThreadState`): a root that
  // blocked (an unparseable one blocks too) on a thread that no longer does was downgraded.
  const root = expertComments[0]
  if (root !== undefined && (root.comment === null || isBlocking(root.comment)) && !t.blocking) return 'downgraded'

  if (blocksMerge(t)) return 'open'

  if (threadMap[t.id] !== undefined) return 'fixed'
  const authorLabel = history.filter((e) => e.by === 'author').map((e) => e.comment?.label)
    .filter((l) => l === 'resolved' || l === 'deferred' || l === 'disagree').at(-1)
  switch (authorLabel) {
    case 'resolved': return 'fixed'
    case 'deferred': return 'deferred'
    case 'disagree': return 'accepted-dispute'
    default:
      // Cleared with no word from the author: its expert or the operator withdrew it.
      return t.resolved ? 'accepted-dispute' : 'open'
  }
}

/**
 * Record the end state of every volley thread of `snap`. Called on each event
 * the daemon runs and just before a closed PR is dropped, so the last write
 * is the thread's final outcome. A blocker left open while its expert is
 * escalated is `escalated`.
 */
export function recordSnapshotOutcomes(store: Store, snap: Snapshot, ids: Identities, now: number): void {
  const threadMap: Record<string, string> = {}
  for (const map of store.ownPushes(snap.pr).values()) Object.assign(threadMap, map)
  const fp = fpComments(snap, ids)
  const experts = store.prState(snap.pr, ids)?.experts ?? {}
  for (const t of snap.threads) {
    const state = toThreadState(t, ids)
    if (state === undefined) continue
    const history = threadHistory(t, ids)
    let outcome = classifyThread(state, history, threadMap, fp)
    if (outcome === 'open' && state.blocking && experts[state.expert]?.escalated === true) outcome = 'escalated'
    // A comment that blocked when posted counts as blocking even after a downgrade.
    const root = history.find((e) => e.by === 'expert')?.comment
    const blocking = state.blocking || root === null || (root !== undefined && isBlocking(root))
    store.recordThreadOutcome(snap.pr, t.id, outcome, { expert: state.expert, blocking }, now)
  }
}
