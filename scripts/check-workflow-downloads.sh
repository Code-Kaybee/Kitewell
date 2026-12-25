#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -eq 0 ]]; then
  echo "usage: $0 WORKFLOW.yml [...]" >&2
  exit 2
fi

status=0
for file in "$@"; do
  [[ -f "$file" ]] || continue
  if ! awk -v file="$file" '
    function finish_step() {
      if (download && !verified) {
        printf "%s: download command has no checksum verification in the same step (line %d)\n", file, download_line > "/dev/stderr"
        failed = 1
      }
      download = 0
      verified = 0
    }
    /^[[:space:]]*-[[:space:]]/ { finish_step() }
    {
      line = $0
      sub(/[[:space:]]+#.*/, "", line)
      # Requests to a local service started in the same job are not downloads.
      if ((line ~ /(^|[[:space:]|;&])curl([[:space:]]|$)/ || line ~ /(^|[[:space:]|;&])wget([[:space:]]|$)/) && line !~ /https?:\/\/(127\.0\.0\.1|localhost)([:\/]|$)/ || line ~ /(^|[[:space:]|;&])gh[[:space:]]+release[[:space:]]+download([[:space:]]|$)/) {
        if (!download) download_line = NR
        download = 1
      }
      if (line ~ /sha256sum[[:space:]].*(-c|--check)/ || line ~ /shasum[[:space:]]+-a[[:space:]]+256[[:space:]].*(-c|--check)/ || line ~ /sha512sum[[:space:]].*(-c|--check)/ || line ~ /gpg[[:space:]]+--verify/) verified = 1
    }
    END { finish_step(); exit failed }
  ' "$file"; then
    status=1
  fi
done
exit "$status"
