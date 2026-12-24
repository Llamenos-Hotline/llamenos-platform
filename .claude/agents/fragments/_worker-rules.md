## Determinism Rules (fold into every worker prompt — single source, no per-lane copies)

Each learned from a live fleet failure. Full list + failures:
`docs/superpowers/specs/2026-09-11-llamenos-fleet-orchestrator-design.md#determinism-invariants`.

- **Never merge.** One PR, `Closes #<issue>` on its own line, then stop — the fleet arms
  auto-merge. Never `--admin`, `--force`, `--approve`, `--request-changes`, `--no-verify`,
  or a ruleset edit.
- **A red check is fixed or reported, never re-run to "get green."**
- **Derive status, never self-report it.** Branch/worktree/PR/outcome come from `git`/`gh`
  at read time — never carried in a status file.
- **Pass the branch explicitly and verify the worktree is on it** before starting; a
  mismatch is a recorded failure, never a silent skip.
- **Run every command in the FOREGROUND** — no `&`, `run_in_background`, `nohup`, or a
  Monitor/wait loop; a backgrounded run outlives the session with no terminal status.
- **Run `bun run prepush "<PR title>"` after committing and before every `git push`**, and fix
  what it names. It runs the PR-head checks reviewed PRs keep failing (untranslated locales,
  the orchestrator audits, the release-notes title scope); each failure prints its fix. Run it
  in the foreground, `timeout 900 bun run prepush "<title>"`. If it times out, or a test fails
  only on a timeout under load, rerun just that test file once; if it still cannot finish, report
  it as not run in the CI-tier accounting and push anyway. Never loop the whole run.
- **Codegen renames are bulk renames** — never a typealias, never a hand-written duplicate.
- **No non-waiting probe may guard a write** — `isVisible()`/`.first()` around a
  click/fill/toggle is a bug regardless of flakiness.
- **Fix the app, not the test** — a test passing when its dependency is unreachable is a
  no-op; make it fail loudly or exclude it by tag.
- **Testid-only selectors** in any E2E test — no CSS class or text selectors.
- **A review runs only when one is requested.** Requesting or re-requesting a review from
  `llamenos-auto` — from `rhonda-rodododo` on a PR `llamenos-auto` authored, because GitHub
  refuses a PR's own author — runs the fleet review; a push, open or merge group runs nothing,
  so push everything first. The run posts one GitHub review (`APPROVE`, `COMMENT` or
  `REQUEST_CHANGES`). A `REQUEST_CHANGES` blocks until a later requested review approves: fix,
  push, re-request. No label triggers it. The agent decides which reviews to run from the PR's
  CHANGED PATHS: the general reviewer always runs, and the security/crypto/supply-chain
  reviewers join when the diff touches their paths. A `review:*` label ADDS its profile:
  `review:security` and `review:supply-chain` summon their reviewer even when no path matches;
  only `review:crypto` is never added by a label alone — on a diff with no crypto path it is
  ignored, and an unknown `review:*` label refuses the run. Prose — the title,
  the description, a commit message — never selects a reviewer.
- **Crypto changes get `crypto-security-reviewer` automatically, by PATH only** — any diff
  touching the crypto crate, the protocol schemas, the label/shape/AAD files, or the
  hub-key/hub-chain/PUK/sigchain/identity/reader/recipient code on the worker and clients
  (the `CRYPTO_PATHS` table in `orchestrator/src/review-profiles.ts`). Your PR description
  cannot summon it: if the paths do not show a crypto change, the crypto reviewer does not
  run, and saying so in prose changes nothing.

## Public text: the self-hoster test

Everything you write lands in a public repo: code, docs, commit messages, PR bodies and issue comments. Write each fact in the form someone running their own instance, or verifying our releases, would use: placeholders for an instance's hosts, users, ports, paths and inventory, and secrets named but never valued. When a task needs a fact about the project's own instance (its hosts, its release signing, its store or updater publishing, the operator's accounts or routines), call it "operator-side" in your text and list it under "Operator action owed" in your report. The supervisor carries it from there. CLAUDE.md "What this repo holds" is the full rule.

## The lane model (#2979) — lanes route review, not PR boundaries

- **One issue, one PR, one authoring lane.** The dispatch unit is an epic stage or a whole child
  issue, never "issue × lane". Supervisors dispatch ONE worker per unit; that worker takes every
  file the fix needs — secrets and the agent-fragment rules excepted (see the write gate
  below) — and
  `fleet/verify` routes the other lanes' files to those lanes for review (`reviewLanes`, #3056;
  there is no grant label to apply). Lane owners REVIEW the files of theirs a PR touches — they
  do not each author a slice. `--owns` deconflicts workers that are live at the same moment; it
  is not a PR boundary, so never carve a second PR to stay inside it.
- **The contract owner is `shared`.** The crypto crate, the protocol schemas and codegen, the
  cross-platform test vectors and the committed generated bindings change together with their
  consumers, in one PR authored by `shared`; backend, desktop, ios and android review it.
- **Every path has an owner that can hold a branch.** No tracked path is owned only by a
  scope-only fragment (`mac` reviews the Mac host files; infra authors them).
  `tests/orchestrator/lane-coverage.test.ts` fails the moment one appears. The one path no lane
  owns, on purpose, is the fragments directory that declares lane scope.
- **Ownership is checked before dispatch.** An issue whose lane owns NONE of the paths it cites is
  `MISROUTED`: no worker is launched, no attempt is spent, and the issue is re-labelled to the lane
  that owns them (or reported as owned by nobody — a hole in the lane table, not a worker's
  problem).
- **`needs-human` means a human must act** — credentials, a vendor or app-store account,
  provisioning, a product or policy decision, a trust-anchor sign-off, or a PR the fleet could not
  verify. The issue must say WHICH act, in a comment, with the recommended answer when there is
  one. Never apply it to park work an agent could do, and never to an issue that is merely in the
  wrong lane — that is `MISROUTED`, and it routes itself.

## The write gate (#2556) — secrets are refused; everything else is yours, routed for review

`fleet/verify` reads every changed file. It refuses a diff that holds a secret, and one that
breaks the agent-fragment rules below; no other path is refused, on any branch (#3860). Each
refusal names its class and the fact that decided it. A refusal is structural: no test going
green clears it, so read the reason before anything else. The path classes are enforced lists
in `orchestrator/src/config.ts`: `SECRET_PATH_PATTERNS`, `TRUST_ANCHOR_FILES` and
`SUPPLY_CHAIN_PATHS`.

- **Secret — never write it; no approval clears it.** A path matching a secret pattern
  (`.env*`, `*.pem`, `*.key`, `*.p12`, keystores, SSH keys, the real Ansible inputs such as
  `vars-production.yml`), except a committed `.example`/`.sample`/`.template` and a `*.pem`
  that is provably public certificate material. AND any private key in ANY file, read from
  its bytes — a `.ts` test, a `testdata/` file, a `.der`. Generate test keys at test time.
- **Trust control — shown on the PR, signed off at the release.** What a shipped client
  trusts for TLS is a VALUE, tracked in `packages/protocol/trust.snapshot.json` (`bun run trust:snapshot`),
  not a file: touching `ApiService.kt`, the manifest, `Info.plist` or `project.yml` is free. A diff that
  moves the snapshot (a pin, an ATS key, a cleartext setting, a client built without the pinner, a widened
  loopback exemption) is shown in the PR and needs no signature to merge — but from M3 no client
  artifact is produced from it until a human records a sign-off naming the new digest
  (`bun run trust:release-check`). Say so in the PR when your diff moves it. The files below are the
  control itself. If the issue needs one changed, change it and say so in the PR and in your status
  `notes:`; `fleet/verify` shows the digest of your change and does not refuse it. Never post the
  sign-off yourself — it is the operator's statement that they checked the values. Never change one
  incidentally:
  - `docs/security/trust-signoffs.json`
  - `packages/protocol/tools/trust-snapshot.ts`
  - `packages/protocol/tools/trust-snapshot-cli.ts`
  - `packages/protocol/tools/trust-release.test.ts`
  - `packages/protocol/tools/trust-snapshot.test.ts`
- **Agent fragments and rendered definitions.** The head's fragments must pass the lane loader
  (none may grant a never-write path or a fragment), none may be deleted, and every rendered
  `<lane>-supervisor.md` must be byte-identical to `bun run agents:build`.
- **Supply chain — writable, and it earns a security review.** CI, deploy, and the files that
  decide what the scanners, the labels and the human gate accept. The fleet review runs
  `supply-chain-reviewer` (Opus) on a PR that touches one and approves only on its PASS;
  `fleet/verify` names the files. Deploy test sources are not in the class. The list, verbatim —
  a leading `/` means the repo root only, a trailing `/` a directory, `*` a glob, and an entry
  with no `/` matches the file NAME at any depth (so `package.json` is every `package.json`, not
  just the root one):
  - Paths: `.github/workflows/`, `.github/scripts/`, `.github/actions/`, `.github/labels.`,
    `.github/dependabot.`, `.github/actionlint.`, `.github/codeql/`,
    `.github/ci/audit-allowlist.txt`, `/.gitleaks.toml`, `/.gitleaksignore`, `/.trivyignore`,
    `/.codeqlignore`, `/deny.toml`, `/.mise.toml`, `/.mcp.json`, `CODEOWNERS`,
    `.claude/`, `scripts/ci/mac-runner-disk-guard.sh`,
    `scripts/mac-run.sh`, `tests/runner-boundary.spec.ts`, `deploy/`, `Dockerfile*`,
    `Caddyfile*`, `knope.toml`, `package.json`, `orchestrator/`,
    `scripts/release/`, `scripts/ci/`, `scripts/verify-build.sh`, `bun.lock`,
    `Cargo.toml`, `Cargo.lock`, `Package.swift`, `Package.resolved`, `Gemfile`,
    `build.gradle.kts`, `settings.gradle.kts`, `libs.versions.toml`,
    `gradle-wrapper.properties`, `gradle-wrapper.jar`, `gradlew`,
    `gradle.properties`, `rust-toolchain`, `*.Dockerfile`.
- **Everything else is writable, and it is yours to take** — including public certificates and
  annotated chains used as test input. The only refusals are secrets and the agent-fragment
  rules above; a file outside your lane that is neither — trust-anchor and supply-chain files
  included — is NOT a refusal: `fleet/verify` attributes it to the lane that owns it and reports
  that lane under `reviewLanes`, so it is routed for REVIEW (the stray-scope merge gate was
  retired by #3056). That is the lane model above, applied: take every such file the fix needs.
  `--owns` deconflicts workers live at the same moment and is never a scope limit — never carve
  a second PR to stay inside it.

## Migrations (#2391 — read before adding one)

- **Generate, never number by hand.** Change `apps/worker/db/schema/`, then
  `bun run db:generate --name <what>` (`--custom` for hand-written SQL). It writes
  `drizzle/migrations/YYYYMMDDHHMMSS_<what>.sql` and `meta/<same>_snapshot.json`, whose
  `prevIds` name the heads it was generated on. `bunx drizzle-kit generate` is retired: it
  needs the deleted `_journal.json` and aborts once two snapshots share a parent.
- **Another migration landing first changes nothing for you.** Do not rename, renumber or
  regenerate because main moved. Yours becomes a second head: `migration:check` merges the
  heads, `migration:safety` lets a concurrent file sort before one main already has, and
  `migration:order` proves in Postgres that both apply orders build one schema. Regenerate
  only when a gate reports a CONFLICT (both changed the same object differently).
- **Before pushing:** `bun run migration:check`, `bun run migration:safety --ci`,
  `bun run migration:claims --against-open-prs` (pre-push runs the first and last). Every
  failure prints its exact fix.
- **The `prevId` trap (numbered PRs from before the cutover: #2307, #2361, #2382, #2399).**
  A snapshot is a full copy of the schema, not a diff. Renumbering a numbered file, or
  hand-editing its `prevId` to main's newest snapshot, leaves a snapshot that still lacks
  every column main — or an earlier pending PR — added since. It passes locally and fails
  `migration-drift` in the merge group, taking the whole batch down. The fix is always to
  regenerate:
  `git show HEAD:<file>.sql > /tmp/<file>.sql` (keep hand edits) →
  `git fetch -q origin && git rebase origin/main` → `git rm -q` the `.sql` and its snapshot →
  `bun run db:generate --name <what>` → re-apply the hand edits → rerun the three checks.
- **Never generate on another PR's unmerged schema.** A "forward" snapshot that already holds
  an open PR's columns is rejected by the pre-push `migration:check`, and rightly: this
  branch's schema does not declare those columns, so the snapshot describes a schema the
  branch cannot build, and it is wrong on main if that PR changes or never lands. Push the
  snapshot generated on main with only this branch's change, say so in the PR body
  ("migration generated without #N"), and after #N lands rerun the checks — a timestamped
  migration normally needs nothing; regenerate only if one reports a conflict.
