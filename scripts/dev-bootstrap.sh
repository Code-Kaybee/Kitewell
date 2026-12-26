#!/usr/bin/env bash
#
# Kitewell developer bootstrap.
#
# Checks the tools the repository declares, creates local env files from the
# examples without overwriting them, and (with --deploy) builds the Wasm,
# creates and funds a Testnet identity, deploys the registry contract, runs
# init(admin) and writes KITEWELL_CONTRACT_ID into backend/.env.
#
# Usage:
#   bash scripts/dev-bootstrap.sh [--deploy] [--dry-run]
#
# Supported shells: bash 4+ on Linux, macOS, and Windows via Git Bash/WSL.
# The identity secret is stored by the Stellar CLI outside this repository.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

DEPLOY=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --deploy) DEPLOY=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      echo "Usage: bash scripts/dev-bootstrap.sh [--deploy] [--dry-run]"
      echo "  --deploy   Also build the Wasm, deploy on Testnet and write KITEWELL_CONTRACT_ID"
      echo "  --dry-run  Print the actions without changing files or running commands"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

MIN_NODE="22.13.0"
MIN_STELLAR="25.2.0"
MISSING=0

say() { printf '%s\n' "$*"; }
run() {
  if [ "$DRY_RUN" = "1" ]; then
    say "[dry-run] would run: $*"
  else
    "$@"
  fi
}

# Compare dotted versions: returns 0 when $1 >= $2.
version_at_least() {
  local IFS=.
  local -a have=($1) need=($2)
  local i
  for i in 0 1 2; do
    local a="${have[$i]:-0}"
    local b="${need[$i]:-0}"
    if (( a > b )); then return 0; fi
    if (( a < b )); then return 1; fi
  done
  return 0
}

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    say "MISSING: Node.js >= ${MIN_NODE}"
    say "  Fix: install Node.js 22.13+ from https://nodejs.org/ or with nvm: nvm install 22.13 && nvm use 22.13"
    MISSING=1
    return
  fi
  local version
  version="$(node --version | sed 's/^v//')"
  if version_at_least "$version" "$MIN_NODE"; then
    say "OK: Node.js ${version}"
  else
    say "OUTDATED: Node.js ${version} (need >= ${MIN_NODE})"
    say "  Fix: nvm install 22.13 && nvm use 22.13"
    MISSING=1
  fi
}

check_rust() {
  if ! command -v cargo >/dev/null 2>&1; then
    say "MISSING: Rust toolchain (cargo)"
    say "  Fix: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh && source \"\$HOME/.cargo/env\""
    MISSING=1
    return
  fi
  say "OK: $(cargo --version)"
  if ! command -v rustup >/dev/null 2>&1; then
    say "MISSING: rustup (needed to add the wasm32v1-none target)"
    say "  Fix: install rustup from https://rustup.rs/"
    MISSING=1
    return
  fi
  if rustup target list --installed 2>/dev/null | grep -qx "wasm32v1-none"; then
    say "OK: Rust target wasm32v1-none"
  else
    say "MISSING: Rust target wasm32v1-none"
    say "  Fix: rustup target add wasm32v1-none"
    MISSING=1
  fi
}

check_stellar() {
  if ! command -v stellar >/dev/null 2>&1; then
    say "MISSING: Stellar CLI >= ${MIN_STELLAR}"
    say "  Fix: install from https://developers.stellar.org/docs/tools/cli (cargo install --locked stellar-cli --features opt)"
    MISSING=1
    return
  fi
  local version
  version="$(stellar --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)"
  if [ -n "$version" ] && version_at_least "$version" "$MIN_STELLAR"; then
    say "OK: Stellar CLI ${version}"
  else
    say "OUTDATED: Stellar CLI ${version:-unknown} (need >= ${MIN_STELLAR})"
    say "  Fix: update from https://developers.stellar.org/docs/tools/cli"
    MISSING=1
  fi
}

# Copy an example file to the local env file once. Existing files are kept and
# values are never printed.
ensure_env_file() {
  local target="$1"
  local example="$2"
  if [ -f "$target" ]; then
    say "EXISTS: ${target} (left unchanged)"
    return
  fi
  if [ ! -f "$example" ]; then
    say "MISSING: ${example}"
    MISSING=1
    return
  fi
  if [ "$DRY_RUN" = "1" ]; then
    say "[dry-run] would create ${target} from ${example}"
  else
    cp "$example" "$target"
    chmod 600 "$target" 2>/dev/null || true
    say "CREATED: ${target} from ${example}"
  fi
}

deploy_contract() {
  local wasm="contracts/target/wasm32v1-none/release/kitewell.wasm"
  local state_dir="${XDG_CONFIG_HOME:-$HOME/.config}/kitewell"
  local state_file="${state_dir}/dev-identity"
  local identity=""

  if [ "$DRY_RUN" = "1" ]; then
    say "[dry-run] would build the Wasm with: npm run build:contracts"
    say "[dry-run] would create or reuse a Testnet identity stored by the Stellar CLI"
    say "[dry-run] would deploy ${wasm} on Testnet, run init(admin), and write KITEWELL_CONTRACT_ID into backend/.env"
    return
  fi

  if [ ! -d "$ROOT/contracts" ]; then
    say "ERROR: contracts/ directory not found." >&2
    return 1
  fi

  say "Building the Kitewell Wasm..."
  if ! npm run build:contracts; then
    say "ERROR: contract build failed. Fix the Rust build and run again." >&2
    return 1
  fi
  if [ ! -f "$wasm" ]; then
    say "ERROR: expected Wasm at ${wasm}, but it was not produced." >&2
    return 1
  fi

  if [ -f "$state_file" ]; then
    identity="$(cat "$state_file")"
  fi
  if [ -z "$identity" ] || ! stellar keys address "$identity" >/dev/null 2>&1; then
    # Unique name, so it never collides with an identity the user already owns.
    identity="kitewell-dev-$(od -An -tx1 -N4 /dev/urandom 2>/dev/null | tr -d ' \n' || date +%s)"
    say "Creating Testnet identity ${identity} (stored by the Stellar CLI, not in the repository)..."
    if ! stellar keys generate "$identity" --network testnet --fund; then
      # Remove only the identity this run just created; leave user identities alone.
      stellar keys rm "$identity" --force >/dev/null 2>&1 || true
      say "ERROR: could not create or fund the Testnet identity (network or Friendbot problem). Nothing in backend/.env was changed." >&2
      return 1
    fi
    run mkdir -p "$state_dir"
    printf '%s\n' "$identity" > "$state_file"
    chmod 600 "$state_file" 2>/dev/null || true
  else
    say "EXISTS: Testnet identity ${identity}"
  fi

  local admin
  admin="$(stellar keys address "$identity")"

  say "Deploying the Kitewell registry on Testnet..."
  local contract_id
  if ! contract_id="$(stellar contract deploy --wasm "$wasm" --source-account "$identity" --network testnet)"; then
    say "ERROR: contract deployment failed (network or RPC problem). Nothing in backend/.env was changed." >&2
    return 1
  fi
  contract_id="$(printf '%s\n' "$contract_id" | grep -Eo 'C[A-Z2-7]{55}' | head -n 1 || true)"
  if [ -z "$contract_id" ]; then
    say "ERROR: deployment did not return a contract id. Nothing in backend/.env was changed." >&2
    return 1
  fi

  say "Calling init(admin) on ${contract_id}..."
  if ! stellar contract invoke --id "$contract_id" --source-account "$identity" --network testnet -- init --admin "$admin"; then
    say "ERROR: init(admin) failed. Contract ${contract_id} exists, but backend/.env was not changed." >&2
    return 1
  fi

  # Update only KITEWELL_CONTRACT_ID, keeping every other line intact.
  local env_file="backend/.env"
  local tmp_file
  tmp_file="$(mktemp "${env_file}.XXXXXX")"
  if grep -q '^KITEWELL_CONTRACT_ID=' "$env_file"; then
    awk -v id="$contract_id" 'BEGIN{FS=OFS="="} /^KITEWELL_CONTRACT_ID=/{print "KITEWELL_CONTRACT_ID=" id; next} {print}' "$env_file" > "$tmp_file"
  else
    cp "$env_file" "$tmp_file"
    printf '\nKITEWELL_CONTRACT_ID=%s\n' "$contract_id" >> "$tmp_file"
  fi
  mv "$tmp_file" "$env_file"
  chmod 600 "$env_file" 2>/dev/null || true
  say "WROTE: KITEWELL_CONTRACT_ID into backend/.env"
}

if [ "$DRY_RUN" = "1" ]; then
  say "Kitewell developer bootstrap (dry run)"
else
  say "Kitewell developer bootstrap"
fi
check_node
check_rust
check_stellar
ensure_env_file "backend/.env" "backend/.env.example"
ensure_env_file "frontend/.env" "frontend/.env.example"

if [ "$MISSING" = "1" ]; then
  say ""
  say "Fix the items above, then run this script again."
  exit 1
fi

if [ "$DEPLOY" = "1" ]; then
  deploy_contract
else
  say "Tip: run with --deploy to build Wasm, deploy the Testnet contract and set KITEWELL_CONTRACT_ID."
fi

say "Done. Next: npm install && npm run dev:all"
