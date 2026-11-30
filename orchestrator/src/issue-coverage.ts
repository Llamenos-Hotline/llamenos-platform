import { extractPaths, onTree, type TreeIndex } from './route.js'

/**
 * Does a PR that says `Closes #N` actually cover what issue #N asks for? (#3219)
 *
 * The dispatch contract requires `Closes #N`, because issues used to stay open
 * after their fix shipped. The same line made a PARTIAL close the default
 * outcome: a PR doing one platform's share of a cross-platform issue carried
 * `Closes #N`, merged, and closed the issue with the rest never done (#3174
 * closed #3168 with Android and desktop untouched).
 *
 * The resolution this module implements is a REFUSAL, not a rewrite: a PR
 * claiming `Closes #N` while the issue's target surface spans deliverable
 * trees the PR does not touch fails `fleet/verify`, and the way through is one
 * of exactly two honest things —
 *
 *   1. widen the PR so it covers the trees (the default under the full-stack
 *      model, #2979), or
 *   2. say `Part of #N` and declare the remainder: a line
 *      `Remainder: <what is left> #M` naming a DIFFERENT, open issue that
 *      carries it.
 *
 * Refuse rather than "silently downgrade to Part of" because a downgrade
 * would let a worker's shortfall merge unannounced; a refusal makes the
 * worker choose, in the PR, in words a reviewer reads.
 *
 * ## Why trees, and why this cannot demand a file be touched
 *
 * Issues cite paths as CONTEXT at least as often as targets ("found at
 * `apps/worker/routes/hubs.ts:217`", "mirror the pattern in
 * `src/client/lib/platform.ts`", "do not touch `packages/crypto/src/sframe.rs`").
 * A per-file "every citation must be touched" rule would refuse legitimate
 * closes and be cleared by a gratuitous edit. So:
 *
 * - The unit is a PLATFORM TREE (`platformTreeOf`), the deliverable boundary,
 *   never a file. Naming five files in one tree is one tree.
 * - It needs two or more required trees to say anything at all. One tree is
 *   one deliverable however many files are cited.
 * - Citations that are plainly not targets are discounted (`targetCitations`):
 *   anything under a must-not / context heading, and any line that cites a
 *   path in passing ("found at", "mirror", "do not touch", …). A path counts
 *   if ANY citation of it is in target position.
 * - The discount is deliberately lenient. Prose parsing is fragile, so a miss
 *   lands on the side of letting the PR through, never on refusing a
 *   legitimate close. Tree granularity is the primary signal; the prose
 *   discount only removes false positives from it.
 *
 * Honest limit: this is a gate on the DECLARATION, not proof of coverage. A PR
 * can still clear it by touching one file in each required tree. That is the
 * price of not parsing intent from prose; the reviewer lanes, who are shown
 * this verdict, are the check on whether the touch is real.
 */

/** The deliverable boundaries. A tree is a thing one platform lane ships. */
export const PLATFORM_TREES = ['android', 'ios', 'desktop', 'worker', 'packages'] as const
export type PlatformTree = (typeof PLATFORM_TREES)[number]

/** The tree a path belongs to, or `undefined` for paths that are not a
 *  platform deliverable (docs, orchestrator, CI, tests at the root, …). */
export function platformTreeOf(path: string): PlatformTree | undefined {
  const p = path.replace(/^\.?\//, '')
  if (p === 'apps/android' || p.startsWith('apps/android/')) return 'android'
  if (p === 'apps/ios' || p.startsWith('apps/ios/')) return 'ios'
  if (p === 'apps/desktop' || p.startsWith('apps/desktop/') || p === 'src/client' || p.startsWith('src/client/')) return 'desktop'
  if (p === 'apps/worker' || p.startsWith('apps/worker/')) return 'worker'
  if (p === 'packages' || p.startsWith('packages/')) return 'packages'
  return undefined
}

// ---------------------------------------------------------------------------
// What the PR body claims
// ---------------------------------------------------------------------------

export interface IssueClaims {
  /** Issues the body closes (`Closes|Fixes|Resolves #N`). */
  closes: number[]
  /** Issues the body says it is only part of, each with the remainder issues
   *  declared on a `Remainder:` line. */
  partOf: { issue: number; remainder: number[] }[]
}

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi
const PART_OF = /\bpart\s+of\s+#(\d+)\b/gi
const REMAINDER_LINE = /^[\s>*_-]*(?:remainder|remaining|what\s+remains)\b[^\n]*$/gim

export function claimsOf(prBody: string): IssueClaims {
  const closes = [...new Set([...prBody.matchAll(CLOSING)].map((m) => Number(m[1])))]
  const partOfIssues = [...new Set([...prBody.matchAll(PART_OF)].map((m) => Number(m[1])))]
    // `Closes #N` wins over a stray `Part of #N` for the same issue: it is the
    // stronger claim and is the one that must be checked.
    .filter((n) => !closes.includes(n))
  const remainderRefs = [...prBody.matchAll(REMAINDER_LINE)]
    .flatMap((m) => [...m[0].matchAll(/#(\d+)\b/g)].map((r) => Number(r[1])))
  return {
    closes,
    partOf: partOfIssues.map((issue) => ({ issue, remainder: [...new Set(remainderRefs.filter((r) => r !== issue))] })),
  }
}

// ---------------------------------------------------------------------------
// What the issue asks for
// ---------------------------------------------------------------------------

/** A heading whose section lists things that are NOT targets. */
const NON_TARGET_HEADING =
  /\b(must\s+not|do\s+not|don'?t|never|out\s+of\s+scope|not\s+in\s+scope|non-?goals?|context|background|prior\s+art|references?|related|ruled\s+out|leave\s+alone)\b/i

/** Wording BEFORE a citation that marks it as passing, not a target. Narrow on
 *  purpose: every cue added here is a way for a real target to be discounted. */
const CUE_BEFORE =
  /(?:found\s+(?:at|in)|mirror(?:s|ed|ing)?|pattern\s+in|(?:do\s+not|don'?t|never|must\s+not)\s+(?:touch|edit|change|modify|rewrite)|for\s+reference|reference\s+implementation|e\.g\.|for\s+example)[^.;]*$/i

/** Wording AFTER a citation, before the next one, that does the same. */
const CUE_AFTER = /^[^.;]*?(?:leave\s+(?:\w+\s+)?(?:alone|untouched)|must\s+not\s+be\s+touched|out\s+of\s+scope)/i

/** A line that is a heading: a markdown heading, or a whole-line bold label,
 *  or a short line ending in a colon. */
function headingText(line: string): string | undefined {
  const md = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line)
  if (md !== null) return md[1]
  const bold = /^\s*\*\*([^*]+)\*\*:?\s*$/.exec(line)
  if (bold !== null) return bold[1]
  const colon = /^\s*([A-Za-z][^:]{0,60}):\s*$/.exec(line)
  if (colon !== null) return colon[1]
  return undefined
}

/** Every citation on a line with its position, in reading order. */
function citationsIn(line: string): { path: string; start: number; end: number }[] {
  const out: { path: string; start: number; end: number }[] = []
  for (const path of extractPaths(line)) {
    for (let i = line.indexOf(path); i !== -1; i = line.indexOf(path, i + path.length)) {
      out.push({ path, start: i, end: i + path.length })
    }
  }
  return out.sort((x, y) => x.start - y.start)
}

/**
 * The paths the issue cites as TARGETS (not context), resolved against the
 * tracked tree. A path is a target if at least one of its citations is in
 * target position: outside a non-target section, and not introduced by a
 * passing-citation cue ("found at", "mirror the pattern in", "do not touch")
 * or followed by one ("leave it alone") before the next citation. The cue is
 * judged per citation, so a line that names the defect's file and then where
 * it was found still counts the first.
 */
export function targetCitations(issueBody: string, tree: TreeIndex | undefined): string[] {
  const targets = new Set<string>()
  let nonTargetSection = false
  for (const line of issueBody.split('\n')) {
    const heading = headingText(line)
    if (heading !== undefined) {
      nonTargetSection = NON_TARGET_HEADING.test(heading)
      continue
    }
    if (nonTargetSection) continue
    const cites = citationsIn(line)
    cites.forEach((c, i) => {
      const before = line.slice(cites[i - 1]?.end ?? 0, c.start)
      const after = line.slice(c.end, cites[i + 1]?.start ?? line.length)
      if (CUE_BEFORE.test(before) || CUE_AFTER.test(after)) return
      // A slashless citation is the root anchor (`/deny.toml`) and names a root FILE.
      if (tree === undefined || (c.path.includes('/') ? onTree(c.path, tree) : tree.files.has(c.path))) targets.add(c.path)
    })
  }
  return [...targets]
}

/** The platform trees the issue's target citations span. */
export function requiredTrees(issueBody: string, tree: TreeIndex | undefined): PlatformTree[] {
  const trees = new Set<PlatformTree>()
  for (const p of targetCitations(issueBody, tree)) {
    const t = platformTreeOf(p)
    if (t !== undefined) trees.add(t)
  }
  return PLATFORM_TREES.filter((t) => trees.has(t))
}

/** The platform trees a diff touches. */
export function touchedTrees(changedFiles: readonly string[]): PlatformTree[] {
  const trees = new Set<PlatformTree>()
  for (const f of changedFiles) {
    const t = platformTreeOf(f)
    if (t !== undefined) trees.add(t)
  }
  return PLATFORM_TREES.filter((t) => trees.has(t))
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

/** What the gate can read about an issue. `undefined` is "could not read". */
export interface IssueFacts {
  body: string
  open: boolean
}

export interface CoverageInput {
  prBody: string
  changedFiles: readonly string[]
  tree: TreeIndex | undefined
  /** Facts for every issue number the check may need to look at. */
  issues: ReadonlyMap<number, IssueFacts | undefined>
}

export interface CoverageVerdict {
  ok: boolean
  /** Why it refused; empty when `ok`. */
  reasons: string[]
  /** One line per issue judged, for the gate trace — a defence must be visible. */
  notes: string[]
}

/** Every issue number whose facts `judgeCoverage` will want: the ones the body
 *  closes, plus the remainder issues it declares under `Part of`. */
export function issuesToRead(prBody: string): number[] {
  const { closes, partOf } = claimsOf(prBody)
  return [...new Set([...closes, ...partOf.flatMap((p) => p.remainder)])]
}

export function judgeCoverage(input: CoverageInput): CoverageVerdict {
  const { closes, partOf } = claimsOf(input.prBody)
  const touched = touchedTrees(input.changedFiles)
  const reasons: string[] = []
  const notes: string[] = []

  for (const n of closes) {
    const issue = input.issues.get(n)
    if (issue === undefined) {
      notes.push(`#${n}: issue could not be read — coverage not judged`)
      continue
    }
    const required = requiredTrees(issue.body, input.tree)
    const missing = required.filter((t) => !touched.includes(t))
    if (required.length < 2 || missing.length === 0) {
      notes.push(`#${n}: closes covers its target trees (${required.join(', ') || 'none'})`)
      continue
    }
    reasons.push(
      `this PR says "Closes #${n}" but the issue's target surface spans ${required.join(', ')} and the PR does not touch ` +
      `${missing.join(', ')} (it touches ${touched.join(', ') || 'no platform tree'}). Merging would close #${n} with that work ` +
      `undone. Either widen the PR to cover ${missing.join(', ')}, or replace "Closes #${n}" with "Part of #${n}" and add a ` +
      `line "Remainder: <what is left> #<M>" naming the open issue that carries it.`,
    )
  }

  for (const { issue: n, remainder } of partOf) {
    const carriers = remainder.filter((m) => input.issues.get(m)?.open === true)
    if (carriers.length === 0) {
      reasons.push(
        remainder.length === 0
          ? `this PR says "Part of #${n}" but declares no remainder. Add a line "Remainder: <what is left> #<M>" naming the open issue ` +
            `that carries the rest, or take the rest and use "Closes #${n}".`
          : `this PR says "Part of #${n}" and names ${remainder.map((m) => `#${m}`).join(', ')} as the remainder, but ` +
            `${remainder.length === 1 ? 'that issue is' : 'none of those issues is'} an open issue the gate could read. A remainder that cannot ` +
            `be found is work nobody carries.`,
      )
      continue
    }
    notes.push(`#${n}: part-of, remainder carried by ${carriers.map((m) => `#${m}`).join(', ')}`)
  }

  return { ok: reasons.length === 0, reasons, notes }
}
