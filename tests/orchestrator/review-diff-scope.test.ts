/**
 * #1664 — `fleet/review` must distinguish "introduced by this diff" from
 * "visible in this diff".
 *
 * The live failure: PR #1653 was a pure type-rename and `fleet/review`
 * returned `REJECTED:reviewed` for two findings on lines byte-identical at
 * base `68b6b69d` and head `82f6060d` (`CaseManagementViewModel.swift:406`,
 * outside every hunk; `EventsViewModel.swift:271`, a CONTEXT line inside
 * one). The findings were right. The verdict was not actionable: the author's
 * only ways to green were to widen a rename into an E2EE fix or to argue with
 * a required check.
 *
 * What is pinned here, and what is NOT. The verdict is formed by a model
 * reading `DIFF_SCOPE_CONTRACT`, so these tests pin the two things that are
 * code: (1) the reviewer prompt carries the scope contract — a reviewer that
 * never reads the rule cannot follow it; (2) a reported out-of-scope finding
 * is read back out of the reviewer's text. There is deliberately NO code path
 * that turns a FAIL into a PASS — see `DIFF_SCOPE_CONTRACT`'s doc comment.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  DIFF_SCOPE_CONTRACT, OUT_OF_SCOPE_HEADING, VERIFIER_BRIEF, outOfScopeFindings,
  READ_ONLY_CONTRACT, VERDICT_CONTRACT, GENERAL_REVIEWER_AGENT_FILE,
} from '../../orchestrator/src/review.js'

/** The shape #1653's reviewer should have produced: the diff is sound, and
 *  the pre-existing E2EE gap it noticed is reported instead of rejected. */
const PASS_WITH_FINDING = [
  'The rename is mechanical and consistent across every call site.',
  '',
  OUT_OF_SCOPE_HEADING,
  '',
  '- `apps/ios/Sources/ViewModels/EventsViewModel.swift:271` — `readerPubkeys: []` leaves the',
  '  server to add admin pubkeys; identical at the base commit, so this diff did not introduce it.',
  '- `apps/ios/Sources/ViewModels/CaseManagementViewModel.swift:406` — same pattern, also unchanged.',
  '',
  'VERDICT: PASS',
].join('\n')

describe('the diff-scope contract reaches the reviewer', () => {
  it('is in the general reviewer brief', () => {
    expect(VERIFIER_BRIEF).toContain(DIFF_SCOPE_CONTRACT)
  })

  // #3866 gate F4 — the general reviewer's role text and checklist live in
  // general-reviewer.md and are LOADED into VERIFIER_BRIEF (one source). Before
  // this, the file was a second, unread copy that nothing loaded and would
  // drift. This pins that the brief's body IS the file's body, and that the
  // shared contracts are appended in code, so the checks the file names are
  // exactly the ones the model is asked to run.
  it('loads the general reviewer brief from general-reviewer.md — one source, contracts appended', () => {
    const text = readFileSync(GENERAL_REVIEWER_AGENT_FILE, 'utf8').replace(/\r\n/g, '\n')
    const body = (/^---\n[\s\S]*?\n---\n([\s\S]*)$/.exec(text)?.[1] ?? '').trim()
    expect(body.length, 'general-reviewer.md has no body to load').toBeGreaterThan(0)
    expect(VERIFIER_BRIEF).toContain(body)
    expect(VERIFIER_BRIEF).toContain(READ_ONLY_CONTRACT)
    expect(VERIFIER_BRIEF).toContain(DIFF_SCOPE_CONTRACT)
    expect(VERIFIER_BRIEF).toContain(VERDICT_CONTRACT)
    // The file's own checklist reaches the model — not a stale literal here.
    expect(VERIFIER_BRIEF).toContain('Does the diff do what the PR claims, and nothing else?')
    expect(VERIFIER_BRIEF).toContain('Tests assert behavior, not existence')
  })

  // The two halves of the rule, stated as the test of whether the contract
  // still says what the fix depends on: a defect the diff CAUSES is in scope
  // even on an unchanged line, and a defect the diff merely REVEALS is not.
  it('names the attribution rule in both directions', () => {
    expect(DIFF_SCOPE_CONTRACT).toContain('Report a `(blocking)` finding for a defect this diff is responsible for')
    expect(DIFF_SCOPE_CONTRACT).toContain('rename that leaves a call site stale')
    expect(DIFF_SCOPE_CONTRACT).toContain('Do NOT report a blocking finding for a defect that is equally present without this diff')
    expect(DIFF_SCOPE_CONTRACT).toContain(OUT_OF_SCOPE_HEADING)
  })
})

describe('outOfScopeFindings', () => {
  it('is empty when the reviewer reported no section', () => {
    expect(outOfScopeFindings('all good\nVERDICT: PASS')).toEqual([])
  })

  it('reads one entry per bullet, continuations included', () => {
    expect(outOfScopeFindings(PASS_WITH_FINDING)).toEqual([
      '`apps/ios/Sources/ViewModels/EventsViewModel.swift:271` — `readerPubkeys: []` leaves the ' +
      'server to add admin pubkeys; identical at the base commit, so this diff did not introduce it.',
      '`apps/ios/Sources/ViewModels/CaseManagementViewModel.swift:406` — same pattern, also unchanged.',
    ])
  })

  // Tolerant on READING what the brief asks for exactly. A finding dropped
  // because the reviewer wrote `###` or added a colon is the same defect as
  // never asking for the section.
  it.each([
    '### Out-of-scope findings',
    '## Out of scope findings:',
    '## OUT-OF-SCOPE FINDINGS (1)',
  ])('accepts the near-miss heading %s', (heading) => {
    expect(outOfScopeFindings(`x\n\n${heading}\n\n- a.ts:1 — pre-existing\n\nVERDICT: PASS`))
      .toEqual(['a.ts:1 — pre-existing'])
  })

  // Never `[]` for a section that has text in it: ci.ts decides from this
  // list whether a GREEN check must carry findings, so a parse failure here
  // would silently drop the one signal the section exists to carry.
  it('returns an unbulleted section whole rather than losing it', () => {
    expect(outOfScopeFindings(`${OUT_OF_SCOPE_HEADING}\n\nEventsViewModel.swift:271 ships no reader pubkeys.\n`))
      .toEqual(['EventsViewModel.swift:271 ships no reader pubkeys.'])
  })

  it.each([
    ['the next heading', '## Notes\n\n- not a finding\n'],
    ['a horizontal rule', '---\n\n- another reviewer\'s text\n'],
    // The brief puts the verdict line LAST, so an un-terminated section runs
    // to end-of-text and would swallow it into the final finding.
    ['the verdict line', 'VERDICT: PASS\n'],
  ])('stops at %s', (_what, tail) => {
    expect(outOfScopeFindings(`${OUT_OF_SCOPE_HEADING}\n\n- a.ts:1 — pre-existing\n\n${tail}`))
      .toEqual(['a.ts:1 — pre-existing'])
  })

  it('reads every out-of-scope section, and never joins text across two of them (#3896)', () => {
    expect(outOfScopeFindings([
      OUT_OF_SCOPE_HEADING, '', '- a.ts:1 — pre-existing', '', '## Notes', '', '- not a finding', '',
      '### Out-of-scope findings:', '', 'b.ts:2 is unguarded', 'at the base commit too', '',
      OUT_OF_SCOPE_HEADING, '- c.ts:3 — pre-existing', '', '## Findings', '', 'None.', '', 'VERDICT: PASS',
    ].join('\n'))).toEqual(['a.ts:1 — pre-existing', 'b.ts:2 is unguarded at the base commit too', 'c.ts:3 — pre-existing'])
  })
})
