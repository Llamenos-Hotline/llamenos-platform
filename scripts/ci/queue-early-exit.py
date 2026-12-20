#!/usr/bin/env python3
"""Stop a long merge-queue job, cleanly, once a real failure has decided the run (#3787).

    queue-early-exit.py check --watch <job-name-regex|any> [--watch ...]

In a merge-queue run the outcome is decided by the first real failure of a required
job: `ci-status` will fail whatever the other jobs do next, and the retry is a new
merge commit that runs everything again. A job that carries on is spending runner
time on a result nobody can use. So a long job calls this at its start, and between
its batches, and stops if a job it watches has really failed.

The stop is a FAILED STEP, never a cancellation. A cancelled merge-queue job leaves
a check with no conclusion and leaks its backends (#1639), which is why the workflow
never cancels a merge-queue run. A failed step concludes the job `failure`, so
"Re-run failed jobs" re-runs an early-exited job together with the failure that
stopped it, and `ci-status` still goes red. The job says why: `not run: <job> failed`.

`check` exits
    0   keep going
    1   stop: a watched job has really failed (prints `not run: <job> failed`)
    2   usage error

and, when it stops, writes `early_exit=true` and `cause=<job>` to $GITHUB_OUTPUT.
The step that calls it MUST be named `queue-early-exit:<job id>` (EARLY_EXIT_STEP_PREFIX):
that name, with a `failure` conclusion, is how `ci-status` tells an early exit from a
real failure without reading any text (tests/guards.test.ts enforces the name).

WHAT IS A REAL FAILURE. A job that completed `failure`, was given a runner, and
failed in a step that is not infrastructure. Nothing else is one, and every doubt
resolves to "keep going":
    * a job still queued or running (its failed step so far is not its conclusion);
    * a job with no runner (never assigned), or no failed step (no verdict);
    * `cancelled`, `timed_out`, `neutral`, `stale`, an abandoned job, anything that is
      not `failure` -- the buckets `ci-status` calls NO_VERDICT;
    * a failure in a step that says nothing about the code: job setup, checkout, the
      fork-PR and disk-headroom guards, tool and dependency installation, caches,
      artifact downloads, simulator creation, the network-bound action-pin
      lookup (INFRASTRUCTURE_STEPS);
    * a job that itself exited early: it is a consequence, never a cause.
    * a job list that cannot be read.

MERGE QUEUE ONLY. A `workflow_dispatch` rehearsal exists to show every failure at
once, and a pull-request run is not deciding a queue entry: both keep running to the
end, and make no API call at all.

THE CAUSE is the earliest-completed real failure, so a run that fails in two places
names the first.

Python 3.9 compatible: the macOS runners ship the Xcode-bundled interpreter.
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from typing import Optional

#: The name every calling step must carry, followed by the job id. `ci-status` looks
#: for a step with this prefix and a `failure` conclusion.
EARLY_EXIT_STEP_PREFIX = "queue-early-exit:"

#: Steps whose failure is about the environment, not the code under test: the runner's own
#: set-up, the guards that refuse a host, and the installation of tools and caches. A job
#: that failed in one of these never reached the code, so it is not a verdict on it.
#: Anything not listed here (codegen, build, test, lint) is a real step.
INFRASTRUCTURE_STEPS = re.compile(
    r"^(?:Set up job"
    r"|Complete job"
    r"|Checkout"
    r"|Refuse to run on a fork PR"
    r"|Guard the runner's disk headroom"
    r"|Allocate this runner's backend ports"
    r"|Reclaim this runner's backend ports"
    r"|Give bun a per-runner temp dir"
    r"|Setup Bun|Install Bun|Install dependencies"
    r"|Setup Java|Setup Gradle|Enable KVM"
    r"|Install Rust|Rust cache|Install cargo-ndk"
    r"|Install xcodegen|Install xcbeautify"
    r"|Install Playwright|Get Playwright version"
    r"|Cache |Download "
    # Resolves every pin against upstream over the network and exits 2 when it cannot (#3821). A
    # wrong pin comment (exit 1) fails in this step too; both keep the group running, which is the
    # safe side of "every doubt resolves to keep going".
    r"|Check pinned action version comments match upstream"
    r"|Create simulator|Boot simulator)",
    re.IGNORECASE,
)

JOBS_PER_PAGE = 100
MAX_PAGES = 10
ANY = "any"


def is_early_exit(job: dict) -> bool:
    """Did this job stop itself because another job had really failed?"""
    return any(
        str(step.get("name", "")).startswith(EARLY_EXIT_STEP_PREFIX) and step.get("conclusion") == "failure"
        for step in job.get("steps") or []
    )


def is_real_failure(job: dict) -> bool:
    """A verdict against the code: see the module docstring for what is not one."""
    if job.get("status") != "completed" or job.get("conclusion") != "failure":
        return False
    if not job.get("runner_name"):
        return False
    if is_early_exit(job):
        return False
    failed = [s for s in job.get("steps") or [] if s.get("conclusion") == "failure"]
    if not failed:
        return False
    return not INFRASTRUCTURE_STEPS.match(str(failed[0].get("name", "")))


def first_real_failure(jobs: list, watch: list) -> Optional[dict]:
    """The earliest-completed real failure among the watched jobs, if any."""
    patterns = [re.compile(w) for w in watch if w != ANY]
    watch_all = ANY in watch

    def watched(job: dict) -> bool:
        name = str(job.get("name", ""))
        return watch_all or any(p.search(name) for p in patterns)

    failures = [j for j in jobs if watched(j) and is_real_failure(j)]
    if not failures:
        return None
    return min(failures, key=lambda j: (str(j.get("completed_at") or ""), str(j.get("name", ""))))


def fetch_run_jobs() -> list:
    """This attempt's jobs, from the Actions API, all pages. Raises on any error."""
    api = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")
    repo, run, attempt = (os.environ.get(k, "") for k in ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"))
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    if not (repo and run and attempt and token):
        raise RuntimeError("GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT and GITHUB_TOKEN must all be set")
    jobs: list = []
    for page in range(1, MAX_PAGES + 1):
        req = urllib.request.Request(
            f"{api}/repos/{repo}/actions/runs/{run}/attempts/{attempt}/jobs?per_page={JOBS_PER_PAGE}&page={page}",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = json.load(resp)
        batch = body.get("jobs", [])
        jobs.extend(batch)
        # `total_count` says when to stop; a short page is the fallback for a body without it.
        total = body.get("total_count")
        if not batch or (total is not None and len(jobs) >= total) or (total is None and len(batch) < JOBS_PER_PAGE):
            return jobs
    raise RuntimeError("more than %d jobs in one run attempt" % (JOBS_PER_PAGE * MAX_PAGES))


def write_output(key: str, value: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")


def parse_watch(args: list) -> Optional[list]:
    watch: list = []
    i = 0
    while i < len(args):
        if args[i] != "--watch" or i + 1 >= len(args):
            return None
        watch.append(args[i + 1])
        i += 2
    if not watch:
        return None
    for w in watch:
        if w == ANY:
            continue
        try:
            re.compile(w)
        except re.error:
            return None
    return watch


def check(watch: list) -> int:
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    if event != "merge_group":
        print(f"queue-early-exit: continuing; this is not a merge-queue run (event: {event or 'unknown'}).")
        return 0
    try:
        jobs = fetch_run_jobs()
    except (OSError, ValueError, RuntimeError, urllib.error.URLError) as e:
        print(f"queue-early-exit: continuing; could not read the run's jobs ({e}). No verdict is never a reason to stop.")
        return 0
    cause = first_real_failure(jobs, watch)
    if cause is None:
        print("queue-early-exit: continuing; no watched job has failed.")
        return 0
    name = str(cause.get("name", ""))
    write_output("early_exit", "true")
    write_output("cause", name)
    message = (
        f"not run: {name} failed. This merge-queue run is already decided by that failure, so this job stops here "
        "instead of spending runner time on a result nobody can use. It is not a failure of its own: read "
        f"{name} for the cause."
    )
    print(f"::error title=Stopped early (queue-early-exit)::{message}")
    print(message)
    return 1


def main(argv: list) -> int:
    if len(argv) >= 2 and argv[1] == "check":
        watch = parse_watch(argv[2:])
        if watch is None:
            print(__doc__, file=sys.stderr)
            return 2
        return check(watch)
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
