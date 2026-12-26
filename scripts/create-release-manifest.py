#!/usr/bin/env python3
"""Create a stable release manifest with hashes and provenance commit."""

import hashlib
import json
import os
import sys
from pathlib import Path


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main(output: Path, files: list[Path]) -> int:
    tag = os.environ.get("GITHUB_REF_NAME", "")
    commit = os.environ.get("GITHUB_SHA", "")
    channel = next((line.split('"')[1] for line in Path("rust-toolchain.toml").read_text().splitlines() if line.startswith("channel = ")), None)
    if not tag or not commit or not channel or not files:
        print("GITHUB_REF_NAME, GITHUB_SHA, rust toolchain, and artifact files are required", file=sys.stderr)
        return 1
    artifacts = []
    for path in sorted(files, key=lambda p: p.name):
        if not path.is_file():
            print(f"release artifact not found: {path}", file=sys.stderr)
            return 1
        kind = "wasm" if path.suffix == ".wasm" else "site" if "site" in path.name else "backend-source" if "backend" in path.name else "archive"
        artifacts.append({
            "file": path.name,
            "kind": kind,
            "size": path.stat().st_size,
            "sha256": sha256(path),
            "builtFrom": commit,
        })
    manifest = {
        "schemaVersion": 1,
        "tag": tag,
        "version": tag.removeprefix("v"),
        "commit": commit,
        "rustToolchain": channel,
        "artifacts": artifacts,
    }
    output.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    print(f"wrote {output} with {len(artifacts)} artifacts from {commit}")
    return 0


def verify(manifest_path: Path, files: list[Path]) -> int:
    try:
        manifest = json.loads(manifest_path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        print(f"cannot read release manifest: {error}", file=sys.stderr)
        return 1
    expected = {item.get("file"): item for item in manifest.get("artifacts", [])}
    supplied = {path.name: path for path in files}
    if set(expected) != set(supplied):
        print("manifest artifact names do not match supplied files", file=sys.stderr)
        return 1
    for name, path in supplied.items():
        entry = expected[name]
        if not path.is_file() or path.stat().st_size != entry.get("size") or sha256(path) != entry.get("sha256"):
            print(f"artifact does not match release manifest: {name}", file=sys.stderr)
            return 1
    print(f"verified {len(supplied)} release artifacts against {manifest_path}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "--verify":
        if len(sys.argv) < 4:
            print(f"usage: {sys.argv[0]} --verify MANIFEST ARTIFACT...", file=sys.stderr)
            raise SystemExit(2)
        raise SystemExit(verify(Path(sys.argv[2]), [Path(item) for item in sys.argv[3:]]))
    if len(sys.argv) < 3:
        print(f"usage: {sys.argv[0]} OUTPUT ARTIFACT...", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(main(Path(sys.argv[1]), [Path(item) for item in sys.argv[2:]]))
