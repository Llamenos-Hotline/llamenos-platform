#!/usr/bin/env python3
"""Fail if any shipped Caddy config does not parse, or can issue from anyone but Let's Encrypt.

Why this exists (#3585). The Android client hard-fails any TLS chain that does not
lead to an ISRG root (apps/android/app/src/main/res/xml/network_security_config.xml,
plus an OkHttp CertificatePinner). Caddy's default issuer list is Let's Encrypt THEN
ZeroSSL, so with no `acme_ca` one failed Let's Encrypt order issues a ZeroSSL
certificate: the web looks healthy and every Android client is dead. The Ansible
template pinned `acme_ca`; neither Docker Compose Caddyfile did, and a per-site
`tls <email>` (the legacy Ansible role's) quietly rebuilds the two-issuer list even
when `acme_ca` is set. Separately, Caddyfile.production did not parse with the
environment the production overlay gave it (DOWNLOADS_DOMAIN and UPDATES_DOMAIN were
never passed, so their site addresses were empty). Nothing noticed either, because
nothing ever ran Caddy over the files.

This runs `caddy adapt` over EVERY Caddy config in the repo, with the environment it
ships with, and asserts for each:

  1. it parses (the adapter exits 0), and
  2. every certificate Caddy would request is issued by exactly one issuer, the ACME
     module pointed at Let's Encrypt production, and no `preferred_chains` or ACME
     `profile` steers the chain: a chain that ends at a root no client pins is the
     outage, and the client pin set is immutable once released
     (docs/security/CERTIFICATE_PINS.md).

What "the environment it ships with" means, per kind of config:

  * deploy/docker/Caddyfile*: every service of docker-compose.yml that mounts one, merged with
    each overlay in that directory, exactly as Compose would (the service's `image` or
    `build`, its `volumes` to find which Caddyfile it mounts, its `environment` with
    `${VAR:-default}` / `${VAR:?}` resolved). The container sees ONLY those variables.
    Each stack is adapted twice: with nothing configured (the defaults a bare `docker
    compose up` gives, skipped when Compose itself refuses that) and with every
    operator-supplied variable set. A variable the stack requires that this script has
    no value for fails loudly: someone added a required variable, and this is the place
    that must learn it.
  * Ansible `.j2` templates: rendered by Ansible's own templating, once for EVERY
    combination of the template's feature flags (so no branch is unchecked), and adapted
    with the Caddy image that role's compose template pins.

The inventory is the compression check's (check-caddy-compression.py): ONE walker, so a
Caddy config added anywhere is covered by both or by neither, and a config this script
has no scenario for is an error, never a silent skip.

Only the Caddy version (and, for the production overlay, the `rate_limit` plugin) differ
between images, so each distinct image is used once: the `static` image is the
`caddy-builder` stage's binary copied verbatim (asserted below), so that stage is built.
Needs Docker and network on the machine running it; without Docker it exits 2 rather
than pass.

Usage: check-caddy-adapt.py [--root DIR] [--min N] [--only TEXT]   (cwd must be the repo root)
"""

from __future__ import annotations

import argparse
import importlib.util
import ipaddress
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

import yaml

LETS_ENCRYPT_PRODUCTION = "https://acme-v02.api.letsencrypt.org/directory"
# What an operator's .env supplies, as Compose would interpolate it. Real-looking and
# non-reserved (tls-identity-check.sh refuses example.org); never a real host.
OPERATOR_ENV = {
    "DOMAIN": "hotline-ops.org",
    "ACME_EMAIL": "ops@hotline-ops.org",
    "APP_DOMAIN": "app.hotline-ops.org",
    "API_DOMAIN": "api.hotline-ops.org",
    "CRYPTO_DOMAIN": "crypto.hotline-ops.org",
    "DOWNLOADS_DOMAIN": "downloads.hotline-ops.org",
    "UPDATES_DOMAIN": "updates.hotline-ops.org",
}
CADDY_CONFIG_IN_CONTAINER = "/etc/caddy/Caddyfile"
ADAPT_IMAGE_TAG = "llamenos-caddy-adapt:ci"
# The suffixes certmagic.SubjectQualifiesForPublicCert treats as never publicly issuable.
LOCAL_SUFFIXES = (".localhost", ".local", ".internal", ".home.arpa")


class Refusal(Exception):
    """The inputs to this check are wrong (not a defect in a Caddy config)."""


def load_inventory():
    """The compression check's walker, so there is exactly one list of Caddy configs."""
    path = Path(__file__).with_name("check-caddy-compression.py")
    spec = importlib.util.spec_from_file_location("check_caddy_compression", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # @dataclass resolves its own module through sys.modules
    spec.loader.exec_module(module)
    return module


# ───────────────────────────── issuer policy ─────────────────────────────


def is_public_subject(host: str) -> bool:
    """certmagic.SubjectQualifiesForPublicCert: would Caddy ask a public CA for this name?"""
    host = host.lower().strip()
    if not host or host == "localhost" or any(c.isspace() for c in host):
        return False
    if host.endswith(LOCAL_SUFFIXES):
        return False
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        return not (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_unspecified)
    except ValueError:
        return True


def subject_matches(pattern: str, host: str) -> bool:
    pattern, host = pattern.lower(), host.lower()
    if pattern == host:
        return True
    if pattern.startswith("*."):
        return host.partition(".")[2] == pattern[2:] and "." in host
    return False


def site_hosts(adapted: dict) -> list[str]:
    hosts: list[str] = []
    servers = adapted.get("apps", {}).get("http", {}).get("servers", {})
    for server in servers.values():
        for route in server.get("routes", []):
            for match in route.get("match", []):
                hosts.extend(match.get("host", []))
    return hosts


def describe(issuer: dict) -> str:
    return f"{issuer.get('module', '?')} ca={issuer.get('ca', '(Caddy default)')}"


def issuer_problems(adapted: dict) -> list[str]:
    """Why this adapted config could issue from anyone but Let's Encrypt production. Empty = fine."""
    policies = adapted.get("apps", {}).get("tls", {}).get("automation", {}).get("policies", [])
    problems: list[str] = []

    def issuer_list_problems(label: str, issuers: list[dict]) -> list[str]:
        out: list[str] = []
        if len(issuers) != 1:
            out.append(
                f"{label} lists {len(issuers)} issuers ({', '.join(describe(i) for i in issuers)}); "
                "exactly one is allowed, Let's Encrypt production. A second one is the ZeroSSL fallback "
                "whose certificate the Android client refuses."
            )
            return out
        issuer = issuers[0]
        if issuer.get("module") != "acme":
            out.append(f"{label} issues with `{issuer.get('module')}`, not ACME; Android clients refuse its chain.")
        elif issuer.get("ca") != LETS_ENCRYPT_PRODUCTION:
            out.append(
                f"{label} uses ACME CA {issuer.get('ca', '(Caddy default)')!s}, not the pinned "
                f"{LETS_ENCRYPT_PRODUCTION}. Set `acme_ca` explicitly; the default is Caddy's choice, not ours."
            )
        for key in ("preferred_chains", "profile"):
            if key in issuer:
                out.append(
                    f"{label} sets `{key}`. Nothing here may choose which Let's Encrypt root the chain ends at: "
                    "a chain that ends at a root no client pins is the outage (docs/security/CERTIFICATE_PINS.md)."
                )
        return out

    default_policy = next((p for p in policies if not p.get("subjects")), None)
    for n, policy in enumerate(policies):
        subjects = policy.get("subjects", [])
        label = f"TLS automation policy #{n + 1}" + (f" ({', '.join(subjects)})" if subjects else " (every other name)")
        if "issuers" in policy:
            problems += issuer_list_problems(label, policy["issuers"])
        else:
            public = [s for s in subjects if is_public_subject(s)]
            if not subjects or public:
                problems.append(
                    f"{label} names no issuer, so Caddy's default list applies (Let's Encrypt, then ZeroSSL)"
                    + (f" for {', '.join(public)}." if public else ".")
                )

    for host in site_hosts(adapted):
        if not is_public_subject(host):
            continue
        specific = [p for p in policies if any(subject_matches(s, host) for s in p.get("subjects", []))]
        chosen = specific[0] if specific else default_policy
        if chosen is None or "issuers" not in chosen:
            problems.append(
                f"site `{host}` is covered by no policy that names an issuer, so Caddy's default list applies "
                f"(Let's Encrypt, then ZeroSSL). Add `acme_ca {LETS_ENCRYPT_PRODUCTION}` to the global options block."
            )
    # Report each distinct problem once, in order.
    return list(dict.fromkeys(problems))


# ───────────────────────── Docker Compose stacks ─────────────────────────


def env_list(environment) -> dict[str, str]:
    if not environment:
        return {}
    if isinstance(environment, dict):
        return {k: "" if v is None else str(v) for k, v in environment.items()}
    out: dict[str, str] = {}
    for entry in environment:
        key, _, value = str(entry).partition("=")
        out[key] = value
    return out


def merge_service(base: dict, overlay: dict) -> dict:
    """Compose's merge for the keys that matter here: later wins, maps and lists merge by key."""
    merged = dict(base)
    for key, value in overlay.items():
        if key == "environment":
            merged[key] = {**env_list(base.get(key)), **env_list(value)}
        elif key == "volumes":
            by_target: dict[str, str] = {}
            for volume in [*base.get(key, []), *value]:
                by_target[str(volume).split(":")[1] if ":" in str(volume) else str(volume)] = str(volume)
            merged[key] = list(by_target.values())
        elif key == "build" and isinstance(value, dict) and isinstance(base.get(key), dict):
            merged[key] = {**base[key], **value}
        else:
            merged[key] = value
    return merged


INTERPOLATION = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}")


def interpolate(value: str, operator: dict[str, str]) -> str | None:
    """Compose interpolation against `operator`. None means Compose itself would refuse (`:?`)."""

    class Refused(Exception):
        pass

    def one(m: re.Match[str]) -> str:
        name, op, arg = m.group(1), m.group(2), m.group(3)
        current = operator.get(name)
        if op is None:
            return current or ""
        unset = current is None or (op.startswith(":") and current == "")
        if op.endswith("-"):
            return arg if unset else (current or "")
        if unset:  # `?`
            raise Refused(name)
        return current or ""

    try:
        return INTERPOLATION.sub(one, value)
    except Refused:
        return None


def load_compose(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


@dataclass
class Scenario:
    config: Path
    label: str
    env: dict[str, str]
    image: str  # a pullable reference, or "build:<dockerfile>|<context>|<target>"


@dataclass
class ComposeScenarios:
    scenarios: list[Scenario] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)


def compose_scenarios(docker_dir: Path) -> ComposeScenarios:
    result = ComposeScenarios()
    base_path = docker_dir / "docker-compose.yml"
    if not base_path.is_file():
        return result
    base = load_compose(base_path)
    stacks = [(base_path.name, [base_path])] + [
        (f"{base_path.name} + {p.name}", [base_path, p])
        for p in sorted(docker_dir.glob("docker-compose.*.yml"))
    ]
    seen: set[tuple] = set()
    for stack_name, files in stacks:
        services: dict[str, dict] = {}
        for f in files:
            for name, service in (load_compose(f).get("services") or {}).items():
                services[name] = merge_service(services.get(name, {}), service or {})
        for name, caddy in services.items():
            mount = next(
                (str(v).split(":") for v in caddy.get("volumes", []) if str(v).split(":")[1:2] == [CADDY_CONFIG_IN_CONTAINER]),
                None,
            )
            if mount:
                add_scenarios(result, seen, docker_dir, stack_name, files, name, caddy, mount[0])
    return result


def add_scenarios(
    result: ComposeScenarios, seen: set[tuple], docker_dir: Path, stack_name: str, files: list[Path],
    name: str, caddy: dict, source: str,
) -> None:
    """One service of one stack that mounts a Caddy config, with nothing and with everything configured."""
    config = (docker_dir / source).resolve()
    if "build" in caddy:
        build = caddy["build"]
        dockerfile = (files[-1].parent / build["context"] / build["dockerfile"]).resolve()
        image = f"build:{dockerfile}|{(files[-1].parent / build['context']).resolve()}|{build.get('target', '')}"
    else:
        image = caddy["image"]
    for variant, operator in (("defaults", {}), ("configured", dict(OPERATOR_ENV))):
        env: dict[str, str] = {}
        refused = False
        for key, value in env_list(caddy.get("environment")).items():
            resolved = interpolate(value, operator)
            if resolved is None:
                refused = True
                missing = re.findall(r"\$\{([A-Za-z0-9_]+):?\?", value)
                if variant == "configured":
                    raise Refusal(
                        f"{stack_name}: the {name} service requires {', '.join(missing) or key}, which "
                        "OPERATOR_ENV in check-caddy-adapt.py has no value for. Add it there so this "
                        "check adapts the config with the variable set."
                    )
                result.skipped.append(f"{config.name} ({stack_name}, {variant}): Compose refuses it without {', '.join(missing)}")
                break
            env[key] = resolved
        if refused:
            continue
        key = (config, tuple(sorted(env.items())), image)
        if key in seen:
            continue
        seen.add(key)
        result.scenarios.append(Scenario(config, f"{config.name} [{stack_name}, {variant}]", env, image))


# ───────────────────────── Ansible templates ─────────────────────────

CADDY_IMAGE_DEFAULT = re.compile(r"image:\s*\{\{\s*llamenos_caddy_image\s*\|\s*default\('([^']+)'\)")


def flag_matrix(prefix: str, flags: dict[str, tuple], base: dict) -> list[tuple[str, dict]]:
    """Every combination of `flags` ({var: (off, on)}), named so a failure says which."""
    names = list(flags)
    out = []
    for combo in itertools.product((0, 1), repeat=len(names)):
        variables = dict(base)
        for name, bit in zip(names, combo):
            variables[name] = flags[name][bit]
        out.append((f"{prefix}-" + "".join(f"{n[:6]}{b}" for n, b in zip(names, combo)), variables))
    return out


def ansible_templates(ansible_dir: Path, configs: list[Path]) -> list[dict]:
    """Per `.j2` Caddyfile template: its scenarios and the compose template naming its image."""
    domain = "hotline-ops.org"
    common = {"acme_email": "ops@hotline-ops.org", "domain": domain, "ntfy_domain": f"push.{domain}"}
    specs = {
        "roles/llamenos-caddy/templates/caddy.j2": {
            "image_from": "roles/llamenos-caddy/templates/compose/caddy.j2",
            "scenarios": flag_matrix(
                "caddy",
                {
                    "api_subdomain": ("", "api"),
                    "observability_enabled": (False, True),
                    "llamenos_disk_encrypted": (True, False),
                    "_caddy_serves_app": (False, True),
                    "_caddy_serves_ntfy": (False, True),
                    "llamenos_update_server_enabled": (False, True),
                },
                {**common, "updates_domain": f"updates.{domain}", "releases_domain": f"releases.{domain}"},
            ),
        },
        "roles/llamenos/templates/caddy.j2": {
            "image_from": "roles/llamenos/templates/docker-compose.j2",
            "scenarios": flag_matrix("legacy", {"llamenos_ntfy_enabled": (False, True)}, common),
        },
    }
    found = []
    for config in configs:
        if config.suffix != ".j2":
            continue
        rel = config.resolve().relative_to(ansible_dir.resolve()).as_posix()
        if rel not in specs:
            raise Refusal(
                f"{config} is a Caddy template in the inventory but check-caddy-adapt.py has no scenarios for it. "
                "Add its feature flags and the compose template naming its image to `specs`; a config this "
                "check cannot render is a config it does not check."
            )
        spec = specs[rel]
        image = CADDY_IMAGE_DEFAULT.search((ansible_dir / spec["image_from"]).read_text(encoding="utf-8"))
        if not image:
            raise Refusal(f"{spec['image_from']} no longer pins the Caddy image with `llamenos_caddy_image | default('...')`.")
        found.append({"config": config, "src": rel, "image": image.group(1), "scenarios": spec["scenarios"]})
    return found


def render_templates(ansible_dir: Path, template: dict, out_dir: Path) -> None:
    scenarios = [
        {"name": name, "src": template["src"], "vars": variables} for name, variables in template["scenarios"]
    ]
    proc = subprocess.run(
        [
            "ansible-playbook", "-i", "localhost,", "-c", "local",
            str(ansible_dir / "playbooks" / "check-caddyfile-templates.yml"),
            "-e", json.dumps({"caddy_scenarios": scenarios, "caddy_render_dir": str(out_dir)}),
        ],
        capture_output=True, text=True, cwd=ansible_dir,
        env=dict(os.environ, ANSIBLE_BECOME="false", ANSIBLE_CONFIG=str(ansible_dir / "ansible.cfg")),
    )
    if proc.returncode != 0:
        raise Refusal(f"could not render {template['src']}:\n{(proc.stdout + proc.stderr)[-1500:]}")


# ───────────────────────────── Caddy runner ─────────────────────────────


def docker(*args: str, **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", *args], capture_output=True, text=True, **kwargs)


def ensure_docker() -> None:
    if subprocess.run(["docker", "info"], capture_output=True).returncode != 0:
        raise Refusal("Docker is not usable here. This check runs Caddy; it will not pass without it.")


def resolve_image(image: str, root: Path, built: dict[str, str]) -> str:
    if not image.startswith("build:"):
        return image
    if image in built:
        return built[image]
    dockerfile, context, target = image[len("build:"):].split("|")
    text = Path(dockerfile).read_text(encoding="utf-8")
    if target == "static":
        # The static image is Caddy + the SPA; its caddy binary is the builder's, verbatim.
        stage = text.split(" AS static", 1)[1] if " AS static" in text else ""
        if "COPY --from=caddy-builder /usr/bin/caddy /usr/bin/caddy" not in stage:
            raise Refusal(
                f"{dockerfile}: the `static` stage no longer copies its caddy binary from `caddy-builder`, "
                "so building that stage no longer tells you what the shipped image parses."
            )
        target = "caddy-builder"
    build = docker("build", "-q", "-f", dockerfile, "--target", target, "-t", ADAPT_IMAGE_TAG, context)
    if build.returncode != 0:
        raise Refusal(f"could not build the Caddy image from {dockerfile} (target {target}):\n{build.stderr[-1500:]}")
    built[image] = ADAPT_IMAGE_TAG
    return ADAPT_IMAGE_TAG


def adapt_one(image: str, config: Path, env: dict[str, str]) -> tuple[int, str, str]:
    args = ["run", "--rm", "-v", f"{config}:{CADDY_CONFIG_IN_CONTAINER}:ro"]
    for key, value in env.items():
        args += ["-e", f"{key}={value}"]
    args += [image, "caddy", "adapt", "--config", CADDY_CONFIG_IN_CONTAINER, "--adapter", "caddyfile"]
    proc = docker(*args)
    return proc.returncode, proc.stdout, proc.stderr


BATCH = r"""for f in /cfg/*.Caddyfile; do
  out=$(caddy adapt --config "$f" --adapter caddyfile 2>/tmp/err); rc=$?
  echo "@@@BEGIN $(basename "$f" .Caddyfile) $rc"
  if [ "$rc" -eq 0 ]; then echo "$out"; else cat /tmp/err; fi
done"""


def adapt_batch(image: str, directory: Path) -> dict[str, tuple[int, str]]:
    proc = docker("run", "--rm", "-v", f"{directory}:/cfg:ro", image, "sh", "-c", BATCH)
    if proc.returncode != 0:
        raise Refusal(f"the batch adapt run failed:\n{proc.stderr[-1500:]}")
    results: dict[str, tuple[int, str]] = {}
    for chunk in proc.stdout.split("@@@BEGIN ")[1:]:
        header, _, body = chunk.partition("\n")
        name, rc = header.rsplit(" ", 1)
        results[name] = (int(rc), body)
    return results


# ───────────────────────────────── main ─────────────────────────────────


Problem = tuple[str, str, str]  # (config, scenario, what is wrong)


def judge(config: Path, scenario: str, rc: int, out: str, err: str = "") -> list[Problem]:
    if rc != 0:
        detail = (err or out).strip()[-400:]
        hint = (
            " A site address expanded to nothing: an environment variable it names is empty or not passed to the container."
            if "without any key" in detail else ""
        )
        return [(str(config), scenario, f"caddy adapt failed (exit {rc}): {detail}{hint}")]
    try:
        adapted = json.loads(out)
    except json.JSONDecodeError as e:
        return [(str(config), scenario, f"caddy adapt printed something that is not JSON: {e}")]
    return [(str(config), scenario, p) for p in issuer_problems(adapted)]


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path("deploy"))
    parser.add_argument("--min", type=int, default=None, dest="minimum")
    parser.add_argument(
        "--only", action="append", default=[], metavar="TEXT",
        help="adapt only the configs whose path contains TEXT (repeatable). For working on one file; every "
             "config must still HAVE a scenario, and CI never passes this.",
    )
    args = parser.parse_args(argv)

    inventory = load_inventory()
    minimum = inventory.DEFAULT_MIN if args.minimum is None else args.minimum
    configs = inventory.find_configs(args.root) if args.root.is_dir() else []
    if len(configs) < minimum:
        print(
            f"Found only {len(configs)} Caddy config(s) under {args.root} (expected at least {minimum}). "
            "The search is wrong, so this check would pass without checking anything.",
            file=sys.stderr,
        )
        return 2

    docker_dir, ansible_dir = (args.root / "docker").resolve(), (args.root / "ansible").resolve()
    try:
        ensure_docker()
        compose = compose_scenarios(docker_dir)
        templates = ansible_templates(ansible_dir, configs)
        covered = {s.config for s in compose.scenarios} | {t["config"].resolve() for t in templates}
        uncovered = [c for c in configs if c.resolve() not in covered]
        if uncovered:
            raise Refusal(
                "no scenario adapts: " + ", ".join(str(c) for c in uncovered) + ". A Caddy config that no Compose "
                "`caddy` service mounts and no known Ansible template renders is not checked; wire it into a "
                "stack or teach check-caddy-adapt.py about it."
            )

        def wanted(path: Path) -> bool:
            return not args.only or any(text in str(path) for text in args.only)

        problems: list[Problem] = []
        checked: list[str] = []
        built: dict[str, str] = {}
        for s in (s for s in compose.scenarios if wanted(s.config)):
            image = resolve_image(s.image, args.root, built)
            rc, out, err = adapt_one(image, s.config, s.env)
            problems += judge(s.config, s.label, rc, out, err)
            checked.append(f"{s.label} ({', '.join(sorted(s.env)) or 'no environment'})")
        for template in (t for t in templates if wanted(t["config"])):
            with tempfile.TemporaryDirectory() as tmp:
                render_templates(ansible_dir, template, Path(tmp))
                results = adapt_batch(template["image"], Path(tmp))
            expected = {name for name, _ in template["scenarios"]}
            if set(results) != expected:
                raise Refusal(f"{template['src']}: adapted {len(results)} of {len(expected)} rendered scenarios; the batch lost some.")
            for name, (rc, out) in sorted(results.items()):
                problems += judge(template["config"], name, rc, out)
            checked.append(f"{template['src']} x{len(results)} flag combinations on {template['image'].split('@')[0]}")
    except Refusal as e:
        print(f"::error::{e}", file=sys.stderr)
        return 2

    print(f"Adapted {len(configs)} Caddy config(s) with Caddy:")
    for line in checked:
        print(f"  {line}")
    for line in compose.skipped:
        print(f"  (not adapted: {line})")
    if problems:
        grouped: dict[tuple[str, str], list[str]] = {}
        for config, scenario, message in problems:
            grouped.setdefault((config, message), []).append(scenario)
        for (config, message), scenarios in grouped.items():
            more = f" (and {len(scenarios) - 1} more scenarios)" if len(scenarios) > 1 else ""
            print(f"::error::{config}: [{scenarios[0]}] {message}{more}")
        return 1
    print("OK: every Caddy config parses and issues only from Let's Encrypt production")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
