#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo/.github/workflows" "$repo/scripts"
cp "$root/scripts/check-pr-artifacts.sh" "$root/scripts/check-workflow-downloads.sh" "$repo/scripts/"
git -C "$repo" init -q
git -C "$repo" config user.name fixture
git -C "$repo" config user.email fixture@example.invalid

cat > "$repo/.github/workflows/test.yml" <<'YAML'
steps:
  - name: Start
    run: echo ready
YAML
git -C "$repo" add .
git -C "$repo" commit -qm base
base="$(git -C "$repo" rev-parse HEAD)"

cat > "$repo/.github/workflows/test.yml" <<'YAML'
steps:
  - name: Download tool
    run: curl -fsSLo tool.tar.gz https://example.invalid/tool.tar.gz
YAML
git -C "$repo" commit -qam unverified
unverified="$(git -C "$repo" rev-parse HEAD)"
if (cd "$repo" && bash scripts/check-pr-artifacts.sh "$base" "$unverified") >/dev/null 2>&1; then
  echo "expected unverified download to fail" >&2
  exit 1
fi

cat > "$repo/.github/workflows/test.yml" <<'YAML'
steps:
  - name: Download a release asset
    run: gh release download v1.0.0
YAML
git -C "$repo" commit -qam unverified-gh-download
unverified_gh="$(git -C "$repo" rev-parse HEAD)"
if (cd "$repo" && bash scripts/check-pr-artifacts.sh "$unverified" "$unverified_gh") >/dev/null 2>&1; then
  echo "expected gh release download without a checksum to fail" >&2
  exit 1
fi
unverified="$unverified_gh"

cat > "$repo/.github/workflows/test.yml" <<'YAML'
steps:
  - name: Download and verify tool
    run: |
      curl -fsSLo tool.tar.gz https://example.invalid/tool.tar.gz
      echo "abcd  tool.tar.gz" > SHA256SUMS
      sha256sum --check SHA256SUMS
YAML
git -C "$repo" commit -qam verified
verified="$(git -C "$repo" rev-parse HEAD)"
(cd "$repo" && bash scripts/check-pr-artifacts.sh "$unverified" "$verified") >/dev/null

cat > "$repo/.github/workflows/test.yml" <<'YAML'
steps:
  - name: Download tool
    run: wget https://example.invalid/tool.tar.gz
  - name: Verify another file
    run: sha256sum -c SHA256SUMS
YAML
git -C "$repo" commit -qam cross-step
cross_step="$(git -C "$repo" rev-parse HEAD)"
if (cd "$repo" && bash scripts/check-pr-artifacts.sh "$verified" "$cross_step") >/dev/null 2>&1; then
  echo "expected checksum in a different step to fail" >&2
  exit 1
fi

echo "workflow download guard fixtures passed"
