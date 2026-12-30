# CI Security Scanning — What Actually Runs

**Last updated:** 2026-12-30 (#3587: the scheduled security audit runs the
dependency-audit script over every tree, third-party image pins are scanned
daily, and a red scheduled run opens an issue; #3924 added the Ansible Compose templates to the
config scan; #3920 made the config scan read every Dockerfile
and Compose file, and the raw-label scan fail when it cannot read its input;
#3921 extended the required dependency audit to Rust, Ruby, Python and Swift;
#3918 removed the Semgrep workflow, which never loaded a rule — its history and
the analysis counts live in PR #3919). Ruleset `main` (15885614) requires
exactly `ci-status`, `gitleaks`, `CodeQL`,
`fleet/verify` — no scanner outside that list blocks a merge.

## The scanners

| Scanner | Where | Reads | Runs on | Required |
|---|---|---|---|---|
| CodeQL, required legs | `codeql.yml` `analyze` matrix | `actions`, `javascript-typescript`, `python`, `ruby`, `rust` (`security-extended`) | push to main, PR opened/synchronize, `merge_group`, weekly, dispatch | yes (`CodeQL`) |
| CodeQL, staged java-kotlin (substitute Kotlin, see below) | `codeql.yml` `analyze-java-kotlin` | `apps/android/` | push to main, weekly, dispatch | no |
| CodeQL, staged swift | `codeql.yml` `analyze-swift` | `apps/ios/` | weekly, dispatch | no |
| Kotlin SAST stopgap (mobsfscan) | `kotlin-sast.yml` | tracked Kotlin, Java and XML under `apps/android/`, less the scopes in `scripts/ci/kotlin-sast/exclusions.json` | push to main; PR touching `apps/android/` or the scanner | no |
| gitleaks | `secret-scan.yml` `gitleaks` | commit range (or full history) | push to main, PR opened/synchronize, `merge_group` | yes (`gitleaks`) |
| Dependency audit, per change | `ci.yml` `audit` | every tracked lockfile (table below), by scope (shipped vs tooling) | every code change; docs-only skips | via `ci-status` |
| Dependency audit, scheduled | `audit.yml` | the same lockfiles, plus the `audit-deadline` tracking issues | daily, dispatch | no |
| Dependency audit (the same script) | `security-audit.yml` `dependency-audit` | the same lockfiles | daily, push to main on the paths below, dispatch; never on a PR | no |
| `cargo audit`, `cargo deny` | `security-audit.yml` | Rust dependency trees, licences, bans, sources | daily; push/PR on manifests, lockfiles, Dockerfiles, Compose files, `deploy/docker/**`; dispatch; skips release PRs | no |
| Trivy config scan | `security-audit.yml` `dockerfile-scan` | every tracked Dockerfile (`scripts/ci/check-container-configs.ts`) | same as above | no |
| KICS Compose scan | the same job and script | every tracked Compose file: any YAML with a top-level `services:`, or named `docker-compose*` | same as above | no |
| KICS Compose template scan | the same job and script | every tracked Ansible Compose template, as Ansible renders it: any `*.j2` in a `compose/` directory, named `docker-compose*`, or with a top-level `services:` | same as above | no |
| Trivy image scan | `security-audit.yml` `image-scan` | the `app`, `static` and `build` images | same as above | no |
| Trivy pinned-image scan | `security-audit.yml` `pinned-image-scan` (`scripts/ci/scan-pinned-images.sh`) | every third-party image Compose, Ansible and Helm pin, by digest | daily, dispatch | no |
| Trivy release gate | `release.yml` `docker-stable` | the exact release image, before anything is published | release dispatch on main | gates publish, not merge |
| Crypto guardrails (gate) | `ci.yml` `crypto-guardrails` | raw crypto-label literals in every tracked TS/Rust/Swift/Kotlin file that is not test code (`scripts/ci/check-raw-crypto-labels.ts`); pinned-index snapshots against the merge base | every non-docs change | via `ci-status` |
| Crypto guardrails (warn) | `security-audit.yml` `crypto-guardrails` | `unwrap()`, non-`OsRng` RNG, hardcoded keys in the crypto crate | daily, dispatch | no |

Gates: the config scans (Trivy and KICS) fail on CRITICAL/HIGH
misconfigurations, and list MEDIUM and lower without failing; image scans fail
on fixable CRITICAL (any package) and fixable OS-package HIGH/CRITICAL; the
release gate fails on fixable CRITICAL/HIGH; the pinned-image scan fails on a
fixable CRITICAL, or an image it cannot scan, and lists fixable HIGH. CodeQL suites and exclusions:
`.github/codeql/codeql-config.yml`. Audit policy and the dated allowlist:
`scripts/ci/audit-policy.ts`, `.github/ci/audit-allowlist.txt`.

## Who hears about a red scheduled run

`security-audit-report.yml` watches `security-audit.yml` and `audit.yml`. A
failed or cancelled **scheduled** run opens one `ci`-labelled issue per workflow,
carrying each failed job's error annotations, and comments when they change; the
next green scheduled run closes it.

An image pin does not move by itself. The pinned-image scan is how a fix is
heard of: move the tag or digest at every site that names it
(`scripts/update-image-digests.sh`). `deploy/ansible/ci-guards/image-digests.toml`
fails CI when one tag means two digests across Compose, Ansible and Helm.

Dependabot proposes no JavaScript updates here: it has no security updates for
Bun, so the daily dependency audit is the detector for those lockfiles.

## What the dependency audit reads

| Lockfile | Scanner | "Shipped" scope |
|---|---|---|
| `bun.lock` (root, `signal-notifier/`, `sip-bridge/`, `scripts/release/sbom/`) | `bun audit` | what `bun audit --prod` reaches |
| `packages/crypto/Cargo.lock`, `apps/desktop/Cargo.lock` | `cargo-deny`, `deny.toml`, all features, `--locked` | everything but dev-dependencies (build dependencies count) |
| `apps/ios/Gemfile.lock`, `apps/android/Gemfile.lock` | `osv-scanner` | none: Fastlane tooling |
| `deploy/ansible/requirements.txt` | `osv-scanner` | none: the operator's Ansible controller |
| `.github/scripts/verify-release-live/requirements.txt` | `osv-scanner` | none: the live-release check, run in CI |
| `apps/ios/Package.resolved` | `osv-scanner`, pins with a version only | all |
| `scripts/ci/kotlin-sast/requirements.txt` | `osv-scanner` | none: the Kotlin SAST scanner, run in CI |

Recorded as unauditable (`scripts/ci/audit-ecosystems.ts`):

- `deploy/ansible/requirements.yml` — no advisory database covers Ansible Galaxy.
  The same versions ship in the `ansible` package `requirements.txt` pins.
- The one Swift pin, `linphone-sdk-swift-ios` — pinned to a commit with no
  version, which no advisory can match. So **no advisory is checked for the iOS
  app's SwiftPM dependency**; linphone releases are reviewed when the pin moves.

Any other lockfile, or a new Swift pin without a version, fails the audit.

One policy for all of them:

- Shipped high or critical blocks **every** merge, including a PR that did not
  introduce it. Accept one with a dated ignore (`deny.toml` for crates, the
  allowlist otherwise).
- A scanner whose exit code its report does not explain fails the run, as does
  unreadable output.
- Tooling-only critical blocks every merge. Tooling-only high blocks a PR that
  changes a manifest or lockfile; other PRs pass, and `audit.yml` opens a
  tracking issue with a 7-day deadline.
- RustSec publishes no severity rating, so every crate vulnerability counts as
  high (a critical dev-only one therefore gets the 7 days). An unrated advisory
  elsewhere also counts as high.
- A RustSec notice (unmaintained, unsound; at any depth) blocks only the PR that
  introduces it — for `unsound`, that version of the crate; elsewhere it is a
  warning.
- Every dated exception is enforced by this gate: one that is past its
  `[expires …]` date, is dated further out than allowed, has no date or has no
  reason fails the audit. That covers the allowlist (at most 30 days out), the
  `deny.toml` and `audit.toml` ignores and the Kotlin SAST version overrides
  (at most 90).
- When it passes, the log still lists the low and moderate advisories it saw.

## Proof of what was read

A scanner that skips a file exits 0, so neither check trusts an exit code alone.

- **Config scan.** The file lists come from `git ls-files`. The job fails (exit 2)
  if Trivy's report does not list a Dockerfile, or if KICS does not report
  exactly one file scanned and parsed for a Compose file. KICS recognises a
  Compose file only when an `image:` or `build:` line follows `services:`, and
  skipped 7 of 12 overlay files without it; the staged copy of each file
  therefore gets an `x-kics-detect` extension, which Compose ignores and no
  query reads. `scripts/container-configs.test.ts` fails when a tracked file does
  not match the workflow's `paths` filter.
- **Template scan.** The templates are rendered by the Ansible pinned in
  `deploy/ansible/requirements.txt` (hash-locked), from `vars.example.yml`, the
  role defaults and each set of placeholder values in `SCENARIOS`
  (`scripts/ci/check-container-configs.ts`), and KICS judges each distinct
  output. The job fails (exit 2) if a render fails (a new variable with no value
  is one), if a line of a template appears in no output (a branch no scenario
  takes), if a Jinja statement shares a line with text (the scan could not tell
  whether that text rendered), or if a compose template sits outside
  `deploy/ansible/`. Findings are reported at the template line.
- **Raw-label scan.** The job fails (exit 2) if git cannot list the tree, a
  tracked source file cannot be read, or one of the product trees named in
  `REQUIRED_ROOTS` has no tracked source (renamed or removed).

KICS runs from an image pinned by digest, with no network and a read-only
mount; its tags were overwritten upstream in April 2026, so bump the digest only
after checking the release.

Trivy judges Dockerfiles with the checks built into its binary
(`--skip-check-update` and a new, empty cache), not with the check bundle it
would otherwise fetch from a mutable tag at run time. New checks arrive with a
Trivy version bump in `security-audit.yml`.

## Accepted findings and exclusions

`EXCLUSIONS` in `scripts/ci/check-container-configs.ts` is the only place a
finding is accepted. Each entry has a reason, and an entry that matches nothing
fails the job. A template's mount is accepted by its exact rendered string, so
another sensitive mount on the same service, or the same one made writable, still
blocks. Inline `kics-scan` / `trivy:ignore` comments fail
it too, and the repo's `.trivyignore` (secret rules) is not applied to this
scan.

| Excluded | Why |
|---|---|
| Privileged mode, Docker socket mount, host path mount on the socket proxy in `docker-compose.production.yml` | #3589 removes the service and Watchtower |
| `/`, `/proc`, `/sys` mounted by node-exporter; `/var/log`, `/var/lib/docker/containers` by promtail (Ansible templates) | read-only; the host metrics and logs they exist to collect |
| `/var/lib/llamenos/outage-export` mounted by the app (Ansible templates) | the outage export's own directory; off unless the operator names it |
| Root user in the desktop SDK build Dockerfile | root only during a local build; the last stage is `FROM scratch` |
| Root user in `scripts/iso-builder/Dockerfile` | local build tool, never deployed or published; #3925 |
| All KICS secret rules (`--disable-secrets`) | gitleaks owns secrets and is required; on the first run KICS's rules matched `${VAR}` interpolation and test values |

## Coverage gaps — recorded, not hidden

- **CodeQL analyses Kotlin under a substitute compiler.** No released CodeQL
  extracts the shipped Kotlin 2.5.0 (#3911, #4099): it reads Kotlin only below
  2.4.30. The staged job rewrites `kotlin` in its own checkout of the version
  catalog to the `analysis=` version recorded in `CODEQL_KOTLIN_GAP` (2.4.21) and
  traces `compileDebugKotlin`, so the app's real sources are analysed and the
  shipped build is untouched; a source that needs the newer compiler fails the job
  red. `scripts/ci/check-codeql-kotlin-support.ts` fails on an unrecorded/stale
  gap, a substitute at or above the ceiling, or a CodeQL pin move (re-verify
  then, and analyse the shipped Kotlin once supported). The SARIF is an artifact
  only (`upload: never`), so mobsfscan keeps covering `apps/android/` in code
  scanning (#3915): pattern rules, not dataflow analysis. Its job fails
  when the scan cannot be trusted; findings are judged in code scanning and block
  no merge. `scripts/ci/kotlin-sast/scan.test.ts` fails once the gap is closed, so
  the stopgap is removed or kept with a stated reason. Its hash-locked Python
  tools move mobsfscan's and Semgrep's exact pins to reach advisory fixes
  (`scripts/ci/kotlin-sast/overrides.txt`).
- **Swift (`apps/ios/`) is analysed weekly at most**, on macOS, `upload: never` —
  a staged configuration present on main but absent on PRs would neutralise the
  required `CodeQL` alert gate for every PR (see `codeql.yml`'s header).
- **Shell and SQL have no SAST** (120 shell files, 123 SQL); shellcheck runs only
  on the six ISO scripts (`iso-builder.yml`). Ansible and Helm get lint only:
  `ansible-lint --profile min` (`ci.yml`), `helm lint`/`template` (`helm-validate.yml`).
- **Gradle dependencies are not audited.** No Gradle lockfile or verification
  metadata is tracked, so the dependency audit has nothing to read for
  `apps/android/`.
- **Templates are judged with placeholder values.** A misconfiguration that comes
  from an operator's own `vars.yml` or inventory is not seen, nor is one that
  only a value no scenario uses produces on a line that renders either way
  (`privileged: {{ flag }}`).
- **Compose files are judged one at a time, unrendered.** An overlay is not
  merged with its base, and `${VAR}` values are not resolved.
- **A Compose file with an unusual name, outside `deploy/docker/`, is missed by
  the workflow's `paths` filter.** The `ci.yml` repo tests fail the PR that adds
  it until the filter names it.
- **The config scan is not a required check.** A finding fails its job, not the
  merge. First-run MEDIUM findings are tracked in #3925.
- **C/C++ has no leg and no translation unit.** The two C-family files are headers:
  UniFFI-generated `packages/crypto/bindings/swift/LlamenosCoreFFI.h` and
  `apps/desktop/voice/sys/wrapper.h` (a bindgen surface for liblinphone).
  `scripts/check-codeql-languages.ts` (`ci.yml` `docs-guard`) fails if the required
  matrix loses a language, a staged language loses its job, or C/C++ source appears.

The fail-open survey of the other scanners is in PR #3919.
