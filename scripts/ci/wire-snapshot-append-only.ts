#!/usr/bin/env bun
/**
 * wire-snapshot-append-only.ts — pinned-index snapshots may only grow at the end,
 * judged against the MERGE BASE, never against the author's own copy (#3641).
 *
 * `label_registry_indices_are_append_only` (packages/crypto/src/labels.rs)
 * compares the live LABEL_REGISTRY with the IN-TREE snapshot. That catches a
 * registry change whose author forgot to regenerate the snapshot, and it keeps
 * doing so. What it cannot catch is a change that renumbers an index AND
 * regenerates the snapshot in the same commit: its baseline is a file the
 * author controls. #3443 did exactly that (126–130 became 117–121). It was
 * legitimate only because those indices had never been on main; the test
 * would have passed identically for an index main already carried.
 *
 * This is the second, independent instrument. For every file in
 * {@link WIRE_SNAPSHOTS} it reads the snapshot at the merge base and at the
 * head, and requires:
 *
 *   - every index present at the base is byte-identical at the head (no
 *     renumber, no changed string, no removal). The one permitted change is
 *     retiring an entry in place to the file's tombstone marker — that is the
 *     remedy the snapshot itself prescribes for a removal;
 *   - a tombstoned index is never reused;
 *   - the head adds only contiguous indices after the base's final one (no
 *     gap, no insertion), in ascending order, and never re-pins a value the
 *     base already carries (a tombstone-then-append is a renumber too).
 *
 * A file absent at the base and present at the head is new: every line is an
 * addition. It must still start at index 0 and have no gaps.
 *
 * Snapshot format (every listed file): `#` comment lines and blank lines are
 * ignored; every other line is `<index>\t<value>`, the index a decimal with no
 * leading zeros.
 *
 *   bun scripts/ci/wire-snapshot-append-only.ts [--base <rev>] [--head <rev>]
 *
 * Without --base, the base is resolved from the CI event exactly as the
 * migration gates resolve theirs (scripts/ci/migration-base.ts: pull_request
 * base.sha, merge_group base_sha, push `before`, else the merge-base with the
 * default branch). --head defaults to HEAD, which on pull_request is the PR's
 * merge ref and in a merge group is the group's head — so two PRs that are each
 * fine alone are judged together there.
 *
 * Exit 0: clean. Exit 1: a violation (each one names its index). Exit 2: the
 * check could not run (no base, an unreadable revision, a malformed BASE
 * snapshot, a listed file that exists nowhere) — never a pass.
 */
import { appendFileSync } from 'node:fs'
import { decideBase, resolveBase } from './migration-base'
import { type GitRunner, spawnGit } from '../lib/git-ancestry'

export interface WireSnapshot {
  /** Repo-relative path of the snapshot file. */
  path: string
  /** What the indices are positions in, for messages. */
  source: string
  /** The value a retired index renders as. Retiring an entry to this is the one permitted change. */
  tombstone: string
  /** How to retire an entry in `source`, for messages. */
  retireHow: string
}

/**
 * Every pinned-index snapshot this check guards. To guard another, append one
 * entry here — the logic below does not change.
 */
export const WIRE_SNAPSHOTS: readonly WireSnapshot[] = [
  {
    path: 'packages/crypto/label-registry.wire.snapshot',
    source: 'LABEL_REGISTRY (packages/crypto/src/labels.rs)',
    tombstone: '<TOMBSTONE>',
    retireHow: 'replace its LABEL_REGISTRY entry with "" in place (a tombstone, rendered <TOMBSTONE>, as index 53 already is)',
  },
]

export interface Entry {
  index: number
  value: string
  /** 1-based line number in the file. */
  line: number
}

export interface Parsed {
  entries: Entry[]
  errors: string[]
}

const ENTRY_LINE = /^(0|[1-9][0-9]*)\t(.+)$/

export function parseSnapshot(text: string): Parsed {
  const entries: Entry[] = []
  const errors: string[] = []
  const seen = new Map<number, number>()
  text.split('\n').forEach((raw, i) => {
    const line = i + 1
    if (raw.startsWith('#') || raw.trim() === '') return
    const m = ENTRY_LINE.exec(raw)
    if (!m) {
      errors.push(`line ${line} is not "<index>\\t<value>": ${JSON.stringify(raw)}`)
      return
    }
    const index = Number(m[1])
    const prior = seen.get(index)
    if (prior !== undefined) {
      errors.push(`index ${index} appears twice (lines ${prior} and ${line})`)
      return
    }
    seen.set(index, line)
    entries.push({ index, value: m[2], line })
  })
  return { entries, errors }
}

export type ViolationKind =
  | 'malformed'
  | 'changed'
  | 'tombstone-reused'
  | 'removed'
  | 'file-removed'
  | 'inserted'
  | 'gap'
  | 'out-of-order'
  | 'repinned'

export interface Violation {
  kind: ViolationKind
  /** The offending index, when there is one. */
  index: number | null
  message: string
}

export interface Comparison {
  violations: Violation[]
  /** Indices added after the base's final one (legitimate). */
  appended: Entry[]
  /** Indices retired in place to the tombstone (legitimate, but reviewers should see it). */
  retired: Array<{ index: number; was: string }>
}

/** The base snapshot itself is unreadable: the check cannot judge, which is exit 2, not a verdict. */
export class CannotJudge extends Error {}

const q = (s: string): string => JSON.stringify(s)

/**
 * Compare one snapshot at the base (null = absent) with the same file at the
 * head (null = absent). Pure.
 */
export function compareSnapshot(spec: WireSnapshot, baseText: string | null, headText: string | null): Comparison {
  const violations: Violation[] = []
  const appended: Entry[] = []
  const retired: Array<{ index: number; was: string }> = []

  if (baseText === null && headText === null) {
    throw new CannotJudge(`${spec.path} is listed in WIRE_SNAPSHOTS but exists at neither the base nor the head`)
  }

  const base = baseText === null ? { entries: [], errors: [] } : parseSnapshot(baseText)
  if (base.errors.length > 0) {
    throw new CannotJudge(`${spec.path} is malformed at the BASE, so there is nothing sound to judge against: ${base.errors.join('; ')}`)
  }

  if (headText === null) {
    const last = base.entries.at(-1)?.index ?? -1
    violations.push({
      kind: 'file-removed',
      index: null,
      message:
        `${spec.path} was DELETED. The base pins ${base.entries.length} index(es) (0..${last}); deleting the file ` +
        `abandons every one of them. Retiring an entry does not free its index — ${spec.retireHow} instead, and keep the file.`,
    })
    return { violations, appended, retired }
  }

  const head = parseSnapshot(headText)
  for (const e of head.errors) violations.push({ kind: 'malformed', index: null, message: `${spec.path} at the head: ${e}` })

  const baseAt = new Map(base.entries.map((e) => [e.index, e.value]))
  const headAt = new Map(head.entries.map((e) => [e.index, e.value]))
  const baseIndexOf = new Map<string, number>()
  for (const e of base.entries) if (e.value !== spec.tombstone) baseIndexOf.set(e.value, e.index)
  const headIndexOf = new Map<string, number>()
  for (const e of head.entries) if (e.value !== spec.tombstone && !headIndexOf.has(e.value)) headIndexOf.set(e.value, e.index)

  // 1. Every index the base pins must be unchanged at the head.
  for (const { index, value: was } of base.entries) {
    const now = headAt.get(index)
    if (now === was) continue

    if (now === undefined) {
      const movedTo = headIndexOf.get(was)
      violations.push({
        kind: 'removed',
        index,
        message:
          `index ${index} REMOVED: it was ${q(was)} and is gone at the head` +
          (movedTo !== undefined ? ` (${q(was)} now sits at index ${movedTo} — a RENUMBER)` : '') +
          `. Removing a label does not free its index: the index stays spent forever. ` +
          `Use a TOMBSTONE instead — ${spec.retireHow} — and never delete the line.`,
      })
      continue
    }

    if (was === spec.tombstone) {
      violations.push({
        kind: 'tombstone-reused',
        index,
        message:
          `index ${index} is a TOMBSTONE at the base and is now ${q(now)}: a retired index was REUSED. ` +
          `A tombstoned index is spent forever — anything that still names index ${index} means the label that was retired there. ` +
          `Append the new value at the END instead.`,
      })
      continue
    }

    if (now === spec.tombstone) {
      retired.push({ index, was })
      continue
    }

    const movedTo = headIndexOf.get(was)
    const cameFrom = baseIndexOf.get(now)
    const notes: string[] = []
    if (movedTo !== undefined) notes.push(`${q(was)} now sits at index ${movedTo} — a RENUMBER`)
    else notes.push(`${q(was)} is no longer in the snapshot at all — that is a REMOVAL; use a TOMBSTONE instead (${spec.retireHow})`)
    if (cameFrom !== undefined) notes.push(`${q(now)} was index ${cameFrom} at the base`)
    violations.push({
      kind: 'changed',
      index,
      message: `index ${index} CHANGED: it was ${q(was)} and is now ${q(now)} (${notes.join('; ')}).`,
    })
  }

  // 2. What the head adds: only after the base's final index, contiguous, in order, never a value the base pins.
  const baseLast = base.entries.reduce((m, e) => Math.max(m, e.index), -1)
  const added = head.entries.filter((e) => !baseAt.has(e.index))
  for (const e of added) {
    if (e.index <= baseLast) {
      violations.push({
        kind: 'inserted',
        index: e.index,
        message:
          `index ${e.index} INSERTED as ${q(e.value)} inside the base's range (0..${baseLast}). ` +
          `New entries go after the final index only — the next free index is ${baseLast + 1}.`,
      })
    }
  }
  const tail = added.filter((e) => e.index > baseLast).sort((a, b) => a.index - b.index)
  let expected = baseLast + 1
  for (const e of tail) {
    if (e.index !== expected) {
      violations.push({
        kind: 'gap',
        index: expected,
        message:
          `GAP after the final index: the base ends at index ${baseLast}, so the next entry must be index ${expected}, ` +
          `but the head jumps to index ${e.index} (${q(e.value)}). Indices ${expected}..${e.index - 1} would be pinned to nothing. ` +
          `Append contiguously, starting at ${baseLast + 1}.`,
      })
      break
    }
    expected++
    const pinnedAt = baseIndexOf.get(e.value)
    if (pinnedAt !== undefined) {
      violations.push({
        kind: 'repinned',
        index: e.index,
        message:
          `index ${e.index} appends ${q(e.value)}, which the base already pins at index ${pinnedAt}: that moves an identity ` +
          `to a new index — a RENUMBER, even with index ${pinnedAt} tombstoned. A value keeps the index it was first given.`,
      })
    } else {
      appended.push(e)
    }
  }

  // 3. File order follows index order, so the file reads as the append-only log it is.
  for (let i = 1; i < head.entries.length; i++) {
    const prev = head.entries[i - 1]
    const cur = head.entries[i]
    if (cur.index < prev.index) {
      violations.push({
        kind: 'out-of-order',
        index: cur.index,
        message: `index ${cur.index} (line ${cur.line}) comes after index ${prev.index} (line ${prev.line}): entries must be listed in ascending index order.`,
      })
    }
  }

  return { violations, appended, retired }
}

/** The explanation every failing report ends with: why, and what to do instead. */
export function remedy(spec: WireSnapshot, baseRev: string, baseLast: number): string {
  return [
    `Why: an index in ${spec.path} is a pinned identity in ${spec.source}, not a wire field. It is not carried on the wire, ` +
      `but specs, docs and every platform cite it, so it must keep meaning what it meant at the merge base.`,
    `What to do instead: APPEND new entries at the END (the next free index is ${baseLast + 1}). To retire one, ` +
      `${spec.retireHow}. Never reuse a tombstoned index.`,
    `Regenerating ${spec.path} will NOT silence this check: it compares the head against the snapshot at the merge ` +
      `base (${baseRev}), which this change cannot edit. If another PR claimed the same indices first, rebase and ` +
      `re-append after the base's final index.`,
  ].join('\n')
}

export function lastIndex(text: string | null): number {
  if (text === null) return -1
  return parseSnapshot(text).entries.reduce((m, e) => Math.max(m, e.index), -1)
}

/** Format a comparison as the report for one snapshot. Empty string when there is nothing to say. */
export function report(spec: WireSnapshot, cmp: Comparison, baseRev: string, baseText: string | null): string {
  const out: string[] = []
  if (cmp.violations.length > 0) {
    out.push(`✗ ${spec.path}: ${cmp.violations.length} violation(s) against the merge base ${baseRev}`)
    for (const v of cmp.violations) out.push(`  - ${v.message}`)
    out.push('')
    out.push(remedy(spec, baseRev, lastIndex(baseText)))
  } else {
    out.push(`✓ ${spec.path}: append-only against the merge base ${baseRev}`)
  }
  for (const a of cmp.appended) out.push(`  + appended index ${a.index}: ${q(a.value)}`)
  for (const r of cmp.retired) out.push(`  † retired index ${r.index} in place (was ${q(r.was)}); the index stays spent`)
  return out.join('\n')
}

/** `<rev>:<path>` contents, or null when the path does not exist at that revision. Throws if the revision itself is unknown. */
export function readAt(git: GitRunner, rev: string, path: string): string | null {
  const exists = git(['cat-file', '-e', `${rev}:${path}`])
  if (exists.exitCode !== 0) return null
  const r = git(['show', `${rev}:${path}`])
  if (r.exitCode !== 0) throw new CannotJudge(`git show ${rev}:${path} failed: ${r.stderr.trim()}`)
  return r.stdout
}

/** Make sure `rev` names a commit here, fetching it (shallow) if the checkout lacks it. */
export function ensureCommit(git: GitRunner, rev: string): string {
  const verify = (): string | null => {
    const r = git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
    return r.exitCode === 0 ? r.stdout.trim() : null
  }
  const have = verify()
  if (have) return have
  const f = git(['fetch', '--no-tags', '--depth=1', 'origin', rev])
  const after = verify()
  if (after) return after
  throw new CannotJudge(`revision ${rev} is not in this checkout and could not be fetched: ${f.stderr.trim()}`)
}

function annotate(spec: WireSnapshot, v: Violation): string {
  const title = v.index === null ? `${spec.path}: ${v.kind}` : `${spec.path}: index ${v.index} ${v.kind}`
  return `::error file=${spec.path},title=${title}::${v.message.replace(/%/g, '%25').replace(/\n/g, '%0A')}`
}

export interface RunResult {
  exitCode: 0 | 1 | 2
  output: string
}

/** Judge every listed snapshot between two revisions. */
export function run(git: GitRunner, baseRev: string, headRev: string, snapshots: readonly WireSnapshot[] = WIRE_SNAPSHOTS, ci = false): RunResult {
  const out: string[] = []
  let failed = false
  try {
    const base = ensureCommit(git, baseRev)
    const head = ensureCommit(git, headRev)
    out.push(`wire-snapshot-append-only: base ${base} -> head ${head}`)
    for (const spec of snapshots) {
      const baseText = readAt(git, base, spec.path)
      const headText = readAt(git, head, spec.path)
      const cmp = compareSnapshot(spec, baseText, headText)
      if (baseText === null) out.push(`  (${spec.path} is new at the head: every line is an addition)`)
      out.push(report(spec, cmp, base.slice(0, 12), baseText))
      if (cmp.violations.length > 0) {
        failed = true
        if (ci) for (const v of cmp.violations) out.push(annotate(spec, v))
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    out.push(`wire-snapshot-append-only DID NOT RUN — this is NOT a finding, and NOT a pass: ${msg}`)
    if (ci) out.push(`::error title=wire-snapshot-append-only DID NOT RUN::${msg}`)
    return { exitCode: 2, output: out.join('\n') }
  }
  return { exitCode: failed ? 1 : 0, output: out.join('\n') }
}

function argValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const env = process.env
  const git = spawnGit(process.cwd())
  let baseRev = argValue(argv, '--base')
  const headRev = argValue(argv, '--head') ?? 'HEAD'
  const ci = env.GITHUB_ACTIONS === 'true'
  if (!baseRev) {
    try {
      const decision = decideBase({
        event: env.EVENT_NAME ?? '',
        prBase: env.PR_BASE_SHA,
        groupBase: env.MERGE_GROUP_BASE_SHA,
        pushBefore: env.PUSH_BEFORE,
        defaultBranch: env.DEFAULT_BRANCH,
      })
      const { base, log } = resolveBase(git, decision)
      console.error(`[wire-snapshot-append-only] base ${base} — ${log}`)
      baseRev = base
    } catch (e) {
      const msg = `could not resolve a merge base: ${e instanceof Error ? e.message : String(e)}`
      console.log(`wire-snapshot-append-only DID NOT RUN — this is NOT a finding, and NOT a pass: ${msg}`)
      if (ci) console.log(`::error title=wire-snapshot-append-only DID NOT RUN::${msg}`)
      process.exit(2)
    }
  }
  const result = run(git, baseRev, headRev, WIRE_SNAPSHOTS, ci)
  console.log(result.output)
  if (env.GITHUB_STEP_SUMMARY && result.exitCode !== 0) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### wire-snapshot-append-only\n\n\`\`\`\n${result.output.split('\n').filter((l) => !l.startsWith('::')).join('\n')}\n\`\`\`\n`)
  }
  process.exit(result.exitCode)
}
