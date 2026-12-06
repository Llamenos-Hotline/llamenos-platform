#!/usr/bin/env python3
"""Fail when an image the Ansible or Helm deploy path runs is not digest-pinned (#2149).

Why this exists
---------------
docker-compose.yml was digest-pinned (HIGH-CI6 / MED-CI2 / H35) while the paths
that actually deploy -- the Ansible roles `deploy-prod.yml` runs, and the Helm
chart -- kept floating references: RustFS (which holds every encrypted blob and
the storage keys) ran as `rustfs/rustfs:latest`, and the observability stack
(promtail reads every container's logs, node-exporter mounts `/`) was
tag-only. A tag is a pointer the registry owner can move under a deploy with
nothing in this repo changing.

What it judges
--------------
Ansible (everything under deploy/ansible/ except this guard's own files):

  1. A variable named `*_image` set to a literal reference.
  2. A compose `image:` line carrying a literal reference.
  3. A literal reference inside `default(...)`, `${VAR:-...}` or `docker run`
     on a line that names an image.
  4. Any non-comment occurrence of a `<repo>:<tag>` found by 1-3 without its
     digest -- so a bare `postgres:17-alpine` in a playbook cannot hide.
  5. One `<repo>:<tag>` resolves to ONE digest across the tree. Two digests
     for one tag means one of them is stale, and which one a host runs would
     depend on which role rendered it.

Helm (deploy/helm/*/values.yaml): every `image:` block except the two that name
an image the operator builds (`app`, `sipBridge`) must carry
`<tag>@sha256:<64 hex>`; templates may not hard-code a reference.

A reference is pinned only by `@sha256:` followed by 64 hex characters. Empty
values are skipped (the app and sip-bridge images are the operator's own build
and have no default on purpose), as is `llamenos-asterisk:local`, which the
host builds from deploy/docker/Dockerfile.asterisk.

Usage: check-image-digests.py [--root DIR]   (default: the repo root)
"""

from __future__ import annotations

import argparse
import re
import sys
from collections import defaultdict
from pathlib import Path

try:
    import yaml
except ImportError:  # the guard runner installs ansible, which brings PyYAML
    yaml = None

DIGEST = re.compile(r"@sha256:[0-9a-f]{64}(?![0-9a-f])")
# repo[:tag] where repo may carry a registry host and path segments.
REF = re.compile(r"^[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?(?:@[A-Za-z0-9:_.-]+)?$")
REF_IN_TEXT = re.compile(
    r"(?<![\w./@-])([a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*:[A-Za-z0-9][A-Za-z0-9._-]*)(@sha256:[0-9a-f]{64})?(?![\w@])"
)

# Images this repo does not publish a digest for: the host builds it.
BUILT_ON_HOST = {"llamenos-asterisk:local"}
# Helm image blocks whose image the operator builds and pushes themselves.
HELM_OPERATOR_BUILT = {"app", "sipBridge"}

ANSIBLE_SUFFIXES = {".yml", ".yaml", ".j2", ".sh"}
IMAGE_KEY = re.compile(r"^\s*(?:-\s+)?([A-Za-z0-9_]*_image)\s*:\s*(.*?)\s*$")
IMAGE_LINE = re.compile(r"^\s*(?:-\s+)?image\s*:\s*(.*?)\s*$")
DEFAULT_LITERAL = re.compile(r"""default\(\s*(['"])([^'"]*)\1\s*\)""")
SHELL_DEFAULT = re.compile(r"\$\{[A-Za-z0-9_]*IMAGE[A-Za-z0-9_]*:-([^}]*)\}")


def strip_comment(line: str) -> str:
    """Drop a trailing ` # ...` comment; a full-line comment becomes ''."""
    if re.match(r"^\s*(#|\{#)", line):
        return ""
    return re.sub(r"\s+#\s.*$|\s+#$", "", line)


def unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
        return value[1:-1]
    return value


def literals_in(value: str) -> list[str]:
    """Image literals in a value: the value itself, or each default('...') in a Jinja expression."""
    value = unquote(value)
    if not value:
        return []
    if "{{" in value or "{%" in value:
        return [m.group(2) for m in DEFAULT_LITERAL.finditer(value) if looks_like_ref(m.group(2))]
    shell = SHELL_DEFAULT.search(value)
    if shell:
        return [shell.group(1)] if looks_like_ref(shell.group(1)) else []
    return [value] if looks_like_ref(value) else []


def looks_like_ref(text: str) -> bool:
    text = text.strip()
    return bool(text) and bool(REF.match(text)) and (":" in text or "/" in text)


def pinned(ref: str) -> bool:
    return bool(DIGEST.search(ref))


def split_ref(ref: str) -> tuple[str, str]:
    """('repo:tag', digest-or-'')."""
    name, _, digest = ref.partition("@")
    return name, digest


def ansible_files(root: Path) -> list[Path]:
    base = root / "deploy" / "ansible"
    if not base.is_dir():
        return []
    skip = {base / "ci-guards"}
    out = []
    for path in sorted(base.rglob("*")):
        if not path.is_file() or path.suffix not in ANSIBLE_SUFFIXES:
            continue
        if any(parent in skip for parent in path.parents):
            continue
        out.append(path)
    return out


def check_ansible(root: Path) -> tuple[list[str], int]:
    problems: list[str] = []
    files = ansible_files(root)
    texts = {f: f.read_text(encoding="utf-8", errors="replace").splitlines() for f in files}
    known: set[str] = set()
    digests: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))

    def judge(ref: str, where: str) -> None:
        ref = ref.strip()
        if not ref or ref in BUILT_ON_HOST:
            return
        name, digest = split_ref(ref)
        known.add(name)
        if not pinned(ref):
            problems.append(f"{where}: `{ref}` has no @sha256:<64 hex> digest")
        else:
            digests[name][digest].append(where)

    for path, lines in texts.items():
        rel = path.relative_to(root)
        for no, raw in enumerate(lines, 1):
            line = strip_comment(raw)
            if not line.strip():
                continue
            where = f"{rel}:{no}"
            key = IMAGE_KEY.match(line)
            image = IMAGE_LINE.match(line)
            if key:
                for ref in literals_in(key.group(2)):
                    judge(ref, where)
            elif image:
                for ref in literals_in(image.group(1)):
                    judge(ref, where)
            elif re.search(r"image|IMAGE", line):
                for m in DEFAULT_LITERAL.finditer(line):
                    if looks_like_ref(m.group(2)):
                        judge(m.group(2), where)
                for m in SHELL_DEFAULT.finditer(line):
                    if looks_like_ref(m.group(1)):
                        judge(m.group(1), where)

    # Rule 4: a known reference named bare anywhere else (docker run postgres:17-alpine ...).
    seen_bare: set[str] = set()
    for path, lines in texts.items():
        rel = path.relative_to(root)
        for no, raw in enumerate(lines, 1):
            line = strip_comment(raw)
            for m in REF_IN_TEXT.finditer(line):
                name, digest = m.group(1), m.group(2)
                if name in known and not digest and name not in BUILT_ON_HOST:
                    where = f"{rel}:{no}"
                    msg = f"{where}: `{name}` is named without a digest"
                    already = any(msg.split(": ", 1)[0] == p.split(": ", 1)[0] and name in p for p in problems)
                    if not already and msg not in seen_bare:
                        seen_bare.add(msg)
                        problems.append(msg)

    # Rule 5: one tag, one digest.
    for name, by_digest in sorted(digests.items()):
        if len(by_digest) > 1:
            detail = "; ".join(f"{d[:19]}… at {sites[0]}" for d, sites in sorted(by_digest.items()))
            problems.append(f"deploy/ansible: `{name}` is pinned to {len(by_digest)} different digests ({detail})")

    return problems, len(files)


def helm_images(node: object, path: tuple[str, ...] = ()) -> list[tuple[tuple[str, ...], dict]]:
    found: list[tuple[tuple[str, ...], dict]] = []
    if isinstance(node, dict):
        image = node.get("image")
        if isinstance(image, dict) and ("repository" in image or "tag" in image):
            found.append((path, image))
        for key, value in node.items():
            found.extend(helm_images(value, path + (str(key),)))
    return found


def check_helm(root: Path) -> tuple[list[str], int]:
    problems: list[str] = []
    charts = sorted((root / "deploy" / "helm").glob("*/values.yaml"))
    if charts and yaml is None:
        return ["PyYAML is required to read the Helm values"], len(charts)
    for values in charts:
        rel = values.relative_to(root)
        data = yaml.safe_load(values.read_text(encoding="utf-8")) or {}
        for path, image in helm_images(data):
            component = path[-1] if path else "(root)"
            if component in HELM_OPERATOR_BUILT:
                continue
            tag = str(image.get("tag") or "")
            if not DIGEST.search(tag):
                where = ".".join(path + ("image", "tag"))
                shown = f"{image.get('repository')}:{tag}" if tag else f"{image.get('repository')} (no tag)"
                problems.append(f"{rel}: {where} = `{shown}` has no @sha256:<64 hex> digest")
        for template in sorted(values.parent.glob("templates/*")):
            if not template.is_file():
                continue
            for no, raw in enumerate(template.read_text(encoding="utf-8").splitlines(), 1):
                m = IMAGE_LINE.match(raw)
                if m and "{{" not in m.group(1):
                    problems.append(f"{template.relative_to(root)}:{no}: hard-coded image `{unquote(m.group(1))}`; read it from values.yaml")
    return problems, len(charts)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[3])
    args = parser.parse_args()
    root: Path = args.root

    ansible_problems, ansible_count = check_ansible(root)
    helm_problems, helm_count = check_helm(root)
    problems = ansible_problems + helm_problems
    print(f"checked {ansible_count} Ansible files and {helm_count} Helm values files")
    if ansible_count == 0 or helm_count == 0:
        print("::error::no Ansible or Helm files found: the guard would pass without judging anything")
        return 2
    if problems:
        for problem in problems:
            print(f"::error::{problem}")
        print(
            f"\n{len(problems)} image reference(s) are not digest-pinned. Pin with\n"
            "  docker buildx imagetools inspect <repo>:<tag>   # top-level Digest:\n"
            "and write <repo>:<tag>@sha256:<digest> (see scripts/update-image-digests.sh). A tag is a pointer\n"
            "the registry owner can move under a deploy (#2149)."
        )
        return 1
    print("OK: every image the Ansible and Helm paths deploy is digest-pinned")
    return 0


if __name__ == "__main__":
    sys.exit(main())
