#!/usr/bin/env python3
"""Cancel the run a real failure has already decided (#3869).

    fail-fast.py watch [--interval SECONDS]

One watcher job per CI run (ci.yml's `fail-fast`) runs this. It polls this
attempt's job list and, on the first REAL FAILURE (classification below):

  merge_group   cancels the RUN (`POST /actions/runs/{id}/cancel`). GitHub's REST
                API has NO per-job cancel — only run-level cancel and force-cancel
                — so the whole run is the one thing this can stop. The run is
                decided by that failure. The verdict jobs (`ci-status`,
                `platform-suite-coverage`) and this watcher carry `if: always()`,
                which GitHub keeps running through a cancellation, so they still
                report; every other unfinished job concludes `cancelled`, which
                `ci-status` reads as NO VERDICT: the group ejects RED, never green.
  pull_request  intends to cancel only the EXPENSIVE tier (the UI/emulator suites)
                so the author keeps every cheap result. GitHub has no per-job
                cancel API, so this path cannot actually stop a single job; it is
                left in place pending the #3869 design ruling and, until then,
                reports the cause and leaves the run to finish. Do not build on it.
  anything else exits 0 at once, making no API call: a rehearsal exists to show
                every failure at once.

This REPLACES #3787's per-job failed-step early exit. Cancellation, not a failed
step, is what makes the checks list honest: only the job that really failed
shows red; its siblings show `cancelled`. A cancelled job still runs its
`if: always()` cleanup (a LOST RUNNER does not — that is what the Mac's pre-job
reclaim, backend watchdog and simulator age-sweep cover, #1639, #1665).

`ci-status`, `platform-suite-coverage`, `changes` and this watcher itself are
never cancel targets on the PR-head path: the verdict jobs must report, and
`changes` gates every suite's `needs`, so cancelling it could skip the whole run
into a false green. On merge_group the run-level cancel cannot spare individual
jobs; the verdict jobs survive it via `if: always()`. "Re-run failed jobs" re-runs
the cancelled jobs but not this watcher (it succeeded), so a re-run attempt runs
without fail-fast — slower, never less honest.

WHEN THE WATCHER EXITS. Only when the verdict is in: `ci-status` is present in the
job list AND completed, or the run attempt itself is completed. It NEVER exits
just because the visible job list is momentarily empty — jobs held by `needs:`
(including reusable-workflow and matrix children) are not listed until their
needs finish, so an empty list early in a run says nothing about what is still to
come (#3869 F2).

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
    * a job list that cannot be read (retried on the next poll).

THE CAUSE is the earliest-completed real failure, so a run that fails in two places
names the first. On a PR head only a CHEAP-tier failure is a cause: an expensive
suite's own failure does not decide its siblings' results for the author.

Python 3.9 compatible: the macOS runners ship the Xcode-bundled interpreter.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from typing import Optional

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

#: Display-name bases of the EXPENSIVE tier: the UI and emulator suites whose
#: runner time a cheap failure decides. `desktop-e2e` reports as "E2E (<os>)",
#: hence "E2E"; a called workflow's jobs carry the caller's id ("ios-e2e / ui (0)").
#: tests/guards.test.ts pins this set against ci.yml's jobs, so a renamed or new
#: expensive suite fails CI here rather than silently escaping cancellation.
EXPENSIVE_BASES = {"ios-e2e", "android-e2e", "e2e", "E2E"}

#: Jobs that must always reach their own conclusion: the verdict aggregate, the
#: coverage audit it reads, this watcher, and `changes` (every suite's `needs`
#: gate — cancelling it could skip the whole run into a false green). Never a
#: cancel target and never a cause on a PR head (they are not cheap suites).
NEVER_CANCEL = {"fail-fast", "ci-status", "platform-suite-coverage", "changes"}

JOBS_PER_PAGE = 100
MAX_PAGES = 10
ANY = "any"
DEFAULT_INTERVAL_SEC = 20


def job_base(job: dict) -> str:
    """The job's display name without a called-workflow prefix or matrix suffix."""
    return str(job.get("name", "")).split(" / ")[0].split(" (")[0].strip()


def is_expensive(job: dict) -> bool:
    return job_base(job) in EXPENSIVE_BASES


def is_real_failure(job: dict) -> bool:
    """A verdict against the code: see the module docstring for what is not one."""
    if job.get("status") != "completed" or job.get("conclusion") != "failure":
        return False
    if not job.get("runner_name"):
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


def api_request(path: str, method: str = "GET") -> urllib.request.Request:
    api = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    if not (repo and token):
        raise RuntimeError("GITHUB_REPOSITORY and GITHUB_TOKEN must both be set")
    return urllib.request.Request(
        f"{api}/repos/{repo}{path}",
        data=b"" if method == "POST" else None,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )


def fetch_run_jobs() -> list:
    """This attempt's jobs, from the Actions API, all pages. Raises on any error."""
    run, attempt = (os.environ.get(k, "") for k in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"))
    if not (run and attempt):
        raise RuntimeError("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must both be set")
    jobs: list = []
    for page in range(1, MAX_PAGES + 1):
        req = api_request(f"/actions/runs/{run}/attempts/{attempt}/jobs?per_page={JOBS_PER_PAGE}&page={page}")
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = json.load(resp)
        batch = body.get("jobs", [])
        jobs.extend(batch)
        # `total_count` says when to stop; a short page is the fallback for a body without it.
        total = body.get("total_count")
        if not batch or (total is not None and len(jobs) >= total) or (total is None and len(batch) < JOBS_PER_PAGE):
            return jobs
    raise RuntimeError("more than %d jobs in one run attempt" % (JOBS_PER_PAGE * MAX_PAGES))


def run_attempt_completed() -> bool:
    """Whether this run attempt has completed. Raises on any error (retried next poll)."""
    run, attempt = (os.environ.get(k, "") for k in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"))
    if not (run and attempt):
        raise RuntimeError("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must both be set")
    req = api_request(f"/actions/runs/{run}/attempts/{attempt}")
    with urllib.request.urlopen(req, timeout=20) as resp:
        body = json.load(resp)
    return body.get("status") == "completed"


def ci_status_done(jobs: list) -> bool:
    """The verdict job is present AND completed — the only job-list exit signal."""
    return any(job_base(j) == "ci-status" and j.get("status") == "completed" for j in jobs)


class CancelForbidden(Exception):
    """The token may not cancel (a fork PR's token is read-only)."""


def cancel_run() -> str:
    """Cancel the whole run (the only cancel GitHub's API offers).

    Returns 'done' on 202, 'conflict' on 409 (the run already finished or is
    already cancelling — nothing left to stop), 'retry' on a transient error.
    Raises CancelForbidden on 403.
    """
    run = os.environ.get("GITHUB_RUN_ID", "")
    try:
        req = api_request(f"/actions/runs/{run}/cancel", method="POST")
        with urllib.request.urlopen(req, timeout=20) as resp:
            resp.read()
        print("fail-fast: cancelled the run (run-level cancel; GitHub has no per-job cancel API)")
        return "done"
    except urllib.error.HTTPError as e:
        if e.code == 403:
            raise CancelForbidden("the run")
        if e.code == 409:
            return "conflict"
        print(f"::warning::fail-fast could not cancel the run: HTTP {e.code}; retrying next poll")
        return "retry"
    except (OSError, ValueError, urllib.error.URLError) as e:
        print(f"::warning::fail-fast could not cancel the run: {e}; retrying next poll")
        return "retry"


def cancel_job(job: dict) -> bool:
    """Attempt to cancel one job by id (PR-head path only).

    GitHub's REST API has no per-job cancel, so in production this returns 404 and
    nothing is stopped; the path is kept pending the #3869 ruling. True on success;
    a transient error is logged and retried next poll.
    """
    name = str(job.get("name", ""))
    try:
        req = api_request(f"/actions/jobs/{job.get('id')}/cancel", method="POST")
        with urllib.request.urlopen(req, timeout=20) as resp:
            resp.read()
        print(f"fail-fast: cancelled {name}")
        return True
    except urllib.error.HTTPError as e:
        if e.code == 403:
            raise CancelForbidden(name)
        print(f"::warning::fail-fast could not cancel {name}: HTTP {e.code}; retrying next poll")
        return False
    except (OSError, ValueError, urllib.error.URLError) as e:
        print(f"::warning::fail-fast could not cancel {name}: {e}; retrying next poll")
        return False


def is_mac(job: dict) -> bool:
    return any(str(label).lower() == "macos" for label in job.get("labels") or [])


def mac_first(jobs: list) -> list:
    """The scarce, expensive runners stop first (PR-head per-job path)."""
    return sorted(jobs, key=lambda j: (0 if is_mac(j) else 1, str(j.get("name", ""))))


def write_output(key: str, value: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")


def write_summary(text: str) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(text + "\n")


def watch(interval: float) -> int:
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    if event not in ("merge_group", "pull_request"):
        print(f"fail-fast: nothing to watch on a {event or 'unknown'} run; every suite keeps running.")
        return 0
    if not all(os.environ.get(k) for k in ("GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT")) or not (
        os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    ):
        print("fail-fast: not configured (repository, run, attempt or token missing); leaving the run to finish.")
        return 0
    merge = event == "merge_group"
    cause_name: Optional[str] = None
    cancelled: list = []
    run_cancel_done = False
    jobs: list = []
    while True:
        try:
            jobs = fetch_run_jobs()
        except (OSError, ValueError, RuntimeError, urllib.error.URLError) as e:
            print(f"fail-fast: could not read the run's jobs ({e}); retrying in {interval}s. No verdict is never a reason to cancel.")
            time.sleep(interval)
            continue
        candidates = jobs if merge else [j for j in jobs if not is_expensive(j) and job_base(j) not in NEVER_CANCEL]
        cause = first_real_failure(candidates, [ANY])
        if cause is not None and cause_name is None:
            cause_name = str(cause.get("name", ""))
            write_output("cause", cause_name)
            scope = "the rest of this merge-group run" if merge else "the expensive tier (the cheap suites keep running)"
            print(f"fail-fast: {cause_name} failed; cancelling {scope}.")
        if cause_name is not None:
            if merge:
                # One run-level cancel decides the whole group. Retry a transient
                # error next poll; a 409 means the run already finished.
                if not run_cancel_done:
                    try:
                        state = cancel_run()
                        if state in ("done", "conflict"):
                            run_cancel_done = True
                            if state == "conflict":
                                print("fail-fast: the run is already completed or cancelling; nothing left to cancel.")
                    except CancelForbidden:
                        print("fail-fast: this token cannot cancel runs (a fork PR's token is read-only); leaving the run to finish.")
                        return 0
            else:
                targets = [
                    j for j in jobs
                    if j.get("status") != "completed"
                    and job_base(j) not in NEVER_CANCEL
                    and is_expensive(j)
                ]
                for job in mac_first(targets):
                    try:
                        if cancel_job(job):
                            cancelled.append(str(job.get("name", "")))
                    except CancelForbidden:
                        print("fail-fast: this token cannot cancel jobs (a fork PR's token is read-only); leaving the run to finish.")
                        return 0
        # Exit only when the verdict is in: ci-status present and completed, or the
        # run attempt completed. NEVER because the visible job list is momentarily
        # empty — needs-gated, reusable and matrix jobs appear late (#3869 F2).
        if ci_status_done(jobs):
            break
        if not any(job_base(j) == "ci-status" for j in jobs):
            try:
                if run_attempt_completed():
                    break
            except (OSError, ValueError, RuntimeError, urllib.error.URLError):
                pass  # an unreadable run status is never a reason to exit
        time.sleep(interval)
    if merge:
        # The run-level cancel concluded every job without `if: always()`; report
        # what actually shows cancelled, not a per-job target list.
        cancelled = [str(j.get("name", "")) for j in jobs if j.get("conclusion") == "cancelled"]
    write_output("cancelled", str(len(cancelled)))
    if cause_name is not None:
        write_summary(
            f"### fail-fast: {cause_name} failed\n\n"
            f"Cancelled {len(cancelled)} job(s) that failure had already decided: {', '.join(cancelled) or 'none'}.\n"
            "They show `cancelled`, not failure; `ci-status` still reports and stays red."
        )
    else:
        print("fail-fast: no real failure; nothing cancelled.")
    return 0


def main(argv: list) -> int:
    if len(argv) >= 2 and argv[1] == "watch":
        interval = DEFAULT_INTERVAL_SEC
        args = argv[2:]
        if args and args[0] == "--interval":
            if len(args) != 2:
                print(__doc__, file=sys.stderr)
                return 2
            try:
                interval = float(args[1])
            except ValueError:
                print(__doc__, file=sys.stderr)
                return 2
            if interval < 0:
                print(__doc__, file=sys.stderr)
                return 2
        elif args:
            print(__doc__, file=sys.stderr)
            return 2
        return watch(interval)
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
