# Self-hosted macOS iOS runners: provisioning and disk operations

Use this runbook for one or more persistent macOS runner hosts. Examples use
placeholders: substitute the self-hoster's own SSH aliases, account, runner
names, volumes, repository, and registration token. Each host and runner
installation is independent; never share a work image between hosts.

## Prerequisites and registration

For each `<mac-ci-host-1>`, `<mac-ci-host-2>`, and so on, provide:

- an ARM64 macOS host and an unprivileged `<runner-account>`;
- Xcode and simulator runtimes matching the workflows that will run there;
- SSH access for the operator and a current checkout of this repository; and
- one separate GitHub Actions runner installation per `<runner-name>`, with
  isolated `_work`, diagnostics, caches, and service state.

Follow [GitHub's current runner instructions](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/adding-self-hosted-runners)
to obtain the runner package and a short-lived registration token. Register each
installation for `https://github.com/<owner>/<repo>` with the labels
`self-hosted, macOS, ARM64, ios-e2e`. For example, from that installation
directory as `<runner-account>`:

```sh
./config.sh \
  --url 'https://github.com/<owner>/<repo>' \
  --token '<registration-token>' \
  --name '<runner-name>' \
  --labels 'self-hosted,macOS,ARM64,ios-e2e' \
  --unattended
mkdir -p _work
```

Registration does not create `_work` before its first job. Create the runner's
standard empty workspace directory now so the existing discovery includes the
fresh installation; cutover can then move it before any job writes there.

Never commit or paste a real registration token into the repository, an issue,
or a pull request. Use GitHub's current service setup for the runner account.
A loaded LaunchAgent or a successful `svc.sh` exit is not proof of a running
runner. From the repository checkout, use the existing process checks:

```sh
bash scripts/ci/mac-ci-work-volume.sh runner-health
bash scripts/ci/mac-ci-work-volume.sh runner-start
```

`runner-health` requires a `Runner.Listener` for each configured installation.
`runner-start` starts only installations without one and checks again.

## Security invariants

Provisioning preserves the existing workflow and host boundaries:

- The fork-PR refusal is the literal first step before checkout on every
  self-hosted Mac job. GitHub's fork approval policy and the workflow check are
  complementary; neither weakens the other. Never execute fork-PR code on a
  persistent runner.
- No passwordless sudo is required. Do not use process-group kills, touch
  another account's files or processes, or interrupt a runner service while a
  job is in flight.
- Bun temporary files and `BUN_INSTALL_CACHE_DIR` remain isolated under each
  job's `RUNNER_TEMP`. Each runner owns its Rust state through
  `bash scripts/ci/mac-rust-toolchain.sh setup`; see
  `docs/runbooks/mac-ci-runner-rust.md` for diagnosis and repair.
- `actions/cache` entries use absolute paths under `github.workspace`. A
  symlinked `_work` has both a link name and a resolved name. A cwd-relative
  cache path can consequently resolve against one runner and be relativised
  against another runner's link path, restoring into the wrong workspace.

This runbook documents existing behavior; provisioning does not require or
authorize workflow changes.

## Storage layouts and disk semantics

The job-start authority is `scripts/ci/mac-runner-disk-guard.sh`. It follows
runner temporary, workspace, diagnostics, and CoreSimulator paths and measures
every real volume to which a job writes. Use `df` for free-space verdicts, never
`du`: APFS block sharing and sparse images make directory sizes misleading.

Two layouts are supported:

- **Internal-only:** each runner's `_work`, CoreSimulator devices, swap, and
  runner `_diag` share the host volume. With the guard's current two-concurrent-
  job defaults, its derived refusal floor is **12 GiB** on that volume.
- **Split work-volume:** `_work` and CoreSimulator devices use an APFS
  sparsebundle mounted as `/Volumes/<ci-work-volume>`; the image is stored on
  `/Volumes/<scratch-volume>`. Swap and `_diag` stay on the host volume. With
  current two-job defaults, the derived refusal floors are **5 GiB** on the host
  volume and **7 GiB** on the CI work volume.

These are the guard's current defaults, not watchdog settings. Actual host
requirements and operator overrides can differ. The authority for a real host
is:

```sh
bash scripts/ci/mac-runner-disk-guard.sh report
```

Its `free on … refuse below … warn below … floor is …` lines identify every
measured volume, its consumers, refusal floor, and warning band. Each is paired
with a `disk-guard-expected:` declaration, and the disk section ends with
`disk-guard-report: complete` only when every expected path and measurement
resolved. An installation without `_work` has never run a job and is skipped;
a present or dangling `_work` makes it active. A missing `_diag`, dangling or
unstatable `_work`, or other unmeasurable active write path makes `report` exit
nonzero with `disk-guard-report: invalid`. The default warning band is the
volume's floor plus the guard's configured margin.

### Why launchd verification is required

An SSH shell can have removable-volume access that the runner service lacks.
Runner self-updates can also invalidate a privacy grant tied to a particular
runner binary. An interactive `touch` therefore does not prove that a launched
runner can use a volume. The work-volume script's `verify` performs the required
read, write, and execute proof from a launchd-started process. Do not prescribe
broad shell Full Disk Access as a substitute.

## Provision a split work-volume

Run these commands as `<runner-account>` from a current repository checkout on
the target Mac. No sudo is needed. Where local names differ, set the existing
`MAC_CI_WORK_*` overrides explicitly; for example:

```sh
export MAC_CI_WORK_VOLNAME='<ci-work-volume>'
export MAC_CI_WORK_MOUNT='/Volumes/<ci-work-volume>'
export MAC_CI_WORK_IMAGE_DIR='/Volumes/<scratch-volume>/ci-work'
export MAC_CI_RUNNER_GLOB="$HOME/actions-runner-ios-*"
```

Inspect first, then provision in this order:

```sh
bash scripts/ci/mac-ci-work-volume.sh status
bash scripts/ci/mac-ci-work-volume.sh create
bash scripts/ci/mac-ci-work-volume.sh attach
bash scripts/ci/mac-ci-work-volume.sh install-agent
bash scripts/ci/mac-ci-work-volume.sh verify
bash scripts/ci/mac-ci-work-volume.sh cutover
```

- `create` is **one-time** and refuses to overwrite an existing image. Never
  reformat or recreate an image to solve an attach or mount error.
- `attach` is idempotent. `install-agent` installs the existing attach support;
  retain its cadence and backoff. Attach diagnostics report observations,
  command exit statuses, and underlying command errors, not guessed causes.
- Run `cutover` only while every affected runner, simulator, and build is idle,
  and only after a disk guard that understands split volumes is on `main`.
  Jobs use the guard from their own checkout.
- Cutover and rollback preserve the existing refusals for a busy runner job, a
  booted simulator, or a running `xcodebuild`. They copy before linking, refuse
  an unexpected or dangling link, and never overwrite an existing image or
  registration. They do not signal processes.

Install the existing hourly CI-owned reclaim support separately:

```sh
bash scripts/ci/mac-runner-disk-guard.sh install-timer
```

Reclaim uses the guard's existing age and ownership rules. It never treats
another account's files or an active job's data as reclaim candidates, and its
cadence is unchanged by provisioning.

## Acceptance and routine operations

On every host:

1. Check `bash scripts/ci/mac-ci-work-volume.sh status` and `df` against every
   runner's intended `_work`, simulator, diagnostics, and temporary locations.
2. Run `bash scripts/ci/mac-runner-disk-guard.sh report` and account for every
   write volume, consumer, floor, and warning band.
3. Run a real smoke job. It must print `write paths OK` and `disk headroom OK`
   for the applicable host and work volumes, create and delete its simulator,
   and leave no job-owned simulator behind. Keep host refusal messages distinct
   from PR and test failures when reporting the result.
4. Finish with `bash scripts/ci/mac-ci-work-volume.sh runner-health`.

For attach or reclaim failures, retain the exact observation and underlying
command error. Do not infer a cause from a mount name or a successful SSH
command alone. Reclaim only CI-owned paths under the guard's existing rules.

### Rollback and lost-image recovery

Return an idle split installation to internal-only storage with:

```sh
bash scripts/ci/mac-ci-work-volume.sh rollback
bash scripts/ci/mac-ci-work-volume.sh runner-health
bash scripts/ci/mac-ci-work-volume.sh runner-start
```

Plain `rollback` is the normal reversible operation and preserves its busy-job,
booted-simulator, `xcodebuild`, dangling-link, and no-overwrite refusals.

Use `rollback --discard-missing` only when the image is provably lost for good.
The existing recovery refuses unless every link target is absent, no image file
exists at the configured location, and no affected job is running. Only then:

```sh
bash scripts/ci/mac-ci-work-volume.sh rollback --discard-missing
bash scripts/ci/mac-ci-work-volume.sh runner-start
```

This replaces each dangling link with an empty real directory and discards the
former checkout and simulator state. It is not a remedy for a detached or
unmounted image that still exists.

## Multi-host watchdog monitoring

`orchestrator/bin/llamenos-fleet-watchdog` runs the reviewed checkout's
`scripts/ci/mac-runner-disk-guard.sh report` once per configured host by
streaming the script over SSH as `bash -s report`; no remote checkout path is
needed. It evaluates every complete per-volume measurement using that line's
own warning value, refusal floor, and floor consumers. Monitoring is read-only:
the watchdog never runs reclaim, admission gates, image operations, cutover,
rollback, or installers.

Machine-local environment uses generic SSH aliases, for example:

```sh
export WATCHDOG_MAC_HOSTS='<mac-ci-host-1> <mac-ci-host-2>'
export WATCHDOG_SSH_CONNECT_TIMEOUT='15'
export WATCHDOG_MAC_REPORT_TIMEOUT='120'
```

`WATCHDOG_MAC_HOSTS` is a whitespace-separated list and defaults to `mac` when
unset, preserving the single-host default. The effective list must contain at
least one alias; empty or whitespace-only configuration is unhealthy and
performs no SSH checks. `WATCHDOG_SSH_CONNECT_TIMEOUT`
bounds each SSH connection and defaults to 15 seconds.
`WATCHDOG_MAC_REPORT_TIMEOUT` bounds the whole per-host report, including its
CI-owned directory walks, and defaults to 120 seconds.

An unreachable host, timeout, empty report, absent completeness declaration,
omitted expected measurement, or malformed, non-numeric, or incomplete
measurement fails closed and names the alias. The watchdog requires every
`disk-guard-expected:` mount to have a complete measurement before accepting the
report. Every host is attempted even after another fails; all failures are
aggregated before the single repair-dispatch decision. Repair evidence is
delimited per host and contains the guard report or bounded connection/report
error used for the verdict. A healthy host never cancels another host's failure.
