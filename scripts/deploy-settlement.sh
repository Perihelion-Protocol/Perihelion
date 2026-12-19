#!/usr/bin/env bash
# Build, deploy and configure the Perihelion settlement contract with the
# Stellar CLI.
#
# Required environment:
#   PERIHELION_ADMIN            address (G...) that will own the contract
#   PERIHELION_DEPLOYER         identity or secret used to sign the deploy (`stellar keys`)
#   PERIHELION_NETWORK          network name known to the CLI, e.g. testnet
# Optional:
#   PERIHELION_ALLOWED_TOKENS   space-separated token contract ids (C...) to allowlist
#
# Prints the deployed contract id on stdout.
set -euo pipefail

require() {
  if [ -z "${!1:-}" ]; then
    echo "error: $1 is not set" >&2
    exit 1
  fi
}
require PERIHELION_ADMIN
require PERIHELION_DEPLOYER
require PERIHELION_NETWORK

command -v stellar >/dev/null 2>&1 || {
  echo "error: the stellar CLI is not installed (https://developers.stellar.org/docs/tools/cli)" >&2
  exit 1
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WASM="$REPO_ROOT/target/wasm32-unknown-unknown/release/perihelion_settlement.wasm"

# Build the release wasm. `make build-soroban` runs the same cargo command.
(cd "$REPO_ROOT/contracts/soroban" && cargo build --release --target wasm32-unknown-unknown -p perihelion-settlement --locked)

CONTRACT_ID="$(stellar contract deploy \
  --wasm "$WASM" \
  --source-account "$PERIHELION_DEPLOYER" \
  --network "$PERIHELION_NETWORK" \
  -- --admin "$PERIHELION_ADMIN")"

for token in ${PERIHELION_ALLOWED_TOKENS:-}; do
  stellar contract invoke \
    --id "$CONTRACT_ID" \
    --source-account "$PERIHELION_DEPLOYER" \
    --network "$PERIHELION_NETWORK" \
    -- set_token_allowed --token "$token" --allowed true >/dev/null
  echo "allowlisted $token" >&2
done

echo "$CONTRACT_ID"
