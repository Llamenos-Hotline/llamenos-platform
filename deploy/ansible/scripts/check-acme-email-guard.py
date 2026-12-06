#!/usr/bin/env python3
"""Prove a contact address Let's Encrypt will refuse cannot clear preflight (#1803).

Why this gate exists
--------------------
preflight asserted ``acme_email != "admin@yourdomain.org"`` -- one literal, the
placeholder in vars.example.yml. Any other placeholder passed, and a deployed host
then spent ~54 hours unable to obtain a certificate (``invalidContact ... contact
email has forbidden domain "example.org"``) while every container reported
healthy and :443 aborted every handshake.

This runs the shared assertion (playbooks/tasks/assert-acme-email.yml) against a
table of addresses and requires the verdict for each to be the expected one,
including that every bad value is refused for the RIGHT reason (our message,
naming the offending domain -- not an expression error, which would also fail the
play) -- and then checks, statically, that preflight still calls it and that no
shipped sample value would trip it.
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

PLAY = f"""---
- hosts: localhost
  gather_facts: false
  become: false
  tasks:
    - ansible.builtin.import_tasks: {ASSERT_FILE}
"""


def run_case(play: pathlib.Path, extra: dict) -> tuple[int, str]:
    env = dict(os.environ, ANSIBLE_BECOME="false", ANSIBLE_CONFIG=str(ANSIBLE_DIR / "ansible.cfg"))
    proc = subprocess.run(
        ["ansible-playbook", "-i", "localhost,", "-c", "local", str(play), "-e", json.dumps(extra or {"_": 1})],
        capture_output=True, text=True, env=env, cwd=ANSIBLE_DIR,
    )
    return proc.returncode, proc.stdout + proc.stderr


def main() -> int:
    failures: list[str] = []
    with tempfile.TemporaryDirectory() as tmp:
        play = pathlib.Path(tmp) / "case.yml"
        play.write_text(PLAY)
        for label, extra, must_pass, needle in CASES:
            rc, out = run_case(play, extra)
            if must_pass and rc != 0:
                failures.append(f"{label}: should be ACCEPTED but was refused:\n{out[-800:]}")
            elif not must_pass and rc == 0:
                failures.append(f"{label}: should be REFUSED but was accepted")
            elif not must_pass and "REQUIRED: 'acme_email'" not in out:
                failures.append(f"{label}: refused, but not by the assertion (an expression error would also fail):\n{out[-800:]}")
            elif not must_pass and needle not in out:
                failures.append(f"{label}: refused, but the message does not say why (expected {needle!r}):\n{out[-800:]}")

        # A value this repo ships as sample data must itself be one preflight accepts, or an
        # operator who copies it deploys an outage (the measured one was a copied sample).
        sample = ANSIBLE_DIR / "scripts" / "check-disk-tier-guards.py"
        found = re.findall(r"""["']acme_email["']\s*:\s*["']([^"']*)["']""", sample.read_text())
        if not found:
            failures.append(f"{sample.name} no longer carries an acme_email sample; this check read nothing")
        for value in found:
            rc, _ = run_case(play, {"acme_email": value})
            if rc != 0:
                failures.append(f"{sample.name} ships acme_email {value!r}, which preflight refuses")

    preflight = (ANSIBLE_DIR / "playbooks" / "preflight.yml").read_text()
    if "tasks/assert-acme-email.yml" not in preflight:
        failures.append("playbooks/preflight.yml no longer asserts acme_email through tasks/assert-acme-email.yml")
    if re.search(r"acme_email\s*!=", preflight):
        failures.append("playbooks/preflight.yml compares acme_email to a literal again; assert the property")

    if failures:
        print("\n\n".join(failures), file=sys.stderr)
        return 1
    print(f"OK: {len(CASES)} acme_email cases judged correctly, each refusal names why; "
          "preflight asserts the property, not a literal; shipped samples pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
