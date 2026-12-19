# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Every package in this monorepo (`@perihelion/sdk`, `@perihelion/solver`, the
Soroban settlement contract) moves together and is tracked in this one file until
they reach 1.0 and can be versioned independently.

## [Unreleased]

### Removed (breaking)

- **Stellar-only.** All Ethereum and EVM code is removed: the Solidity escrow and
  timelock contracts, the Foundry project, the EIP-712 intent signing, the
  ERC-1271 and ERC-6492 verification, and the `viem` dependency.
- **LayerZero** is removed from the settlement contract, along with the peer,
  endpoint and enforced-options configuration and the `lz_receive` entrypoints.
- **Packages removed:** `@perihelion/relayer`, `@perihelion/mempool` and
  `@perihelion/node-common`.
- **Docs and tooling:** the `docs/` tree, Docker files, the differential-fuzz and
  mutation-testing workflows, and the EVM CI workflow.

### Changed (breaking)

- **Settlement contract** is replaced by a Stellar-native `lock`, `fill` and
  `cancel` design. A user locks a token and names the minimum they want back;
  a solver fills in one atomic transaction. Users authorise `lock` with their
  Stellar account. See the README for the interface.
- **SDK** is rewritten around the new contract: `PerihelionSettlementClient`
  builds, simulates and submits lock, fill and cancel transactions, and reads
  intents. Intents use Stellar addresses and amounts.
- **Solver** is a reference loop that polls `lock` events and fills intents with
  the default minimum-amount policy.

### Changed

- **sdk (breaking for `PerihelionClient.isRefundable` callers)**: the grace
  argument is now `confirmationGraceSeconds`, in seconds, matching the on-chain
  `confirmationGrace()` and `deadline`. Migrate by removing the `* 1_000`
  conversion. Recommended API: `PerihelionEscrowClient.refundStatus` (or
  `isRefundable`) for the decision; the mempool-based method is deprecated (#1108).

### Deprecated

- **sdk**: `PerihelionClient.isRefundable(record, grace)` is deprecated. Use
  `PerihelionEscrowClient.refundStatus(intentHash)` (#1108).

### Fixed

- Bound and periodically prune mempool per-client rate-limit buckets so one-shot source addresses cannot grow process memory indefinitely (#1111).
- **relayer**: EVM delivery no longer calls `escrow.lzReceive` from the relayer EOA, which always reverted. Deliveries go through the endpoint, and `mockEndpointAddress`, `srcEid` and `srcSender` are required (#1099).
- **relayer**: the EVM GUID fallback is now `keccak256(payload)` instead of the first 32 bytes of the payload (#1100).
- **relayer**: Soroban deliveries pass a non-zero per-message GUID to `lz_receive_bytes` instead of 32 zero bytes (#1101).

### Added

- **node-common**: shared backoff, structured logging, logger types, and fatal
  error primitives now have one implementation used by both the relayer and
  solver, eliminating service drift (#1113).
- **sdk**: `PerihelionEscrowClient.isRefundable(intentHash)` and
  `refundStatus(intentHash)` decide refundability from chain state. They read
  `locks`, `confirmationGrace` and the timestamp from the latest block, apply
  `cancelExpired`'s checks in the contract's order, and report the revert it
  would hit (`NotLocked`, `AlreadyFinalized`, `DeadlineNotPassed`) plus
  `refundableAt`. They are verified against `cancelExpired` on an Anvil
  deployment. `PerihelionClient.isRefundable(record, …)` is now documented as an
  off-chain hint only, since mempool statuses are best-effort and can be wrong
  or stale.
- `make sdk-abi` / `make sdk-abi-check`: `sdk/src/escrow-abi.ts` is now
  generated from the PerihelionEscrow Foundry build artefact, and CI fails if
  the committed file is stale.
- **sdk**: `submitWithFeeEscalation`, `quoteInclusionFee` and `submitAndWait`
  are the Soroban submission path shared by the relayer and the solver.
  Operators set the inclusion-fee policy with
  `PERIHELION_SOROBAN_INCLUSION_FEE_PERCENTILE` (50/70/90/95/99, default 90),
  `PERIHELION_SOROBAN_MIN_INCLUSION_FEE` (default 10000 stroops) and
  `PERIHELION_SOROBAN_MAX_INCLUSION_FEE` (default 1000000 stroops per operation).

### Fixed

- **mempool**: reverse-proxy trust is now explicitly configurable by hop count
  or IP/CIDR allowlist, keeping per-client rate limits accurate without
  trusting spoofed forwarding headers by default (#1112).

- **relayer**: `loadConfig` now rejects fractional or out-of-range endpoint ids
  (`PERIHELION_SOURCE_EID`, `PERIHELION_STELLAR_EID` must be integers in
  1..4294967295), fractional `PERIHELION_START_BLOCK` and
  `PERIHELION_POLL_INTERVAL_MS`, and a `SIGNER_SECRET` whose strkey checksum is
  wrong. Each fails at startup naming the variable (#978).

- **build**: the `test/` workspace has `build`, `lint`, `typecheck`, `clean` and
  `fmt` scripts, so root aggregate commands and the lefthook type-check loop
  include it (#977).

- **relayer, solver**: removed stray `=======` lines left by a bad merge that
  stopped `config.ts`, `relayer.ts` and `solver/cli.ts` from parsing.

- **ci**: added `.github/workflows/release.yml`, which runs on `vX.Y.Z` tags to
  verify versions and the changelog, pack the packages and publish a GitHub
  release with `SHA256SUMS`. See `RELEASING.md` (#979).
- **evm**: `lzReceive` rejects packets whose `origin.srcEid` is not the configured Stellar endpoint id, before any nonce is consumed (#1049).
- **evm**: the escrow implements the LayerZero V2 receiver hooks `allowInitializePath` (opens only the Stellar peer on the configured eid) and `nextNonce` (returns 0, unordered delivery). A real EndpointV2 can now initialise the pathway and verify FillConfirmed and CancelIntent (#1050).

- **evm**: `PerihelionEscrow` builds again. `_pullFunds` and
  `_dispatchFillInstruction` had lost their boundaries in the `lock()` refactor,
  and the test suite referenced removed signatures. A rolling-window breach
  again returns early, so a capped lock is neither recorded nor dispatched.
- **evm**: `transferOwnership` reverts with `ZeroAddress` for `address(0)` and
  with `TransferToCurrentOwner` for the current owner. A rejected call no longer
  clears a pending handover; use `cancelOwnershipTransfer`.
- **evm**: rotating the guardian with `setGuardian` clears the old key's pause
  cooldown, so the new key can pause immediately. An active guardian pause becomes
  an owner pause and no longer auto-expires. `setGuardian(owner)` reverts with
  `GuardianIsOwner`. See `docs/incident-response.md`.
- **evm**: the FillInstruction executor options were out of LayerZero's Type-3
  layout and fixed in code. They are now stored in `enforcedOptions`, set by the
  owner with `setEnforcedOptions` (validated, emits `EnforcedOptionsSet`), and used
  by both `quoteFee` and `lock`. The default is the canonical lzReceive option
  for 300 000 gas.
- **evm**: removed the unused `SourceChainMismatch` and `RollingWindowCapExceeded`
  errors. CI now fails on custom errors that are declared but never used
  (`scripts/check-unused-errors.mjs`).
- **evm**: `PerihelionEscrow` and its test suite compile again. A merge had dropped
  lines from `_pullFunds` and the `_dispatchFillInstruction` header, and the test mocks
  did not implement the optional ERC-20 metadata methods. A rolling-window cap breach
  now returns without recording a lock or dispatching a FillInstruction.
- **evm** (breaking): removed the protocol-wide `maxIntentAmount` and
  `setMaxIntentAmount`, which were never enforced, and the `MaxIntentAmountSet` event.
  `setMaxIntentAmountPerAsset` is the only per-intent cap. A zero value leaves the asset
  unconfigured, so `lock` reverts with `AssetCapNotConfigured`; the documented global
  fallback never existed.
- **evm** (breaking): removed `setRollingWindowCap`, the `rollingWindowCap` getter and the
  `RollingWindowCapSet` event. The setter wrote a value that enforcement never read and
  changed every asset's window duration.
- **evm**: a `FillConfirmed` for an unknown lock, or for a lock already released or
  refunded (for example after `cancelExpired`), is consumed as a no-op and emits
  `FillConfirmedIgnored` instead of reverting. The packet no longer stays as a
  permanently failing payload. `ReservedForSolver` and `UnderDelivered` still revert.
- **evm**: the event spec table in `PerihelionEscrow.sol` matches the ABI again (six events
  were missing). `make event-spec-check` runs in the EVM CI job and fails on drift.
- **sdk**: `ESCROW_ABI` had drifted from `PerihelionEscrow.sol` — it declared a
  non-existent `getLock` function and a `PausedError` error.
  `PerihelionEscrowClient.getLock` now reads the contract's `locks(bytes32)`
  mapping getter (previously every call reverted) and returns the full record,
  including the new `minDestAmount` field. Pause reverts now decode as
  `EnforcedPause`.
- **sdk**: `getEscrowAddress` now throws `PerihelionUndeployedChainError`, a
  `PerihelionError` subclass exported from the package root that exposes the
  requested `chainId`, instead of a bare `Error`. Its `name` is now
  `"PerihelionUndeployedChainError"` (was `"UndeployedChainError"`); callers
  matching on the name string should switch to `instanceof`.
- **sdk**: doc-comments now match the mempool's real behaviour — duplicate
  `submitIntent` calls return `201` and overwrite the record (not `409`);
  `reportStatus` accepts only `MempoolIntentStatus` values (not `claimed`) and
  returns `404` for terminal records; `listPending` pages are bounded by the
  requested `limit` (server range 1–1000); `MIN_FILL_HEADROOM_SECS` refers to
  the renamed Soroban `MIN_DISPATCH_WINDOW`. `IntentStatus` now includes
  `filled`, which `MempoolIntentStatus` was silently dropping, so
  `reportStatus(hash, "filled")` type-checks.
- **docs**: `mempool-api.yaml` documents `201` for `POST /intents` (no `409`),
  `limit` 1–1000 with default 100, and the five statuses the server accepts
  (dropping `cancelling`). New SDK and mempool contract tests pin the SDK, the
  spec and the server to each other. Restored the tail of
  `mempool/test/contract.test.ts`, which an earlier commit had truncated.
- **Soroban settlement:** `lz_receive_bytes` accepts the raw LayerZero `message`
  bytes, decodes them with the same codec the differential-fuzz harness
  exercises, and dispatches through the same endpoint/peer checks, pause gate,
  nonce guard and handlers as the typed `lz_receive`. The inbound decoders are now
  `pub` and compiled into the release contract instead of being
  `#[allow(dead_code)]` test-only helpers. `decode_fill_instruction` accepts only
  the canonical 227-byte layout with a trailing `reservation_window`; the
  219-byte layout shares protocol version `0x01` and is rejected as
  `MalformedPayload` (#722, #903).

### Changed

- **evm, soroban**: removed the post-reservation open-fill fallback. Only the locking solver can complete a fill, at any point before the confirmation grace expires. The fallback was unreachable: the EVM sends a zero `reservation_window`, and Soroban stops accepting fills 30 minutes before the deadline, so no second solver could fill inside that window. A user whose locking solver goes offline recovers funds through `cancelExpired`. Restoring a liveness fallback needs a signed `reservationWindow` in the intent, a breaking typehash change (#1048).

- **Breaking (Soroban events):** every settlement-contract event topic is now
  the event's full documented name — e.g. `admin_transfer_started` (was
  `adm_start`), `confirmation_sent` (was `confirmed`), `cancelled_inbound`
  (was `canl_in`). Indexers must subscribe to the names in
  [docs/EVENT-SHAPES.md](./docs/EVENT-SHAPES.md) (#679).
- **Breaking (Soroban):** `get_rolling_window_reset_earliest_at` is renamed
  `get_rolling_window_reset_at`; Soroban caps contract function names at 32
  characters (#678).
- `@perihelion/relayer` and `@perihelion/solver`: the runnable node moved from
  `index.ts` to `cli.ts`. Importing either package no longer starts a node,
  binds a port or calls `process.exit`; the `bin` entries, `npm start` and the
  Docker image now run `dist/cli.js`, and `sideEffects` lists only the CLI
  (#579).

- **sdk, relayer, mempool:** library code no longer writes to `console`. The SDK's
  V_min and `http://` warnings go to `buildIntent`'s `onWarning` option and
  `PerihelionClient`'s `logger` option, and are silent by default. The relayer's
  `loadConfig`, `EVMSourceWatcher` and `SorobanDestinationDelivery` accept a
  `logger`, which the CLI fills with its structured logger, so delivery-check
  failures reach the JSON log stream. `MempoolServer` takes a `logger` option
  (its CLI routes it to the terminal). (#980)

### Fixed

- **relayer:** removed stray `=======` merge separators left in `src/config.ts` and
  `src/relayer.ts`, which stopped the package from parsing. (#980)

- The local Stellar quickstart service in `docker-compose.yml` uses the standalone
  network passphrase that `--local` creates, points the relayer and solver at the
  `/rpc` Soroban endpoint, and probes `getHealth` with `curl` instead of `node`,
  which the quickstart image does not ship (#894).
- The mempool service in `docker-compose.yml` uses the image's `/healthz` healthcheck
  instead of an override that reported a 404 from `/health` as healthy. The relayer
  and solver wait for `service_healthy` (#895).
- The local stack in `docker-compose.yml` uses placeholder LayerZero endpoint ids
  (31337 for the EVM side, 99161 for Stellar) instead of the Ethereum mainnet and
  Sepolia ids 30101 and 40161 (#896).
- The local stack in `docker-compose.yml` no longer defaults the escrow address to
  Anvil's first account, which is an EOA, or the settlement contract id to a contract
  that is never deployed. Both are required, so `docker compose up` fails fast when
  they are unset (#897).
- The differential-fuzz workflow runs again (#816, #823, #824, #825). It now
  installs Foundry `stable` (the pinned nightly had been pruned and returned
  HTTP 404), reads the Soroban SDK major version correctly (the greedy `sed`
  always yielded an empty string), and takes its Rust toolchain from
  `rust-toolchain.toml`. `contracts/soroban/Cargo.lock` pins `serde_with` 3.17
  and `darling` 0.21, the newest releases that build on the pinned Rust 1.85
  (3.21 / 0.23 need 1.88). The EVM test suite compiles again: the
  `WireFormat.t.sol` tests truncated by #706 are restored with the 227-byte
  FillInstruction vector lengths, and `Fork.t.sol`, `PerihelionTimelock.t.sol`,
  `PerihelionEscrow.t.sol` and `Fuzz.t.sol` no longer use an invalid hex
  literal, non-ASCII string literals or 7-field `locks()` destructures for the
  8-field `Lock` struct.
- The Soroban settlement contract's inbound-nonce storage no longer grows
  without bound: a per-eid low-water mark (`InboundNonceFloor`) plus the new
  permissionless `prune_nonce_words(eid)` entrypoint reclaims the rent of
  fully-consumed nonce-bitmap words, emitting `nonce_words_pruned`. Nonces
  below the floor are rejected without a bitmap lookup, so pruning cannot
  re-open a replay (#718).
- The Soroban settlement crate compiles again: over-long `symbol_short!`
  event topics and test-only compile errors that had been hidden behind the
  `messages.rs` parse error are fixed (#678, #679).
- The Soroban settlement crate builds again: `MIN_MAX_TTL` and
  `MAX_TTL_CEILING`, the `set_max_ttl` bounds documented by #719, are declared
  again after being lost in a merge (#852). The test suite compiles against the
  three-argument `propose_peer(eid, peer, &delay)`; tests that only need a
  configured peer now share one `register_peer` helper (#853).
- The differential-fuzz workflow runs again: Foundry is installed from
  `stable` instead of a pruned nightly pin that returned HTTP 404, and the
  Soroban SDK/CLI major-version check no longer reads an empty SDK major
  (#835, #826).

### Changed

- **Breaking (Soroban settlement ABI)**: renamed the contract accessor
  `get_rolling_window_reset_earliest_at` to `get_rolling_window_reset_at`.
  The old name was 36 characters, over Soroban's 32-character limit for
  exported function names, so the contract did not compile. Deployment
  tooling and monitoring that read the rolling-window reset time must call
  the new name (#680).

## [0.1.0] - 2026-07-28

The first snapshot of the protocol after its initial build-out. This entry
reconstructs ~250 merged pull requests from their conventional-commit titles,
grouped by theme rather than by PR, since the changelog was not maintained
incrementally (#346). Entries reference the originating issue/PR number where
the merge history preserved one.

### Added

- **Soroban settlement contract**: production `fill_intent` /
  `cancel_expired_intent` / `lz_receive` implementation (#1), event emission
  for all lifecycle transitions (#102), a keeper-reward incentive for calling
  `cancel_expired_intent` on an expired intent (#165), and TTL-archival /
  reservation-window handling for the inbound nonce bitmap (#22, #199).
- **EVM escrow**: upgraded to a LayerZero OApp design (#10) with two-step
  ownership handover, guardian pause, and a timelock-multisig owner
  (`PerihelionTimelock`); EIP-5267 domain introspection and reentrancy
  hardening around the guardian-pause path; fuzz and stateful invariant
  suites for the escrow.
- **Cross-chain wire format**: a fixed big-endian layout for
  `FillInstruction` (§3.3), a version-negotiation policy with an
  `UnknownVersion` error (§3.3.1), and a shared conformance-vector file
  asserted identically by the Solidity and TypeScript sides to catch
  encoder/decoder divergence (differential fuzzing, #108).
- **Protocol-wide value cap and circuit breaker** limiting aggregate exposure
  per intent and across the protocol (#145).
- **Peer governance**: a mandatory delay before a new LayerZero peer takes
  effect, closing the immediate-peer-swap trust gap (#165).
- **Solver**: backoff/jitter on poll failures, an inventory provider
  abstraction, Prometheus-style metrics, a profitability/margin model driven
  by data-driven asset decimals (#84–#91, #218, #220), a bounded
  LRU+TTL "seen" set to cap memory on long-running dedup, and a
  signature-verification cache to avoid re-verifying unchanged intents (#216).
- **Relayer**: a file-based checkpoint store so the LayerZero cursor survives
  restarts (#74, #212), reorg detection with a clamp on `confirmedHead`
  (#75, #213), and a dead-letter queue with retry for messages that fail
  delivery instead of silently advancing past them (#73, #76–#79, #211, #215).
- **SDK**: runtime validation of mempool JSON responses at the trust boundary
  (`parseIntentRecord` et al., #72, #210), a single source-of-truth EIP-712
  message builder shared by hashing/signing/verification, typed error classes,
  and request timeouts/retries in `PerihelionClient` (#214).
- **Operational surface**: a structured logger, health/readiness endpoints,
  and an EVM watcher for the relayer/solver processes (#225); `FatalError`
  propagation so an unrecoverable condition exits the process instead of
  spinning, with graceful drain on `stop()` (#92, #244).
- **CI/tooling**: a root-level polyglot task runner (`Makefile`) covering
  build/test/lint/fmt/coverage across all three stacks (#115, #227);
  lcov/codecov coverage reporting (#109, #230); a mutation-testing workflow
  for all three stacks (#106, #231); differential fuzzing between the Soroban
  and EVM wire codecs; Soroban resource-budget regression checks (#245);
  `fmt`/`clippy`/Slither static analysis gates; commit-lint and
  conventional-commit PR-title enforcement; `lefthook` pre-commit hooks; and
  a dependency-audit workflow with an allowlist and policy document.
- **Governance and docs**: `CODEOWNERS` covering every package and
  security-sensitive path (#118, #233); ~15 new documents under `docs/`
  including the threat model (entries T14–T16 for min-dest-amount
  under-delivery, guardian-pause front-running, and LayerZero endpoint
  compromise — issues #155, #159, #161), a key-management and rotation
  policy (#157), incident-response runbooks for the top failure scenarios
  (#163), solver fill-race/PGA economics analysis, an on-chain
  monitoring/alerting design, an audit-scope and findings-tracking process,
  a relayer operator runbook (#238), an integration quickstart
  (install → sign → submit → settle, #131), the full intent lifecycle state
  diagram (#122), a deployment-verification checklist (#143), an asset
  decimals/corridor reference, contract upgrade and migration strategy docs
  (#169), and a keeper-model / refund-recovery reference; `SECURITY.md`
  expanded with a full disclosure process and scope.

### Changed

- Targeted `soroban-sdk` 22 to match the modern `Env::register` contract API.
- Pinned Node global types (`types: ["node"]`) in the shared TS config.
- `Intent.destination` / `Intent.destAsset` are now length-bounded rather than
  arbitrary strings, closing a Stellar-destination truncation bug where a
  56-byte address was silently cut to 32 bytes and could not be reconstructed
  (#204).
- `FillConfirmed`'s informational amount field, pause semantics, and
  `src_eid` enforcement were tightened to be per-endpoint rather than global
  (#189).

### Fixed

- **EVM**: signature malleability, domain replay, and event-observability
  gaps (#191); a reentrancy invariant, status view, LayerZero fee check, and
  a TTL-truncation bug (#29–#32, #192); guardian DoS, EIP-5267, and
  reentrancy/gas issues (#205); timelock `MIN_DELAY`/`MAX_DELAY` floor
  enforcement (#200) and expiry of a ready timelock operation after a grace
  period (#201); four further EVM security/correctness fixes (#37–#40, #190)
  and four EVM correctness/safety issues found in review (#196).
- **Soroban**: init validation, two-step admin handover, event emission, and
  a peer guard (#15–#18, #187); the cancel-reason error taxonomy and a
  reservation window (#21–#22, #188); a conservative TTL divisor and
  `MAX_DEADLINE_HORIZON` guard against unbounded storage extension (#185);
  `env.native_token()` was not part of the `soroban-sdk` 22 `Env` API, which
  broke the keeper-reward payout — fixed to compile against the pinned SDK
  version.
- **Solver**: `evaluate()` now rejects intents targeting a different source
  chain than the one the solver is configured for, and enforces
  `minMarginBps` as a hard gate rather than an advisory signal (#312, #313).
- **Relayer/SDK**: the cursor no longer advances past a message that failed
  delivery (#73, #211); mempool JSON is validated before use instead of
  trusted via an `as` cast (#72, #210).
- **Repo hygiene**: removed `node_modules` and build artifacts that had been
  committed to version control (#111, #236); removed committed PR-summary
  and progress-log scratch files and dead code (`IntentStore.getByStatus`)
  that had no remaining callers.

### Security

- Added the protocol-wide value cap and circuit breaker described under
  Added, specifically to bound worst-case loss from a single compromised or
  misbehaving component (#145).
- Rewrote the inbound nonce/replay guard on the Soroban side and added
  property tests asserting it holds under adversarial reordering (#103,
  #199, #224).
- Added authorization-failure tests for `lz_receive` to confirm a spoofed
  LayerZero message cannot move funds (#104, #226).
- `ci`: added Slither static analysis and Rust `clippy`/`cargo-deny` gates
  specifically to catch the classes of issue found in the EVM/Soroban fixes
  above before merge, not just after.

[Unreleased]: https://github.com/Perihelion-Protocol/Perihelion/compare/main...HEAD
[0.1.0]: https://github.com/Perihelion-Protocol/Perihelion/commits/main
