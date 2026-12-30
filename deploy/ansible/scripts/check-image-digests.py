#!/usr/bin/env python3
"""Fail when an image a deploy option runs is not digest-pinned (#2149), or when two
options pin one tag to two digests (#3587).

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

Compose (every *compose*.yml under deploy/docker/): every literal `image:` line.

Helm (deploy/helm/*/values.yaml): every `image:` block except the two that name
an image the operator builds (`app`, `sipBridge`) must carry
`<tag>@sha256:<64 hex>`; templates may not hard-code a reference.

And across all three: one `<repo>:<tag>` resolves to ONE digest. Two digests
for one tag means one of them is stale, and which one a host runs would depend
on which deploy option it chose.

A reference is pinned only by `@sha256:` followed by 64 hex characters. Empty
values are skipped (the app and sip-bridge images are the operator's own build
and have no default on purpose), as are the `:local` images the host builds from
deploy/docker/ and values that are wholly a variable.

Usage: check-image-digests.py [--root DIR] [--list]   (default root: the repo)
--list prints every pinned reference, one per line; the scheduled security audit
scans that list (scripts/ci/scan-pinned-images.sh).

Exit 0: everything judged and pinned. 1: a pin problem. 2: a deploy option could
not be read (no files, or no PyYAML for the Helm values), so neither a pass nor a
list would cover it.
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

# Images this repo does not publish a digest for: the host builds them.
BUILT_ON_HOST = {"llamenos-asterisk:local", "llamenos-static:local"}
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


class Pins:
    """Every image reference judged, across all three deploy options."""

    def __init__(self) -> None:
        self.problems: list[str] = []
        self.unread: list[str] = []  # why a deploy option was not judged at all
        self.known: set[str] = set()
        self.digests: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))

    def judge(self, ref: str, where: str) -> None:
        ref = ref.strip()
        if not ref or ref in BUILT_ON_HOST:
            return
        name, digest = split_ref(ref)
        self.known.add(name)
        if not pinned(ref):
            self.problems.append(f"{where}: `{ref}` has no @sha256:<64 hex> digest")
        else:
            self.digests[name][digest].append(where)

    def divergent(self) -> list[str]:
        """One tag, one digest."""
        out = []
        for name, by_digest in sorted(self.digests.items()):
            if len(by_digest) > 1:
                detail = "; ".join(f"{d[:19]}… at {', '.join(sites)}" for d, sites in sorted(by_digest.items()))
                out.append(f"`{name}` is pinned to {len(by_digest)} different digests ({detail})")
        return out

    def references(self) -> list[str]:
        """Every pinned reference; a digest-only pin that a tagged one also names is one image."""
        refs = {(name, digest) for name, by_digest in self.digests.items() for digest in by_digest}
        tagged = {(name.rpartition(":")[0], digest) for name, digest in refs if ":" in name.rpartition("/")[2]}
        return sorted(f"{name}@{digest}" for name, digest in refs - tagged)


def check_ansible(root: Path, pins: Pins) -> int:
    files = ansible_files(root)
    texts = {f: f.read_text(encoding="utf-8", errors="replace").splitlines() for f in files}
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
                    pins.judge(ref, where)
            elif image:
                for ref in literals_in(image.group(1)):
                    pins.judge(ref, where)
            elif re.search(r"image|IMAGE", line):
                for m in DEFAULT_LITERAL.finditer(line):
                    if looks_like_ref(m.group(2)):
                        pins.judge(m.group(2), where)
                for m in SHELL_DEFAULT.finditer(line):
                    if looks_like_ref(m.group(1)):
                        pins.judge(m.group(1), where)

    # Rule 4: a known reference named bare anywhere else (docker run postgres:17-alpine ...).
    seen_bare: set[str] = set()
    for path, lines in texts.items():
        rel = path.relative_to(root)
        for no, raw in enumerate(lines, 1):
            line = strip_comment(raw)
            for m in REF_IN_TEXT.finditer(line):
                name, digest = m.group(1), m.group(2)
                if name in pins.known and not digest and name not in BUILT_ON_HOST:
                    where = f"{rel}:{no}"
                    msg = f"{where}: `{name}` is named without a digest"
                    already = any(msg.split(": ", 1)[0] == p.split(": ", 1)[0] and name in p for p in pins.problems)
                    if not already and msg not in seen_bare:
                        seen_bare.add(msg)
                        pins.problems.append(msg)

    return len(files)


def check_compose(root: Path, pins: Pins) -> int:
    base = root / "deploy" / "docker"
    files = sorted(f for f in base.rglob("*compose*") if f.suffix in {".yml", ".yaml"})
    for path in files:
        for no, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            image = IMAGE_LINE.match(strip_comment(raw))
            if image:
                for ref in literals_in(image.group(1)):
                    pins.judge(ref, f"{path.relative_to(root)}:{no}")
    return len(files)


def helm_images(node: object, path: tuple[str, ...] = ()) -> list[tuple[tuple[str, ...], dict]]:
    found: list[tuple[tuple[str, ...], dict]] = []
    if isinstance(node, dict):
        image = node.get("image")
        if isinstance(image, dict) and ("repository" in image or "tag" in image):
            found.append((path, image))
        for key, value in node.items():
            found.extend(helm_images(value, path + (str(key),)))
    return found


def check_helm(root: Path, pins: Pins) -> int:
    charts = sorted((root / "deploy" / "helm").glob("*/values.yaml"))
    if charts and yaml is None:
        pins.unread.append("PyYAML is required to read the Helm values")
        return len(charts)
    for values in charts:
        rel = values.relative_to(root)
        data = yaml.safe_load(values.read_text(encoding="utf-8")) or {}
        for path, image in helm_images(data):
            component = path[-1] if path else "(root)"
            if component in HELM_OPERATOR_BUILT:
                continue
            tag = str(image.get("tag") or "")
            where = f"{rel}: {'.'.join(path + ('image', 'tag'))}"
            if not DIGEST.search(tag):
                shown = f"{image.get('repository')}:{tag}" if tag else f"{image.get('repository')} (no tag)"
                pins.problems.append(f"{where} = `{shown}` has no @sha256:<64 hex> digest")
            else:
                pins.judge(f"{image.get('repository')}:{tag}", where)
        for template in sorted(values.parent.glob("templates/*")):
            if not template.is_file():
                continue
            for no, raw in enumerate(template.read_text(encoding="utf-8").splitlines(), 1):
                m = IMAGE_LINE.match(raw)
                if m and "{{" not in m.group(1):
                    pins.problems.append(f"{template.relative_to(root)}:{no}: hard-coded image `{unquote(m.group(1))}`; read it from values.yaml")
    return len(charts)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[3])
    parser.add_argument("--list", action="store_true", help="print every pinned reference")
    args = parser.parse_args()
    root: Path = args.root

    pins = Pins()
    ansible_count = check_ansible(root, pins)
    compose_count = check_compose(root, pins)
    helm_count = check_helm(root, pins)
    if not args.list:
        print(f"checked {ansible_count} Ansible files, {compose_count} Compose files and {helm_count} Helm values files")

    for kind, count in (("Ansible", ansible_count), ("Compose", compose_count), ("Helm values", helm_count)):
        if count == 0:
            pins.unread.append(f"no {kind} files found: that deploy option would pass without being judged")
    if pins.unread:
        for reason in pins.unread:
            print(f"::error::{reason}", file=sys.stderr)
        return 2

    if args.list:
        references = pins.references()
        if not references:
            print("::error::no pinned image reference found", file=sys.stderr)
            return 2
        print("\n".join(references))
        return 0

    problems = pins.problems + pins.divergent()
    if problems:
        for problem in problems:
            print(f"::error::{problem}")
        print(
            f"\n{len(problems)} image pin problem(s). Pin with\n"
            "  docker buildx imagetools inspect <repo>:<tag>   # top-level Digest:\n"
            "and write <repo>:<tag>@sha256:<digest>, the same digest at every site that names that tag\n"
            "(see scripts/update-image-digests.sh). A tag is a pointer the registry owner can move\n"
            "under a deploy (#2149)."
        )
        return 1
    print("OK: every image the Compose, Ansible and Helm paths deploy is digest-pinned, one digest per tag")
    return 0


if __name__ == "__main__":
    sys.exit(main())
