# CI Mac: where iOS build data lives, and why

The Mac that hosts the self-hosted `ios-e2e` runners (two runners, registered
names ending in `-1` and `-2`) has two physical disks and one disk image:

| Volume | Size | What it holds |
|---|---|---|
| `/System/Volumes/Data` (internal disk) | the internal disk's capacity, shared with other accounts | the OS, swap, the runner installs and their `_diag`, other accounts' files |
| `/Volumes/CIScratch` (external USB SSD) | large; mostly free | **out-of-CI builds started over ssh**, migrated caches and worktrees, and the file that backs the CI work volume |
| `/Volumes/CIWork` (a 300 GiB **sparsebundle** hosted on CIScratch, APFS) | 300 GiB cap, occupies only what is written | **what CI jobs write**: each runner's `_work` and the CoreSimulator device set |

The internal volume rested at 18-21 GiB free on 2026-11-14 and at 11 GiB on
2026-11-16 (95% full, almost all of it the operator's and other accounts' data).
Every iOS job refuses to start when a volume it writes to is below **that
volume's floor**: the sum of what two concurrent jobs put on it, plus 2 GiB for
the agent's `_diag` where that lives (`scripts/ci/mac-runner-disk-guard.sh`,
"THE THRESHOLD"; #1665):

| layout | internal floor | CI work volume floor |
|---|---|---|
| everything on the internal disk (before 2026-11-14) | 12 GiB (2 x 5 GiB per shard + 2) | not measured |
| `_work` and the device set on CIWork (now) | **5 GiB** (2 x 1.5 GiB swap + 2) | **7 GiB** (2 x 2.5 device data + 2 x 1.0 build products) |

Until 2026-11-16 the guard held every volume to 12 GiB, so after the cutover it
refused jobs on the internal disk's number for bytes that no longer land there.

## The layout, and how it got there

Before 2026-11-14 every byte a CI job wrote landed on the internal volume, and the
runbook's rule was "CI's build data stays internal". That rule had a real
reason (below) and it still holds for the SSD **itself**. The CI work volume is the
way to use the SSD's capacity without breaking it.

```
~/actions-runner-ios-N/_work   ->  /Volumes/CIWork/actions-runner-ios-N/_work
~/Library/Developer/CoreSimulator/Devices -> /Volumes/CIWork/CoreSimulator/Devices
~/actions-runner-ios-N/_diag       stays internal   (the agent's own log; see below)
swap (/System/Volumes/VM)          stays internal   (macOS owns it)
```

### Why CI cannot use the SSD directly

Measured 2026-11-05 and again **2026-11-14**:

1. **macOS TCC "Removable Volumes" blocks the runner service.** The user TCC
   database has a `kTCCServiceSystemPolicyRemovableVolumes` row for
   `$HOME/actions-runner-ios-1/externals/node20/bin/node` (the runner account's home) with
   `auth_value 0` (**denied**). A process started by launchd
   (`launchctl submit`, the same kind of context the runner's `runsvc.sh`
   LaunchAgent gives its children) gets `Operation not permitted` from `ls` and
   `touch` on `/Volumes/CIScratch`. The same commands work from an ssh session, so
   every interactive check looks healthy. On 2026-10-21 a DerivedData symlink onto
   the drive wedged the runner's disk guard in `opendir()` for 36 minutes per job.
2. **A grant would not last.** TCC keys on the binary, and the runner self-updates
   into a new `externals.<version>/node<N>` directory (it moved to
   `externals.2.338.2/node24` on 2026-11-03 and the `node20` row stopped
   matching). A grant is also made in System Settings or by MDM, never over ssh.
3. **launchd starts the runners at login, and nothing guarantees an external mount
   is ready first.**

### Why the disk image works, with the measurements

TCC gates the SSD's own volume. A sparsebundle **file** on it, mounted as a disk
image, is a different volume, and the very process that is refused on CIScratch
uses it freely. Measured 2026-11-14 from a `launchctl submit` job (the runner's
situation, not an ssh shell):

| From a launchd-started process | Result |
|---|---|
| `ls`, `touch` in `/Volumes/CIScratch` | `Operation not permitted` (the control) |
| write, read back, `dd` 200 MB (~400 MB/s), exec a script on the mounted image | all succeed |
| `hdiutil attach <image on CIScratch>` | succeeds: the attach is done by the disk-image daemon, not by the caller |
| the same, from the real runner: the `-2` runner ran a job with `RUNNER_TEMP`, the checkout and the device set on `/Volumes/CIWork` | the job's checkout, guard and build ran (see "Verified with a real job") |

So nothing needs a TCC grant, and a runner self-update changes nothing. The
trade is one more thing that must be attached.

### What happens when the image is not attached

- `_work` and the device set dangle. The runner cannot create a workspace through
  a dangling link, and `/Volumes` belongs to root, so nothing is created on the
  boot volume behind anyone's back. The job fails at once.
- If a job does start, the guard refuses it as `disk-guard-wrong-volume` and says
  "the CI work volume's disk image is not attached". It is labelled "NOT A TEST
  FAILURE AND NOT THIS PR'S FAULT" like every other host refusal.
- `org.llamenos.ci-work-attach` (a LaunchAgent, `RunAtLoad` + every 60 s) attaches
  the image again. Measured: detached by hand, back in ~55 s. Its log is
  `~/.llamenos-mac/ci-work-attach.log`.
- If the SSD itself drops (its past drops were thermal: keep the enclosure out of
  the mini's exhaust; read `/usr/bin/log show`, since zsh's `log` builtin shadows
  it), in-flight jobs fail, the image detaches, and everything returns within a
  minute of the SSD coming back.
- **Reboot.** There is no `/etc/fstab`. macOS mounts the SSD's APFS volume on its
  own (its `/Volumes/CIScratch` entry is dated the last boot). The attach agent
  starts at login, as the runner LaunchAgents do, so for a short window after login
  jobs can find the image absent and refuse. Nothing needs doing by hand.

### The image is attached but the volume will not mount (2026-12-03)

Symptom: `hdiutil info` lists `CIWork.sparsebundle`, `diskutil apfs list` shows a
healthy container (321.9 GB ceiling, 7 GB used, volume `CIWork`) with
`Mount Point: Not Mounted`, `diskutil mount readOnly /dev/disk9s1` says only
`Volume on disk9s1 failed to mount`, and both runners' `_work` sit on the internal
volume while the SSD has most of its space free.

What it was, from the host (times are the host's local clock, EST, UTC-5): a **stale
attachment**. The image was attached on 12-01 at 21:42, nine seconds after the SSD
appeared. At 12-02 00:04:44 diskarbitration logged `removed disk` for the SSD's
`disk6`/`disk7`; `hdiejectd` queued an unmount and eject of the image's `disk9`/`disk8`,
but the `diskimages-helper` process survived, still running 36 hours later. Its two
backing-file descriptors were `(revoked)` in `lsof -p`; `/usr/bin/log show` had
`flushBand: F_FULLSYNC failed ... band_res=9` (EBADF) from that process from 00:04:54 on
and `(IOStorageFamily) disk9: 0xc005` from the kernel; `dd if=/dev/rdisk9 count=1`
returned `Input/output error` and `fsck_apfs -n` could not read the container
superblock (`fd_dev_read_helper ... error 5`). When the SSD came back it was a *new*
`disk6`/`disk7`, and a mount of the old attachment could not read a block. `diskutil
apfs list` and `diskutil info` answered from storagekit's cache of the container as it
had been, which is why they read healthy. The bands on the SSD were never the problem: a
plain `hdiutil detach /dev/disk8` (no `-force`; the volume was not mounted) and a fresh
attach mounted it at once with its 6.5 GiB intact.

What it is **not**: the old agent's logged "the SSD is not mounted yet, or
/Volumes/CIWork is claimed by another volume" (the SSD was mounted and nothing claimed
the path), and not corruption. Do not reformat or recreate the sparsebundle for this
symptom; look at `lsof -p <diskimages-helper pid>` for `(revoked)` and at a raw read of
the container first. The agent now does exactly that detach-then-attach by itself.

## What enforces it

- **The disk guard measures every volume a job writes to, and checks that it
  does.** `mac-runner-disk-guard.sh guard` runs at the start of `ios-e2e / build
  (mac)` and `ci.yml`'s `ios-build-test`. It resolves `RUNNER_TEMP` (DerivedData,
  build products), `RUNNER_WORKSPACE` (the checkout), the runner's `_diag` (the
  write that crashed the agent in #1665) and the CoreSimulator device set, **follows
  symlinks**, and holds each distinct volume to its own floor (above): what the
  paths landing on it cost, never one number for all. The internal volume is
  always one of them (swap, `_diag` and the CoreSimulator caches are there). The
  hang fallback in `ios-e2e.yml` is the same computation (`guard.sh gate`: df
  only, nothing walked). The refusal names which volume is short
  (`disk-guard-verdict: refused ... volume=/Volumes/CIWork`). Nothing assumes the
  layout above: a job whose `RUNNER_TEMP` is on the internal disk is measured on
  the internal disk.
- **A path the runner cannot even `stat` is refused** (`disk-guard-wrong-volume`)
  before anything walks a directory. That is TCC on the SSD itself, or a link to an
  unattached image. The workflow's hang fallback only runs after the guard has
  printed `write paths OK:`, and then reads the tighter of the host volume and
  `RUNNER_TEMP`'s.
- **`find` does not follow a symlink argument.** With the device set on the image,
  `find "$SIM_DEVICES" -type d` examines only the link and prints nothing, so every
  leaked simulator would go unreclaimed while the log said "nothing CI-owned left
  to reclaim". The guard, the `ios-e2e` sweep step and the host sweep script use
  `find -H`; the selftest reproduces the trap as a control and proves the fix.
- **Every Xcode invocation in CI passes `-derivedDataPath` under `RUNNER_TEMP`**,
  and the runner empties `RUNNER_TEMP` between jobs.
- **A delete counts only when the path is gone afterwards** (#2566). On
  2026-11-07 `/Volumes/CIScratch` returned `EINTR` on unlink while still mounted.
  The reclaim logs `delete FAILED — ... is still on disk: <error>` for such a path,
  counts none of its space as freed, and carries on. The gate always decides on
  measured `df`. APFS frees space asynchronously, so a good delete can leave `df`
  flat for a moment; reclaim reports that as a lag, never as a failure.

## Operating the volume (`scripts/ci/mac-ci-work-volume.sh`)

Run on the Mac from an ssh session. No `sudo`.

```sh
bash scripts/ci/mac-ci-work-volume.sh status          # what exists, what is attached, where each link points
bash scripts/ci/mac-ci-work-volume.sh create          # once: the sparsebundle on the SSD
bash scripts/ci/mac-ci-work-volume.sh attach          # idempotent
bash scripts/ci/mac-ci-work-volume.sh install-agent   # keep it attached across logins and drops
bash scripts/ci/mac-ci-work-volume.sh verify          # prove a LAUNCHD-started process can use it
bash scripts/ci/mac-ci-work-volume.sh cutover         # move _work and the device set onto it
bash scripts/ci/mac-ci-work-volume.sh rollback        # and back
bash scripts/ci/mac-ci-work-volume.sh rollback --discard-missing   # the volume is LOST for good (see below)
bash scripts/ci/mac-ci-work-volume.sh runner-health   # assert a Runner.Listener process exists per install
bash scripts/ci/mac-ci-work-volume.sh runner-start    # kickstart the ones without, and assert they came up
bash scripts/ci/mac-ci-work-volume.sh selftest        # all of it against stubs; runs anywhere
```

- `cutover` and `rollback` refuse while a job could be using what they move: a
  `Runner.Worker` under *any* runner install, a booted simulator, a running
  `xcodebuild`. They never signal a process and never touch a runner's
  registration. They copy before they link, refuse a link that already points
  somewhere else, and name a removal that did not happen. `cutover` runs `verify`
  first, so a volume the runner's kind of process cannot use is never linked.
- **The volume is gone for good** (the SSD did not come back after a reboot: absent
  from `diskutil list` and `system_profiler SPUSBDataType SPThunderboltDataType`).
  A plain `rollback` refuses, correctly, when the image merely needs attaching, so it
  cannot help here: `_work` dangles and the iOS gate stays down until the merge
  queue's `check_response_timeout_minutes` expires. Run
  `rollback --discard-missing` instead. It proceeds only when **every** link target
  is provably absent, **no** image file exists on the SSD path (an image that exists
  can be attached, so it is not lost) and no job is running; otherwise it refuses and
  changes nothing, so a partially attached volume is never guessed at. It replaces each
  dangling link with an empty real directory and prints one `DISCARDED:` line per link;
  what they held is lost (the next job re-checks out, CoreSimulator starts empty).
  Then `runner-start`. Reattaching or recreating the SSD is a separate job; once it
  is back, `create`, `attach` and `cutover` as before.
- **Do not trust `svc.sh start` or `launchctl list` for "is the runner up".**
  `svc.sh start` can print `Load failed: 5: Input/output error` then
  `Started: - 0 <label>` (a `-` PID) and exit 0; `launchctl list` shows the agent
  loaded with `-` and last exit 0. `runner-health` checks the process table for a
  `Runner.Listener` under each install and exits 1 naming those without one;
  `runner-start` does `launchctl kickstart -k gui/<uid>/<label>` (the label comes from
  the install's `.service` file) and then asserts the process exists.
- **The attach agent states what it observed, and does not guess.** Each failed run
  logs the command it ran, its exit status and its output verbatim, plus the
  mount-table facts it read, and never a cause it did not establish. It exits 1 when
  the volume is not mounted (launchd's last exit is not a permanent 0), logs runs
  1, 2, 4, 8, ... and hourly rather than one line a minute, writes an `ALERT:` line at
  the 5th consecutive run naming `rollback --discard-missing`, and keeps
  `~/.llamenos-mac/ci-work-attach.failing` (runs, first failure, attach attempts,
  epoch of the last attempt, the last result) which `status` reports. What it does:
  - the SSD's own volume (`/Volumes/CIScratch`) is absent from the mount table: no
    attach is made (there is nothing to attach from) and the run says so;
  - the image is already in `hdiutil info` but not mounted: it is **never attached a
    second time**. A 4 KiB read of the container node tells a dead attachment from a
    live one. If the read fails, a plain `hdiutil detach` (no `-force`; it moves no
    data) clears it and the same run attaches afresh. If the read works,
    `diskutil mount <volume node>` is run and its own error is logged;
  - after 5 failed attach attempts it attempts at most every 15 minutes, still
    exiting 1 and still counting each run.
  Re-run `install-agent` to pick up a new wrapper on a host that already has one: the
  wrapper is generated, and a host keeps the one it was installed with (the host this
  section was written about had run the pre-backoff wrapper for weeks).

- **Order: cut over only after the guard that understands this layout is on
  `main`.** A job's guard comes from its own checkout. One that predates this
  change demands every write path be on the internal volume and refuses a job
  whose `_work` is not, with the `disk-guard-wrong-volume` label and no test
  failure, cleared by rebasing. Merge-group runs build from `main` plus the PR, so
  after the merge they are all current.
- `~/actions-runner-ios-3` and `-4` are configured installs with no `_work` and no
  registration (four shards on this host completed zero tests in 20 minutes);
  `cutover` skips an install that has never run a job.
- The image is a **cap, not a reservation**. 300 GiB is far above the floor and
  far below the SSD. If `CIWork`'s own free space ever matters, `hdiutil resize`
  grows it while detached.

## Out-of-CI builds (workers and people over ssh)

Unchanged. `scripts/ios-build.sh` (`bun run ios:build|ios:test|ios:uitest`) and
`scripts/test-ios.sh` source `scripts/lib/ios-build-data.sh`, which puts DerivedData
and result bundles on `/Volumes/CIScratch/llamenos-ios-build/` with an explicit
`-derivedDataPath`, refuses when CIScratch is not a real mount point (no silent
fallback to the internal disk), and gates on 20 GiB free on the filesystem it writes
to. ssh sessions can reach CIScratch; the runner cannot, which is why this path and
the CI path differ. Raw `xcodebuild` over ssh without `-derivedDataPath` still writes
the internal default location.

| Variable | Default | Meaning |
|---|---|---|
| `IOS_BUILD_DATA_VOLUME` | `/Volumes/CIScratch` | mount point that must be mounted |
| `IOS_BUILD_DATA_ROOT` | `$IOS_BUILD_DATA_VOLUME/llamenos-ios-build` | where build data goes |
| `IOS_BUILD_DATA_MIN_FREE_GIB` | `20` | free-space floor on the build-data filesystem |

Inside a GitHub Actions job the default root is `$RUNNER_TEMP/llamenos-ios-build`.

## What happens when CIScratch is not mounted

| Who | Effect | How loud |
|---|---|---|
| CI (`ios-e2e`, `ios-build-test`) | **jobs fail until it returns.** The CI work volume's image lives on it, so with the SSD gone the image detaches | `disk-guard-wrong-volume ... disk image is not attached`, or a job that cannot create its workspace |
| `bun run ios:*`, `scripts/test-ios.sh` | refused before xcodebuild starts | `[ios-build-data] REFUSED: the build-data volume /Volumes/CIScratch is not mounted …` |
| `bun run ios:status` | prints the same reason and continues | `build/test/uitest will refuse until this is fixed` |
| Old October symlinks (`~/.tart`, some `~/projects/*`, `~/.worktrees/*`) | dangle | do not delete a dangling link; reattaching the drive restores it |

This is a real dependency CI did not have before: **the iOS gate now depends on the
external SSD being present.** The alternative on the same disk is the internal
volume's 18-21 GiB, which refuses jobs whenever two siblings run. `rollback` returns
CI to internal-only in one command.

## If someone wants CI to use CIScratch with no image

That is an operator decision and a TCC change cannot be made over ssh. It would
need Removable Volumes (or Full Disk Access) granted to the binary launchd starts for
each runner and to every one that replaces it after a self-update, runner
LaunchAgents that wait for the mount, and the guard's write-path check will measure
it like any other volume. Granting it to `/bin/bash` would give every script on the
box full disk access. Do not. The image makes all of this unnecessary.

## Headroom arithmetic

### 2026-11-13/14, before the CI work volume

The 12 GiB refusal on #2756's `ios-compile-check` was the guard working, and it
was **not a leak**. Idle free space was 15.6 GiB; at the moment of refusal the
volume showed 193 GiB used, against 188 GiB idle, because the sibling runner had a
booted `ios-e2e-*` shard in flight. A running shard held ~5 GiB (device data
2.06 GiB, build products, swap growth) that its teardown returned. So the floor was
crossed whenever **idle free < 12 GiB + ~5 GiB per sibling job running**:

| idle free | refused when |
|---|---|
| 15.6 GiB | one sibling shard is mid-run |
| 17.7 GiB (after removing a merged worktree) | two siblings are mid-run |

**What filled the internal volume** (not CI's, so not the guard's to delete):

| Item | Size (`du`, informational) | Owner |
|---|---|---|
| `~/.worktrees/fleet-ios-2303` | 3.8 GiB | an iOS fleet worker; removed 2026-11-14. Nothing tears these down on the Mac. The guard DENYs `~/.worktrees` on purpose |
| other accounts' personal data | 12 GiB | not CI's. **Not touched** |
| `~/projects/llamenos-bundle-ios-{conv,call-note,invite}` | 2.6 + 1.7 + 0.1 GiB | October worker clones, two with no `.git` |
| `~/projects/llamenos` | 2.5 GiB | 586 commits behind main, dirty |
| `~/.bun/install/cache` | 5.9 GiB | package cache; APFS clones may make deleting it free less than `du` says |
| Docker Desktop | 4.4 + 2.1 GiB | |
| `/Library/Updates` | 2.0 GiB | a downloaded macOS update (needs the operator) |

Since #3312 the CI jobs on this host no longer read or write `~/.bun/install/cache`:
each exports `BUN_INSTALL_CACHE_DIR=$RUNNER_TEMP/bun-cache` and installs with
`cache: isolated` (`.github/actions/bun-install`), so the cache is emptied with the
rest of `RUNNER_TEMP` between jobs. bun does not re-check a cached package against
the lockfile, so a cache that outlived a job would hand the next job an unverified
package. Anything still in the home cache is the operator's own and safe to delete.
Each Mac job now downloads the locked tree itself (about 10-40 s, bounded and
retried by `scripts/ci/bun-install-bounded.sh`).

### 2026-11-14, with the CI work volume

Measured by `df -k` on the Mac, never `du` (APFS block sharing makes `du` lie by
GiBs). Both runners idle unless stated.

| Moment (UTC) | `/System/Volumes/Data` free | `/Volumes/CIWork` | `/Volumes/CIScratch` free |
|---|---|---|---|
| 15:27 before: runners on the internal disk | **18.5 GiB** | not created | (most of the SSD) |
| 15:30 after cutover, idle | **20.9 GiB** (+2.4) | 293 GiB free of 300 (6.6 GiB held) | |
| 15:35-15:50 two `ui` shards booted, `build` done | 19.54-19.62 GiB | 12.5 GiB used at peak | |
| 15:55 shards done | 19.64 GiB | 4.9 GiB used (warm checkouts, toolcache) | |
| 16:05 after `rollback` (see below) | 14.5 GiB | 5.1 GiB used (stale copies, refreshed by the next cutover) | (most of the SSD) |

What two concurrent shards cost the **internal** volume, measured on that run:
**1.35 GiB in total (~0.7 GiB per shard)**, all of it swap (`vm.swapusage` 1.2 ->
2.4 GiB and one new 1 GiB swapfile). Before, the same shard held ~5 GiB there:
device data 2.06 GiB, build products, results, the checkout, plus the swap. What the
shards cost the CI work volume: ~4 GiB each. The remainder of that 5 GiB is now on
a 300 GiB disk image on the much larger external SSD.

The refusal condition moves accordingly. Per volume, since 2026-11-16, the guard
refuses when that volume has less than its own floor:

| volume | refuses when | with the numbers of 2026-11-16 |
|---|---|---|
| internal | free < 5 GiB (2 x 1.5 GiB swap, the conservative figure; 0.7 measured, + 2 GiB `_diag`) | 11 GiB free: passes, with ~6 GiB to spare |
| CI work volume | free < 7 GiB of 300 GiB | 286 GiB free: ~4 GiB per shard, refuses only after ~70 concurrent shards |

What else CI still writes on the internal disk, measured 2026-11-16 (`df` for
the volume, `du` for a directory, informational): `~/Library/Developer/Xcode/
DerivedData` 0.9 GiB idle since 2026-11-07 (not CI's: every Mac xcodebuild passes
`-derivedDataPath` under `RUNNER_TEMP`, and `mac-runner-disk-guard.test.ts` fails
on one that does not), the SwiftPM cache in `~/Library/Caches` 0.28 GiB unchanged
since 2026-11-02 (warm, the size of the dependency set), the user `TMPDIR` 12 MiB,
`~/Library/Developer/CoreSimulator/Caches` 0 (reclaimed every job) and
`/private/var/tmp` 7 MiB (the #2644 sweep, and every teardown now uses
`delete-sim`). None grows per job, so none is moved and none is in a floor.

### Verified with a real job (2026-11-14)

Runners cut over, then:

- `iOS E2E` dispatched on the branch (`tier=smoke`, run 43610627109): `build (mac)`
  on the `-2` runner (3 min 12 s), `ui (0)` on the `-1` runner (15 min 34 s) and
  `ui (1)` on the `-2` runner (19 min 57 s). **All three green**, with `RUNNER_TEMP`,
  the checkout and the CoreSimulator device set on `/Volumes/CIWork`, an
  `ios-e2e-*` simulator created and booted through the linked device set, and the
  guard printing `write paths OK: ... measuring /System/Volumes/Data, /Volumes/CIWork`
  and `disk headroom OK` for each.
- `#2756`'s `ios-compile-check` (the check that refused with `only 11.4 GiB free`),
  re-run on a throwaway merge of `#2756` and this change (PR #2762, closed): **green**
  on the `-1` runner, job 132502298327, 90 s. Its original refusal was real; with
  the layout above it cannot recur from disk.

Then `rollback` was run (see the order note under "Operating the volume"), so
the runners are on the internal disk until this change is on `main`. After it:
internal free read 14.5 GiB, not the 18.5 it started at: the rolled-back
workspaces and device set came back (3.1 + 2.1 GiB by `du`), the run had added a
1 GiB swapfile that macOS returns only once memory pressure drops, and it is not
a measurement of the steady state.

### Does a third runner fit?

**On disk, yes. On this machine, not on the evidence.**

- Disk: with the work volume in use a third runner needs ~15 GiB idle on the
  internal volume (12 + 2 siblings x 1.5 GiB, the conservative swap figure) and has
  20.9. The previous arithmetic needed ~27 GiB and had 17.7. The work volume needs
  ~12 GiB more of its 295 GiB free.
- CPU and RAM are what limit it, and the disk work does not change them. During the two-shard run the **load average reached 85** in
  the two minutes after both simulators booted (about 3 at rest) and swap grew from
  1.2 to 2.4 GiB. `ios-e2e.yml` records four shards on this host completing zero
  tests in 20 minutes. A third shard in that window would very likely time out,
  and only an actual three-shard run would say. No third runner was registered:
  that is the operator's call.
- So: the disk no longer argues for a second host. Throughput does. The two-Mac
  wall-clock arithmetic below is unchanged by any of this.

## Reclaim and the two timers

`org.llamenos.mac-reclaim` runs `~/.llamenos-mac/reclaim-wrapper.sh` hourly. The
wrapper fetches `main`, adopts its guard only if it parses, and writes `STALE: ...`
to `~/.llamenos-mac/reclaim.log` when it could not. It takes only `main`, never a PR
checkout, because it runs hourly outside any job. `bash
scripts/ci/mac-runner-disk-guard.sh install-timer` installs it; **installed
2026-11-14**, pin `bf11215e` = `main`, first run exit 0, `run interval = 3600
seconds`. (For a launchd job a healthy timer shows `state = not running`, `runs =
N`, `last exit code = 0` and a `run interval`; the `next="-"` fault is a systemd
timer on the Linux box.)

`org.llamenos.ci-work-attach` is the second agent, installed by `mac-ci-work-volume.sh
install-agent`.

**A third LaunchAgent, `org.llamenos.disk-sweep`, runs `~/llamenos-mac-disk-sweep.sh`,
which is NOT in this repository.** It recreates an `iPhone CI fixture`, deletes
CI-named simulators older than 6 h and prunes default DerivedData over 1 GiB. Its
simulator sweep used `find "$DEV"` and so would have silently matched nothing once
the device set became a link; the host copy was patched to `find -H` on 2026-11-14
(backup `~/llamenos-mac-disk-sweep.sh.pre-ci-work`). That patch is a host-only
edit, which is the gap: if this host is rebuilt, both the script and the patch are
gone. Moving it into the repo with an `install-timer`-style installer is tracked as
a follow-up.

### Are two Macs enough?

Not with margin. From the last five merge-group `CI` runs: a full-tier group is
`ios-build-test` (3 min) + `build` (3 min) + four `ui` shards of 22-27 min that run
two at a time, so **~55-60 min of wall clock with both Macs saturated**; the second
pair of shards waits 23-27 min for a runner. That leaves ~30 min of the 90-min check
budget. Any other macOS job routed to these runners (#2756) queues behind a shard,
~25 min, and that comes straight out of the same 30 min. See the third-runner
numbers in the section above for what the disk now allows and what it does not.

## The ssh developer checkout and the other runner directories

`~/projects/llamenos` is the checkout that people and workers use over ssh. CI never
reads it: each runner checks out into its own `_work`. It still needs to stay current,
because an operator who reaches for a script there gets whatever version is checked
out. On 2026-11-14 it was 653 commits behind and did not contain
`scripts/ci/mac-ci-work-volume.sh`.

**Before you reset it, audit it.** The stash stack and the local branches can hold
work that exists nowhere else. This repo squash-merges, so `git cherry` and three-dot
diffs report merged work as missing. Compare content instead:

```sh
git fetch origin
git stash list --format='%H %gs'
git stash show --include-untracked --stat 'stash@{N}'
# per file: is the stash's version, or its patch, already on main?
git diff 'stash@{N}^1' 'stash@{N}' -- <file> | git apply --cached -R --check   # against a temp index of origin/main
# branches: commits that are on no remote ref, then compare each with its PR's head
git rev-list --count <branch> --not --remotes
git fetch origin pull/<n>/head:refs/audit/pr<n> && git rev-list --count refs/audit/pr<n>..<branch>
```

Before you drop anything, write it all to a bundle. It costs about 100 MiB and nobody
has to judge each item: `git bundle create <file> --branches --glob='refs/archive/*'`,
with each stash SHA pointed at a temporary `refs/archive/stash-N` first.

What turned up on 2026-11-14, so the next audit has a baseline:

- **7 stashes, all landed or superseded.** Four of them were nothing but
  `apps/ios/Sources/App/Info.plist`, which `xcodegen generate` rewrites on every
  build. It resets the knope-managed `CFBundleShortVersionString` to `1.0`. This is
  #2794, and until it is fixed every ssh build leaves this checkout dirty. Restore
  the file with `git checkout -- apps/ios/Sources/App/Info.plist`. It is not a real
  edit.
- **An untracked `apps/android/app/src/main/jniLibs/`** dated 2026-03-01, from the
  layout before #355. It is deliberately **not** gitignored: AGP packages it into
  every variant whenever the build-type copy is missing, so it has to stay visible.
  The build-side refusal is #2795.
- **66 local branches.** 33 had commits on no remote ref. 20 of those were fully
  inside their PR's head, 6 more were rebased copies (same patch as the PR's head),
  and 9 commits across 7 branches are local-only. All 9 belong to closed issues or May-era work that was
  superseded. The branches were left in place.
- Archive: `~/llamenos-checkout-archive-2026-11-14/` holds the bundle of all 66
  branches and 7 stashes, the old working-tree diff, the moved `jniLibs` and
  `branches.txt` / `stash-list.txt`. Delete it once nobody has asked for anything
  from it.
- Two more worktrees, `~/projects/llamenos-1242` and `~/projects/llamenos-1262`, are
  clean and sit exactly on their pushed `salvage/llamenos-*` branches.

**Runner directories.** There are five `~/actions-runner*` directories. Only two
of them are registered:

| directory | `.runner` agent name | GitHub registration (2026-11-14) | LaunchAgent |
|---|---|---|---|
| `actions-runner-ios-1` | name ends in `-1` | online | yes |
| `actions-runner-ios-2` | name ends in `-2` | online | yes |
| `actions-runner-ios-3` | name ends in `-3` | **none** (stale config) | no |
| `actions-runner-ios-4` | name ends in `-4` | **none** (stale config) | no |
| `actions-runner` | not configured | none | no |

Check with `gh api repos/Llamenos-Hotline/llamenos-platform/actions/runners --jq
'.runners[]|[.name,.status,.busy]|@tsv'` against each directory's `.runner`. Removing the
stale three is the operator's call. If anyone does, measure the space it frees with
`df`, not `du`.

## Per-runner Rust toolchains (`~/.ci-rust/<runner name>`, #3115)

iOS jobs no longer install Rust into the asdf toolchain (`~/.asdf/installs/rust/...`)
that every runner used to share: two jobs adding targets at once lost a rename race
and failed "Install Rust stable" on a PR with nothing wrong in it. Each runner now
keeps its own rustup and cargo home at `~/.ci-rust/<runner name>/{rustup,cargo}`
(`.github/actions/mac-rust-toolchain`, `scripts/ci/mac-rust-toolchain.sh`).

- **Cost:** about 0.75 GiB per runner on the internal volume (minimal profile, host
  triple plus the two iOS targets), so ~1.5 GiB for the two registered runners (a stale, unregistered directory never runs a job and never gets one). It is not part of
  `_work`, so the disk guard's work-volume sweep never reclaims it.
- **Cold start:** the first job on a runner (or after deleting its directory) bootstraps
  rustup and downloads the toolchain; every later job finds it warm.
- **Reclaiming space:** `rm -rf ~/.ci-rust/<runner name>` when that runner is idle is safe;
  the next job rebuilds it. Never delete a directory whose runner has a job in flight.
- The asdf Rust install is still there for interactive use (`scripts/ios-build.sh` over
  ssh). CI no longer reads or writes it.

### Debugging the Rust toolchain on this host (what #3115 measured)

Read this before changing the toolchain setup again; each point cost a debugging round.

**The symptom to recognise.** Two concurrent iOS jobs on the two runners, one succeeding
and one failing at "Install Rust stable" with

```
could not rename 'component' file from '<shared asdf toolchain>/lib/rustlib/...'
```

is this race. It is not a network or rate-limit problem, and retrying only passes by
luck of timing. It ejected a fully green PR (#3107) from the merge queue with every one of
that PR's own checks passing. Look for two iOS jobs overlapping in time, one of them
failing at that step.

**Pre-installing the iOS targets does not prevent the race.** On that host both
`aarch64-apple-ios` and `aarch64-apple-ios-sim` were already installed, and
`rustup target add` still failed with the rename error when two jobs ran it concurrently.
rustup rewrites component metadata in the toolchain directory even when the target is
present, so making the command a no-op is not a fix. The toolchain directory itself must
not be shared between concurrent jobs.

**The asdf shim trap.** On that host `rustup` resolves through an asdf shim, while the
installation lives under the asdf installs tree. A change that sets `RUSTUP_HOME` per
runner but leaves the shim resolving to the shared install **looks correct and changes
nothing**. After any change here, verify that isolation actually bites, from inside a job
or an equivalent shell for each runner:

```sh
# each runner must report ITS OWN home, never the asdf installs tree
RUSTUP_HOME=<home>/.ci-rust/<runner name>/rustup \
CARGO_HOME=<home>/.ci-rust/<runner name>/cargo \
  rustup show home       # expect .../.ci-rust/<runner name>/rustup
command -v rustup cargo  # expect the per-runner cargo/bin, not an asdf shim
```

If either answer points into the asdf installs tree, the runners still share a
toolchain regardless of what the environment variables say.

## How many runners one Mac sustains (measured 2026-12-18: four)

The runner count on a single Mac is a capacity decision with a measured answer, not a
number to raise because the hardware allows it. The measurement below is from a
14-core (10 performance, 4 efficiency), 64 GiB Apple-silicon Mini with one internal
disk (no CI work volume), Spotlight indexing disabled, one iOS 27.3 runtime and one
Xcode, running full-tier `ios-e2e` groups (`ios-build-test`, `ios-e2e / build (mac)`,
four `ui` shards).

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
compressor held at most 2.9 GiB, swap stayed at 0 MiB, and the internal disk went
from 837 to a 816 GiB minimum and back to 832 GiB. Afterwards there were no
leftover `ios-e2e-*` simulators, no PostgreSQL process and no listener on a runner's
slot ports, and every runner was online and idle.

What the count was **not** shown to do: a fifth or sixth runner. That needs its own
stage (below) and has not been measured; do not add runners on the strength of the
table above.

### Adding a runner (what was done for runners 5 and 6)

Everything a job writes is already per runner: the backend and PostgreSQL ports come
from the runner name's trailing number (`NATIVE_BACKEND_PORT=3100+N`,
`NATIVE_BACKEND_PGPORT=5500+N`, valid for N = 1..50), the checkout and `RUNNER_TEMP`
live in the runner's own `_work`, the Rust toolchain in `~/.ci-rust/<runner name>`
(#3115), and each shard creates its own simulator. So a new runner needs only:

1. Extract the same runner release into `~/actions-runner-<prefix>-N` (never copy a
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
5. Put `MAC_DISK_CONCURRENT_JOBS=<total runner count>` in **every** runner's `.env`
   (the guard derives each volume's floor from that figure and defaults to 2), and
   restart the older runners while they are idle so they read it.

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
