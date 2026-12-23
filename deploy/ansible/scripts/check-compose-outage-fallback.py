#!/usr/bin/env python3
"""The Docker Compose path hands the app both outage-fallback settings (#3632).

FALLBACK_BASE_URL and OUTAGE_EXPORT_DIR (#2170) were documented but passed to no
app container, so a self-hoster could set them and still have no fallback. This
renders the real compose files with `docker compose config` and asserts, with the
settings set and unset:

  - the app service's environment carries both, with the operator's value, or
    empty when unset;
  - the export directory is a writable named volume (the app's root filesystem is
    read-only, and the export has to survive a restart for a relay to read it);
  - the app image creates that mount point owned by the app user. A fresh named
    volume takes its ownership from the image's directory; without it the volume
    is root's and every export fails with EACCES.

The Ansible half is in check-required-env.py, the Helm half in
.github/workflows/helm-validate.yml.

Usage: python3 deploy/ansible/scripts/check-compose-outage-fallback.py
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
DOCKER_DIR = REPO_ROOT / "deploy" / "docker"

EXPORT_MOUNT = "/var/lib/llamenos/outage-export"
SETTINGS = {
    "FALLBACK_BASE_URL": "https://fallback.example.org",
    "OUTAGE_EXPORT_DIR": EXPORT_MOUNT,
}
STACKS = {
    "base": ["docker-compose.yml"],
    "production": ["docker-compose.yml", "docker-compose.production.yml"],
}
# `${NAME:?message}` -- interpolation fails without a value, so give each one.
REQUIRED_RE = re.compile(r"\$\{([A-Z_][A-Z0-9_]*):\?")


def render(files: list[str], settings: dict[str, str]) -> dict:
    """`docker compose config` for `files`, with placeholders for required vars.

    The environment is built from nothing and the env file is our own, so neither
    the caller's shell nor an operator's deploy/docker/.env can supply a value.
    """
    required: set[str] = set()
    for name in files:
        required |= set(REQUIRED_RE.findall((DOCKER_DIR / name).read_text()))
    values = {name: "placeholder.example.org" for name in sorted(required)}
    values.update(settings)

    with tempfile.NamedTemporaryFile("w", suffix=".env") as env_file:
        env_file.write("".join(f"{k}={v}\n" for k, v in values.items()))
        env_file.flush()
        # `--profile "*"`: services behind a profile (glitchtip, telephony, signal) are
        # validated too; Compose refuses an invalid merged service even when it is off.
        cmd = ["docker", "compose", "--env-file", env_file.name, "--profile", "*"]
        for name in files:
            cmd += ["-f", str(DOCKER_DIR / name)]
        cmd += ["config", "--format", "json"]
        env = {k: os.environ[k] for k in ("PATH", "HOME", "DOCKER_CONFIG") if k in os.environ}
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        raise SystemExit(
            f"[check-compose-outage-fallback] `docker compose config` failed "
            f"({proc.returncode}) for {', '.join(files)}:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)


def check_render(label: str, config: dict, expected: dict[str, str]) -> list[str]:
    failures: list[str] = []
    app = config["services"]["app"]
    env = app.get("environment", {})
    for name, value in expected.items():
        if name not in env:
            failures.append(f"{label}: the app service is not passed {name}")
        elif env[name] != value:
            failures.append(f"{label}: app {name} is {env[name]!r}, expected {value!r}")

    mounts = [v for v in app.get("volumes", []) if v.get("target") == EXPORT_MOUNT]
    if not mounts:
        failures.append(f"{label}: the app service mounts nothing at {EXPORT_MOUNT}")
    elif mounts[0].get("type") != "volume" or mounts[0].get("source") not in config.get("volumes", {}):
        failures.append(f"{label}: {EXPORT_MOUNT} is not backed by a declared named volume: {mounts[0]}")
    elif mounts[0].get("read_only"):
        failures.append(f"{label}: {EXPORT_MOUNT} is mounted read-only, so nothing can be exported")
    return failures


def check_image_mount_point() -> list[str]:
    """The `app` image creates EXPORT_MOUNT for the app user before dropping to it."""
    dockerfile = (DOCKER_DIR / "Dockerfile").read_text()
    before_user = dockerfile.split("\nUSER llamenos\n", 1)
    if len(before_user) != 2:
        return ["deploy/docker/Dockerfile: no `USER llamenos` line to check against"]
    pattern = (
        rf"^RUN install -d -o llamenos -g llamenos (?:-m \d+ )?{re.escape(EXPORT_MOUNT)}$"
    )
    if not re.search(pattern, before_user[0], re.MULTILINE):
        return [
            f"deploy/docker/Dockerfile: the app image does not create {EXPORT_MOUNT} owned by "
            "llamenos, so a fresh outage-export volume is root-owned and the app cannot write it"
        ]
    return []


def main() -> int:
    failures = check_image_mount_point()
    for stack, files in STACKS.items():
        failures += check_render(f"{stack}, settings set", render(files, SETTINGS), SETTINGS)
        failures += check_render(
            f"{stack}, settings unset", render(files, {}), {name: "" for name in SETTINGS}
        )

    if failures:
        print("[check-compose-outage-fallback] FAILED:", file=sys.stderr)
        for failure in failures:
            print(f"  - {failure}", file=sys.stderr)
        return 1
    print(
        f"[check-compose-outage-fallback] PASSED: {len(STACKS)} stacks pass "
        f"{', '.join(SETTINGS)} to the app (set and unset) and mount {EXPORT_MOUNT}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
