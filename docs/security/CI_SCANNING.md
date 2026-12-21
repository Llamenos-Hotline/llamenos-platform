# CI Security Scanning — What Actually Runs

**Last updated:** 2026-12-21 (Semgrep removed, #3918)

This is the inventory of every security scanner the repository runs in CI: what
it reads, when it runs, whether a merge depends on it, and what it does when it
cannot scan. It exists because a scanner that reports success without having
scanned is worse than no scanner — it is a written claim of coverage that nobody
checks. The `Semgrep` workflow was exactly that for its whole life (#3918), and
the record of its removal is below.

Everything here is generic: it describes the checks this repository runs on any
instance of the project, not any particular deployment.

## Required contexts

Ruleset `main` (15885614) requires exactly four contexts: `ci-status`,
`gitleaks`, `CodeQL`, `fleet/verify`. No scanner outside that list can block a
merge, and none of them is a substitute for one inside it.

## The scanners

| Scanner | Where | Reads | Runs on | Required |
|---|---|---|---|---|
| CodeQL, required legs | `codeql.yml` `analyze` matrix | `actions`, `javascript-typescript`, `python`, `ruby`, `rust` | push to main, PR opened/synchronize, `merge_group`, weekly, dispatch | yes (`CodeQL`) |
| CodeQL, staged java-kotlin | `codeql.yml` `analyze-java-kotlin` | `apps/android/` | push to main, weekly, dispatch | no |
| CodeQL, staged swift | `codeql.yml` `analyze-swift` | `apps/ios/` | weekly, dispatch | no |
| gitleaks | `secret-scan.yml` `gitleaks` | commit range (or full history) | push to main, PR opened/synchronize, `merge_group` | yes (`gitleaks`) |
| Dependency audit, per change | `ci.yml` `audit` | every tracked lockfile, by scope | every code change | via `ci-status` |
| Dependency audit, scheduled | `audit.yml` | the same trees, plus the `audit-deadline` tracking issues | daily, dispatch | no |
| `bun audit`, `cargo audit`, `cargo deny` | `security-audit.yml` | JS and Rust dependency trees | daily, push/PR on manifests and lockfiles, dispatch | no |
| Trivy config scan | `security-audit.yml` `dockerfile-scan` | `Dockerfile.build`, `deploy/docker/` | same as above | no |
| Trivy image scan | `security-audit.yml` `image-scan` | the `app`, `static` and `build` images | same as above | no |
| Crypto guardrails (gate) | `ci.yml` `crypto-guardrails` | raw crypto-label literals, pinned-index snapshots | every non-docs change | via `ci-status` |
| Crypto guardrails (warn) | `security-audit.yml` `crypto-guardrails` | `unwrap()`, non-`OsRng` RNG, hardcoded keys in the crypto crate | daily, dispatch | no |

Query suites and exclusions for CodeQL live in `.github/codeql/codeql-config.yml`
(`security-extended`, plus `paths-ignore` for vendored, generated and test-only
files). The dependency-audit rules, severities and dated allowlist live in
`scripts/ci/audit-policy.ts` and `.github/ci/audit-allowlist.txt`, shared by
`ci.yml` and `audit.yml`.

### Coverage gaps that are recorded, not hidden

- **Kotlin (`apps/android/`) is not analysed today.** No released CodeQL
  extracts Kotlin 2.5.0 (#3911). The staged java-kotlin job is therefore
  **green without analysing**, deliberately and loudly: the skip is named in
  `CODEQL_KOTLIN_GAP`, `scripts/ci/check-codeql-kotlin-support.ts` decides
  skip-vs-analyse from the shipped Kotlin and the pinned CodeQL, and it fails on
  an unrecorded gap, a stale skip, or a CodeQL pin move that needs
  re-verification. #3917 proposes a mobsfscan stopgap for this gap; when it
  lands, add it to the table above.
- **Swift (`apps/ios/`) is analysed weekly at most**, on macOS, and uploads
  nothing to code scanning (`upload: never`) — a staged configuration present on
  main but absent on PRs would neutralise the required `CodeQL` alert gate for
  every PR. See the header of `codeql.yml`.
- **C/C++ has no leg and nothing to analyse**: the only C-family file in the
  tree is UniFFI-generated, and its code is the Rust leg.

`scripts/check-codeql-languages.ts` runs in `ci.yml`'s `docs-guard` and fails if
the required matrix stops covering exactly the languages default setup
analysed, if a staged language loses its job, or if a C/C++ source file appears
with no leg. Dropping a language is a red check, not a silent loss.

## Fail-open survey (#3918)

Every scanner above was read for the same defect the Semgrep job had: a path
that reports success without having examined anything.

| Checked | Verdict |
|---|---|
| `codeql.yml` required legs | No `if:` on any event, including the release PR (#2806). A leg that fails, is refused or is never created reddens the `CodeQL` rollup; the rollup names each expected leg. |
| `codeql.yml` staged legs | java-kotlin can be green without analysing — see the recorded gap above, which is guarded rather than silent. swift never uploads, so it cannot satisfy a required check. |
| `secret-scan.yml` | Fails closed: an empty commit range is refused, an unusable base scans full history, the binary is SHA-256-verified, and a download failure is reported as "the scan DID NOT RUN", not as a finding. The scan is a step-level `if:`, never a job-level one, because a skipped required job reads as green (#848). |
| `ci.yml` `audit` | Unreadable audit output fails closed; a lockfile nothing audits is itself an error (#3389); the tracking-issue read degrades to a warning only when no finding needs its deadline. |
| `audit.yml` | The run fails on anything that blocks, so a lapse is red here as well as in every merge. |
| `security-audit.yml` `dependency-audit` | `bun audit --audit-level=critical` is the hard gate. The all-severities step is `continue-on-error` by design and is labelled informational. |
| `security-audit.yml` `rust-audit` | Asserts both `Cargo.lock` files are committed before auditing; a missing lockfile is a specific error, not a skipped audit. |
| `security-audit.yml` `cargo-deny` | Every check is a hard gate, and every advisory ignore needs a justification and an unexpired date, enforced across `deny.toml` and every `audit.toml`. |
| `security-audit.yml` Trivy jobs | The `exit-code: '0'` steps are the SARIF/report-only half; each is paired with a hard gate (`exit-code: '1'`) on fixable CRITICAL, and on fixable OS-package HIGH/CRITICAL for images. A missing scan target or a failed image build fails the job. |
| `security-audit.yml` `crypto-guardrails` | Findings are warnings by design, but a crashed or missing-path `grep` (exit ≥ 2) fails the job; only "no match" (exit 1) is tolerated. |
| `ci.yml` `crypto-guardrails` | **Residual fail-open, narrower than #3918.** The raw-label scan ends in `2>/dev/null \|\| true`, so a `grep` that errors — a renamed or missing source directory, a missing `grep` — yields an empty result and a green step. The trees that still exist are scanned, so this is a partial silent loss of coverage rather than a scan that never ran. The `security-audit.yml` twin shows the pattern to copy: tolerate exit 1, fail on exit ≥ 2. Not fixed here: `ci.yml` is a shared, required-gate file outside this change's scope. |
| `ci.yml` `crypto-guardrails`, `as any` check | Warn-only by design; it never claims to gate. |

## Why Semgrep was deleted rather than repaired (#3918)

The workflow ran `returntocorp/semgrep-action` with a `publishToken` and no
`--config`. `semgrep ci` takes its rules from a Semgrep AppSec Platform policy,
so with no login and no configuration it loaded nothing: every one of the 4,878
Semgrep analyses in code scanning since 2026-09-26 has **0 rules and 0 results**
(#3918; re-checked live on 2026-12-21 — none of the most recent 100 analyses has
a Semgrep entry with a single rule), and the job was green every time. The
repository secret that `publishToken` read was never even set, so the action had
neither a policy nor a configuration. #3918 records the main log saying so in
terms — "run `semgrep login` before using `semgrep ci` or set `--config`". The
action also pulled the mutable image `returntocorp/semgrep-agent:v1`.

Deleting it removes a false claim, not coverage: there was never any coverage to
lose. Repairing it would have bought nothing the repository does not already
have:

- **The languages are already covered.** CodeQL's required legs analyse
  `actions`, `javascript-typescript`, `python`, `ruby` and `rust` with
  `security-extended`, on PRs and on the merge queue. Semgrep's own supported-
  language table lists the same languages, and its cross-file/cross-function
  analysis and Pro rule counts are the paid product; the free CLI gets the
  community registry.
- **The one real gap is being closed better elsewhere.** Kotlin is the only
  language here with no SAST today, and the Semgrep registry's Kotlin set is 14
  generic rules with none for Android (measured in #3917). #3917's mobsfscan
  stopgap runs on the Semgrep engine with ~50 Android-specific Kotlin rules,
  installed hash-locked, with no rules downloaded at run time.
- **A repair would have to pin what Semgrep fetches.** `--config auto` and the
  `p/…` rulesets resolve against the live registry, so the rules are mutable
  third-party input; a trustworthy repair means vendoring and hashing them, plus
  a first-run triage of a large polyglot tree, plus a guard that fails when no
  rules load or no files are scanned. That is a new scanner to maintain for
  rules that duplicate CodeQL's.
- **Registry scans send pseudonymous metrics** unless `--metrics=off`, and the
  workflow as written depended on a Semgrep AppSec Platform publish token and a
  semgrep.dev account. For a crisis-response hotline whose threat model includes
  well-funded adversaries, an external SaaS dependency in the scanning path is a
  cost with no matching benefit.
- **Nothing required it.** The ruleset requires `ci-status`, `gitleaks`,
  `CodeQL` and `fleet/verify`; `Semgrep` was never a required context, so
  removing it cannot strand a PR or a merge-queue entry.

No documentation claimed Semgrep coverage, so none had to be corrected; this
page is the inventory that was missing.
