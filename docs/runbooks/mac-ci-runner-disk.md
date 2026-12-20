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

### Simulator boot migration stalls

A shard whose create step succeeds but whose boot step remains at `Waiting on
Data Migration` in `00LaunchServicesMigrator` is an infrastructure stall, not a
test verdict. Record the job's runner and simulator UDID, then inspect the
runner processes and `xcrun simctl list devices` before changing anything.

If that runner has a `Runner.Worker`, let its active job drain. Do not restart
its service or shut down and delete a booted device: the device may belong to
the active shard. If the cancelled job's orderly teardown already deleted the
stale device, no further cleanup is needed. A later shard on the same runner
reaching its XCUITest step proves that simulator creation and boot are healthy
again.

Once the runner is idle, remove only a stale job-owned UDID that still remains,
then restore and verify missing runner processes with the existing commands:

```sh
bash scripts/ci/mac-runner-disk-guard.sh delete-sim <job-owned-udid>
xcrun simctl delete unavailable
bash scripts/ci/mac-ci-work-volume.sh runner-health
bash scripts/ci/mac-ci-work-volume.sh runner-start
bash scripts/ci/mac-ci-work-volume.sh runner-health
```

`runner-start` starts only installations without a `Runner.Listener`; it does
not interrupt a running installation. Finish with the real smoke job from the
acceptance procedure above. Requeue the original change only after the stale
UDID is absent, runner health passes, and successful simulator create, boot,
and delete evidence exists. Keep the recovery generic in public reports: no
account names, local paths, or other host internals.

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

## How many runners one Mac sustains (measured 2026-12-18: four)

The runner count on a single Mac is a capacity decision with a measured answer, not a
number to raise because the hardware allows it. Each host is sized on its own; the
measurement below transfers only to a host that provides the per-runner resources in
the next list. It is from one Apple-silicon Mac with one internal disk (no CI work
volume), Spotlight indexing disabled, one iOS 27.3 runtime and one Xcode, running
full-tier `ios-e2e` groups (`ios-build-test`, `ios-e2e / build (mac)`, four `ui`
shards).

Per concurrent `ui` shard (one runner), the measured peak demand was:

- **CPU:** about 1.75 cores busy on average over the shard, with a start-up burst: when
  every shard's `xcodebuild` starts in the same few seconds the CPU is fully busy for
  those seconds, then settles. Provision about two cores per runner. Fewer cores do not
  fail a job, they stretch shard time, which is what the staged check below measures.
- **Memory:** at most about 3 GiB in use per shard, an upper bound that includes each
  shard's share of the operating system's own baseline. Provision about 3 GiB per runner
  and keep free memory above about 80% while the shards run; the compressor holding
  about 3 GiB in total and swap staying at 0 MiB is the healthy picture. Growing swap
  means the host is over its count.
- **Disk:** about 5 GiB per shard, in line with the guard's per-job budget (the figures
  in [Storage layouts and disk semantics](#storage-layouts-and-disk-semantics)): four
  concurrent shards took the volume down about 21 GiB at the low point and it returned
  within about 5 GiB of where it started once they finished. The refusal floor the guard
  derives is that 5 GiB per concurrent job plus a 2 GiB agent reserve, once, on the
  volume `_diag` is on (12 GiB for two jobs, 22 GiB for four on an internal-only host).
  The floor is the minimum free space to *start* a job; the host must also hold the
  runtime, Xcode and caches that are there before any job starts.

These are peaks from one measured run, not a guarantee; the staged check below is how a
host proves its own count.

| runners | what ran | wall | `ui` shard time | notes |
|---|---|---|---|---|
| 2 | one full group, nothing else competing (a merge-group run) | ~72 min | 29.2-31.3 min | two waves of two shards; `ios-build-test` 8.3 min, `build (mac)` 8.8 min |
| 4 | one full group (a `workflow_dispatch` of `ci.yml` on the default branch) | 43 min | 29.8-31.2 min | all four shards in one wave, first attempt, 303 tests executed, 0 failures, no infrastructure retry |

Going from two to four runners removed the second wave and did not slow a single
shard: the shard cost is the same ~31 min whether two or four run at once. A full
group costs about 130 runner-minutes, so N runners drain a group in roughly
`8.8 + 130/N` minutes when nothing else is queued. During the four-shard wave, 84
samples at 20 s: CPU idle averaged 50% (0% only in the first seconds, when four
`xcodebuild` processes start together), memory free stayed at or above 83%, the
compressor held at most 2.9 GiB, swap stayed at 0 MiB, and the internal disk dipped
about 21 GiB at its low point and returned to within about 5 GiB of its starting
level. Afterwards there were no
leftover `ios-e2e-*` simulators, no PostgreSQL process and no listener on a runner's
slot ports, and every runner was online and idle.

What the count was **not** shown to do: a fifth or sixth runner. That needs its own
stage (below) and has not been measured; do not add runners on the strength of the
table above.

### Adding a runner to a host

Everything a job writes is already per runner: the backend and PostgreSQL ports come
from the runner name's trailing number (`NATIVE_BACKEND_PORT=3100+N`,
`NATIVE_BACKEND_PGPORT=5500+N`, valid for N = 1..50), the checkout and `RUNNER_TEMP`
live in the runner's own `_work`, the Rust toolchain in `~/.ci-rust/<runner name>`
(#3115), and each shard creates its own simulator. So a new runner needs only:

1. Extract the same runner release into `~/actions-runner-<prefix>-N` (the `MAC_CI_RUNNER_GLOB` pattern must match it) (never copy a
   configured directory: it carries `.credentials`).
2. `config.sh --unattended --labels ios-e2e --name <prefix>-N` with a repository
   registration token. Pass the token on stdin or as `ACTIONS_RUNNER_INPUT_TOKEN`,
   never as an argument, and never print it. `config.sh` and `env.sh` rewrite `.path`
   from the calling shell's `PATH`: copy a working runner's `.path` over it **after**
   `config.sh` runs, or the runner finds no `node`.
3. `./svc.sh install` writes the LaunchAgent; load it into the same login domain as
   the other runners (`launchctl bootstrap gui/<uid> <plist>`). It is not started
   by `install`, and a registered runner whose service is not loaded takes no job,
   so register first, check, then load.
4. Check, as that runner's environment (`env -i PATH="$(cat .path)" ...`): `xcodegen`,
   `xcbeautify`, `node`, `xcrun simctl list runtimes`, a throwaway simulator that
   creates and boots, and that its two slot ports are free.
5. Put `MAC_DISK_CONCURRENT_JOBS=<total runner count on this host>` in **every**
   runner's `.env` on that host (the guard derives each volume's refusal floor from that figure
   and defaults to 2, so the 12, 5 and 7 GiB floors above scale with it), and restart
   the older runners while they are idle so they read it. Never lower a floor to make
   a larger count fit: confirm `bash scripts/ci/mac-runner-disk-guard.sh report` shows
   every write volume above its new floor, and let the host count stay at the last
   proven figure when it does not.

Do this only while no job is running or queued on the pool: a registration is cheap,
but the first job the new runner takes is real work. Back out in the reverse order:
remove the `ios-e2e` label, unload the service, `config.sh remove` with a removal
token.

### The next stage, if one is wanted

Add one runner at a time. Dispatch two `ci.yml` runs together (eight shards for the
new slot count), and compare shard time with the ~31 min above. If shards stay near
31 min the extra slot is real capacity; if they slow past about 35 min, or memory
free, swap or the compressor move, the host is the limit and the count goes back to
the last proven one. Record the samples and run ids here, as above.
