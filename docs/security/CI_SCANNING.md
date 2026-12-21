# CI Security Scanning — What Actually Runs

**Last updated:** 2026-12-21 (#3918 removed the Semgrep workflow, which never
loaded a rule; its history and the analysis counts live in PR #3919). Ruleset
`main` (15885614) requires exactly `ci-status`, `gitleaks`, `CodeQL`,
`fleet/verify` — no scanner outside that list blocks a merge.

## The scanners

| Scanner | Where | Reads | Runs on | Required |
|---|---|---|---|---|
| CodeQL, required legs | `codeql.yml` `analyze` matrix | `actions`, `javascript-typescript`, `python`, `ruby`, `rust` (`security-extended`) | push to main, PR opened/synchronize, `merge_group`, weekly, dispatch | yes (`CodeQL`) |
| CodeQL, staged java-kotlin | `codeql.yml` `analyze-java-kotlin` | `apps/android/` | push to main, weekly, dispatch | no |
| CodeQL, staged swift | `codeql.yml` `analyze-swift` | `apps/ios/` | weekly, dispatch | no |
| gitleaks | `secret-scan.yml` `gitleaks` | commit range (or full history) | push to main, PR opened/synchronize, `merge_group` | yes (`gitleaks`) |
| Dependency audit, per change | `ci.yml` `audit` | every tracked `bun.lock` tree, by scope (shipped vs tooling) | every code change; docs-only skips | via `ci-status` |
| Dependency audit, scheduled | `audit.yml` | the same `bun.lock` trees, plus the `audit-deadline` tracking issues | daily, dispatch | no |
| `bun audit`, `cargo audit`, `cargo deny` | `security-audit.yml` | JS and Rust dependency trees | daily; push/PR on manifests, lockfiles, `**/Dockerfile*`, `deploy/docker/**`; dispatch; skips release PRs | no |
| Trivy config scan | `security-audit.yml` `dockerfile-scan` | `Dockerfile.build`, `deploy/docker/Dockerfile`, and the `deploy/docker/` directory (3 Dockerfiles detected, 0 compose files — see gaps) | same as above | no |
| Trivy image scan | `security-audit.yml` `image-scan` | the `app`, `static` and `build` images | same as above | no |
| Trivy release gate | `release.yml` `docker-stable` | the exact release image, before anything is published | release dispatch on main | gates publish, not merge |
| Crypto guardrails (gate) | `ci.yml` `crypto-guardrails` | raw crypto-label literals; pinned-index snapshots against the merge base | every non-docs change | via `ci-status` |
| Crypto guardrails (warn) | `security-audit.yml` `crypto-guardrails` | `unwrap()`, non-`OsRng` RNG, hardcoded keys in the crypto crate | daily, dispatch | no |

Trivy gates: config scans fail on CRITICAL/HIGH misconfigurations; image scans
fail on fixable CRITICAL (any package) and fixable OS-package HIGH/CRITICAL;
the release gate fails on fixable CRITICAL/HIGH. CodeQL suites and exclusions:
`.github/codeql/codeql-config.yml`. Audit policy and the dated allowlist:
`scripts/ci/audit-policy.ts`, `.github/ci/audit-allowlist.txt`.

## Coverage gaps — recorded, not hidden

- **Kotlin (`apps/android/`) is not analysed today.** No released CodeQL extracts
  Kotlin 2.5.0 (#3911); the staged job is green without analysing, deliberately —
  `CODEQL_KOTLIN_GAP` + `scripts/ci/check-codeql-kotlin-support.ts` fail on an
  unrecorded/stale gap or a CodeQL pin move. #3917 proposes a mobsfscan stopgap;
  it is not shipped.
- **Swift (`apps/ios/`) is analysed weekly at most**, on macOS, `upload: never` —
  a staged configuration present on main but absent on PRs would neutralise the
  required `CodeQL` alert gate for every PR (see `codeql.yml`'s header).
- **Shell and SQL have no SAST** (120 shell files, 123 SQL); shellcheck runs only
  on the six ISO scripts (`iso-builder.yml`). Ansible and Helm get lint only:
  `ansible-lint --profile min` (`ci.yml`), `helm lint`/`template` (`helm-validate.yml`).
- **Dependency advisories gate no merge outside the Bun trees (#3921).** `ci.yml`
  `audit` reads only `bun.lock` files; Rust advisories are audited only by the
  unrequired `security-audit.yml`; nothing reads the two `Gemfile.lock` files or
  iOS `Package.resolved`.
- **Trivy scans 3 Dockerfiles and 0 compose files (#3920).** The "Docker Compose"
  steps scan `deploy/docker/` but detect only its three Dockerfiles (run
  50857805035); none of the 12 tracked compose files is read. The `sip-bridge`,
  `signal-notifier`, `scripts/iso-builder` and desktop SDK Dockerfiles are never
  scanned either.
- **C/C++ has no leg and no translation unit.** The two C-family files are headers:
  UniFFI-generated `packages/crypto/bindings/swift/LlamenosCoreFFI.h` and
  `apps/desktop/voice/sys/wrapper.h` (a bindgen surface for liblinphone).
  `scripts/check-codeql-languages.ts` (`ci.yml` `docs-guard`) fails if the required
  matrix loses a language, a staged language loses its job, or C/C++ source appears.

## Residual fail-open

`ci.yml` `crypto-guardrails`' raw-label scan ends in `2>/dev/null || true`: a grep
that errors (a renamed or missing source directory, a missing grep) yields an
empty result and a green step — a partial silent loss of coverage, tracked in
#3920. The `security-audit.yml` twin shows the fix: tolerate exit 1, fail on
exit ≥ 2. Every other scanner above was read for the same defect; the full
fail-open survey is in PR #3919.
