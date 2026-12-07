#!/usr/bin/env python3
"""What the nightly Android E2E run meant, and the tracking-issue section that says so (#3594).

    android-nightly-report.py record <out-dir>
        On a shard, after its emulator attempts. Writes <out-dir>/verdict.json.
        Environment: SHARD, RUN_OUTCOME, RETRY_REQUESTED, RETRY_OUTCOME (the step
        outcomes of ci.yml's android-e2e steps) and ANDROID_BUILD_DIR.

    android-nightly-report.py render <verdicts-dir> --shards N --jobs <jobs.json> --run-url <url>
        In the reporter. Line 1 is a signature of what failed, line 2 the category
        (`red` or `no-verdict`), the rest markdown.

Whether a failure is the code's or the runner's is decided by the classifier android-e2e already
uses (classify-infra-failure.py) and by nothing here. `red` is claimed only for its `genuine` and
`build-failure` verdicts; every other kind of night is `no-verdict`, which claims no regression.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import sys
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

CODE_VERDICTS = ("genuine", "build-failure")
INFRA_VERDICTS = ("infra", "script-never-started")
PASS_VERDICTS = ("passed", "passed-after-infra-retry")
PROBE_FAIL_RE = re.compile(r"^M1 probe FAIL (\S+)", re.MULTILINE)
LIST_CAP = 40


def classifier():
    spec = importlib.util.spec_from_file_location("classify_infra_failure", Path(__file__).with_name("classify-infra-failure.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace") if path.is_file() else ""


def backend_state() -> str:
    url = os.environ.get("BACKEND_LIVE_URL", "http://localhost:3000/api/health/live")
    try:
        with urllib.request.urlopen(url, timeout=10):
            return "up"
    except OSError:
        return "down"


def failed_scenarios(results_dir: Path) -> list[str]:
    names: list[str] = []
    for xml in sorted(results_dir.rglob("*.xml")):
        try:
            tree = ET.parse(xml)
        except (ET.ParseError, OSError):
            continue
        for case in tree.iter("testcase"):
            if case.find("failure") is not None or case.find("error") is not None:
                names.append(f"{case.get('classname', '?')} > {case.get('name', '?')}")
    return sorted(set(names))


def shard_verdict(env: dict[str, str], tmp: Path, build: Path) -> dict:
    out = {"shard": int(env["SHARD"]), "verdict": "", "signatures": "", "detail": "", "scenarios": [], "probes": []}
    run, retry = env.get("RUN_OUTCOME", ""), env.get("RETRY_OUTCOME", "")
    requested = env.get("RETRY_REQUESTED", "") == "true"
    if run == "success":
        return {**out, "verdict": "passed"}
    if run != "failure":
        return {**out, "verdict": "not-run", "detail": "the instrumented tests never started"}
    if requested and retry == "success":
        return {**out, "verdict": "passed-after-infra-retry",
                "detail": "attempt 1 hit an infrastructure signature; attempt 2 passed"}
    if requested and retry != "failure":
        return {**out, "verdict": "infra",
                "detail": "attempt 1 hit an infrastructure signature and the retry could not be prepared"}

    # The evidence on disk is the LAST attempt's: ci.yml's retry preparation removes attempt 1's
    # Gradle log and script-started marker before attempt 2.
    marker = (tmp / "android-e2e-script-started").exists()
    log_path = tmp / "gradle-e2e.log"
    if marker and not log_path.is_file():
        return {**out, "verdict": "unclassified", "detail": "the final attempt stopped before Gradle ran"}
    log = read(log_path)
    results = build / "outputs" / "androidTest-results"
    verdict = classifier().classify_android(log, marker, results, build / "reports" / "m1-probe",
                                            read(tmp / "logcat.txt"), backend_state())
    out.update(verdict=verdict["kind"], signatures=verdict["signatures"], detail=verdict["detail"])
    if marker:
        out.update(scenarios=failed_scenarios(results), probes=PROBE_FAIL_RE.findall(log))
    return out


def code(text: str) -> str:
    """Test output as an inline code span: it must not mention anyone, link an issue or break out."""
    flat = " ".join(str(text).split()).replace("`", "'")
    return f"`{flat[:300]}`"


def bullets(items: list[str]) -> list[str]:
    lines = [f"- {code(i)}" for i in items[:LIST_CAP]]
    if len(items) > LIST_CAP:
        lines.append(f"- … and {len(items) - LIST_CAP} more")
    return lines


def failed_steps(jobs: list[dict], shard: int) -> tuple[str, str]:
    """(job conclusion, names of its failed steps) for one shard of the run."""
    for job in jobs:
        if str(job.get("name", "")).endswith(f"({shard})"):
            names = [s.get("name", "?") for s in job.get("steps") or [] if s.get("conclusion") in ("failure", "cancelled")]
            return str(job.get("conclusion") or "unfinished"), ", ".join(names)
    return "absent", ""


def render(verdicts: dict[int, dict], jobs: list[dict], shards: int, run_url: str) -> str:
    code_red, infra, silent, retried = [], [], [], []
    scenarios: set[str] = set()
    probes: set[str] = set()
    key: set[str] = set()

    for shard in range(shards):
        v = verdicts.get(shard)
        conclusion, steps = failed_steps(jobs, shard)
        kind = v["verdict"] if v else "never-reported"
        if kind in CODE_VERDICTS:
            what = "tests failed" if kind == "genuine" else "the build failed (no test ran to a result)"
            code_red.append(f"- shard {shard}: {what} — {code(v['detail'])}")
            scenarios.update(v["scenarios"])
            probes.update(v["probes"])
            key.add(kind)
        elif kind in INFRA_VERDICTS:
            infra.append(f"- shard {shard}: {code(v['signatures'] or kind)} — {code(v['detail'])}")
            key.add(f"infra:{v['signatures']}")
        elif kind == "passed-after-infra-retry":
            retried.append(f"- shard {shard}: passed on the second attempt")
        elif kind == "passed" and conclusion == "success":
            continue
        else:
            where = f"failed step(s): {code(steps)}" if steps else f"job conclusion: {code(conclusion)}"
            why = f" — {code(v['detail'])}" if v and v["detail"] else ""
            silent.append(f"- shard {shard}: {where}{why}")
            key.add(f"silent:{kind}:{steps}")

    category = "red" if code_red else "no-verdict"
    body: list[str] = []
    if category == "red":
        body += ["### Failing M1 probe flows", *(bullets(sorted(probes)) or ["- none recorded"]), "",
                 "### Failing scenarios", *(bullets(sorted(scenarios)) or ["- none recorded"]), "",
                 "### Shards with a code verdict", *code_red]
    else:
        body += ["**No regression is claimed.** No shard reported a failure attributed to the code; the shards "
                 "below delivered no test verdict, so `main` was not fully checked."]
    if infra:
        body += ["", "### Infrastructure (the runner broke — not a test result)", *infra]
    if silent:
        body += ["", "### No verdict (setup or backend start failed, or the job never finished)", *silent,
                 "", f"Neither a test result nor a classified infrastructure failure: read {run_url} before concluding either."]
    if retried:
        body += ["", "### Passed after an infrastructure retry", *retried]
    if not (code_red or infra or silent):
        body += ["", f"Every shard reported a pass, yet the run did not succeed: read {run_url}."]

    digest = hashlib.sha256("\n".join([category, *sorted(key), *sorted(scenarios), *sorted(probes)]).encode()).hexdigest()
    return "\n".join([f"<!-- android-nightly-signature:{digest[:16]} -->", category, *body]) + "\n"


def load_verdicts(root: Path) -> dict[int, dict]:
    found: dict[int, dict] = {}
    for path in sorted(root.rglob("verdict.json")) if root.is_dir() else []:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            found[int(data["shard"])] = data
        except (OSError, ValueError, KeyError, TypeError):
            print(f"android-nightly-report: unreadable verdict {path}", file=sys.stderr)
    return found


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "record":
        verdict = shard_verdict(dict(os.environ), Path(os.environ.get("ANDROID_E2E_TMP", "/tmp")),
                                Path(os.environ["ANDROID_BUILD_DIR"]))
        out = Path(argv[2])
        out.mkdir(parents=True, exist_ok=True)
        (out / "verdict.json").write_text(json.dumps(verdict, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(verdict, indent=2))
        return 0
    if len(argv) == 9 and argv[1] == "render" and argv[3::2] == ["--shards", "--jobs", "--run-url"]:
        jobs = json.loads(Path(argv[6]).read_text(encoding="utf-8")).get("jobs", [])
        sys.stdout.write(render(load_verdicts(Path(argv[2])), jobs, int(argv[4]), argv[8]))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
