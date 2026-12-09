#!/usr/bin/env python3
"""Prove a contact address or domain Let's Encrypt will refuse cannot clear preflight (#1803, #3585).

Why this gate exists
--------------------
preflight asserted ``acme_email != "admin@yourdomain.org"`` -- one literal, the
placeholder in vars.example.yml. Any other placeholder passed, and a deployed host
then spent ~54 hours unable to obtain a certificate (``invalidContact ... contact
email has forbidden domain "example.org"``) while every container reported
healthy and :443 aborted every handshake.

This runs the shared assertions (playbooks/tasks/assert-acme-email.yml and
assert-domain.yml) against a table of addresses and domains and requires the
verdict for each to be the expected one, including that every bad value is
refused for the RIGHT reason (our message, naming the offending domain -- not an
expression error, which would also fail the play) -- and then checks,
statically, that preflight still calls them and that no shipped sample value
would trip them.

The rule is written once, in deploy/docker/tls-identity-check.sh, and the Docker
Compose path runs the same script (#3585). So every case is ALSO judged by the
script directly, and the two verdicts must agree: if the playbook ever grows a
rule of its own again, the two disagree here.
"""
from __future__ import annotations

import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

ANSIBLE_DIR = pathlib.Path(__file__).resolve().parent.parent
ASSERT_FILE = ANSIBLE_DIR / "playbooks" / "tasks" / "assert-acme-email.yml"
ASSERT_DOMAIN_FILE = ANSIBLE_DIR / "playbooks" / "tasks" / "assert-domain.yml"
SHARED_RULE = ANSIBLE_DIR.parent / "docker" / "tls-identity-check.sh"

# (label, extra-vars, must_pass, text the refusal must contain)
CASES = [
    ("a real address", {"acme_email": "ops@hotline-ops.org"}, True, ""),
    ("a subdomain of a real domain", {"acme_email": "Ops.Team+acme@mail.hotline-ops.org"}, True, ""),
    ("a hyphenated domain", {"acme_email": "ops@my-hotline.co.uk"}, True, ""),
    ("a punycode domain", {"acme_email": "ops@xn--bcher-kva.example-host.de"}, True, ""),
    ("the key is absent", {}, False, "NOT SET"),
    ("empty string", {"acme_email": ""}, False, "empty or not set"),
    ("example.org (the measured outage)", {"acme_email": "ops@example.org"}, False, 'domain "example.org"'),
    ("example.com", {"acme_email": "ops@example.com"}, False, 'domain "example.com"'),
    ("example.net", {"acme_email": "ops@example.net"}, False, 'domain "example.net"'),
    ("a subdomain of example.org", {"acme_email": "ops@mail.example.org"}, False, 'domain "mail.example.org"'),
    ("upper-case EXAMPLE.ORG", {"acme_email": "Ops@EXAMPLE.ORG"}, False, 'domain "example.org"'),
    ("the .test TLD", {"acme_email": "ops@hotline.test"}, False, 'domain "hotline.test"'),
    ("the .example TLD", {"acme_email": "ops@hotline.example"}, False, 'domain "hotline.example"'),
    ("the .invalid TLD", {"acme_email": "ops@hotline.invalid"}, False, 'domain "hotline.invalid"'),
    ("the .localhost TLD", {"acme_email": "ops@mail.localhost"}, False, 'domain "mail.localhost"'),
    ("the vars.example.yml placeholder", {"acme_email": "admin@yourdomain.org"}, False, "placeholder"),
    ("another address at the placeholder domain", {"acme_email": "ops@yourdomain.org"}, False, "placeholder"),
    ("no @", {"acme_email": "ops.hotline-ops.org"}, False, "local@domain"),
    ("no local part", {"acme_email": "@hotline-ops.org"}, False, "local@domain"),
    ("two @", {"acme_email": "a@b@hotline-ops.org"}, False, "local@domain"),
    ("a dotless domain", {"acme_email": "ops@localhost"}, False, 'domain "localhost"'),
    ("an IP-literal domain", {"acme_email": "ops@[203.0.113.7]"}, False, "dotted hostname"),
    ("a trailing dot", {"acme_email": "ops@hotline-ops.org."}, False, "dotted hostname"),
    ("whitespace", {"acme_email": "ops @hotline-ops.org"}, False, "local@domain"),
    ("two addresses", {"acme_email": "a@hotline-ops.org,b@hotline-ops.org"}, False, "local@domain"),
    ("not a string", {"acme_email": ["ops@hotline-ops.org"]}, False, "REQUIRED"),
]

# (label, extra-vars, must_pass, text the refusal must contain)
DOMAIN_CASES = [
    ("a real domain", {"domain": "hotline-ops.org"}, True, ""),
    ("a subdomain", {"domain": "Hotline.Hotline-Ops.org"}, True, ""),
    ("a nip.io name", {"domain": "192-168-1-100.nip.io"}, True, ""),
    ("a punycode domain", {"domain": "xn--bcher-kva.example-host.de"}, True, ""),
    ("the key is absent", {}, False, "NOT SET"),
    ("empty string", {"domain": ""}, False, "empty or not set"),
    ("the vars.example.yml placeholder", {"domain": "hotline.yourdomain.org"}, False, "placeholder"),
    ("another name at the placeholder domain", {"domain": "ops.yourdomain.org"}, False, "placeholder"),
    ("example.org", {"domain": "example.org"}, False, 'domain "example.org"'),
    ("a subdomain of example.com", {"domain": "hotline.example.com"}, False, 'domain "hotline.example.com"'),
    ("the .test TLD", {"domain": "hotline.test"}, False, 'domain "hotline.test"'),
    ("the .invalid TLD", {"domain": "smoke.example.invalid"}, False, 'domain "smoke.example.invalid"'),
    ("the .localhost TLD", {"domain": "hotline.localhost"}, False, 'domain "hotline.localhost"'),
    ("localhost", {"domain": "localhost"}, False, 'domain "localhost"'),
    ("an IPv4 address", {"domain": "203.0.113.7"}, False, "dotted hostname"),
    ("a trailing dot", {"domain": "hotline-ops.org."}, False, "dotted hostname"),
    ("a URL, not a name", {"domain": "https://hotline-ops.org"}, False, "dotted hostname"),
    ("whitespace", {"domain": "hotline ops.org"}, False, "whitespace"),
    ("not a string", {"domain": ["hotline-ops.org"]}, False, "REQUIRED"),
]

def play_for(assert_file: pathlib.Path) -> str:
    return f"""---
- hosts: localhost
  gather_facts: false
  become: false
  tasks:
    - ansible.builtin.import_tasks: {assert_file}
"""


def run_case(play: pathlib.Path, extra: dict) -> tuple[int, str]:
    env = dict(os.environ, ANSIBLE_BECOME="false", ANSIBLE_CONFIG=str(ANSIBLE_DIR / "ansible.cfg"))
    proc = subprocess.run(
        ["ansible-playbook", "-i", "localhost,", "-c", "local", str(play),
         "-e", json.dumps({"tls_identity_check": str(SHARED_RULE), **(extra or {"_": 1})})],
        capture_output=True, text=True, env=env, cwd=ANSIBLE_DIR,
    )
    return proc.returncode, proc.stdout + proc.stderr


def run_script(kind: str, value: str) -> tuple[int, str]:
    proc = subprocess.run(["sh", str(SHARED_RULE), kind, value], capture_output=True, text=True)
    return proc.returncode, proc.stderr


def judge(failures: list[str], play: pathlib.Path, kind: str, key: str, cases: list) -> None:
    """Run `cases` through the playbook assertion and through the shared script."""
    for label, extra, must_pass, needle in cases:
        rc, out = run_case(play, extra)
        if must_pass and rc != 0:
            failures.append(f"{kind} {label}: should be ACCEPTED but was refused:\n{out[-800:]}")
        elif not must_pass and rc == 0:
            failures.append(f"{kind} {label}: should be REFUSED but was accepted")
        elif not must_pass and f"REQUIRED: '{key}'" not in out:
            failures.append(f"{kind} {label}: refused, but not by the assertion (an expression error would also fail):\n{out[-800:]}")
        elif not must_pass and needle not in out:
            failures.append(f"{kind} {label}: refused, but the message does not say why (expected {needle!r}):\n{out[-800:]}")

        # The Compose path runs the SAME script. A value the script judges differently
        # from the playbook means the playbook grew a rule of its own.
        value = extra.get(key)
        if isinstance(value, str):
            script_rc, script_err = run_script(kind, value)
            if (script_rc == 0) != must_pass:
                failures.append(
                    f"{kind} {label}: tls-identity-check.sh says "
                    f"{'accepted' if script_rc == 0 else 'refused'} but the playbook says "
                    f"{'accepted' if must_pass else 'refused'}"
                )
            elif not must_pass and needle and needle not in script_err and needle not in ("NOT SET", "REQUIRED"):
                failures.append(f"{kind} {label}: the script refuses without saying why (expected {needle!r}): {script_err!r}")


def main() -> int:
    failures: list[str] = []
    with tempfile.TemporaryDirectory() as tmp:
        email_play = pathlib.Path(tmp) / "email.yml"
        email_play.write_text(play_for(ASSERT_FILE))
        domain_play = pathlib.Path(tmp) / "domain.yml"
        domain_play.write_text(play_for(ASSERT_DOMAIN_FILE))
        judge(failures, email_play, "email", "acme_email", CASES)
        judge(failures, domain_play, "domain", "domain", DOMAIN_CASES)

        # A value this repo ships as sample data must itself be one preflight accepts, or an
        # operator who copies it deploys an outage (the measured one was a copied sample).
        sample = ANSIBLE_DIR / "scripts" / "check-disk-tier-guards.py"
        for key, play_file in (("acme_email", email_play), ("domain", domain_play)):
            found = re.findall(rf"""["']{key}["']\s*:\s*["']([^"']*)["']""", sample.read_text())
            if not found:
                failures.append(f"{sample.name} no longer carries a {key} sample; this check read nothing")
            for value in found:
                rc, _ = run_case(play_file, {key: value})
                if rc != 0:
                    failures.append(f"{sample.name} ships {key} {value!r}, which preflight refuses")

    preflight = (ANSIBLE_DIR / "playbooks" / "preflight.yml").read_text()
    if "tasks/assert-acme-email.yml" not in preflight:
        failures.append("playbooks/preflight.yml no longer asserts acme_email through tasks/assert-acme-email.yml")
    if "tasks/assert-domain.yml" not in preflight:
        failures.append("playbooks/preflight.yml no longer asserts domain through tasks/assert-domain.yml")
    if re.search(r"\b(acme_email|domain)\s*!=", preflight):
        failures.append("playbooks/preflight.yml compares acme_email or domain to a literal again; assert the property")
    for task in (ASSERT_FILE, ASSERT_DOMAIN_FILE):
        if "tls-identity-check.sh" not in task.read_text():
            failures.append(f"{task.name} no longer runs deploy/docker/tls-identity-check.sh; the rule must live in one place")

    if failures:
        print("\n\n".join(failures), file=sys.stderr)
        return 1
    print(f"OK: {len(CASES)} acme_email and {len(DOMAIN_CASES)} domain cases judged correctly by the playbook "
          "and by the shared script alike, each refusal names why; preflight asserts the property, "
          "not a literal; shipped samples pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
