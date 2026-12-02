import { describe, it, expect } from 'vitest'
import {
  claimsOf, codeBlockLines, issuesToRead, judgeCoverage, platformTreeOf, quotedCloseOnly, requiredTrees, targetCitations, touchedTrees,
  type IssueFacts,
} from '../../orchestrator/src/issue-coverage.js'
import { indexTree } from '../../orchestrator/src/route.js'

// A tree with a file in every platform tree plus the paths the fixtures cite.
const TREE = indexTree([
  'apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt',
  'apps/ios/Sources/App/ClipboardGuard.swift',
  'apps/ios/Sources/Services/Pasteboard.swift',
  'apps/desktop/src/lib.rs',
  'src/client/lib/platform.ts',
  'apps/worker/routes/hubs.ts',
  'packages/crypto/src/sframe.rs',
  'packages/protocol/schemas/hub.ts',
  'orchestrator/src/route.ts',
  'docs/protocol/PROTOCOL.md',
])

const open = (body: string): IssueFacts => ({ body, open: true })
const issues = (m: Record<number, IssueFacts | undefined>) => new Map<number, IssueFacts | undefined>(
  Object.entries(m).map(([k, v]) => [Number(k), v]),
)

describe('platformTreeOf', () => {
  it.each([
    ['apps/android/app/build.gradle.kts', 'android'],
    ['apps/ios/Sources/App/X.swift', 'ios'],
    ['apps/desktop/src/lib.rs', 'desktop'],
    ['src/client/lib/platform.ts', 'desktop'],
    ['apps/worker/routes/hubs.ts', 'worker'],
    ['packages/crypto/src/sframe.rs', 'packages'],
    ['packages/i18n/locales/en.json', 'packages'],
  ])('%s is in %s', (path, tree) => expect(platformTreeOf(path)).toBe(tree))

  it.each(['orchestrator/src/route.ts', 'docs/protocol/PROTOCOL.md', '.github/workflows/ci.yml', 'tests/steps/x.ts', 'apps/androidx/y'])(
    '%s is in no platform tree', (path) => expect(platformTreeOf(path)).toBeUndefined())
})

describe('claimsOf', () => {
  it('reads Closes and Part of, and the remainder only from a Remainder line', () => {
    const c = claimsOf('Part of #10\n\nRemainder: Android and desktop #11\n\nCloses #12')
    expect(c.closes).toEqual([12])
    expect(c.partOf).toEqual([{ issue: 10, remainder: [11] }])
  })

  it('a remainder never names the issue itself', () => {
    expect(claimsOf('Part of #10\nRemainder: the rest of #10').partOf).toEqual([{ issue: 10, remainder: [] }])
  })

  it('an issue both closed and part-of is judged as closed', () => {
    expect(claimsOf('Part of #10\nCloses #10').partOf).toEqual([])
  })

  it('is case-insensitive and word-bounded: Closes #12 is not Closes #123', () => {
    expect(claimsOf('closes #12').closes).toEqual([12])
    expect(claimsOf('Closes #123').closes).toEqual([123])
  })

  it('issuesToRead covers the closed issues and the declared remainders', () => {
    expect(issuesToRead('Closes #1\nPart of #2\nRemainder: x #3').sort()).toEqual([1, 3])
  })
})

describe('targetCitations', () => {
  it('a path under a Must-not heading is not a target', () => {
    const body = '## Fix\nChange `apps/ios/Sources/App/ClipboardGuard.swift`.\n\n## Must not\n- Do not edit `apps/worker/routes/hubs.ts`.\n'
    expect(targetCitations(body, TREE)).toEqual(['apps/ios/Sources/App/ClipboardGuard.swift'])
  })

  it('a heading ends the discounted section', () => {
    const body = '## Context\n`apps/worker/routes/hubs.ts`\n## Done when\n`apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt`\n'
    expect(targetCitations(body, TREE)).toEqual(['apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt'])
  })

  it('a path cited both as context and as a target is a target', () => {
    const body = 'Found at `apps/worker/routes/hubs.ts`.\nFix `apps/worker/routes/hubs.ts` so it validates.'
    expect(targetCitations(body, TREE)).toEqual(['apps/worker/routes/hubs.ts'])
  })

  it('citations that are not on the tree are not citations', () => {
    expect(targetCitations('see `apps/ios/Sources/Nope.swift`', TREE)).toEqual([])
  })
})

// Security-supervisor's objection to #3219, demonstrated live on #3224: a
// rule that counts path-shaped tokens must discount a path named as a
// must-not or as context, or "do not touch the iOS tree" becomes "this PR
// must touch the iOS tree". Every must-not phrasing below is one an issue in
// this repo has used or would plausibly use; every one must yield NO target.
describe('targetCitations — a must-not or context citation is never a target', () => {
  const IOS = 'apps/ios/Sources/App/ClipboardGuard.swift'
  const AND = 'apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt'
  const WKR = 'apps/worker/routes/hubs.ts'
  const NOT_TARGETS: [string, string][] = [
    ['inline bold must-not label', `**Must not:** touch \`${IOS}\``],
    ['inline plain must-not label', `Must not: \`${IOS}\``],
    ['inline do-not-touch label', `**Do not touch:** \`${IOS}\``],
    ['list item out-of-scope label', `- Out of scope: \`${IOS}\``],
    ['inline context label', `Context: the bug was first seen in \`${IOS}\``],
    ['bold context label', `**Context:** seen in \`${IOS}\``],
    ['bold lead-in sentence (the #3224 shape)', `**One file is off-limits to this lane.** The runner \`${IOS}\` may only be written by its owning lane.`],
    ['second path of a comma must-not list', `Do not touch \`${IOS}\`, \`${AND}\``],
    ['second path of an and/or must-not list', `Must not change \`${IOS}\` or \`${AND}\`.`],
    ['must-not reaching past prose to a later path', `Do not touch the runner in \`${IOS}\` or the spec in \`${AND}\`.`],
    ['curly apostrophe', `Don’t touch \`${IOS}\``],
    ['uppercase never', `NEVER edit \`${IOS}\``],
    ['without touching', `Without touching \`${IOS}\``],
    ['trailing must-not', `\`${IOS}\` must not change`],
    ['trailing must-not over a list', `\`${IOS}\` and \`${AND}\` must not be touched`],
    ['trailing not-to-be', `\`${IOS}\` is not to be touched`],
    ['trailing off-limits', `- \`${IOS}\` is off-limits to this lane`],
    ['leave ... alone', `Leave \`${IOS}\` alone.`],
    ['e.g. list', `e.g. \`${IOS}\`, \`${AND}\``],
  ]
  for (const [name, line] of NOT_TARGETS) {
    it(`${name}: ${line}`, () => {
      expect(targetCitations(line, TREE)).toEqual([])
    })
  }

  // The discount must not over-reach: a cue never crosses a sentence end, a
  // semicolon or a contrast word, and a trailing cue needs nothing but list
  // joins between it and the path. Each of these names a real target.
  const TARGETS: [string, string, string[]][] = [
    ['target, then a must-not sentence', `Fix \`${WKR}\`. Do not touch \`${IOS}\`.`, [WKR]],
    ['target; must-not clause', `Fix \`${WKR}\`; do not touch \`${IOS}\``, [WKR]],
    ['must-not, but a target', `Do not touch \`${IOS}\` but fix \`${AND}\``, [AND]],
    ['target so that another must not change', `Fix \`${WKR}\` so that \`${IOS}\` must not change`, [WKR]],
    ['reference cue reaches only its own citation', `Mirror the pattern in \`${IOS}\` when fixing \`${AND}\``, [AND]],
    ['a plain target list', `Change \`${IOS}\`, \`${AND}\` and \`${WKR}\`.`, [IOS, AND, WKR]],
    ['leave without alone is not a cue', `Leave the fallback but fix \`${IOS}\``, [IOS]],
  ]
  for (const [name, line, want] of TARGETS) {
    it(`still a target — ${name}: ${line}`, () => {
      expect(targetCitations(line, TREE).sort()).toEqual([...want].sort())
    })
  }

  it('judgeCoverage: a one-line must-not list naming two other trees does not refuse a single-tree Closes', () => {
    const issue = [
      '## Paths a fix would write',
      `- \`${WKR}\``,
      '',
      `**Two files are off-limits to this lane.** Do not touch \`${IOS}\` or \`${AND}\`; they belong to the client lanes.`,
      `Do not touch \`${IOS}\`, \`${AND}\` either.`,
    ].join('\n')
    expect(requiredTrees(issue, TREE)).toEqual(['worker'])
    const v = judgeCoverage({ prBody: 'Closes #3224', changedFiles: [WKR], tree: TREE, issues: issues({ 3224: open(issue) }) })
    expect(v).toMatchObject({ ok: true, reasons: [] })
  })
})

describe('judgeCoverage — the three mutation cases (#3219)', () => {
  // The #3168 shape: an issue citing Android and desktop as targets, a PR that
  // is the iOS half.
  const CROSS_CLIENT = [
    '## Defect',
    'The clipboard keeps secrets after the app backgrounds.',
    '',
    '## Fix',
    '- iOS: `apps/ios/Sources/App/ClipboardGuard.swift`',
    '- Android: `apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt`',
    '- Desktop: `src/client/lib/platform.ts`',
  ].join('\n')
  const IOS_ONLY = ['apps/ios/Sources/App/ClipboardGuard.swift', 'apps/ios/Tests/Unit/ClipboardTests.swift']

  it('case 2a: Android + desktop targets, a PR touching only iOS, FAILS with Closes', () => {
    const v = judgeCoverage({ prBody: '## Summary\niOS half\n\nCloses #3168', changedFiles: IOS_ONLY, tree: TREE, issues: issues({ 3168: open(CROSS_CLIENT) }) })
    expect(v.ok).toBe(false)
    expect(v.reasons).toHaveLength(1)
    expect(v.reasons[0]).toContain('Closes #3168')
    expect(v.reasons[0]).toContain('android, desktop')
    expect(v.reasons[0]).toContain('Part of #3168')
  })

  it('case 2b: the same PR PASSES with Part of plus a declared remainder carried by an open issue', () => {
    const v = judgeCoverage({
      prBody: '## Summary\niOS half\n\nPart of #3168\nRemainder: Android and desktop #3217',
      changedFiles: IOS_ONLY, tree: TREE,
      issues: issues({ 3217: open('Android + desktop clipboard guard') }),
    })
    expect(v).toMatchObject({ ok: true, reasons: [] })
    expect(v.notes.join('\n')).toContain('remainder carried by #3217')
  })

  it('case 2c: Part of with no remainder is refused', () => {
    const v = judgeCoverage({ prBody: 'Part of #3168', changedFiles: IOS_ONLY, tree: TREE, issues: issues({}) })
    expect(v.ok).toBe(false)
    expect(v.reasons[0]).toContain('declares no remainder')
  })

  it('case 2d: a remainder issue that is closed, unreadable or absent carries nothing', () => {
    for (const carrier of [{ body: 'x', open: false }, undefined]) {
      const v = judgeCoverage({
        prBody: 'Part of #3168\nRemainder: the rest #3217', changedFiles: IOS_ONLY, tree: TREE,
        issues: issues({ 3217: carrier }),
      })
      expect(v.ok).toBe(false)
      expect(v.reasons[0]).toContain('#3217')
    }
  })

  it('case 2e: widening the PR to cover the trees passes with Closes', () => {
    const v = judgeCoverage({
      prBody: 'Closes #3168',
      changedFiles: [...IOS_ONLY, 'apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt', 'src/client/lib/platform.ts'],
      tree: TREE, issues: issues({ 3168: open(CROSS_CLIENT) }),
    })
    expect(v.ok).toBe(true)
  })

  it('case 1: an extra-tree path cited ONLY under Must-not is not required; Closes passes', () => {
    const issue = [
      '## Fix',
      '`apps/ios/Sources/App/ClipboardGuard.swift` and `apps/ios/Sources/Services/Pasteboard.swift` mishandle the pasteboard.',
      '',
      '## Must not',
      '- Do not touch `apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt`.',
    ].join('\n')
    expect(requiredTrees(issue, TREE)).toEqual(['ios'])
    const v = judgeCoverage({ prBody: 'Closes #1', changedFiles: IOS_ONLY, tree: TREE, issues: issues({ 1: open(issue) }) })
    expect(v.ok).toBe(true)
  })

  it('case 3: a single-tree issue citing other trees purely as context passes with Closes', () => {
    const issue = [
      '## Defect',
      'Hub validation is wrong in `apps/worker/routes/hubs.ts`, found at `apps/worker/routes/hubs.ts:217`.',
      'Mirror the pattern in `src/client/lib/platform.ts`.',
      'For reference, `apps/ios/Sources/Services/Pasteboard.swift` already does this.',
      '',
      '## Context',
      'The crate is `packages/crypto/src/sframe.rs`; leave it alone.',
    ].join('\n')
    expect(requiredTrees(issue, TREE)).toEqual(['worker'])
    const v = judgeCoverage({ prBody: 'Closes #2', changedFiles: ['apps/worker/routes/hubs.ts'], tree: TREE, issues: issues({ 2: open(issue) }) })
    expect(v.ok).toBe(true)
  })

  it('a no-op edit cannot clear a Closes: touching a file in a tree the issue does not require changes nothing', () => {
    const v = judgeCoverage({
      prBody: 'Closes #3168', changedFiles: [...IOS_ONLY, 'docs/protocol/PROTOCOL.md', 'apps/worker/routes/hubs.ts'],
      tree: TREE, issues: issues({ 3168: open(CROSS_CLIENT) }),
    })
    expect(v.ok).toBe(false)
  })

  it('one required tree is never refused, however many files, even if the PR touches nothing platform', () => {
    const issue = 'Fix `apps/ios/Sources/App/ClipboardGuard.swift` and `apps/ios/Sources/Services/Pasteboard.swift`.'
    expect(judgeCoverage({ prBody: 'Closes #5', changedFiles: ['docs/protocol/PROTOCOL.md'], tree: TREE, issues: issues({ 5: open(issue) }) }).ok).toBe(true)
  })

  it('an unreadable issue is noted, never refused', () => {
    const v = judgeCoverage({ prBody: 'Closes #9', changedFiles: IOS_ONLY, tree: TREE, issues: issues({ 9: undefined }) })
    expect(v).toMatchObject({ ok: true })
    expect(v.notes[0]).toContain('could not be read')
  })

  it('a body with neither claim judges nothing', () => {
    expect(judgeCoverage({ prBody: 'just a PR', changedFiles: IOS_ONLY, tree: TREE, issues: issues({}) })).toEqual({ ok: true, reasons: [], notes: [] })
  })

  // The issue that asked for this check cites route.ts, hubs.ts, platform.ts
  // and sframe.rs. Only orchestrator/ is a target; the other three are the
  // issue's own examples of context — and the first thing the check must do is
  // let the PR that implements it close it.
  it('the body of #3219 itself requires no platform tree', () => {
    const body = [
      '`orchestrator/src/route.ts` already extracts an issue\'s cited paths.',
      '## Correction to the check above: cited paths are context as well as targets',
      'Issues cite paths as **context** at least as often as targets: "found at `apps/worker/routes/hubs.ts:217`",',
      '"mirror the pattern in `src/client/lib/platform.ts`", and especially must-nots like "do not touch `packages/crypto/src/sframe.rs`".',
      '- `apps/android`',
      '- `apps/ios`',
    ].join('\n')
    expect(requiredTrees(body, TREE)).toEqual([])
  })
})

// #3295: #3289 (`Closes #3269`, one .gitleaks.toml edit) failed fleet/verify
// with both of these refusals while fleet/review and prearm.sh were green. The
// trace's `review=not-run` is printed on every run (the job has no review
// stage), which sent the investigation to the review lookup instead of the two
// reason lines beneath it. Both inputs below are the real texts.
describe('the #3289 / #3269 false refusals (#3295)', () => {
  const FIXTURES = 'packages/crypto/tests/fixtures/v2/index-key.json'
  const VECTORS = 'apps/worker/__tests__/integration-bun/v2-vectors.test.ts'
  const tree = indexTree([FIXTURES, VECTORS, '.gitleaks.toml'])
  const issue3269 = [
    `- \`${FIXTURES}\` → \`"indexKey"\`. This is the hub's seeded index key.`,
    '',
    '2. **What they protect:** only the fixture hub `HUB`. The generator module is `#[cfg(test)]` in `packages/crypto/src/lib.rs`.',
    `The only consumers outside the fixtures directory are the crate's own replay, \`${VECTORS}\` and the wire spec.`,
  ].join('\n')
  const prBody = [
    'Allowlists the two seeded v2 vectors stage 2 (#3247, part of #2961) adds, so the required `gitleaks` check can pass there.',
    '',
    'Closes #3269',
  ].join('\n')

  it('a consumer the issue merely describes is not a target tree', () => {
    expect(requiredTrees(issue3269, tree)).toEqual(['packages'])
  })

  it('a mid-sentence "part of #N" is a description, not a claim', () => {
    expect(claimsOf(prBody)).toEqual({ closes: [3269], partOf: [] })
  })

  it('the PR is judged clean: no coverage refusal, no remainder demanded', () => {
    const v = judgeCoverage({ prBody, changedFiles: ['.gitleaks.toml'], tree, issues: issues({ 3269: open(issue3269) }) })
    expect(v).toMatchObject({ ok: true, reasons: [] })
  })

  it('a line-leading Part of (bulleted, quoted or bold) is still a claim and still needs its remainder', () => {
    for (const line of ['Part of #7', '- Part of #7', '> Part of #7', '**Part of #7**', '  part of #7']) {
      expect(claimsOf(line).partOf).toEqual([{ issue: 7, remainder: [] }])
    }
    expect(judgeCoverage({ prBody: '- Part of #7', changedFiles: ['apps/ios/Sources/App/ClipboardGuard.swift'], tree: TREE, issues: issues({}) }).ok).toBe(false)
  })

  it('the consumer cue is narrow: an instruction to change consumers still counts them', () => {
    const WKR = 'apps/worker/routes/hubs.ts'
    expect(targetCitations(`Update the consumers: \`${WKR}\``, TREE)).toEqual([WKR])
    expect(targetCitations(`The consumers that must change are \`${WKR}\``, TREE)).toEqual([WKR])
    expect(targetCitations(`The only consumers outside the crate are \`${WKR}\` and the wire spec.`, TREE)).toEqual([])
  })
})

// #3297: the first body of the PR that fixed #3295 quoted the refusal it was
// fixing inside a fenced block, and the gate refused THAT PR for the two
// claims in the quote. GitHub ignores a closing keyword in a code block (that
// PR's closingIssuesReferences listed only its own issue), so the gate must
// too. But GitHub DOES close on an inline code span: #3220's backticked
// example closed #3168. So inline code and quotation marks stay claims.
describe('a claim inside a code block is documentation (#3297)', () => {
  const CROSS_CLIENT = '## Fix\n- `apps/ios/Sources/App/ClipboardGuard.swift`\n- `apps/android/app/src/main/java/org/llamenos/ClipboardGuard.kt`'
  const IOS_ONLY = ['apps/ios/Sources/App/ClipboardGuard.swift']
  const refusedFor = (prBody: string) => judgeCoverage({
    prBody, changedFiles: IOS_ONLY, tree: TREE, issues: issues({ 3168: open(CROSS_CLIENT) }),
  })

  const firstBody = [
    'The real refusals were the two reason lines:',
    '',
    '```',
    'fleet/verify: FAIL — scope=pass impact=low tests=none review=not-run sha=9dc005812ab0',
    '- this PR says "Closes #3168" but the issue\'s target surface spans worker, packages ...',
    '- this PR says "Part of #2961" but declares no remainder. ...',
    '```',
    '',
    'Closes #3295',
  ].join('\n')

  it('a fenced quote of a refusal claims nothing; the bottom line is the only claim', () => {
    expect(claimsOf(firstBody)).toEqual({ closes: [3295], partOf: [] })
    expect(issuesToRead(firstBody)).toEqual([3295])
  })

  it('judgeCoverage: the fenced Closes is not judged, though the issue it names would refuse a real one', () => {
    const v = judgeCoverage({
      prBody: firstBody, changedFiles: ['orchestrator/src/issue-coverage.ts'], tree: TREE,
      issues: issues({ 3168: open(CROSS_CLIENT), 3295: open('fix `orchestrator/src/issue-coverage.ts`') }),
    })
    expect(v).toMatchObject({ ok: true, reasons: [] })
    // The same PR with the quote outside the fence is refused: the issue is real.
    expect(refusedFor(firstBody.replace(/```/g, '')).ok).toBe(false)
  })

  it.each([
    ['tilde fence', '~~~\nCloses #3168\n~~~\nCloses #1'],
    ['backtick fence with an info string', '```text\nCloses #3168\nPart of #2961\n```\nCloses #1'],
    ['a longer fence is not closed by a shorter run', '````md\n```\nCloses #3168\n```\n````\nCloses #1'],
    ['fence indented up to three spaces', '   ```\n   Closes #3168\n   ```\nCloses #1'],
    ['lone-CR line endings', 'Example:\r\r```\rCloses #3168\r```\r\rCloses #1'],
    ['a fence before any tag-like line, with HTML after it', '```\nCloses #3168\n```\n<details>\n\nCloses #1\n\n</details>'],
    ['a CRLF body', 'Example:\r\n\r\n```\r\nCloses #3168\r\n```\r\n\r\nCloses #1'],
    ['indented code after a paragraph and a blank line', 'Example:\n\n    Closes #3168\n    Part of #2961\n\nCloses #1'],
    ['indented code with a blank line inside it', '# Example\n\n    Closes #2\n\n    Closes #3168\n\nCloses #1'],
    ['tab-indented code', 'Example:\n\n\tCloses #3168\n\nCloses #1'],
    ['indented code after a list has ended', '- a\n\nprose\n\n    Closes #3168\n\nCloses #1'],
  ])('%s is not a claim', (_name, body) => {
    expect(claimsOf(body).closes.filter((n) => n !== 2)).toEqual([1])
    expect(claimsOf(body).partOf).toEqual([])
  })

  // Every one of these GitHub would act on, so every one stays a claim and a
  // PR leaving the issue's work undone is still refused.
  it.each([
    ['a bare line', 'Closes #3168'],
    ['a bulleted line', '- Closes #3168'],
    ['a bold line', '**Closes #3168**'],
    ['a line after a closed fence', '```\nexample\n```\nCloses #3168'],
    ['an indented line continuing a paragraph (no blank line)', 'This PR\n    Closes #3168'],
    ['an indented line inside a list item', '- Summary\n\n    Closes #3168'],
    ['an indented lazy line after list content', '- Summary\nmore\n\n    Closes #3168'],
    ['a backtick run with a backtick in its info string is not a fence', '```a`b\nCloses #3168'],
    // Fail closed where a parser differential could hide a claim.
    ['an unclosed fence (GitHub renders it as code; read anyway)', 'Summary\n```\nCloses #3168\n'],
    ['a fence opened inside a list item', '- Summary\n  ```\n  Closes #3168\n  ```'],
    ['indented code after a line of non-breaking spaces, which is not blank', 'Example:\n\u00a0\n    Closes #3168'],
    ['a fence inside a blockquote', '> ```\n> Closes #3168\n> ```'],
    ['a fence inside an HTML block (raw HTML text to GitHub)', '<details>\n```\nCloses #3168\n```\n</details>'],
    ['a fence inside an HTML comment', '<!--\n```\n-->\nCloses #3168\n```'],
    // A tag-like line that is NOT an HTML block (inline HTML in a paragraph) must not
    // shift fence pairing so that the prose between two fences is discounted.
    ['prose between fences when a tag-like line skews pairing', 'Text\n<br>\n```\nx\n\n```\nCloses #3168\n```\n'],
    // From the first tag-like line on, the HTML reading is not modelled, so nothing is discounted.
    ['a fence after an HTML block has ended at a blank line', '<details>\n<summary>x</summary>\n\n```\nCloses #3168\n```\n\n</details>'],
    ['a real HTML block mixed with inline HTML', '<details>\n```\nx\n\nText\n<br>\n```\nCloses #3168\n```\n</details>'],
    ['a body opening with a BOM before a tag-like line', '\ufeff<details>\n```\nCloses #3168\n```'],
    ['a body containing NUL', 'a\u0000\n\n```\nCloses #3168\n```'],
    ['indented text inside an HTML block', '<div>\n\n    Closes #3168'.replace('\n\n', '\n')],
    ['an inline code span (GitHub closes on it: #3220 closed #3168)', 'The example `Closes #3168` is here.'],
    ['quotation marks', 'This PR says "Closes #3168" now.'],
    ['a blockquote', '> Closes #3168'],
  ])('still a claim and still refused — %s', (_name, body) => {
    expect(claimsOf(body).closes).toEqual([3168])
    expect(refusedFor(body).ok).toBe(false)
  })

  it('a quoted-only Closes is refused with directions to fence it or use a placeholder; a bare one is not told that', () => {
    for (const body of ['The example `Closes #3168` is here.', 'It says "Closes #3168".', 'It says “Closes #3168”.']) {
      expect(quotedCloseOnly(body, 3168)).toBe(true)
      expect(refusedFor(body).reasons[0]).toContain('move it into a fenced code block')
    }
    for (const body of ['Closes #3168', '`x` Closes #3168', 'The example `Closes #3168`.\n\nCloses #3168']) {
      expect(quotedCloseOnly(body, 3168)).toBe(false)
      expect(refusedFor(body).reasons[0]).not.toContain('fenced code block')
    }
  })

  it('a fence inside a list still pairs, so its closing run cannot open a fence that swallows later prose', () => {
    const body = '- item\n  ```\n  x\n  ```\n\nCloses #3168\n\n```\ny\n```'
    expect(claimsOf(body).closes).toEqual([3168])
    expect([...codeBlockLines(body)]).toEqual([7, 8, 9])
  })

  it('codeBlockLines marks exactly the fence and its contents', () => {
    expect([...codeBlockLines('a\n```\nb\n```\nc')]).toEqual([1, 2, 3])
    expect([...codeBlockLines('a\n\n    b\n\n    c\nd')]).toEqual([2, 4])
  })
})

describe('touchedTrees', () => {
  it('ignores files in no platform tree', () => {
    expect(touchedTrees(['orchestrator/src/x.ts', 'apps/ios/a.swift', 'src/client/b.ts'])).toEqual(['ios', 'desktop'])
  })
})
