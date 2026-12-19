# contracts/

Soroban settlement contract for Perihelion, written in Rust.

```
contracts/
└── soroban/
    └── settlement/     # lock, fill and cancel intents (Soroban SDK 22)
        ├── src/
        │   ├── lib.rs   # contract
        │   └── test.rs  # unit tests
        └── ci/          # wasm size budget checked by CI
```

See the top-level [README](../README.md) for how intents flow through the
contract and for its interface.

## Build and test

```sh
make build-soroban    # release wasm, target wasm32-unknown-unknown
make test-soroban     # unit tests
make lint-soroban     # clippy, warnings are errors
```

Toolchain: Rust 1.88, pinned in `rust-toolchain.toml`.
