---
name: docs-sweep
description: Use when running the weekly documentation sweep (the llamenos-docs-sweep timer, or by hand), or when asked to find user-facing docs that fell behind the code across the whole repo — stale paths, scripts, env vars, routes, broken links or anchors, outdated translations, undocumented changes — or to propose improvements to user, operator, deployment, protocol or security documentation.
---

# Docs sweep

A weekly pass over every user-facing doc in the repo. A script does the
repeatable checks; researcher subagents judge the candidates and the code;
the lead triages, fixes what is mechanical, and writes a report. **Nothing
leaves this machine**: the operator reviews the branch and the report.
Publishing (push, PR, filing drafted issues) is a separate, operator-approved
step outside the sweep session; the session never does it.

## Boundaries (every run, scheduled or by hand)

| Never | Instead |
|---|---|
| `git push`, open a PR, run `gh`, file or edit an issue, add any label (`lane:*`, `agent-dispatchable`, anything) | Commit on the local branch; draft issue texts in the report |
| Edit a translation (`site/src/content/*/<locale>/` for any locale but `en`, `packages/i18n/locales/*.json` but `en.json`) | Fix the English source; list the locales to resync under **Translation sync** in the report |
| Edit anything loaded as agent instructions or policy: `CLAUDE.md` and `AGENTS.md` at any depth, `.claude/**` (agents, fragments, skills, this skill), `*.agent.md`, `.github/**` | Read it, check it against the code, and put the exact `old => new` text under **Agent instructions** in the report; an operator makes the edit (the launcher denies the write, mounts the files read-only, and `commit` refuses them) |
| Edit a historical record: `docs/epics/**`, `docs/superpowers/specs|plans/**`, `docs/plans/**`, `docs/audits/**`, dated audits (`*AUDIT*`), `CHANGELOG.md`, backlogs | Cite it as evidence; if a live doc depends on it, fix the live doc |
| Delete a documented name because the tree no longer has it, without finding where it went | See **An absent reference is a question** |
| Put internal or operator detail in text that could become public | See **Public text** |

**Every shell action goes through one command**,
`bash scripts/docs-sweep/sweep-tool.sh <subcommand>`; the headless run grants
no other shell, and lets the session write documentation Markdown only
(`scripts/docs-sweep/write-bound.ts`: `docs/`, `site/src/content/`, `deploy/`,
the root README/DEVELOPMENT/CONTRIBUTING/SECURITY and component READMEs; an
allowlist, so a path outside it is refused rather than guessed at):

| Need | Subcommand |
|---|---|
| Inventory + per-area slices into `OUT` | `inventory` |
| Re-run after the fixes (`OUT/inventory-after.json`) | `inventory-after` |
| Site build check | `site-build` |
| Working tree | `status`, `diff [--stat] [PATH]` |
| History | `log [N] [PATH]`, `log-s TEXT [PATH]` (git log -S), `show SHA [PATH]` |
| Commit every changed documentation file | `commit OUT/commit-<area>.md` (message file in `OUT`; refuses any change outside the write bound) |

Read, Grep and Glob are for reading. Anything a subcommand refuses is out of
the sweep's reach on purpose: note it in the report, do not route around it.

The report is the place for everything that is not a verified mechanical fix.
An item that does not fit a commit goes to a later sweep or an issue draft: it
is never dropped.

## Inputs

- **Output directory** `OUT`: the `DOCS_SWEEP_OUT` environment variable,
  set by the caller (the launcher, or the operator by hand). When it lies
  inside the worktree it must be listed in `$(git rev-parse --git-path
  info/exclude)`; never commit it.
- **State file**: `DOCS_SWEEP_STATE` (default
  `~/.llamenos-fleet/docs-sweep/state.json`). A trial or ad-hoc run points it
  inside `OUT` so it does not move the weekly rotation.
- **Scope cap** (trial runs): the caller may name one deep-dive area and
  the since-last-sweep slice only. Respect it.

## Procedure

### 1. Inventory

```bash
bash scripts/docs-sweep/sweep-tool.sh inventory
```

Note the start time and the one-line summary. It writes
`OUT/inventory.json` and one `OUT/slice-<area>.json` per area. The JSON has, per area
(`areas.<id>`): `docs`, `changedDocs`, `staleRefs`, `brokenLinks`, `drift`;
plus top-level `drift` (code changed since `base` with no mapped doc change),
`locales` (missing/stale translations), `unmapped` (tracked Markdown no area
claims) and `deepDive` (this week's rotation area). Areas and the code→docs
map live in `scripts/docs-sweep/config.ts`. Every inventory item is a
*candidate*: the env, config and route checks are name lookups.

If `unmapped` is non-empty, each file needs a line in `config.ts` (an area's
`include`, or `exclude` for a historical record). The session cannot edit
scripts: put the exact line under **Inventory tuning** in the report.

### 2. Slices

Each area gets one researcher if it has work:

- **Since-last-sweep slice** (every area): its `staleRefs`, `brokenLinks`,
  and the `drift` entries it is mapped to (code changed, docs did not).
  `changedDocs` rides along as context: their authors just edited them, so a
  researcher opens one when a candidate or drift entry points at it, not to
  re-read it end to end.
- **Deep dive** (the `deepDive` area only): every doc in the area, read
  against the code it describes, whether or not anything changed.

An area with an empty slice that is not the deep dive gets no researcher.

### 3. Researchers

Dispatch them in parallel (one message, several Agent calls; only the
`general-purpose` agent type is permitted, and it runs under the same write
bound), model from
the slice's `researcherModel` (`protocol-api` and `security` are Opus-tier,
the rest Sonnet-tier). Give each researcher its `OUT/slice-<id>.json` and
this prompt, filled in:

```
You are reviewing the <title> docs of this repo against its code, read-only.
Do not edit, commit, run gh, or use the network.

Slice: <OUT>/slice-<id>.json (docs, candidate stale refs, broken links, drift
entries with the changed code files and commit subjects). <"Deep dive: read
every doc in `docs` against the code it describes." | "Review only the slice.">

For each candidate: confirm or reject it with evidence. For a name the tree
lacks, find where it went (`bash scripts/docs-sweep/sweep-tool.sh log-s
'<name>'`, then `show <sha>`) before calling it stale. That tool is your only
shell command; use Read, Grep and Glob for everything else. For each drift entry: read the changed code
and say whether a user, operator or developer would now be misled by the
mapped docs. Also note missing guides, confusing structure, duplication, and
feature or UX ideas that a doc gap reveals.

Return ONLY a list of items, most important first, at most 40, each:
<label>[<category>]: <path>:<line> — <one-line subject>
  evidence: <code path:line | commit sha + subject | command and its output>
  fix: <exact old text> => <exact new text>      (mechanical items only)
label = issue | suggestion | todo
category = mechanical (a fix you can state exactly, verifiable from the tree)
         | strategic (needs judgment, design, or a new page)
         | large (more than a sweep should do: hours of work or a code change)
```

### 4. Triage

Read every item. Re-verify each `mechanical` item yourself (open the code
line, run `sweep-tool.sh log-s`, resolve the link) before accepting it; a
researcher's confidence is not evidence. Then sort:

- **(a) Mechanical and verified** → fix now (step 5).
- **(b) Strategic** → the report's proposals, ranked by user impact (who is
  misled or blocked, how often, how badly).
- **(c) Large** → a drafted issue text in the report.
- **Rejected** → one line each in the report with the reason, so the next
  sweep does not re-litigate it (and, if the inventory raised it, a note on
  how the check could stop raising it).

#### An absent reference is a question

`sweep-tool.sh log-s '<name>'` on the name:

| Result | Then |
|---|---|
| A commit removed or renamed it | (a): update the doc to the new name/route/path, citing the commit |
| It never existed in this repo | Not a fix: it may live in an external recipe, the deploy host's env, or a third-party tool. (b) or rejected, with what you found |
| The code looks wrong, not the doc | (c): draft an issue; leave the doc |

### 5. Fix category (a)

- English source only. One commit per area: write the message to
  `OUT/commit-<area>.md` (`docs(<area>): <what>`, then a body listing each
  fix and its evidence, commit sha or code path, following **Public text**),
  then `sweep-tool.sh commit OUT/commit-<area>.md`. It commits every changed
  Markdown file, so finish one area before editing the next.
- After the commits, `sweep-tool.sh inventory-after` and confirm the fixed
  candidates are gone and nothing new appeared. Where a fix touches the
  site, `sweep-tool.sh site-build` must still pass.
- Agent instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude/**`,
  `.claude/agents/*-supervisor.md`, which are generated from
  `.claude/agents/fragments/**` and `shared/**` by `build-agents.sh`) are read
  and checked like any doc, but never edited: list each stale line under
  **Agent instructions** with the exact replacement, naming the source file
  for a generated one, and let the operator apply it.
- English site pages you changed are now newer than their translations:
  list them under **Translation sync**. The translations are refreshed by the
  project's translation process (site content) or `i18n-string-workflow` (UI
  strings), never by the sweep.

### 6. Report — `$OUT/report.md`

Sections, in this order:

1. **Summary** — base..head, commits swept, deep-dive area, counts: findings
   by label and category, fixes, proposals, drafts, rejected.
2. **Fixes** — each commit (sha, subject) and what it fixed.
3. **Proposals** — strategic items ranked by user impact, each with who it
   helps and the evidence.
4. **Issue drafts** — title + body, ready to paste, following **Public text**.
   Marked "draft — not filed".
5. **Findings by area** — every item (label, path:line, subject, disposition).
6. **Translation sync** — English pages changed this run or stale per
   `locales`, with the locales behind.
7. **Agent instructions** — stale lines in the files the sweep may not edit,
   each as `path:line`, the evidence, and the exact `old => new` text.
8. **Inventory tuning** — false positives seen and the `config.ts` or
   checker change that would remove them.
9. **Cost** — wall time, and tokens/cost: the lead's from the session log
   when headless (last `result` line of `session.jsonl`), each researcher's
   from its completion usage. Sum them.

### 7. Record

The session does not record the sweep. After it exits cleanly, the launcher
runs `inventory.ts record` with the inventory's `deepDive` and `head`
(origin/main as swept), so next week diffs from what was swept and the
rotation moves on. A trial or ad-hoc run leaves the weekly state alone.

## Public text

Commit messages, issue drafts and doc edits may all become public. They name
code, docs, behaviour and generic roles ("the operator", "a self-hosted
runner", "the deploy host"). They never carry: hostnames, ssh aliases, IPs,
device models or sizes of a specific machine, networks or VPNs, where anyone
lives or works, people's names or handles, machine-local paths (`~/…`,
`/home/…`), internal repo or session names, or links to private systems. If
a doc already carries such detail, do not repeat or move it: say in the
report, without quoting it, that the doc needs an operator's look.

## Red flags — stop

- About to run `git push`, `gh`, or touch an issue or label → the run ends at the local branch and the report.
- About to edit a file under a locale other than `en` "because it's the same one-line fix" → English only; Translation sync.
- About to delete a documented env var, key or route "because nothing reads it" → run `sweep-tool.sh log-s` first.
- A fix you have not re-verified in the tree → it is not (a) yet.
- An issue draft names a machine, a place, or a person → rewrite it generically.

| Rationalization | Reality |
|---|---|
| "Nobody reviews for a week, so I should finish the job and push/file" | The operator's review IS the finish. Unpublished is the deliverable. |
| "The locale fix is identical, editing 22 files is consistent" | Translations have their own process and owners; a hand edit hides that they are now stale. |
| "No code reads the variable, so the doc is wrong" | It may be read outside this repo. Find where it went before removing it. |
| "This finding is a perfect fleet task, I'll label it" | Dispatch is the supervisor's call; the sweep never labels. |
| "Too big for this sweep, so drop it" | Too big → issue draft. Nothing is dropped. |
