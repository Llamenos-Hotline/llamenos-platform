#!/usr/bin/env python3
"""No deployment path may start a service on a public default secret (#2147).

`${TURN_SECRET:-changeme}` is "unset" to Compose whenever the variable is empty,
and `.env.example` ships every secret as an EMPTY assignment, so
`cp .env.example .env && docker compose up` ran coturn, GlitchTip, Asterisk's
ARI and the SIP bridge on the literal string `changeme`. Nothing warned. This
guard keeps that class of defect out, on every path an operator can deploy by:

  1. Compose. No production compose file (docker-compose.yml and the production
     overlay) gives a secret-named variable a non-empty default, and nothing in
     them says `changeme`/`change-me`/`changeit`. The dev, CI and test overlays
     are NOT production and are not judged here.
  2. A service that consumes one of the checked secrets waits on a `secrets-preflight-*`
     one-shot that names that secret and refuses an empty, short or placeholder
     value (`depends_on: ... condition: service_completed_successfully`). A
     consumer with no preflight would start on whatever the operator left blank.
  3. `.env.example`, root and deploy/docker, list each checked secret as an EMPTY
     assignment, so the example itself is never the weak value.
  4. The notifier does not connect as the database's superuser: its DATABASE_URL
     names a role of its own, with its own password variable.
  5. Ansible verifies host keys: `host_key_checking` is not off, the fact cache
     is not a world-readable on-disk cache, both inventory examples pin a
     known-hosts file and `StrictHostKeyChecking=yes`, and no file under deploy/
     says `accept-new` or `StrictHostKeyChecking=no`.
  6. Operator-installed collections are pinned: `requirements.yml` names every
     collection the roles use at an exact version, and `requirements.txt`
     carries a hash for every Python requirement.

`--root DIR` judges another tree (the guard's own test breaks copies on purpose).
Exit 1 with one `::error::` line per finding.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

import yaml

# The secrets this guard covers, with the profile-scoped preflight each belongs to.
# NOTIFIER_DB_PASSWORD is the notifier's own database role (check 4).
CHECKED_SECRETS = (
    "TURN_SECRET",
    "GLITCHTIP_SECRET_KEY",
    "ARI_PASSWORD",
    "BRIDGE_SECRET",
    "NOTIFIER_TOKEN_SECRET",
    "SIGNAL_NOTIFIER_AT_REST_SECRET",
    "NOTIFIER_DB_PASSWORD",
    "SIGNAL_NOTIFIER_BEARER_TOKEN",
    "SIP_TRUNK_HEADER_SECRET",
    "SIP_EDGE_TOKEN",
)

PRODUCTION_COMPOSE = (
    "deploy/docker/docker-compose.yml",
    "deploy/docker/docker-compose.production.yml",
)
ENV_EXAMPLES = (".env.example", "deploy/docker/.env.example")
INVENTORY_EXAMPLES = (
    "deploy/ansible/inventory.example.yml",
    "deploy/ansible/inventory-production.example.yml",
)

PLACEHOLDER = re.compile(r"change[-_]?me|changeit|placeholder|replace[-_]?me", re.I)
SECRET_NAME = re.compile(r"(SECRET|PASSWORD|PASSWD|TOKEN|_KEY)(_[A-Z]+)?$")
# ${NAME:-default} and ${NAME-default}; the default stops at the first closing brace.
DEFAULT_EXPANSION = re.compile(r"\$\{([A-Z][A-Z0-9_]*):?-([^}]*)\}")
PINNED = re.compile(r"^\d+\.\d+\.\d+$")
COLLECTION_FQCN = re.compile(r"\b(?:community|ansible|containers|kubernetes|amazon|google)\.[a-z_]+\.[a-z_0-9]+\b")


def rel(root: Path, path: Path) -> str:
    return str(path.relative_to(root))


def check_compose_defaults(root: Path) -> list[str]:
    errors: list[str] = []
    for name in PRODUCTION_COMPOSE:
        path = root / name
        if not path.exists():
            continue
        for lineno, line in enumerate(path.read_text().splitlines(), 1):
            code = line.split(" #", 1)[0] if not line.lstrip().startswith("#") else ""
            for var, default in DEFAULT_EXPANSION.findall(code):
                if not default:
                    continue
                if PLACEHOLDER.search(default):
                    errors.append(f"{name}:{lineno}: ${{{var}:-{default}}} defaults a value to a public placeholder")
                elif SECRET_NAME.search(var):
                    errors.append(f"{name}:{lineno}: ${{{var}:-{default}}} gives a secret-named variable a default")
            if code and PLACEHOLDER.search(code) and not DEFAULT_EXPANSION.search(code):
                errors.append(f"{name}:{lineno}: a placeholder secret value is written into the file")
    return errors


def _walk_strings(node):
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for value in node.values():
            yield from _walk_strings(value)
    elif isinstance(node, list):
        for value in node:
            yield from _walk_strings(value)


def _references(text: str, var: str) -> bool:
    return re.search(r"\$\{" + re.escape(var) + r"[}:\-?+]", text) is not None


def check_preflight_wiring(root: Path) -> list[str]:
    path = root / "deploy/docker/docker-compose.yml"
    if not path.exists():
        return []
    doc = yaml.safe_load(path.read_text())
    services: dict = doc.get("services", {})
    configs: dict = doc.get("configs", {})
    errors: list[str] = []

    preflights = {name: svc for name, svc in services.items() if name.startswith("secrets-preflight")}
    if not preflights:
        errors.append("deploy/docker/docker-compose.yml: no `secrets-preflight-*` service exists")

    # What each preflight is told to check: the NAMES in its environment.
    preflight_checks: dict[str, set[str]] = {}
    for name, svc in preflights.items():
        env = svc.get("environment") or []
        text = "\n".join(_walk_strings(env if isinstance(env, list) else [f"{k}={v}" for k, v in env.items()]))
        preflight_checks[name] = {var for var in CHECKED_SECRETS if re.search(rf"(^|\n){var}=", text)}
        # A preflight that gives the value a fallback would pass on the very default it exists to refuse.
        for var, default in DEFAULT_EXPANSION.findall(text):
            if var in CHECKED_SECRETS and default:
                errors.append(f"service {name}: {var} has a default ({default!r}); a preflight must see the raw value")

    # A config (ari_credentials) is consumed by the services that mount it.
    config_text = {cname: "\n".join(_walk_strings(cfg)) for cname, cfg in configs.items()}

    for sname, svc in services.items():
        # The core `app` takes these optionally (unset turns the feature off); only a
        # profile-scoped service can START on the value, so only those must wait.
        if sname.startswith("secrets-preflight") or not svc.get("profiles"):
            continue
        body = "\n".join(_walk_strings({k: v for k, v in svc.items() if k not in ("depends_on", "profiles")}))
        for cref in svc.get("configs") or []:
            cname = cref.get("source") if isinstance(cref, dict) else cref
            body += "\n" + config_text.get(cname, "")
        needed = {var for var in CHECKED_SECRETS if _references(body, var)}
        if not needed:
            continue
        deps = svc.get("depends_on") or {}
        completed = {
            dep
            for dep, spec in (deps.items() if isinstance(deps, dict) else [])
            if isinstance(spec, dict) and spec.get("condition") == "service_completed_successfully"
        }
        covered: set[str] = set()
        for dep in completed:
            covered |= preflight_checks.get(dep, set())
        for var in sorted(needed - covered):
            errors.append(
                f"service {sname} consumes {var} but does not wait (service_completed_successfully) on a "
                f"secrets-preflight-* service that checks it"
            )
    return errors


def check_env_examples(root: Path) -> list[str]:
    errors: list[str] = []
    for name in ENV_EXAMPLES:
        path = root / name
        if not path.exists():
            continue
        text = path.read_text()
        for var in CHECKED_SECRETS:
            match = re.search(rf"^{var}=(.*)$", text, re.M)
            if match is None:
                errors.append(f"{name}: {var} is not listed (an operator cannot know to set it)")
            elif match.group(1).strip():
                errors.append(f"{name}: {var} has an example value ({match.group(1).strip()!r}); it must be empty")
    return errors


def check_notifier_role(root: Path) -> list[str]:
    path = root / "deploy/docker/docker-compose.yml"
    if not path.exists():
        return []
    doc = yaml.safe_load(path.read_text())
    svc = (doc.get("services") or {}).get("signal-notifier")
    if svc is None:
        return []
    env = svc.get("environment") or []
    lines = env if isinstance(env, list) else [f"{k}={v}" for k, v in env.items()]
    url = next((l for l in lines if l.startswith("DATABASE_URL=")), None)
    if url is None:
        return ["deploy/docker/docker-compose.yml: signal-notifier has no DATABASE_URL"]
    if re.search(r"://llamenos:", url) or "PG_PASSWORD" in url:
        return ["deploy/docker/docker-compose.yml: signal-notifier connects as the database owner; it needs a role and password of its own"]
    if "NOTIFIER_DB_PASSWORD" not in url:
        return ["deploy/docker/docker-compose.yml: signal-notifier's DATABASE_URL does not use NOTIFIER_DB_PASSWORD"]
    return []


def check_ansible_trust(root: Path) -> list[str]:
    errors: list[str] = []
    cfg = root / "deploy/ansible/ansible.cfg"
    if cfg.exists():
        text = cfg.read_text()
        if re.search(r"^\s*host_key_checking\s*=\s*(false|no|0)\b", text, re.I | re.M):
            errors.append("deploy/ansible/ansible.cfg: host_key_checking is off")
        if re.search(r"^\s*fact_caching\s*=\s*(jsonfile|redis|yaml|pickle)", text, re.I | re.M):
            errors.append("deploy/ansible/ansible.cfg: the fact cache is persistent; use `memory` (per-run)")
    for name in INVENTORY_EXAMPLES:
        path = root / name
        if not path.exists():
            continue
        text = path.read_text()
        if "StrictHostKeyChecking=yes" not in text or "UserKnownHostsFile=" not in text:
            errors.append(f"{name}: does not set ansible_ssh_common_args with StrictHostKeyChecking=yes and a pinned UserKnownHostsFile")
    for path in sorted((root / "deploy").rglob("*")):
        if (
            not path.is_file()
            or path.suffix in {".png", ".gz", ".zip", ".iso"}
            or ".terraform" in path.parts
            or path.name.startswith(("check-no-default-secrets", "no-default-secrets"))
        ):
            continue
        try:
            body = path.read_text()
        except UnicodeDecodeError:
            continue
        for lineno, line in enumerate(body.splitlines(), 1):
            if re.search(r"StrictHostKeyChecking[= ]+(accept-new|no)\b", line) and not line.lstrip().startswith(("#", "//", ";")):
                errors.append(f"{rel(root, path)}:{lineno}: trusts an unverified host key on first use")
    return errors


def check_pins(root: Path) -> list[str]:
    errors: list[str] = []
    req = root / "deploy/ansible/requirements.yml"
    if not req.exists():
        return ["deploy/ansible/requirements.yml does not exist (collections are installed unpinned)"]
    doc = yaml.safe_load(req.read_text()) or {}
    pinned: dict[str, str] = {}
    for entry in doc.get("collections") or []:
        pinned[entry.get("name", "")] = str(entry.get("version", ""))
    for name, version in pinned.items():
        if not PINNED.match(version):
            errors.append(f"deploy/ansible/requirements.yml: {name} is {version!r}, not an exact version")

    used: set[str] = set()
    for sub in ("roles", "playbooks", "templates", "setup.yml"):
        base = root / "deploy/ansible" / sub
        files = [base] if base.is_file() else (list(base.rglob("*")) if base.exists() else [])
        for path in files:
            if path.is_file() and path.suffix in {".yml", ".yaml", ".j2"}:
                for fqcn in COLLECTION_FQCN.findall(path.read_text()):
                    ns_coll = ".".join(fqcn.split(".")[:2])
                    if ns_coll != "ansible.builtin":
                        used.add(ns_coll)
    for coll in sorted(used - set(pinned)):
        errors.append(f"deploy/ansible/requirements.yml: the roles use {coll} but it is not pinned")

    txt = root / "deploy/ansible/requirements.txt"
    if not txt.exists():
        errors.append("deploy/ansible/requirements.txt does not exist (pip installs are unhashed)")
    else:
        body = txt.read_text()
        # Join continuation lines, then every requirement must be ==-pinned and carry a hash.
        for stmt in re.sub(r"\\\n\s*", " ", body).splitlines():
            stmt = stmt.strip()
            if not stmt or stmt.startswith("#"):
                continue
            if "==" not in stmt or "--hash=sha256:" not in stmt:
                errors.append(f"deploy/ansible/requirements.txt: {stmt.split()[0]} is not pinned with a hash")
    return errors


CHECKS = (
    check_compose_defaults,
    check_preflight_wiring,
    check_env_examples,
    check_notifier_role,
    check_ansible_trust,
    check_pins,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[3])
    root = parser.parse_args().root.resolve()
    errors = [e for check in CHECKS for e in check(root)]
    for error in errors:
        print(f"::error::{error}")
    if errors:
        print(f"FAIL: {len(errors)} default-secret / unverified-trust finding(s) (#2147)")
        return 1
    print("OK: no default secret, preflight wired, host keys verified, collections pinned")
    return 0


if __name__ == "__main__":
    sys.exit(main())
