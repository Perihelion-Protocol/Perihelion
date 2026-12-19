#!/usr/bin/env bash
# Assert that the toolchain on PATH is the one this repo pins, and record it in
# the build log. A job that silently floats to a newer compiler produces results
# that differ from the gating jobs for no code reason.
#
# Usage: scripts/check-toolchain.sh rust
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

check_rust() {
  local pinned actual
  pinned="$(sed -n 's/^channel = "\(.*\)"/\1/p' "$REPO_ROOT/rust-toolchain.toml")"
  if [ -z "$pinned" ]; then
    echo "error: no channel found in rust-toolchain.toml" >&2
    exit 1
  fi

  actual="$(rustc --version)"
  echo "rustc: $actual"
  echo "cargo: $(cargo --version)"
  echo "pinned (rust-toolchain.toml): $pinned"

  # rust-toolchain.toml only takes effect when rustup runs inside the repo, so
  # this check is the only thing that proves it did.
  if ! grep -q " $pinned " <<<"$actual "; then
    echo "error: rustc is not the pinned toolchain $pinned" >&2
    exit 1
  fi
  echo "✔ rust toolchain matches rust-toolchain.toml"

  # The workspace MSRV drives the MSRV-aware resolver; if it drifts from the
  # pin, lock updates can select crates the pinned compiler cannot build.
  local msrv
  msrv="$(sed -n 's/^rust-version = "\(.*\)"/\1/p' "$REPO_ROOT/contracts/soroban/Cargo.toml")"
  echo "workspace rust-version (contracts/soroban/Cargo.toml): ${msrv:-<unset>}"
  if [ -z "$msrv" ] || [[ "$pinned" != "$msrv" && "$pinned" != "$msrv".* ]]; then
    echo "error: workspace rust-version '$msrv' does not match pinned toolchain $pinned" >&2
    exit 1
  fi
  echo "✔ workspace rust-version matches rust-toolchain.toml"
}

case "${1:-rust}" in
  rust) check_rust ;;
  *) echo "usage: $0 rust" >&2; exit 2 ;;
esac
