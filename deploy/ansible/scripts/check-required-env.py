#!/usr/bin/env python3
"""Assert every env var apps/worker/lib/config.ts requires at startup is
actually produced by BOTH Ansible .env templates.

Why this exists (PR #771 review round 2, issue #716): roles/llamenos/templates/
env.j2 (the deprecated monolithic deploy path) silently drifted from
roles/llamenos-app/templates/env/app.j2 (the per-service production path) and
ended up missing DATABASE_URL entirely -- config.ts hard-fails at startup
without it, so the container never booted. That bug shipped because nothing
checked the two templates stayed in sync. This script is that check.

It does NOT hand-maintain its own copy of the required-var list -- it parses
apps/worker/lib/config.ts itself, so a future var added there (and forgotten
in the Ansible templates) fails CI immediately instead of silently drifting
again.

Usage:
    python3 deploy/ansible/scripts/check-required-env.py

The script ALWAYS renders its own inputs, into a fresh temporary directory
it creates and deletes per run, by invoking playbooks/check-env-templates.yml
once per scenario -- the production/required-vars scenario, the
all-optional-features scenario, the two /api/test-* dev-route scenarios
(staging must emit the vars, production must not) and the in-app-calling
scenario. It never reads a pre-existing file.

That is deliberate, and it is the fix for a real hole. This script used to
render to fixed /tmp paths and short-circuit with `if all(p.is_file() for p in
rendered): return`. On any machine where /tmp survives between runs -- notably
the self-hosted runner fleet, where three runners share one box -- the second
and every later invocation reused the FIRST run's output. Deleting SERVER_SECRET
from templates/env/_worker-required-env.j2 still produced "PASSED, rc=0",
because the stale render still contained it. This is the only env-var drift
guard in the repo, so a green that means nothing is worse than no guard at all.
A fixed path on a shared machine was also trivially guessable/poisonable by any
other user on the box. Both problems are closed by owning a private directory
per run: there is no longer any code path that can read another run's files.

Requires ansible-playbook on PATH (CI's ansible-validate job installs it).

Exits non-zero (and prints exactly what's missing, from which file) on any
gap. Run from anywhere; pass --repo-root explicitly if the auto-computed
root is wrong.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

# Unconditionally-required vars are extracted generically from any
# `assertNonEmpty(env, 'X')` / `assertHex64(env, 'X')` call site at the TOP
# LEVEL of a function body in config.ts -- including the one INSIDE
# assertDatabaseUrl(), which itself calls `assertNonEmpty(env, 'DATABASE_URL')`.
# No hardcoded var names here.
#
# The two-space indent anchor matters. An identical call nested inside an
# `if`/`else if` is NOT an unconditional requirement: config.ts asserts
# ADMIN_DECRYPTION_PUBKEY only when ADMIN_PUBKEY is set (#1283). Matching it
# anywhere in the file made this script demand that var in the
# no-admin-configured render, where the template correctly emits nothing --
# a false failure that says the templates are broken when they are right.
UNCONDITIONAL_RE = re.compile(
    r"^ {2}assert(?:NonEmpty|Hex64)\(\s*env\s*,\s*'([A-Z_][A-Z0-9_]*)'\s*\)",
    re.MULTILINE,
)

# The same call nested deeper: required only in some configurations. Every
# such var must appear in PAIRED_REQUIRED_VARS below, or extract_required_vars
# refuses to run -- so a future conditional assert cannot silently escape
# checking the way an unconditional one cannot silently escape it today.
NESTED_ASSERT_RE = re.compile(
    r"^ {4,}assert(?:NonEmpty|Hex64)\(\s*env\s*,\s*'([A-Z_][A-Z0-9_]*)'\s*\)",
    re.MULTILINE,
)

# Conditionally-required vars, mapped to the var that switches the
# requirement on: config.ts refuses to boot when the trigger is present and
# the dependent is not. A render where the trigger is absent proves nothing
# about the pair, so these are checked against the "everything enabled"
# scenario (scripts/full-scenario.extra-vars.json), which sets the trigger --
# and the check fails if that fixture ever stops setting it, rather than
# passing vacuously.
#
#   ADMIN_DECRYPTION_PUBKEY <- ADMIN_PUBKEY: the admin's X25519 HPKE recipient
#     key, a different key from the Ed25519 signing key ADMIN_PUBKEY. Sealing
#     admin envelopes to the Ed25519 key produced ciphertext nobody could open
#     (#1283), so the app now fails closed and the templates must emit both.
PAIRED_REQUIRED_VARS = {
    "ADMIN_DECRYPTION_PUBKEY": "ADMIN_PUBKEY",
}

# Conditionally-required vars (e.g. WEBHOOK_BASE_URL, only required when
# ENVIRONMENT === 'production') are expressed as raw env['...'] lookups
# inside the "--- Production-required vars ---" section rather than an
# assertX(env, 'X') call, so they need a section-scoped pattern -- still
# parsed FROM config.ts's source text, not hardcoded independently of it.
SECTION_RE = re.compile(
    r"// --- Production-required vars ---(.*?)// --- ", re.DOTALL
)
ENV_LOOKUP_RE = re.compile(r"env\['([A-Z_][A-Z0-9_]*)'\]")

# Optional vars: unlike the required list above, these are never asserted by
# config.ts (they gate an optional feature and warn-not-throw when absent),
# so there's no single call-site shape to parse generically. Hand-maintained
# here, but each one names its real consumer so "is this actually dead" stays
# checkable by grep, not by trusting this comment:
#   APNS_KEY_P8/APNS_KEY_ID/APNS_TEAM_ID -> apps/worker/lib/voip-push.ts,
#     apps/worker/lib/push-dispatch.ts (iOS VoIP + regular push signing)
#   NTFY_URL/NTFY_AUTH_TOKEN             -> same two files (Android push via ntfy)
#   GLITCHTIP_DSN                        -> apps/worker/routes/config.ts (client crash reporting DSN)
#   SIGNAL_NOTIFIER_BEARER_TOKEN         -> signal-notifier/ sidecar auth
#   METRICS_SCRAPE_TOKEN                 -> apps/worker/routes/metrics.ts (bearer auth for
#                                            /api/metrics/prometheus; without it the Prometheus
#                                            `llamenos-app` scrape can never authenticate, #1148)
#   APP_DOWNLOAD_URL                     -> apps/worker/routes/invite-page.ts (the invite page's
#                                            download link; absent, the page offers none, #2394)
#   SSRF_SIDECAR_HOSTS                   -> apps/worker/lib/ssrf-guard.ts (hostnames of the stack's own
#                                            sidecars exempt from the internal-address ban; absent,
#                                            the guard uses the compose service names, #3432)
#   DEFAULT_PHONE_COUNTRY                -> apps/worker/lib/phone-number.ts + routes/config.ts (the
#                                            country national-format numbers are read in, served to
#                                            clients as defaultPhoneCountry; absent, only numbers with
#                                            a + country code are accepted, #3563)
#
# Verified in review round 2 (PR #771): the first four groups already had
# real consumers AND unit test coverage (push-dispatch.test.ts,
# voip-push.test.ts) despite the review flagging them as possibly dead --
# only DEMO_RESET_CRON was genuinely unwired at the Ansible layer (no var
# existed in vars.example.yml or either .env template) despite already
# having an app-side consumer and test -- and it went with demo mode in #1604,
# along with DEMO_MODE and DEMO_MODE_CONFIRM. This list, checked
# against the "optional vars" scenario render
# (scripts/full-scenario.extra-vars.json), is what proves that's still true
# and stays true.
OPTIONAL_VARS_WITH_CONSUMERS = [
    "APNS_KEY_P8",
    "APNS_KEY_ID",
    "APNS_TEAM_ID",
    "NTFY_URL",
    "NTFY_AUTH_TOKEN",
    "GLITCHTIP_DSN",
    "SIGNAL_NOTIFIER_BEARER_TOKEN",
    "METRICS_SCRAPE_TOKEN",
    "APP_DOWNLOAD_URL",
    "SSRF_SIDECAR_HOSTS",
    "DEFAULT_PHONE_COUNTRY",
]


# --- Developer/test-route vars (/api/test-*), issue #723 / #1133 -------------
#
# DEV_ROUTES_ENABLED and DEV_RESET_SECRET open the destructive /api/test-*
# surface. They have to render on a staging target (or the end-to-end suite
# gets 404s and cannot bootstrap a deployed host at all -- the original #723
# blocker) and must NEVER render on a production one (a templated database-reset
# backdoor on a host serving real callers).
#
# Those are opposite outcomes from the SAME inputs, so neither can be proven by
# the existing renders: the required-vars scenario is production with the flags
# off, and the full scenario is staging with the flags off. Two extra renders,
# differing only in app_environment, are what make the conditional in
# templates/env/_worker-required-env.j2 falsifiable in both directions.
DEV_ROUTE_VARS = ["DEV_ROUTES_ENABLED", "DEV_RESET_SECRET"]

# Obvious non-secret fixture, >= MIN_DEPLOYED_SECRET_LENGTH (32) in
# apps/worker/lib/dev-surfaces.ts so the value is one a staging host would
# actually accept rather than one it would reject for being too short.
DEV_ROUTE_SECRET_FIXTURE = "check-required-env-fixture-not-a-real-secret-0000"
MIN_DEPLOYED_SECRET_LENGTH = 32
assert len(DEV_ROUTE_SECRET_FIXTURE) >= MIN_DEPLOYED_SECRET_LENGTH


def check_dev_route_vars(
    staging_targets: dict[str, Path], production_targets: dict[str, Path]
) -> list[str]:
    """Assert /api/test-* vars render on staging and are refused on production.

    Both scenarios are handed dev_routes_enabled=true and a >= 32-char
    dev_reset_secret. The only difference is app_environment, so a template that
    ignores app_environment fails the production half and a template that drops
    the vars altogether fails the staging half.
    """
    failures: list[str] = []

    for label, path in staging_targets.items():
        if not path.is_file():
            continue  # reported as a missing render by the caller
        keys = {k for k, v in rendered_env(path).items() if v}
        missing = [v for v in DEV_ROUTE_VARS if v not in keys]
        if missing:
            failures.append(
                f"{label}: missing {', '.join(missing)} even though this render set "
                "app_environment=staging, dev_routes_enabled=true and a "
                f"{len(DEV_ROUTE_SECRET_FIXTURE)}-char dev_reset_secret. Without these "
                "the deployed worker serves 404 on every /api/test-* route, so the "
                "end-to-end suite cannot reset or seed a staging target and cannot "
                f"run against a deployed host at all (issue #723). Rendered file: {path}"
            )
        else:
            print(
                f"[check-required-env] OK   {label}: "
                f"{', '.join(DEV_ROUTE_VARS)} reach a staging render"
            )

    for label, path in production_targets.items():
        if not path.is_file():
            continue
        keys = set(rendered_env(path))
        present = [v for v in DEV_ROUTE_VARS if v in keys]
        if present:
            failures.append(
                f"{label}: {', '.join(present)} was templated even though this render "
                "set app_environment=production. That writes a destructive "
                "database-reset backdoor (/api/test-*) into the .env of a host serving "
                "real callers and volunteers. templates/env/_worker-required-env.j2 "
                "must omit these vars when app_environment is 'production' -- see the "
                "three-layer comment above them (preflight guard, this render-time "
                f"guard, config.ts startup guard). Rendered file: {path}"
            )
        else:
            print(
                f"[check-required-env] OK   {label}: "
                f"{', '.join(DEV_ROUTE_VARS)} correctly absent from a production render"
            )

    return failures


# --- Deployed-database reachability (the other half of #723's blocker) ------
#
# The end-to-end suite asserts persisted state straight from PostgreSQL
# (tests/db-helpers.ts). A deployed target publishes no database port, so with
# the /api/test-* routes alone the suite would still have been reading the
# CONTROL NODE's database while the server wrote to the deployment's -- a green
# run that proved nothing. The compose templates publish the port on 127.0.0.1
# ONLY, and only on an E2E target; the operator forwards it over SSH.
#
# Same falsifiability requirement as the env vars above: the port must appear on
# a staging render and must NOT appear on a production one, from identical
# inputs. "127.0.0.1:" is what makes it loopback-only -- a bare "5432:5432"
# would expose the database to the whole internet, so the check demands the
# literal loopback address rather than merely the presence of a port.
PG_LOOPBACK_RE = re.compile(r'^\s*-\s*"127\.0\.0\.1:\d+:5432"\s*$', re.MULTILINE)
PG_ANY_PORT_RE = re.compile(r'^\s*-\s*"?[^"\n]*:5432"?\s*$', re.MULTILINE)


def _postgres_block(text: str) -> str:
    """The `postgres:` service block of a rendered compose file."""
    start = text.find("\n  postgres:\n")
    if start < 0:
        return ""
    body = text[start + 1 :]
    for i, line in enumerate(body.splitlines()):
        if i and line and not line.startswith("    ") and not line.startswith("#"):
            return "\n".join(body.splitlines()[:i])
    return body


# Networks that are internal-only but whose definition is NOT in the file being
# checked: the per-service roles declare `llamenos-internal` as `external: true`
# and it is created elsewhere. Without this, that name reads as "routable" and
# the staging check passes on a render that cannot actually publish anything.
KNOWN_INTERNAL_NETWORKS = {"internal", "llamenos-internal"}


def _internal_networks(text: str) -> set[str]:
    """Top-level networks declared `internal: true`.

    A container attached ONLY to such a network cannot publish a host port --
    see check_pg_port_publication.
    """
    start = text.find("\nnetworks:\n")
    if start < 0:
        return set()
    internal: set[str] = set(KNOWN_INTERNAL_NETWORKS)
    current: str | None = None
    for line in text[start + 1 :].splitlines()[1:]:
        if line and not line.startswith(" "):
            break
        stripped = line.strip()
        if line.startswith("  ") and not line.startswith("    ") and stripped.endswith(":"):
            current = stripped[:-1]
        elif current and stripped.replace(" ", "") == "internal:true":
            internal.add(current)
    return internal


def _attached_networks(pg_block: str) -> list[str]:
    out: list[str] = []
    lines = pg_block.splitlines()
    for i, line in enumerate(lines):
        if line.strip() == "networks:":
            for item in lines[i + 1 :]:
                if item.strip().startswith("- "):
                    out.append(item.strip()[2:].strip())
                elif item.strip().endswith(":"):
                    break
            break
    return out


def check_pg_port_publication(
    staging_targets: dict[str, Path], production_targets: dict[str, Path]
) -> list[str]:
    """Assert the database port is published on loopback for an E2E target only.

    Two separate claims per staging render, because the first one alone was not
    enough and that was found the hard way on a real deploy:

      1. the `ports:` entry exists, bound to 127.0.0.1 (a bare "5432:5432"
         would put the database on the whole internet);
      2. the postgres service is attached to at least one network that is NOT
         `internal: true`. Docker ACCEPTS a ports entry on an internal-only
         container, records the binding, installs no DNAT rule, and nothing
         listens -- a silent no-op that looks configured in `docker inspect`.
         Checking only (1) would have passed on exactly that broken deploy.
    """
    failures: list[str] = []

    for label, path in staging_targets.items():
        if not path.is_file():
            continue
        text = path.read_text()
        if not PG_LOOPBACK_RE.search(text):
            failures.append(
                f"{label}: no 127.0.0.1:<port>:5432 publication even though this render "
                "set app_environment=staging and dev_routes_enabled=true. Without it "
                "nothing outside the deployed host can reach its database, so the "
                "end-to-end suite's direct-database assertions would silently read the "
                "control node's own database instead (the false-green this exists to "
                f"prevent). Rendered file: {path}"
            )
            continue

        attached = _attached_networks(_postgres_block(text))
        internal = _internal_networks(text)
        routable = [n for n in attached if n not in internal]
        if not routable:
            failures.append(
                f"{label}: postgres publishes 127.0.0.1:<port>:5432 but is attached only "
                f"to internal-only network(s) {', '.join(attached) or '(none)'}. Docker "
                "accepts that ports entry, records the binding in the container, "
                "installs NO DNAT rule and nothing ever listens -- so the publication "
                "is a silent no-op that looks correct in `docker inspect`. Attach "
                "postgres to an additional non-internal bridge in the same conditional "
                f"as the ports entry. Rendered file: {path}"
            )
        else:
            print(
                f"[check-required-env] OK   {label}: database published on loopback "
                f"and reachable through non-internal network(s) {', '.join(routable)}"
            )

    for label, path in production_targets.items():
        if not path.is_file():
            continue
        text = path.read_text()
        exposed = PG_ANY_PORT_RE.findall(text)
        if exposed:
            failures.append(
                f"{label}: the database port is published ({', '.join(e.strip() for e in exposed)}) "
                "even though this render set app_environment=production. A production "
                "host must publish no database port at all -- the only reachable "
                "surface is the app behind Caddy. Rendered file: " + str(path)
            )
            continue
        attached = _attached_networks(_postgres_block(text))
        internal = _internal_networks(text)
        routable = [n for n in attached if n not in internal]
        if routable:
            failures.append(
                f"{label}: postgres is attached to non-internal network(s) "
                f"{', '.join(routable)} on a production render. The database must sit "
                "only on the internal network there -- the extra bridge exists solely "
                f"to make the E2E loopback publish work. Rendered file: {path}"
            )
        else:
            print(
                f"[check-required-env] OK   {label}: database publishes no port and "
                "stays on the internal network on a production render"
            )

    return failures


# In-app calling (#1657, #1659). Each of these was consumed by apps/worker/ and
# assigned in NO Ansible template; roles/kamailio carried a COMMENT saying an
# operator had to add them "by hand", and nothing failed when that was skipped.
CALLING_VARS = {
    "SIP_REGISTRAR_SECRET": "llamenos_asterisk_enabled",
    # The PBX's ARI endpoint (#1332): the worker provisions the trunk and every
    # volunteer endpoint through it, and takes no hub's word for where it is.
    "ARI_REST_URL": "llamenos_asterisk_enabled",
    "ARI_USERNAME": "llamenos_asterisk_enabled",
    "ARI_PASSWORD": "llamenos_asterisk_enabled",
    # The SIP edge (#3579, #3240): without them no trunk can be created and the
    # edge learns no carrier.
    "SIP_TRUNK_HEADER_SECRET": "llamenos_asterisk_enabled",
    "SIP_EDGE_TOKEN": "llamenos_asterisk_enabled",
    "SIP_EDGE_CONTROL_URL": "llamenos_asterisk_enabled",
    "TURN_HOST": "llamenos_coturn_enabled",
    "TURN_SECRET": "llamenos_coturn_enabled",
    "SIP_TLS_CA_FILE": "kamailio_enabled",
}

# `SIP_TLS_CA_FILE` names a path INSIDE the app container, so the variable is
# only correct alongside the bind mount that makes it readable. Without the
# mount, readSipTlsTrustAnchor logs "not readable" and returns undefined --
# worse than the unset variable it replaced, because the outcome is identical
# and an error line now implies a broken anchor rather than an absent one. PR
# #1656 declined to render the variable for precisely this reason, so the two
# are checked together or not at all.
SIP_ANCHOR_CONTAINER_DIR = "/var/lib/llamenos/sip-tls"


def _compose_app_block(text: str) -> str:
    """The `app:` service block of a rendered compose file."""
    lines = text.splitlines()
    try:
        start = next(i for i, line in enumerate(lines) if line.strip() == "app:")
    except StopIteration:
        return ""
    indent = len(lines[start]) - len(lines[start].lstrip())
    out = [lines[start]]
    for line in lines[start + 1:]:
        if line.strip() and not line.startswith(" ") or (
            line.strip() and (len(line) - len(line.lstrip())) <= indent
        ):
            break
        out.append(line)
    return "\n".join(out)


# The file-only hash keys: (environment variable the worker refuses, compose secret name).
# Each keys one hash and nothing else; none may ride in .env or inside the services
# directory (config backups archive it, update.yml snapshots it).
HASH_KEY_SECRETS = (
    ("BAN_HASH_KEY", "ban-hash-key"),
    ("MESSAGING_HASH_KEY", "messaging-hash-key"),
)


def _top_level_secret_files(text: str) -> dict[str, str]:
    """Compose top-level `secrets:` block as {name: file path}. Order-independent."""
    files: dict[str, str] = {}
    lines = text.splitlines()
    try:
        start = next(i for i, line in enumerate(lines) if re.match(r"^secrets:\s*$", line))
    except StopIteration:
        return files
    name: str | None = None
    for line in lines[start + 1:]:
        if line.strip() and not line.startswith((" ", "\t")):
            break
        entry = re.match(r"^\s+([A-Za-z0-9_.-]+):\s*$", line)
        if entry:
            name = entry.group(1)
            continue
        source = re.match(r"^\s+file:\s*(\S+)", line)
        if source and name:
            files[name] = source.group(1)
    return files


def _service_secret_mounts(text: str) -> set[str]:
    """Every secret name listed under any service-level `secrets:` list."""
    mounted: set[str] = set()
    for block in re.finditer(r"^[ \t]+secrets:[ \t]*\n((?:[ \t]+-[ \t]+\S+[ \t]*\n?)+)", text, re.M):
        mounted.update(re.findall(r"-[ \t]+(\S+)", block.group(1)))
    return mounted


def check_hash_keys_file_only(
    env_renders: dict[str, Path],
    compose_renders: dict[str, Path],
) -> list[str]:
    """The hash keys are secret FILES, never rendered environment variables (D6, D2).

    BAN_HASH_KEY and MESSAGING_HASH_KEY must stay out of every file the config
    backup, a rollback snapshot or `env_file` can reach, so:

      - no .env render may assign either (the worker's validateConfig refuses them
        in the environment anyway; this catches it before deploy);
      - each app compose render must declare each key's compose secret, source it
        from a path OUTSIDE the services directory (the tree backup-config archives
        and update.yml snapshots), and mount it into the app service.

    Declaration and mount are looked up by name, so adding a secret never depends on
    where in the list it was put.
    """
    failures: list[str] = []
    for label, path in env_renders.items():
        keys = rendered_keys(path)
        for env_name, secret_name in HASH_KEY_SECRETS:
            if env_name in keys:
                failures.append(
                    f"{label}: renders {env_name}. It must be delivered only as the "
                    f"{secret_name} secret file, never through .env"
                )
    for label, path in compose_renders.items():
        text = path.read_text()
        declared = _top_level_secret_files(text)
        mounted = _service_secret_mounts(text)
        for _, secret_name in HASH_KEY_SECRETS:
            source = declared.get(secret_name)
            if source is None:
                failures.append(
                    f"{label}: does not declare the top-level `{secret_name}` compose secret "
                    "sourced from a file"
                )
                continue
            if "/services/" in source or source.endswith("/services"):
                failures.append(
                    f"{label}: sources {secret_name} from {source}, inside the services "
                    "directory that config backups archive"
                )
            if secret_name not in mounted:
                failures.append(
                    f"{label}: the app service does not mount the `{secret_name}` secret"
                )
    return failures


def check_calling_vars(
    calling_env: dict[str, Path],
    base_env: dict[str, Path],
    calling_compose: dict[str, Path],
    base_compose: dict[str, Path],
    coturn_compose: Path,
    coturn_conf: Path,
) -> list[str]:
    """The in-app calling vars must render when their feature is on, and not otherwise.

    Both directions, because only the pair is informative. A var that renders
    unconditionally would put TURN_HOST on a phone-only host, where the ICE set
    would name a relay that is not running -- worse than STUN-only, since ICE
    then spends its connectivity-check budget on a candidate that cannot work.
    """
    failures: list[str] = []

    for label, path in calling_env.items():
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
            continue
        env = rendered_env(path)
        for var in CALLING_VARS:
            if var not in env:
                failures.append(
                    f"{label}: {var} is absent with "
                    f"{CALLING_VARS[var]}=true -- this is the #1657 gap, and the "
                    f"worker silently takes its absent branch (rendered: {path})"
                )
                continue
            if not env[var].strip():
                failures.append(
                    f"{label}: {var} rendered EMPTY. An empty value is not a "
                    f"missing one: TURN_SECRET='' makes coturn honour a credential "
                    f"nothing can mint, and SIP_REGISTRAR_SECRET='' derives every "
                    f"volunteer password from an empty key (rendered: {path})"
                )

    for label, path in base_env.items():
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
            continue
        present = [v for v in CALLING_VARS if v in rendered_keys(path)]
        if present:
            failures.append(
                f"{label}: {', '.join(present)} rendered with the calling features "
                f"DISABLED. TURN_HOST on a host with no relay makes /sip-token "
                f"advertise a relay candidate that refuses every allocation "
                f"(rendered: {path})"
            )

    # The mount, in the same render that carries the path.
    for label, path in calling_compose.items():
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
            continue
        block = _compose_app_block(path.read_text())
        if not block:
            failures.append(f"{label}: no `app:` service found (rendered: {path})")
            continue
        if SIP_ANCHOR_CONTAINER_DIR not in block:
            failures.append(
                f"{label}: the app service has no bind mount at "
                f"{SIP_ANCHOR_CONTAINER_DIR}, but SIP_TLS_CA_FILE names a file "
                f"under it. The container cannot open the anchor, so "
                f"readSipTlsTrustAnchor fails where it would otherwise fall back "
                f"to the device trust store (rendered: {path})"
            )
        elif f"{SIP_ANCHOR_CONTAINER_DIR}:ro" not in block:
            failures.append(
                f"{label}: the anchor mount is not read-only. The app publishes "
                f"an anchor, it never writes one (rendered: {path})"
            )

    for label, path in base_compose.items():
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
            continue
        if SIP_ANCHOR_CONTAINER_DIR in _compose_app_block(path.read_text()):
            failures.append(
                f"{label}: the anchor mount is present with kamailio_enabled "
                f"false. Nothing writes the anchor on that host, so Docker would "
                f"create an empty root-owned directory in its place "
                f"(rendered: {path})"
            )

    # One secret, two consumers. The worker MINTS credentials under TURN_SECRET
    # and coturn VERIFIES them against `static-auth-secret`: a mismatch refuses
    # every allocation while /sip-token still returns 200, with nothing in any
    # log naming the cause. Both render from `turn_secret`, and this is what
    # keeps that true.
    #
    # And the secret is in the config file ONLY (#3530). A container's command
    # line is /proc/<pid>/cmdline, readable by every account on the host, and
    # with the secret any of them can mint TURN credentials and relay to the
    # allowed media peer. So the compose file must name the file (-c), mount it,
    # and carry no secret flag and no secret value at all. Messages below name
    # the file and the flag, never the value.
    if not coturn_compose.is_file():
        failures.append(f"coturn compose: rendered file {coturn_compose} does not exist")
    elif not coturn_conf.is_file():
        failures.append(f"coturn config: rendered file {coturn_conf} does not exist")
    else:
        text = coturn_compose.read_text()
        code = "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("#"))
        conf_lines = [
            l for l in coturn_conf.read_text().splitlines() if l.strip() and not l.lstrip().startswith("#")
        ]
        match = next((m for m in map(re.compile(r"static-auth-secret=(\S+)\s*$").fullmatch, conf_lines) if m), None)
        if not match:
            failures.append(
                f"coturn config: no static-auth-secret in {coturn_conf}. "
                "Without it coturn runs with no credential check at all, which is "
                "an open relay on a port reachable from the internet"
            )
        else:
            conf_value = match.group(1)
            if conf_value in text:
                failures.append(
                    f"coturn compose: the TURN shared secret is written into {coturn_compose}. "
                    "A container's command line is readable by every account on the host "
                    "(/proc/<pid>/cmdline); it belongs in the 0400 config file only (#3530)"
                )
            for label, path in calling_env.items():
                if not path.is_file():
                    continue
                env_value = rendered_env(path).get("TURN_SECRET")
                if env_value != conf_value:
                    failures.append(
                        f"{label}: TURN_SECRET does not equal coturn's "
                        f"static-auth-secret. The worker's minted credentials "
                        f"would be refused by the relay and /sip-token would "
                        f"still return 200 (rendered: {path}, {coturn_conf})"
                    )
        if "--static-auth-secret" in code:
            failures.append(
                f"coturn compose: --static-auth-secret is on the command line in {coturn_compose}, "
                "whatever its value: the command line is readable by every account on the host "
                "(#3530). Put it in turnserver.conf and pass -c"
            )
        if "--use-auth-secret" not in code:
            failures.append(
                f"coturn compose: --use-auth-secret is missing from {coturn_compose}: without it "
                "the shared secret is not used at all"
            )
        if not re.search(r"^\s*-c /etc/coturn/turnserver\.conf\s*$", code, re.M):
            failures.append(
                f"coturn compose: the command does not pass `-c /etc/coturn/turnserver.conf` in "
                f"{coturn_compose}, so coturn never reads its static-auth-secret"
            )
        if "./turnserver.conf:/etc/coturn/turnserver.conf:ro" not in code:
            failures.append(
                f"coturn compose: turnserver.conf is not bind-mounted read-only at "
                f"/etc/coturn/turnserver.conf in {coturn_compose}"
            )

        failures.extend(_coturn_peer_acl_failures(text, coturn_compose))

    return failures


# Modes a file holding a secret may have: readable by its one owner and nobody else.
PRIVATE_FILE_MODES = {"0400", "0600"}


def _role_tasks(repo_root: Path, role: str) -> list[dict]:
    import yaml  # PyYAML ships with ansible, which this script already requires

    return yaml.safe_load((repo_root / "deploy" / "ansible" / "roles" / role / "tasks" / "main.yml").read_text())


def _task_mode(tasks: list[dict], name: str, module: str) -> str | None:
    task = next((t for t in tasks if t.get("name") == name), None)
    if task is None:
        return None
    return str(task[f"ansible.builtin.{module}"].get("mode"))


def check_private_file_delivery(
    repo_root: Path,
    prometheus_yml: Path,
    prometheus_compose: Path,
    canary: str,
) -> list[str]:
    """Secrets that must reach a container through a file only its uid can read (#3530).

    TURN's half lives in check_calling_vars (it needs the app's rendered .env). This
    is the other two: the role must install each secret file at a mode no other
    account can read, and the world-readable prometheus.yml must not carry the
    metrics scrape token, however the role comment describes it.

    `canary` is the fixture value the full scenario plants; it is only ever tested for
    presence (`in`). A failure message names the file and the assertion that failed and
    never carries a value, so nothing this prints can be a secret.
    """
    failures: list[str] = []
    coturn = _role_tasks(repo_root, "llamenos-coturn")
    mode = _task_mode(coturn, "Template coturn config (holds the TURN shared secret)", "template")
    if mode not in PRIVATE_FILE_MODES:
        failures.append(
            f"roles/llamenos-coturn: the turnserver.conf task is mode {mode!r}, not one of "
            f"{sorted(PRIVATE_FILE_MODES)}: the shared secret would be readable by other accounts"
        )

    prom = _role_tasks(repo_root, "llamenos-prometheus")
    mode = _task_mode(prom, "Write the metrics scrape token", "copy")
    if mode not in PRIVATE_FILE_MODES:
        failures.append(
            f"roles/llamenos-prometheus: the metrics-scrape-token task is mode {mode!r}, not one of "
            f"{sorted(PRIVATE_FILE_MODES)}: the scrape token would be readable by other accounts"
        )

    if not canary:
        failures.append(
            "scripts/full-scenario.extra-vars.json must set metrics_scrape_token, or the "
            "Prometheus checks below prove nothing"
        )
        return failures
    for label, path in (("prometheus.yml", prometheus_yml), ("prometheus compose", prometheus_compose)):
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
            continue
        text = path.read_text()
        if canary in text:
            failures.append(
                f"{label}: the metrics scrape token is written into {path}. That file is "
                "world-readable (0644, so the `nobody` container can read it); the token belongs "
                "in the 0400 metrics-scrape-token file only (#3530)"
            )
    if prometheus_yml.is_file():
        code = "\n".join(l for l in prometheus_yml.read_text().splitlines() if not l.lstrip().startswith("#"))
        if re.search(r"^\s*credentials:", code, re.M):
            failures.append(
                f"prometheus.yml: an inline `credentials:` is rendered in {prometheus_yml}; "
                "use `credentials_file:` pointing at the token file"
            )
        if "credentials_file: /etc/prometheus/secrets/metrics-scrape-token" not in code:
            failures.append(
                f"prometheus.yml: the llamenos-app job does not read its bearer from "
                f"/etc/prometheus/secrets/metrics-scrape-token in {prometheus_yml}"
            )
    if prometheus_compose.is_file():
        if "./metrics-scrape-token:/etc/prometheus/secrets/metrics-scrape-token:ro" not in prometheus_compose.read_text():
            failures.append(
                f"prometheus compose: the token file is not bind-mounted read-only at "
                f"/etc/prometheus/secrets/metrics-scrape-token in {prometheus_compose}, so the "
                "scrape job's credentials_file does not exist in the container"
            )
    return failures


def check_healthcheck_token_off_argv(
    repo_root: Path,
    script: Path,
    compose: Path,
    canary: str,
) -> list[str]:
    """The healthcheck poller's ntfy token never reaches curl's command line (#3699).

    curl's argv is /proc/<pid>/cmdline, readable by every account on the host while an
    alert is being sent. So the token lives in its own 0400 file holding one ready-made
    `Authorization: Bearer ...` line, mounted into the container and read with
    `curl -H @file`. The rendered script must therefore hold neither the token nor an
    `Authorization` header of its own, and every curl that authenticates must name the
    file. `canary` is the fixture value the full scenario plants; it is only ever
    tested for presence, and no message below carries a value.
    """
    failures: list[str] = []
    tasks = _role_tasks(repo_root, "llamenos-healthcheck")
    task = next((t for t in tasks if t.get("name") == "Write the ntfy auth header"), None)
    if task is None:
        failures.append("roles/llamenos-healthcheck: no `Write the ntfy auth header` task")
    else:
        mode = str(task["ansible.builtin.copy"].get("mode"))
        if mode not in PRIVATE_FILE_MODES:
            failures.append(
                f"roles/llamenos-healthcheck: the ntfy-auth-header task is mode {mode!r}, not one of "
                f"{sorted(PRIVATE_FILE_MODES)}: the token would be readable by other accounts"
            )
        if task.get("no_log") is not True:
            failures.append(
                "roles/llamenos-healthcheck: the ntfy-auth-header task lacks `no_log: true`, so the "
                "token would print in the play's diff output"
            )

    if not canary:
        failures.append(
            "scripts/full-scenario.extra-vars.json must set healthcheck_ntfy_token, or the "
            "healthcheck checks below prove nothing"
        )
        return failures
    for label, path in (("healthcheck script", script), ("healthcheck compose", compose)):
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
        elif canary in path.read_text():
            failures.append(
                f"{label}: the ntfy token is written into {path}; it belongs in the 0400 "
                "ntfy-auth-header file only, read by curl with `-H @file` (#3699)"
            )
    if script.is_file():
        code = "\n".join(l for l in script.read_text().splitlines() if not l.lstrip().startswith("#"))
        if re.search(r"authorization", code, re.I):
            failures.append(
                f"healthcheck script: an Authorization header is spelled out in {script}, which "
                "puts the token on curl's command line; the header line belongs in the "
                "ntfy-auth-header file, read with `-H @file`"
            )
        if not re.search(r'^NTFY_AUTH_HEADER="/ntfy-auth-header"$', code, re.M) or not re.search(
            r'-H "@\$\{NTFY_AUTH_HEADER\}"', code
        ):
            failures.append(
                f"healthcheck script: no curl reads its auth header from /ntfy-auth-header with "
                f"`-H \"@${{NTFY_AUTH_HEADER}}\"` in {script}"
            )
    if compose.is_file() and "./ntfy-auth-header:/ntfy-auth-header:ro" not in compose.read_text():
        failures.append(
            f"healthcheck compose: ntfy-auth-header is not bind-mounted read-only at "
            f"/ntfy-auth-header in {compose}, so the script's `-H @file` has no file to read"
        )
    return failures


def check_alerting_token_off_argv(
    repo_root: Path,
    script: Path,
    canaries: dict[str, str],
) -> list[str]:
    """The cron alerting script's secrets never reach curl's command line (#4146, #4184).

    The same rule as check_healthcheck_token_off_argv, for the script that runs on
    the host as the deploy user. It has two tokens (ntfy, Gotify), so each gets its
    own 0400 header file, owned by that user and read with `curl -H @file`. The
    webhook URL is a secret of the same kind (chat incoming-webhook URLs carry it in
    the path), so it gets a 0400 curl config file holding one `url = "..."` line,
    read with `curl --config`.
    `canaries` maps a fixture var to the value the full scenario plants; values are
    only ever tested for presence, and no message below carries one.
    """
    failures: list[str] = []
    tasks = _role_tasks(repo_root, "alerting")
    for name in (
        "Write the ntfy auth header",
        "Write the Gotify auth header",
        "Write the webhook URL",
    ):
        task = next((t for t in tasks if t.get("name") == name), None)
        if task is None:
            failures.append(f"roles/alerting: no `{name}` task")
            continue
        copy = task["ansible.builtin.copy"]
        mode = str(copy.get("mode"))
        if mode not in PRIVATE_FILE_MODES:
            failures.append(
                f"roles/alerting: `{name}` is mode {mode!r}, not one of "
                f"{sorted(PRIVATE_FILE_MODES)}: the token would be readable by other accounts"
            )
        if copy.get("owner") != "{{ deploy_user }}":
            failures.append(
                f"roles/alerting: `{name}` is not owned by deploy_user, the account the cron "
                "job runs as, so curl could not read it"
            )
        if task.get("no_log") is not True:
            failures.append(
                f"roles/alerting: `{name}` lacks `no_log: true`, so the token would print in "
                "the play's diff output"
            )
    webhook_task = next((t for t in tasks if t.get("name") == "Write the webhook URL"), None)
    if webhook_task is not None and not re.match(
        r'url = "', str(webhook_task["ansible.builtin.copy"].get("content", ""))
    ):
        failures.append(
            "roles/alerting: `Write the webhook URL` does not write a `url = \"...\"` line, "
            "which is what `curl --config` reads the URL from"
        )

    unset = sorted(var for var, value in canaries.items() if not value)
    if unset:
        failures.append(
            f"scripts/full-scenario.extra-vars.json must set {', '.join(unset)}, or the "
            "alerting checks below prove nothing"
        )
        return failures
    if not script.is_file():
        return [*failures, f"alerting script: rendered file {script} does not exist"]

    text = script.read_text()
    for var, canary in canaries.items():
        if canary in text:
            failures.append(
                f"alerting script: the value of {var} is written into {script}; it belongs in "
                "its 0400 file only, read by curl with `-H @file` (tokens) or `--config` (webhook URL)"
            )
    code = "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("#"))
    if re.search(r"authorization|x-gotify-key|[?&]token=", code, re.I):
        failures.append(
            f"alerting script: an auth header or `token=` query is spelled out in {script}, "
            "which puts a token on curl's command line"
        )
    for var, filename in (
        ("NTFY_AUTH_HEADER", "ntfy-auth-header"),
        ("GOTIFY_AUTH_HEADER", "gotify-auth-header"),
    ):
        declared = re.search(rf'^{var}="[^"]*/alerting/{filename}"$', code, re.M)
        if not declared or f'-H "@${{{var}}}"' not in code:
            failures.append(
                f"alerting script: no curl reads its auth header from alerting/{filename} with "
                f'`-H "@${{{var}}}"` in {script}'
            )
    declared = re.search(r'^WEBHOOK_URL_FILE="[^"]*/alerting/webhook-url"$', code, re.M)
    if not declared or '--config "${WEBHOOK_URL_FILE}"' not in code:
        failures.append(
            "alerting script: no curl reads the webhook URL from alerting/webhook-url with "
            f'`--config "${{WEBHOOK_URL_FILE}}"` in {script}'
        )
    if re.search(r"\$\{?WEBHOOK_URL\b", code):
        failures.append(
            f"alerting script: {script} expands a WEBHOOK_URL variable, which puts the URL on "
            "curl's command line"
        )
    return failures


# The ranges a TURN relay must never send to (#2136). A volunteer holds working
# credentials and coturn runs on the host network, so each of these is a way to
# reach the docker bridges, the host or the cloud metadata service through a
# socket the volunteer chose. coturn takes ranges, not CIDR.
COTURN_DENIED_PEER_RANGES = (
    "0.0.0.0-0.255.255.255",
    "10.0.0.0-10.255.255.255",
    "100.64.0.0-100.127.255.255",
    "127.0.0.0-127.255.255.255",
    "169.254.0.0-169.254.255.255",
    "172.16.0.0-172.31.255.255",
    "192.168.0.0-192.168.255.255",
    "fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
)


def _coturn_peer_acl_failures(text: str, path: Path) -> list[str]:
    """The rendered relay must deny private space and allow only the media server."""
    failures: list[str] = []
    # The command, not the prose around it: the template's comments discuss these
    # flags and must not be able to satisfy (or trip) the check.
    text = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
    denied = set(re.findall(r"--denied-peer-ip=(\S+)", text))
    for rng in COTURN_DENIED_PEER_RANGES:
        if rng not in denied:
            failures.append(
                f"coturn compose: --denied-peer-ip={rng} is missing from {path}. "
                "Without it any volunteer's TURN credentials relay into that range "
                "(the docker bridges, the host, the cloud metadata service)"
            )
    for flag, why in (
        ("--no-tcp-relay", "RFC 6062 TCP allocations reach HTTP services such as ARI"),
        ("--no-multicast-peers", "a relay should not forward to multicast peers"),
    ):
        if flag not in text:
            failures.append(f"coturn compose: {flag} is missing from {path} ({why})")
    allowed = re.findall(r"--allowed-peer-ip=(\S+)", text)
    if len(allowed) != 1:
        failures.append(
            f"coturn compose: expected exactly one --allowed-peer-ip (the media "
            f"server) in {path}, found {allowed!r}. With none, denying 172.16/12 "
            "drops every relayed call's audio; with a range, the allowance is not "
            "'only the media server'"
        )
    elif not re.fullmatch(r"(\d{1,3}\.){3}\d{1,3}", allowed[0]) or allowed[0].startswith(("0.", "127.")):
        failures.append(
            f"coturn compose: --allowed-peer-ip={allowed[0]} in {path} is not a "
            "single non-loopback IPv4 address"
        )
    return failures


WEBHOOK_ALLOWLIST_OFF_VAR = "WEBHOOK_IP_ALLOWLIST"


def webhook_allowlist_posture(env_file: Path) -> tuple[list[str], bool]:
    """(`<PROVIDER>_WEBHOOK_IPS` keys with a value, WEBHOOK_IP_ALLOWLIST=disabled?)."""
    env = rendered_env(env_file)
    on = sorted(k for k, v in env.items() if k.endswith("_WEBHOOK_IPS") and v.strip())
    return on, env.get(WEBHOOK_ALLOWLIST_OFF_VAR, "").strip() == "disabled"


def check_webhook_allowlist_posture(
    disabled_targets: dict[str, Path],
    configured_targets: dict[str, Path],
) -> list[str]:
    """The webhook IP allowlist must render as ON or as deliberately OFF (#1622).

    apps/worker/lib/config.ts refuses to boot in production with neither, so a
    template that stopped rendering either arm would ship a host that cannot
    start -- and, worse, one that starts the day config.ts is relaxed and has
    no allowlist and no word about it. Two opposed scenarios keep both arms
    falsifiable:
      - `webhook_ip_allowlist_disabled=true`  -> WEBHOOK_IP_ALLOWLIST=disabled
        and NO `<PROVIDER>_WEBHOOK_IPS` value;
      - `webhook_ip_allowlists` set           -> a `<PROVIDER>_WEBHOOK_IPS` value
        and NO WEBHOOK_IP_ALLOWLIST (the worker refuses both together).
    """
    failures: list[str] = []
    for label, path in disabled_targets.items():
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
            continue
        on, off = webhook_allowlist_posture(path)
        if not off:
            failures.append(
                f"{label}: webhook_ip_allowlist_disabled=true rendered no "
                f"{WEBHOOK_ALLOWLIST_OFF_VAR}=disabled -- a production host that chose the "
                "explicit opt-out would refuse to boot (rendered file: " + str(path) + ")"
            )
        if on:
            failures.append(
                f"{label}: renders {', '.join(on)} alongside "
                f"{WEBHOOK_ALLOWLIST_OFF_VAR}=disabled -- the worker refuses that "
                "contradiction at startup"
            )
    for label, path in configured_targets.items():
        if not path.is_file():
            failures.append(f"{label}: rendered file {path} does not exist")
            continue
        on, off = webhook_allowlist_posture(path)
        if not on:
            failures.append(
                f"{label}: webhook_ip_allowlists rendered no <PROVIDER>_WEBHOOK_IPS value -- "
                "the allowlist is inert on a host that configured it (#1622)"
            )
        if off:
            failures.append(
                f"{label}: renders {WEBHOOK_ALLOWLIST_OFF_VAR}=disabled although an allowlist "
                "is configured -- the worker refuses that contradiction at startup"
            )
    return failures


# --- Outage-fallback settings (#2170, #3632) ----------------------------------
#
# FALLBACK_BASE_URL and OUTAGE_EXPORT_DIR must reach the app on both Ansible
# paths: with the operator's values when set, and as empty assignments when not
# (the fallback is off). A set export directory must also be bind-mounted into
# the app at the same path -- the app's root filesystem is read-only. The Compose
# half is check-compose-outage-fallback.py, the Helm half helm-validate.yml.
OUTAGE_VARS = {
    "FALLBACK_BASE_URL": "fallback_base_url",
    "OUTAGE_EXPORT_DIR": "outage_export_dir",
}

# Values the render must refuse, each naming its variable in the error. The export
# directory is chowned to the app user and mounted read-write into it, so the rule
# is an ALLOW rule -- a directory named `outage-export` and nothing else. A list of
# forbidden places missed host state, backups, TLS keys and scripts. Each case is
# (app_dir, bad value).
OUTAGE_REFUSED = [
    ("/opt/llamenos", "fallback_base_url=http://fallback.example.org"),
    *(
        ("/opt/llamenos", f"outage_export_dir={path}")
        for path in (
            "relative/outage-export",
            "/outage-export/..",
            "/opt/llamenos/../outage-export",
            "/opt/llamenos/outage-export/",
            "/var/lib",
            "/var/lib/docker",
            "/root/.ssh",
            "/opt/llamenos",
            "/opt/llamenos/backups",
            "/opt/llamenos/tls",
            "/opt/llamenos/scripts",
            "/opt/llamenos/my-outage-export",
        )
    ),
    ("/opt/llamenos/", "outage_export_dir=/opt/llamenos/secrets"),
]


def check_outage_fallback(
    scenario_vars: dict,
    set_env: dict[str, Path],
    unset_env: dict[str, Path],
    set_compose: dict[str, Path],
    unset_compose: dict[str, Path],
) -> list[str]:
    failures: list[str] = []
    expected = {var: str(scenario_vars.get(name, "")) for var, name in OUTAGE_VARS.items()}
    if not all(expected.values()):
        return [
            "scripts/full-scenario.extra-vars.json must set "
            f"{' and '.join(OUTAGE_VARS.values())}, or this check proves nothing"
        ]

    for targets, want in ((set_env, expected), (unset_env, dict.fromkeys(OUTAGE_VARS, ""))):
        for label, path in targets.items():
            env = rendered_env(path)
            for var, value in want.items():
                if env.get(var) != value:
                    failures.append(f"{label}: {var} is {env.get(var)!r}, expected {value!r}")

    export_dir = expected["OUTAGE_EXPORT_DIR"]
    mount = f"- {export_dir}:{export_dir}"
    for label, path in set_compose.items():
        lines = [line.strip() for line in _compose_app_block(path.read_text()).splitlines()]
        if mount not in lines:
            failures.append(f"{label}: the app service does not mount {export_dir}")
    for label, path in unset_compose.items():
        if export_dir in path.read_text():
            failures.append(f"{label}: mounts the export directory with outage_export_dir unset")
    return failures


def check_outage_refusals(repo_root: Path, dest_dir: Path) -> list[str]:
    ansible_dir = repo_root / "deploy" / "ansible"
    failures: list[str] = []
    for app_dir, bad in OUTAGE_REFUSED:
        name = bad.split("=", 1)[0]
        proc = subprocess.run(
            [
                "ansible-playbook",
                str(ansible_dir / "playbooks" / "check-env-templates.yml"),
                "-e", "@vars.example.yml",
                "-e", f"app_dir={app_dir}",
                "-e", bad,
                "-e", f"env_check_dest_dir={dest_dir}",
            ],
            cwd=ansible_dir,
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            failures.append(f"render accepted {bad}")
        elif f"{name} must be" not in proc.stdout + proc.stderr:
            failures.append(
                f"render of {bad} failed for some other reason:\n{proc.stdout[-2000:]}"
            )
    return failures


def extract_required_vars(config_ts: Path) -> tuple[list[str], list[str]]:
    src = config_ts.read_text()
    unconditional = sorted(set(UNCONDITIONAL_RE.findall(src)))
    conditional: list[str] = []
    section_match = SECTION_RE.search(src)
    if section_match:
        conditional = sorted(set(ENV_LOOKUP_RE.findall(section_match.group(1))))
    if not unconditional:
        raise SystemExit(
            f"[check-required-env] Parsed zero required vars out of {config_ts}. "
            "Either config.ts changed shape (update UNCONDITIONAL_RE) or this "
            "script is pointed at the wrong file -- refusing to pass trivially."
        )

    # A var config.ts asserts inside a conditional branch is still a hard
    # startup requirement in the configurations that reach it. Demanding it
    # unconditionally is wrong, and dropping it is worse -- so require that
    # each one is declared in PAIRED_REQUIRED_VARS and checked there.
    unknown_nested = sorted(set(NESTED_ASSERT_RE.findall(src)) - set(PAIRED_REQUIRED_VARS))
    if unknown_nested:
        raise SystemExit(
            "[check-required-env] config.ts asserts "
            f"{', '.join(unknown_nested)} inside a conditional branch, but "
            "PAIRED_REQUIRED_VARS does not say what turns that requirement on. "
            "Add an entry mapping each var to its trigger var (and make the "
            "full-scenario fixture set the trigger) so the render is actually "
            "checked -- refusing to skip it silently."
        )

    return unconditional, conditional


def check_paired_vars(targets: dict[str, Path]) -> list[str]:
    """Assert every PAIRED_REQUIRED_VARS pair renders together, not vacuously.

    config.ts fails closed when a trigger var is set without its dependent, so
    a template that emits one and not the other produces a container that
    refuses to boot. Checked against the full-scenario render because only
    that one sets the triggers; if it stops setting one, that is reported as a
    failure rather than quietly passing on a branch nothing entered.
    """
    failures: list[str] = []
    for label, path in targets.items():
        if not path.is_file():
            continue  # already reported as a missing render by the caller
        # Present-but-empty is not present for these two: config.ts treats an
        # empty ADMIN_DECRYPTION_PUBKEY exactly like a missing one and refuses
        # to start, so a template that emits a bare `KEY=` has not satisfied
        # the requirement -- it has only hidden the failure until boot.
        keys = {k for k, v in rendered_env(path).items() if v}
        for dependent, trigger in sorted(PAIRED_REQUIRED_VARS.items()):
            if trigger not in keys:
                failures.append(
                    f"{label}: {trigger} is absent from this render, so the "
                    f"{trigger} -> {dependent} requirement was never exercised. "
                    "Set it in scripts/full-scenario.extra-vars.json -- a check "
                    f"that cannot fail is not a check (rendered file: {path})"
                )
            elif dependent not in keys:
                failures.append(
                    f"{label}: {trigger} is rendered but {dependent} is missing or empty. "
                    "apps/worker/lib/config.ts refuses to start in that state, "
                    f"so this deploy path cannot boot (rendered file: {path})"
                )
    return failures


# Every file the render playbook writes, by the name the checks below use.
# Deliberately a fixed table and not command-line flags: each path must be one
# THIS run just wrote, into a directory this run just created, so there is no
# way to point the gate at a previous run's output.
RENDER_FILES = {
    "monolithic_env": "llamenos-check-env-monolithic.env",
    "app_env": "llamenos-check-env-app.env",
    "monolithic_env_full": "llamenos-check-env-monolithic-full.env",
    "app_env_full": "llamenos-check-env-app-full.env",
    "monolithic_env_staging_devroutes": "llamenos-check-env-monolithic-staging-devroutes.env",
    "app_env_staging_devroutes": "llamenos-check-env-app-staging-devroutes.env",
    "monolithic_env_prod_devroutes": "llamenos-check-env-monolithic-prod-devroutes.env",
    "app_env_prod_devroutes": "llamenos-check-env-app-prod-devroutes.env",
    "compose_postgres_staging": "llamenos-check-compose-postgres-staging-devroutes.yml",
    "compose_postgres_prod": "llamenos-check-compose-postgres-prod-devroutes.yml",
    "compose_monolithic_staging": "llamenos-check-compose-monolithic-staging-devroutes.yml",
    "compose_monolithic_prod": "llamenos-check-compose-monolithic-prod-devroutes.yml",
    "app_env_calling": "llamenos-check-env-app-calling.env",
    "monolithic_env_calling": "llamenos-check-env-monolithic-calling.env",
    "compose_app_calling": "llamenos-check-compose-app-calling.yml",
    "compose_monolithic_calling": "llamenos-check-compose-monolithic-calling.yml",
    "compose_app_base": "llamenos-check-compose-app.yml",
    "compose_coturn_calling": "llamenos-check-compose-coturn-calling.yml",
    "coturn_conf_calling": "llamenos-check-coturn-conf-calling.conf",
    "prometheus_yml_full": "llamenos-check-prometheus-full.yml",
    "prometheus_compose_full": "llamenos-check-compose-prometheus-full.yml",
    "healthcheck_sh_full": "llamenos-check-healthcheck-sh-full.sh",
    "healthcheck_compose_full": "llamenos-check-compose-healthcheck-full.yml",
    "alert_functions_full": "llamenos-check-alert-functions-full.sh",
    "compose_app_full": "llamenos-check-compose-app-full.yml",
    "compose_monolithic_full": "llamenos-check-compose-monolithic-full.yml",
    "compose_monolithic_base": "llamenos-check-compose-monolithic.yml",
}


def rendered_env(env_file: Path) -> dict[str, str]:
    """Parse a rendered .env into {key: value}."""
    env: dict[str, str] = {}
    for line in env_file.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" in line:
            key, value = line.split("=", 1)
            env[key] = value.strip().strip('"')
    return env


def rendered_keys(env_file: Path) -> set[str]:
    return set(rendered_env(env_file))


def render_env_files(repo_root: Path, dest_dir: Path) -> None:
    """Render every verification output (.env and compose) into `dest_dir`.

    There is no "already rendered, skip it" fast path and must never be one:
    that short-circuit is exactly what let a stale render from a previous run
    satisfy this gate on a box with a persistent /tmp (see module docstring).
    `dest_dir` is a fresh per-run directory owned by the caller, so the only
    files this function's consumers can read are the ones it just produced.
    """
    ansible_dir = repo_root / "deploy" / "ansible"
    playbook = ansible_dir / "playbooks" / "check-env-templates.yml"
    if shutil.which("ansible-playbook") is None:
        raise SystemExit(
            "[check-required-env] ansible-playbook is not on PATH -- this "
            "script renders the templates itself and cannot fall back to a "
            "previous run's output. Install ansible (pip install ansible)."
        )

    print(f"[check-required-env] Rendering templates into {dest_dir} ...")
    commands = [
        [
            "ansible-playbook",
            str(playbook),
            "-e",
            "@vars.example.yml",
            "-e",
            "app_environment=production",
            "-e",
            "webhook_base_url=https://example.org",
            # config.ts refuses to boot in production with no allowlist posture
            # (#1622); this scenario renders the explicit opt-out so the
            # "disabled" arm of check_webhook_allowlist_posture is exercised.
            "-e",
            "webhook_ip_allowlist_disabled=true",
        ],
        [
            "ansible-playbook",
            str(playbook),
            "-e",
            "@vars.example.yml",
            "-e",
            "@scripts/full-scenario.extra-vars.json",
        ],
        # /api/test-* scenarios (#723): same dev-route inputs, opposite
        # app_environment, so the render-time guard is falsifiable both ways.
        [
            "ansible-playbook",
            str(playbook),
            "-e",
            "@vars.example.yml",
            "-e",
            "env_check_suffix=-staging-devroutes",
            "-e",
            "app_environment=staging",
            "-e",
            "dev_routes_enabled=true",
            "-e",
            f"dev_reset_secret={DEV_ROUTE_SECRET_FIXTURE}",
        ],
        # In-app calling (#1657/#1659): the PBX, the SIP edge and the relay all
        # enabled, which is the only configuration that renders
        # SIP_REGISTRAR_SECRET / TURN_HOST / TURN_SECRET / SIP_TLS_CA_FILE and
        # the trust-anchor mount. The BASE scenario above has none of them, so
        # the guard is falsifiable in both directions.
        [
            "ansible-playbook",
            str(playbook),
            "-e",
            "@vars.example.yml",
            "-e",
            "@scripts/calling-scenario.extra-vars.json",
        ],
        [
            "ansible-playbook",
            str(playbook),
            "-e",
            "@vars.example.yml",
            "-e",
            "env_check_suffix=-prod-devroutes",
            "-e",
            "app_environment=production",
            # config.ts requires WEBHOOK_BASE_URL in production -- same value the
            # required-vars render above uses.
            "-e",
            "webhook_base_url=https://example.org",
            "-e",
            "webhook_ip_allowlist_disabled=true",
            "-e",
            "dev_routes_enabled=true",
            "-e",
            f"dev_reset_secret={DEV_ROUTE_SECRET_FIXTURE}",
        ],
    ]
    for cmd in commands:
        cmd = [*cmd, "-e", f"env_check_dest_dir={dest_dir}"]
        proc = subprocess.run(cmd, cwd=ansible_dir)
        if proc.returncode != 0:
            raise SystemExit(
                f"[check-required-env] FATAL: render failed ({proc.returncode}): "
                f"{' '.join(cmd)}"
            )

    missing = [name for name in RENDER_FILES.values() if not (dest_dir / name).is_file()]
    if missing:
        raise SystemExit(
            "[check-required-env] FATAL: render playbook succeeded but did not "
            f"produce: {', '.join(missing)}"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parents[3],
        help="Path to the llamenos-platform repo root (default: computed from script location).",
    )
    args = parser.parse_args()

    # A fresh directory per run, removed on exit. Intentionally NOT
    # configurable: every render destination this script reads must be one it
    # just wrote, or the gate can pass on stale output (see module docstring).
    with tempfile.TemporaryDirectory(prefix="llamenos-check-env-") as tmp:
        dest_dir = Path(tmp)
        render_env_files(args.repo_root, dest_dir)
        renders = SimpleNamespace(**{k: dest_dir / v for k, v in RENDER_FILES.items()})
        return run_checks(args.repo_root, renders)


def run_checks(repo_root: Path, renders: SimpleNamespace) -> int:
    config_ts = repo_root / "apps" / "worker" / "lib" / "config.ts"
    if not config_ts.is_file():
        print(f"[check-required-env] FATAL: {config_ts} not found", file=sys.stderr)
        return 2

    unconditional, conditional = extract_required_vars(config_ts)
    print(f"[check-required-env] Parsed from {config_ts}:")
    print(f"  unconditionally required : {', '.join(unconditional)}")
    print(f"  required in production   : {', '.join(conditional) or '(none found)'}")

    # The render this script checks against is run with app_environment=production
    # and every conditional var given a real value (see
    # playbooks/check-env-templates.yml's usage comment) specifically so the
    # conditional vars are expected to appear too -- this proves both templates
    # CAN carry them, not merely that they exist somewhere unreachable.
    required = unconditional + conditional

    targets = {
        "roles/llamenos/templates/env.j2 (deprecated monolithic role)": renders.monolithic_env,
        "roles/llamenos-app/templates/env/app.j2 (per-service app role)": renders.app_env,
    }

    failures: list[str] = []
    for label, path in targets.items():
        if not path.is_file():
            failures.append(
                f"{label}: rendered file {path} does not exist -- run "
                "playbooks/check-env-templates.yml first"
            )
            continue
        keys = rendered_keys(path)
        missing = [v for v in required if v not in keys]
        if missing:
            failures.append(f"{label}: missing {', '.join(missing)} (rendered file: {path})")
        else:
            print(f"[check-required-env] OK   {label}: all {len(required)} required vars present")

    # Second pass: optional-but-has-a-real-consumer vars, checked against the
    # "everything enabled" scenario render. See OPTIONAL_VARS_WITH_CONSUMERS
    # above for why this list is hand-maintained instead of parsed.
    print(f"\n[check-required-env] Optional vars with real consumers (not dead plumbing):")
    print(f"  {', '.join(OPTIONAL_VARS_WITH_CONSUMERS)}")

    full_targets = {
        "roles/llamenos/templates/env.j2 (deprecated monolithic role, full scenario)": renders.monolithic_env_full,
        "roles/llamenos-app/templates/env/app.j2 (per-service app role, full scenario)": renders.app_env_full,
    }
    for label, path in full_targets.items():
        if not path.is_file():
            failures.append(
                f"{label}: rendered file {path} does not exist -- run "
                "playbooks/check-env-templates.yml -e @vars.example.yml "
                "-e @scripts/full-scenario.extra-vars.json first"
            )
            continue
        keys = rendered_keys(path)
        missing = [v for v in OPTIONAL_VARS_WITH_CONSUMERS if v not in keys]
        if missing:
            failures.append(
                f"{label}: missing {', '.join(missing)} even with every optional "
                f"feature enabled -- dead plumbing (rendered file: {path})"
            )
        else:
            print(
                f"[check-required-env] OK   {label}: all "
                f"{len(OPTIONAL_VARS_WITH_CONSUMERS)} optional vars reachable"
            )

    print(
        "\n[check-required-env] Conditionally-required pairs "
        "(trigger -> dependent), checked against the full scenario:"
    )
    for dependent, trigger in sorted(PAIRED_REQUIRED_VARS.items()):
        print(f"  {trigger} -> {dependent}")
    paired_failures = check_paired_vars(full_targets)
    failures.extend(paired_failures)
    if not paired_failures:
        print(
            f"[check-required-env] OK   both full-scenario renders carry all "
            f"{len(PAIRED_REQUIRED_VARS)} conditionally-required pair(s)"
        )

    # Third pass: the /api/test-* dev-route vars, which must render on staging
    # and must NOT render on production from identical inputs. See
    # check_dev_route_vars / DEV_ROUTE_VARS above.
    print(
        "\n[check-required-env] Developer/test-route vars "
        f"({', '.join(DEV_ROUTE_VARS)}), checked in two opposed scenarios:"
    )
    print("  app_environment=staging    + dev_routes_enabled=true -> MUST be present")
    print("  app_environment=production + dev_routes_enabled=true -> MUST be absent")

    staging_devroute_targets = {
        "roles/llamenos/templates/env.j2 (deprecated monolithic role, staging + dev routes)":
            renders.monolithic_env_staging_devroutes,
        "roles/llamenos-app/templates/env/app.j2 (per-service app role, staging + dev routes)":
            renders.app_env_staging_devroutes,
    }
    production_devroute_targets = {
        "roles/llamenos/templates/env.j2 (deprecated monolithic role, production + dev routes)":
            renders.monolithic_env_prod_devroutes,
        "roles/llamenos-app/templates/env/app.j2 (per-service app role, production + dev routes)":
            renders.app_env_prod_devroutes,
    }
    for label, path in {**staging_devroute_targets, **production_devroute_targets}.items():
        if not path.is_file():
            failures.append(
                f"{label}: rendered file {path} does not exist -- run "
                "playbooks/check-env-templates.yml with the matching "
                "env_check_suffix first (see this script's docstring)"
            )
    failures.extend(
        check_dev_route_vars(staging_devroute_targets, production_devroute_targets)
    )

    # The database side of the same question: can the end-to-end suite reach the
    # DEPLOYED PostgreSQL, and is that reachability confined to an E2E target?
    print(
        "\n[check-required-env] Deployed-database reachability "
        "(loopback-only, E2E targets only):"
    )
    failures.extend(
        check_pg_port_publication(
            {
                "roles/llamenos-postgres/templates/compose/postgres.j2 (per-service, staging + dev routes)":
                    renders.compose_postgres_staging,
                "roles/llamenos/templates/docker-compose.j2 (monolithic, staging + dev routes)":
                    renders.compose_monolithic_staging,
            },
            {
                "roles/llamenos-postgres/templates/compose/postgres.j2 (per-service, production + dev routes)":
                    renders.compose_postgres_prod,
                "roles/llamenos/templates/docker-compose.j2 (monolithic, production + dev routes)":
                    renders.compose_monolithic_prod,
            },
        )
    )

    # In-app calling (#1657/#1659): four vars the worker reads that no Ansible
    # template assigned, plus the bind mount without which one of them is worse
    # than useless.
    print(
        "\n[check-required-env] In-app calling vars, checked in two opposed scenarios:"
    )
    for var, trigger in sorted(CALLING_VARS.items()):
        print(f"  {trigger}=true -> {var} MUST be present; =false -> MUST be absent")
    calling_failures = check_calling_vars(
        calling_env={
            "roles/llamenos/templates/env.j2 (monolithic, calling enabled)":
                renders.monolithic_env_calling,
            "roles/llamenos-app/templates/env/app.j2 (per-service, calling enabled)":
                renders.app_env_calling,
        },
        base_env={
            "roles/llamenos/templates/env.j2 (monolithic, calling disabled)":
                renders.monolithic_env,
            "roles/llamenos-app/templates/env/app.j2 (per-service, calling disabled)":
                renders.app_env,
        },
        calling_compose={
            "roles/llamenos-app/templates/compose/app.j2 (calling enabled)":
                renders.compose_app_calling,
            "roles/llamenos/templates/docker-compose.j2 (calling enabled)":
                renders.compose_monolithic_calling,
        },
        base_compose={
            "roles/llamenos-app/templates/compose/app.j2 (calling disabled)":
                renders.compose_app_base,
            "roles/llamenos/templates/docker-compose.j2 (calling disabled)":
                renders.compose_monolithic_prod,
        },
        coturn_compose=renders.compose_coturn_calling,
        coturn_conf=renders.coturn_conf_calling,
    )
    failures.extend(calling_failures)
    if not calling_failures:
        print(
            f"[check-required-env] OK   all {len(CALLING_VARS)} calling vars render "
            "when their feature is on and not when it is off, the anchor mount "
            "accompanies SIP_TLS_CA_FILE, and TURN_SECRET matches coturn's "
            "static-auth-secret, which is in its config file and not on its command line"
        )

    print(
        "\n[check-required-env] Secret files (#3530): the TURN secret and the metrics scrape "
        "token each reach their container through a file only its uid can read:"
    )
    file_delivery_failures = check_private_file_delivery(
        repo_root,
        prometheus_yml=renders.prometheus_yml_full,
        prometheus_compose=renders.prometheus_compose_full,
        canary=str(json.loads((repo_root / "deploy/ansible/scripts/full-scenario.extra-vars.json").read_text()).get("metrics_scrape_token", "")),
    )
    failures.extend(file_delivery_failures)
    if not file_delivery_failures:
        print(
            "[check-required-env] OK   neither secret is in a world-readable file or on a "
            "command line, and each secret file is installed 0400/0600"
        )

    print(
        "\n[check-required-env] Healthcheck ntfy token (#3699): it reaches curl through a 0400 "
        "file read with `-H @file`, never its command line:"
    )
    healthcheck_failures = check_healthcheck_token_off_argv(
        repo_root,
        script=renders.healthcheck_sh_full,
        compose=renders.healthcheck_compose_full,
        canary=str(json.loads((repo_root / "deploy/ansible/scripts/full-scenario.extra-vars.json").read_text()).get("healthcheck_ntfy_token", "")),
    )
    failures.extend(healthcheck_failures)
    if not healthcheck_failures:
        print(
            "[check-required-env] OK   the token is in neither the script nor its compose file, "
            "and every authenticated curl reads its header from the mounted 0400 file"
        )

    print(
        "\n[check-required-env] Alerting secrets (#4146, #4184): the ntfy and Gotify tokens and the "
        "webhook URL reach curl through 0400 files, never its command line:"
    )
    full_scenario = json.loads(
        (repo_root / "deploy/ansible/scripts/full-scenario.extra-vars.json").read_text()
    )
    alerting_failures = check_alerting_token_off_argv(
        repo_root,
        script=renders.alert_functions_full,
        canaries={
            var: str(full_scenario.get(var, ""))
            for var in (
                "llamenos_ntfy_token",
                "llamenos_gotify_token",
                "llamenos_alerting_webhook_url",
            )
        },
    )
    failures.extend(alerting_failures)
    if not alerting_failures:
        print(
            "[check-required-env] OK   no token or webhook URL is in the script, and every "
            "authenticated curl reads it from a 0400 file"
        )

    print(
        "\n[check-required-env] Webhook IP allowlist posture (#1622): production renders "
        "the explicit opt-out, a configured allowlist renders its CIDRs:"
    )
    allowlist_failures = check_webhook_allowlist_posture(
        disabled_targets={
            "roles/llamenos/templates/env.j2 (monolithic, production, allowlist disabled)":
                renders.monolithic_env,
            "roles/llamenos-app/templates/env/app.j2 (per-service, production, allowlist disabled)":
                renders.app_env,
            "roles/llamenos/templates/env.j2 (monolithic, production + dev routes, allowlist disabled)":
                renders.monolithic_env_prod_devroutes,
            "roles/llamenos-app/templates/env/app.j2 (per-service, production + dev routes, allowlist disabled)":
                renders.app_env_prod_devroutes,
        },
        configured_targets={
            "roles/llamenos/templates/env.j2 (monolithic, allowlist configured)":
                renders.monolithic_env_full,
            "roles/llamenos-app/templates/env/app.j2 (per-service, allowlist configured)":
                renders.app_env_full,
        },
    )
    failures.extend(allowlist_failures)
    if not allowlist_failures:
        print(
            "[check-required-env] OK   both templates render exactly one of "
            f"{WEBHOOK_ALLOWLIST_OFF_VAR}=disabled / <PROVIDER>_WEBHOOK_IPS per scenario"
        )

    print(
        f"\n[check-required-env] Outage fallback ({', '.join(OUTAGE_VARS)}), set and unset:"
    )
    full_vars = json.loads(
        (repo_root / "deploy" / "ansible" / "scripts" / "full-scenario.extra-vars.json").read_text()
    )
    outage_failures = check_outage_fallback(
        full_vars,
        set_env=full_targets,
        unset_env=targets,
        set_compose={
            "roles/llamenos-app/templates/compose/app.j2 (outage export set)": renders.compose_app_full,
            "roles/llamenos/templates/docker-compose.j2 (outage export set)": renders.compose_monolithic_full,
        },
        unset_compose={
            "roles/llamenos-app/templates/compose/app.j2 (outage export unset)": renders.compose_app_base,
            "roles/llamenos/templates/docker-compose.j2 (outage export unset)": renders.compose_monolithic_base,
        },
    )
    with tempfile.TemporaryDirectory(prefix="llamenos-check-refused-") as refused_dir:
        outage_failures += check_outage_refusals(repo_root, Path(refused_dir))
    failures.extend(outage_failures)
    if not outage_failures:
        print(
            "[check-required-env] OK   both settings reach both app .env renders, empty when unset; "
            f"the export directory is mounted only when set; {len(OUTAGE_REFUSED)} bad values refused"
        )

    print("\n[check-required-env] BAN_HASH_KEY and MESSAGING_HASH_KEY are secret files, never env vars:")
    ban_key_failures = check_hash_keys_file_only(
        env_renders={
            "roles/llamenos/templates/env.j2 (monolithic)": renders.monolithic_env,
            "roles/llamenos-app/templates/env/app.j2 (per-service)": renders.app_env,
            "roles/llamenos/templates/env.j2 (monolithic, full scenario)": renders.monolithic_env_full,
            "roles/llamenos-app/templates/env/app.j2 (per-service, full scenario)": renders.app_env_full,
        },
        compose_renders={
            "roles/llamenos-app/templates/compose/app.j2": renders.compose_app_base,
            "roles/llamenos/templates/docker-compose.j2": renders.compose_monolithic_prod,
        },
    )
    failures.extend(ban_key_failures)
    if not ban_key_failures:
        print(
            "[check-required-env] OK   no render assigns BAN_HASH_KEY or MESSAGING_HASH_KEY, and "
            "both app composes mount both secrets from outside the services directory"
        )

    if failures:
        print("\n[check-required-env] FAILED:", file=sys.stderr)
        for f in failures:
            print(f"  - {f}", file=sys.stderr)
        print(
            "\nEvery var apps/worker/lib/config.ts requires at startup must be "
            "templated in deploy/ansible/templates/env/_worker-required-env.j2 "
            "(the single shared source both roles include). See that file's "
            "header comment.",
            file=sys.stderr,
        )
        return 1

    print(
        "\n[check-required-env] PASSED: both templates render every required and "
        "reachable-optional var, and gate the /api/test-* vars on app_environment."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
