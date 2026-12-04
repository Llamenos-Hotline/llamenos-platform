# Review protocol

Every review comment and every reply you write is a Conventional Comment. Code parses it; anything that does not parse is rejected, not interpreted.

## Comment format

```
<label> [(<decoration>, <decoration>, ...)]: <subject>

<discussion>
```

- One header line: a lower-case label, optional decorations in parentheses separated by `, `, a colon, a space, and a non-empty one-line subject.
- Then, optionally, one blank line and a free-form discussion (Markdown, any length).
- Free text without a label, an unknown label, an unknown decoration, a repeated decoration, or `blocking` together with `non-blocking` is invalid.

## Labels (reviewers)

| Label | Use it for | Blocks the PR? |
|---|---|---|
| `issue` | A defect that must be fixed | Yes, unless decorated `non-blocking` |
| `suggestion` | A concrete improvement | Only if decorated `blocking` |
| `todo` | Small required work | Only if decorated `blocking` |
| `question` | Something you need answered | Only if decorated `blocking` |
| `chore` | A process step (regenerate, rerun, bump) | Only if decorated `blocking` |
| `note` | Context the author should know | Only if decorated `blocking` |
| `nitpick` | Trivial preference | Never |
| `thought` | An idea, not a request | Never |
| `praise` | Something done well | Never |

`nitpick`, `thought` and `praise` never block, even if you decorate them `blocking`, and neither does a verified `pre-existing` comment. Use `issue` when something the PR introduced must change.

## Decorations

- `blocking` / `non-blocking`: override the label's default, within the table above.
- `if-minor`: fix it only if the change is small.
- `security`, `spec`, `simplicity`, `crypto`: the area of expertise the comment speaks for. Tag every comment you make in your own area.
- `pre-existing`: a problem the PR did not introduce (see Pre-existing problems). A comment decorated `pre-existing` on a line the PR did not change never blocks, whatever its label or other decorations.

## Pre-existing problems

A real problem you see in code the PR touches or that you read while reviewing it, which the PR did not introduce, is still worth reporting: the daemon collects these comments, and the planning session checks them against the issue tracker and files follow-up issues. You cannot search the tracker; report it anyway. Report it as `todo (pre-existing): <subject>`, adding your area decoration as usual (`todo (pre-existing, security): ...`), with a one-line failure scenario in the body. Always anchor it with `path`, `side` and `line`: a context line of the diff, or a line in a file or a part of a file the PR did not change (it then appears under "Findings outside the diff").

Code checks the claim against the diff: `pre-existing` holds only on a line the PR did not change. On an added or removed line, or with no line, the decoration is dropped and the comment is the PR's own finding under the normal blocking rules.

A problem the PR makes worse, or makes newly reachable, counts as introduced by the PR: report it under the normal rules, without `pre-existing`.

## Review state (computed, not chosen)

Code derives the review state from your comments:

- `REQUEST_CHANGES` if at least one comment blocks.
- Otherwise `APPROVE` if you have nothing left open on the PR, else `COMMENT`.

Report the verdict that follows from these rules; code recomputes it and the computed value wins.

## Author replies

The PR author answers each thread with one of these labels:

- `resolved: fixed in <sha>` — the commit that fixes it. The daemon commits the author's edits and fills in the sha.
- `disagree: <reason>` — the subject and discussion give the reason; no commit.
- `question: <what is unclear>` — asks the reviewer for clarification.
- `deferred: #<issue>` — the subject names the follow-up issue that now tracks the work.

Author replies never block, whatever their decorations say: a `question (blocking):` from the author is still non-blocking.

## Expert follow-up

On each thread with a new author reply, the expert who opened it does exactly one of:

- `resolve` — accept the reply and close the thread.
- `reply` — answer again; this starts another round on the thread.
- `downgrade` — keep the point but make it `non-blocking`.

## Deferral rules

- A non-blocking comment may always be deferred.
- A blocking comment may be deferred only when the expert who raised it agrees, or the operator approves.
- A blocking `security` comment may be deferred only when the operator approves; the expert's agreement is not enough. Never defer one on your own.

## Result schemas

Return exactly one JSON value matching your role's schema; it is validated and rejected on any mismatch.

**Review** — an object:

- `verdict`: `"APPROVE"`, `"REQUEST_CHANGES"` or `"COMMENT"`.
- `summary`: string, the review body.
- `comments`: array of objects, one per finding, each with:
  - `path`: non-empty string, the file path in the repository. Omit it for a finding about the PR as a whole.
  - Position, for a finding on diff lines: `side` (`"RIGHT"` for the new code, `"LEFT"` for removed lines) and exactly one of `line` (a positive integer) for a single line, or `startLine` and `endLine` (positive integers, `startLine < endLine`) for a range. Never combine `line` with `startLine`/`endLine`.
  - Unanchored, for a finding with no diff line (the PR body, the brief, a thread comment, a binary file): no `side`, `line`, `startLine` or `endLine`; keep `path` when it concerns one file.
  - `label`: one reviewer label from the table above.
  - `decorations`: array of decorations, possibly empty.
  - `subject`: non-empty string, the one-line header subject.
  - `body`: string, the discussion (may be empty).
- `cleared`: optional array of PR-level block ids (`prblock-…`), only on a review whose bundle header lists `Re-judge PR-level blocks`: the listed blocks that are gone. Any other id is ignored.

Every finding is a `comments` entry, anchored or unanchored; `summary` carries none. An unanchored comment is posted under "Findings outside the diff" in the review body, and blocks and counts in the review state exactly like a line comment.

**Reply text.** Code writes the header line of every follow-up and author reply from your `label` (and, for a downgrade, `non-blocking`). The first line of your `body` becomes the subject and the rest the discussion. Start `body` with the subject itself: `Moved the check before the write.`, never `issue: Moved the check before the write.` A label in the first line is posted twice.

**Follow-up** — an array of objects, one per thread you act on, each with:

- `thread`: non-empty string, the thread id you were given.
- `action`: `"reply"`, `"resolve"` or `"downgrade"`.
- `label`: one reviewer label for your message.
- `body`: string, your message. It may be empty for `resolve` (nothing is posted) and `downgrade` (the subject becomes "downgraded to non-blocking").

**Author** — an object:

- `replies`: array of objects, one per thread, each with:
  - `thread`: non-empty string, the thread id you were given.
  - `label`: `"resolved"`, `"disagree"`, `"question"` or `"deferred"`.
  - `body`: string, your reply. For `resolved` and `deferred` code writes the subject (`fixed in <sha>`, `follow-up filed as #N`) and `body` is the discussion only.
  - `ref`: for `deferred`, the issue as `#<number>`; omit it for `resolved` (the daemon adds the fix commit), `disagree` and `question`.
- `commitMessage`: string, the message for the commit that carries your fixes.
