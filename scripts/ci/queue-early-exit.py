#!/usr/bin/env python3
"""Cancel the jobs a real failure has already decided (#3869).

    queue-early-exit.py watch [--interval SECONDS]

One watcher job per CI run (ci.yml's `fail-fast`) runs this. It polls this
attempt's job list and, on the first REAL FAILURE (classification below):

  merge_group   cancels every other unfinished job, Mac jobs first. The run is
                decided by that failure; `ci-status` is never a cancel target,
                so it still runs and reads every cancelled job as NO VERDICT:
                the group ejects RED, never green.
  pull_request  cancels only the EXPENSIVE tier (the UI/emulator suites), so the
                author keeps every cheap result. Cheap suites run to the end.
  anything else exits 0 at once, making no API call: a rehearsal exists to show
                every failure at once.

This REPLACES #3787's per-job failed-step early exit. Cancellation, not a failed
step, is what makes the checks list honest: only the job that really failed
shows red; its siblings show `cancelled`. A cancelled job still runs its
`if: always()` cleanup, and the Mac's pre-job reclaim, backend watchdog and
simulator age-sweep cover a runner killed before cleanup (#1639, #1665) — the
leak loop that once forbade cancellation is closed by those backstops, not by
keeping jobs alive.

`ci-status`, `platform-suite-coverage` and this watcher itself are never
cancelled: the verdict jobs must report. "Re-run failed jobs" re-runs the
cancelled jobs but not this watcher (it succeeded), so a re-run attempt runs
without fail-fast — slower, never less honest.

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
#: coverage audit it reads, and this watcher. Never cancelled, never a cause on a
#: PR head (they are not cheap suites).
NEVER_CANCEL = {"fail-fast", "ci-status", "platform-suite-coverage"}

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


class CancelForbidden(Exception):
    """The token may not cancel jobs (a fork PR's token is read-only)."""


def cancel_job(job: dict) -> bool:
    """Cancel one job by id. True on success; a transient error is logged and retried next poll."""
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
    """The scarce, expensive runners stop first."""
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
        targets = [
            j for j in jobs
            if j.get("status") != "completed"
            and job_base(j) not in NEVER_CANCEL
            and (merge or is_expensive(j))
        ]
        if cause_name is not None:
            for job in mac_first(targets):
                try:
                    if cancel_job(job):
                        cancelled.append(str(job.get("name", "")))
                except CancelForbidden:
                    print("fail-fast: this token cannot cancel jobs (a fork PR's token is read-only); leaving the run to finish.")
                    return 0
        # Done when nothing this event could still cancel is unfinished: on a merge
        # group every job but the verdict jobs; on a PR head the expensive tier
        # (the cheap suites are the author's to keep, however long they run).
        pending = [j for j in jobs if j.get("status") != "completed" and job_base(j) not in NEVER_CANCEL and (merge or is_expensive(j))]
        if not pending:
            break
        time.sleep(interval)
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
