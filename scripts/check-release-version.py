#!/usr/bin/env python3
"""Require a release tag to match the root npm and every contract version."""

import json
import re
import sys
from pathlib import Path


def main(tag: str) -> int:
    match = re.fullmatch(r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?", tag)
    if not match:
        print(f"invalid release tag: {tag!r}; expected vMAJOR.MINOR.PATCH[-prerelease]", file=sys.stderr)
        return 1
    tag_version = tag[1:]
    package_version = json.loads(Path("package.json").read_text())["version"]
    release_version = match.group(1) + "." + match.group(2) + "." + match.group(3) + ("-" + match.group(4) if match.group(4) else "")
    if "+" in tag_version:
        release_version += "+" + match.group(5)
    if package_version != tag_version:
        print(f"tag version {tag_version} does not match package.json version {package_version}", file=sys.stderr)
        return 1
    manifests = sorted(Path("contracts").glob("*/Cargo.toml"))
    if not manifests:
        print("no contract Cargo.toml files found", file=sys.stderr)
        return 1
    for manifest in manifests:
        text = manifest.read_text()
        name_match = re.search(r'(?m)^name\s*=\s*"([^"]+)"\s*$', text)
        version_match = re.search(r'(?m)^version\s*=\s*"([^"]+)"\s*$', text)
        if not name_match or not version_match:
            print(f"{manifest}: missing top-level package name/version", file=sys.stderr)
            return 1
        if version_match.group(1) != release_version:
            print(f"{manifest}: {name_match.group(1)} version {version_match.group(1)} does not match tag version {release_version}", file=sys.stderr)
            return 1
    print(f"release tag {tag} matches package.json and {len(manifests)} contract crates")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(f"usage: {sys.argv[0]} vMAJOR.MINOR.PATCH[-prerelease]", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(main(sys.argv[1]))
