# Desktop process memory and crash dumps (#3402 review)

The desktop shell holds secrets in process memory for as long as it runs: the
device keys in `CryptoState`, and — while in-app audio is registered — the SIP
password and TURN credential inside liblinphone's auth info
(`apps/desktop/src/voice.rs`, `apps/desktop/voice/`). A crash dump is a copy of
that memory on disk. This note records what the shell does about dumps and what
it deliberately does not.

## What is done

`process_hardening::forbid_core_dumps()` runs first in `run()` in every shipped
(non-debug) build:

| Platform | Control | Why this one |
|----------|---------|--------------|
| Linux | `prctl(PR_SET_DUMPABLE, 0)` | The kernel never dumps a non-dumpable process, regardless of `core_pattern`. |
| Linux, macOS | `setrlimit(RLIMIT_CORE, 0/0)` | Stops a plain-file core and cannot be raised again (hard limit 0); inherited by child processes. The only control available on macOS. |

`RLIMIT_CORE` alone is **not** enough on Linux. On a host whose `core_pattern`
pipes to a handler (systemd-coredump, apport — the default on most desktop
distributions) a dump is written with the limit at 0. Measured on the
development machine: `ulimit -c 0` then `SIGSEGV` still produced a
`coredumpctl` entry; `PR_SET_DUMPABLE=0` produced none. (`desktop-sip.e2e.ts`
runs the Tier 2 client under `ulimit -c 0`; on such a host that does not keep a
crash dump of the client out of the test machine's journal. The Tier 2 client is
a test fixture with a throwaway credential, so it is left as it is.)

A development build (`debug_assertions`) keeps its dumps so it can be debugged.

## What it costs

- **Crash diagnosis.** A shipped build leaves no local core dump on Linux or
  macOS. Nothing in the repository reads a core file; the app's own crash
  reporting (epic 293) is a user-reviewed, PII-free log, not a dump.
- **Debuggers.** A non-dumpable Linux process cannot be `ptrace`-attached by
  another process of the same user (the same property blocks reading its memory
  through `/proc/<pid>/mem`). That is wanted here. A developer reproducing a
  problem uses a debug build.

## Accepted risk: Windows

There is no in-process switch on Windows. Whether a crashed process leaves a
dump is the machine's Windows Error Reporting configuration (`LocalDumps`), set
by policy, not by the app. A volunteer or operator who needs dumps off on a
Windows machine sets that policy. This is not mitigated by the shell.

## Not covered by either control

Hibernation images and swap can hold process pages. The shell does not
`mlock` the credential. Full-disk encryption is the control for those and is an
operator/volunteer device requirement, not an app feature.
