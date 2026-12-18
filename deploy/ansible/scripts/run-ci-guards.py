#!/usr/bin/env python3
"""Run every ansible CI guard registered under deploy/ansible/ci-guards/.

Why this exists (#2645)
-----------------------
ci.yml used to carry one hand-written `- name: Check ...` / `run: python3 ...`
step per guard, appended to the tail of one long list. N authors appending at
one anchor meant N-1 merge conflicts, and they recurred as each one merged:
three deploy PRs were DIRTY at once on that single hunk, and one sat
UNMERGEABLE at queue position 1 for six hours.

Now a guard is a new file, `deploy/ansible/ci-guards/<id>.toml`:

    name = "Check X cannot happen"        # shown in the log + failure summary
    run  = "python3 deploy/ansible/scripts/check-x.py"   # bash, run from repo root
    why  = "Free text: the incident this guard prevents."  # optional
    scope = "deploy-config"               # optional, see "Scopes" below

Two authors adding two guards add two files, which git never conflicts. ci.yml
carries exactly one step that calls this runner.

Legibility is preserved on purpose: each guard runs in its own `::group::`
named after the guard, a failure emits an `::error title=<name>::` annotation,
and the end-of-run summary lists every guard that tripped (it does not stop at
the first, so one push shows all of them). The runner never exits 0 on an empty
or under-populated directory: that would be a gate that checks nothing.

Scopes (#3800)
--------------
A guard that reads nothing but the Ansible and Docker deploy trees (and the CI
definition that runs it) may declare `scope = "deploy-config"`. ci.yml passes
`--exclude-scope deploy-config` only when the changed-file detector answered
`false` for that flag, so a backend-only change does not pay for ~4 minutes of
Caddy and ACME checks it cannot affect. A guard with no scope always runs: the
guards that read the worker (required-env, consumed-env) are unscoped, and so is
a new guard until its author says what it reads. Exclusion is explicit and
named, never inferred, and the floor below counts every guard on disk, so an
exclusion can never be what makes the runner pass having checked nothing.

Usage: run-ci-guards.py [--dir DIR] [--min N] [--exclude-scope SCOPE]... [--list]
(cwd must be the repo root; --list prints the guards that would run and exits)
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tomllib
from pathlib import Path

DEFAULT_DIR = Path("deploy/ansible/ci-guards")
# A floor, not a count to keep current: it only has to be high enough that a
# moved directory or a bad glob cannot pass vacuously. Do not bump it per guard.
DEFAULT_MIN = 8
ALLOWED_KEYS = {"name", "run", "why", "scope"}
# The scopes a manifest may declare and ci.yml may exclude. A typo in either place
# must be an error: a misspelt `scope` would otherwise be a guard nobody can exclude,
# and a misspelt `--exclude-scope` would silently exclude nothing.
KNOWN_SCOPES = {"deploy-config"}


class ManifestError(Exception):
    pass


def load_guards(directory: Path) -> list[dict[str, str]]:
    """Parse and validate every manifest file; raise ManifestError on any defect."""
    if not directory.is_dir():
        raise ManifestError(f"guard directory {directory} does not exist")
    guards: list[dict[str, str]] = []
    problems: list[str] = []
    seen: dict[str, str] = {}
    for path in sorted(directory.glob("*.toml")):
        try:
            data = tomllib.loads(path.read_text(encoding="utf-8"))
        except (tomllib.TOMLDecodeError, OSError) as exc:
            problems.append(f"{path}: unreadable: {exc}")
            continue
        unknown = sorted(set(data) - ALLOWED_KEYS)
        if unknown:
            problems.append(f"{path}: unknown key(s) {unknown} (allowed: {sorted(ALLOWED_KEYS)})")
        ok = True
        for key in ("name", "run"):
            value = data.get(key)
            if not isinstance(value, str) or not value.strip():
                problems.append(f"{path}: `{key}` must be a non-empty string")
                ok = False
        if not ok:
            continue
        if data["name"] in seen:
            problems.append(f"{path}: duplicate name {data['name']!r} (also {seen[data['name']]})")
            continue
        seen[data["name"]] = str(path)
        scope = data.get("scope")
        if scope is not None and scope not in KNOWN_SCOPES:
            problems.append(f"{path}: unknown scope {scope!r} (known: {sorted(KNOWN_SCOPES)})")
            continue
        guards.append({"name": data["name"], "run": data["run"], "file": str(path), "scope": scope})
    if problems:
        raise ManifestError("\n".join(problems))
    return guards


def run_guards(guards: list[dict[str, str]]) -> list[str]:
    """Run each guard; return the names of those that failed."""
    failed: list[str] = []
    for guard in guards:
        print(f"::group::{guard['name']}  [{guard['file']}]", flush=True)
        result = subprocess.run(["bash", "-c", guard["run"]], check=False)
        print("::endgroup::", flush=True)
        if result.returncode != 0:
            failed.append(guard["name"])
            # Outside the group so the annotation and a collapsed log both name the guard.
            print(
                f"::error title=ansible guard failed::{guard['name']} "
                f"(exit {result.returncode}) -- see the '{guard['name']}' log group; "
                f"defined in {guard['file']}",
                flush=True,
            )
    return failed


def write_summary(total: int, failed: list[str], skipped: list[dict[str, str]]) -> None:
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary:
        return
    with open(summary, "a", encoding="utf-8") as fh:
        if failed:
            fh.write(f"### Ansible guards: {len(failed)} of {total} failed\n\n")
            fh.writelines(f"- :x: {name}\n" for name in failed)
        else:
            fh.write(f"### Ansible guards: all {total} passed\n")
        if skipped:
            fh.write(f"\n{len(skipped)} guard(s) skipped, their scope's inputs unchanged:\n\n")
            fh.writelines(f"- {g['name']} (scope {g['scope']})\n" for g in skipped)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--dir", type=Path, default=DEFAULT_DIR)
    parser.add_argument("--min", type=int, default=DEFAULT_MIN, dest="minimum")
    parser.add_argument(
        "--exclude-scope", action="append", default=[], metavar="SCOPE", dest="exclude_scopes",
        help=f"leave out the guards that declare this scope (one of {sorted(KNOWN_SCOPES)}); repeatable",
    )
    parser.add_argument("--list", action="store_true", help="print the guards that would run and exit")
    args = parser.parse_args(argv)

    unknown = sorted(set(args.exclude_scopes) - KNOWN_SCOPES)
    if unknown:
        print(f"::error::unknown scope {unknown} for --exclude-scope (known: {sorted(KNOWN_SCOPES)})", file=sys.stderr)
        return 2

    try:
        guards = load_guards(args.dir)
    except ManifestError as exc:
        print(f"::error::Invalid ansible guard manifest:\n{exc}", file=sys.stderr)
        return 2
    if len(guards) < args.minimum:
        print(
            f"::error::Found only {len(guards)} guard(s) in {args.dir}; expected at least "
            f"{args.minimum}. The directory is wrong or files were deleted, so this gate "
            "would have passed without checking anything.",
            file=sys.stderr,
        )
        return 2

    skipped = [g for g in guards if g["scope"] in args.exclude_scopes]
    to_run = [g for g in guards if g["scope"] not in args.exclude_scopes]
    if not to_run:
        print(f"::error::{len(skipped)} guard(s) excluded by scope and no guard left to run; this gate would pass without checking anything.", file=sys.stderr)
        return 2

    if args.list:
        for guard in to_run:
            print(f"- {guard['name']}")
        return 0

    print(f"Running {len(to_run)} ansible guards from {args.dir}:")
    for guard in to_run:
        print(f"  - {guard['name']}")
    for scope in args.exclude_scopes:
        left_out = [g for g in skipped if g["scope"] == scope]
        print(f"Skipping {len(left_out)} guard(s) of scope {scope}: their inputs are unchanged (ci.yml asked for --exclude-scope {scope}):")
        for guard in left_out:
            print(f"  - {guard['name']}  [{guard['file']}]")
    failed = run_guards(to_run)
    write_summary(len(to_run), failed, skipped)
    if failed:
        print(f"\n{len(failed)} of {len(to_run)} ansible guards FAILED:", file=sys.stderr)
        for name in failed:
            print(f"  x {name}", file=sys.stderr)
        return 1
    print(f"\nAll {len(to_run)} ansible guards passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
