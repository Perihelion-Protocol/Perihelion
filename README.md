# Perihelion

An intent-based settlement protocol on Stellar. A user locks a Soroban token
and says what they want back; a solver fills the intent in one atomic
transaction, paying the recipient and receiving the locked funds. If nobody
fills before the deadline, the user gets the funds back.

Perihelion runs on Stellar only. It has no other-chain components.

## How it works

1. **Lock.** The user calls `lock` on the settlement contract with a source
   token and amount, the token and minimum amount they want back, the recipient
   account, and a deadline. The user's Stellar account authorises the call, so
   there is no separate signed intent. Funds move into the contract.
2. **Fill.** A solver calls `fill` with an amount of at least the user's
   minimum. In one transaction the contract pays that amount of the destination
   token to the recipient and releases the locked source tokens to the solver.
   Solvers don't need to hold a liquidity pool in advance.
3. **Cancel.** Before the deadline only the user can cancel. After the deadline
   anyone can cancel, and the refund still goes to the user. A cancel is
   always available, including while the contract is paused.

## Repository layout

| Path | Contents |
| --- | --- |
| `contracts/soroban/settlement` | Settlement contract (Rust, Soroban SDK 22) |
| `sdk` | `@perihelion/sdk`: builds, simulates and submits lock, fill and cancel transactions, and reads intents |
| `solver` | Reference solver: polls `lock` events and fills intents it accepts |

## Contract interface

| Function | Authorised by | Purpose |
| --- | --- | --- |
| `__constructor(admin)` | deploy | Sets the admin |
| `lock(user, source_token, source_amount, dest_token, recipient, min_dest_amount, deadline) -> u64` | `user` | Opens an intent and returns its id |
| `fill(solver, id, dest_amount)` | `solver` | Fills an open intent |
| `cancel(id)` | user before the deadline; anyone after | Refunds an open intent to the user |
| `get_intent(id) -> Intent` | none | Reads an intent |
| `set_paused(bool)` | admin | Pauses `lock` and `fill` (not `cancel`) |
| `set_token_allowed(token, bool)` | admin | Adds or removes a token from the allowlist |
| `is_paused()`, `is_token_allowed(token)`, `admin()` | none | Read-only status |

Both tokens in an intent must be on the allowlist. A lock lasts at most 7 days
(`MAX_LOCK_DURATION_SECS`). Amounts are positive `i128` values in token base units.

Events: `("lock", id)`, `("fill", id)` and `("cancel", id)`.

## Development

Requirements: Node 22 or later, Rust 1.88 (pinned in `rust-toolchain.toml`).

```sh
npm ci            # install workspace dependencies
make build        # build the SDK and solver, and the Soroban wasm
make test         # SDK tests, solver tests, and Soroban contract tests
make lint         # ESLint, typecheck, and clippy with warnings as errors
make fmt          # Prettier and cargo fmt
```

## Deploying

`make deploy` builds the contract, deploys it with the Stellar CLI, and
allowlists any tokens you list. It is configured by environment variables; see
the header of [`scripts/deploy-settlement.sh`](./scripts/deploy-settlement.sh).
The script has not been run against a live network yet.

## Running the solver

```sh
cp solver/.env.example solver/.env   # fill in the values
npm run start --workspace=solver
```

The solver fills every intent the policy accepts. The default policy fills at
the user's stated minimum. It doesn't price anything, so it only earns a
profit if the assets it receives are worth more than what it pays out. Plug in
your own `QuotePolicy` to change that.

## Status and limitations

This is a development version. Read these before relying on it.

- **Not deployed.** No contract address is published, and the deploy script has
  not been run against a network.
- **No pricing.** The reference solver fills at the user's minimum. It has no
  oracle or market data.
- **No intent discovery service.** The solver watches contract events directly.
  There is no separate intent service or indexer.
- **Storage expiry.** Intent records use persistent storage and are extended to
  about 30 days when they are written. An intent that stays open and untouched
  for longer can be archived. Its funds are then recoverable only by restoring
  the entry, which needs a restore transaction. Cancel the intent before that.
- **No audit.** The contract has not been audited.
- **Trust.** The admin can pause the contract and change the token allowlist.
  The admin cannot move locked funds: the contract has no function that sends
  them anywhere except the user (on cancel) or the solver (on fill).

## Security

Report vulnerabilities privately as described in [SECURITY.md](./SECURITY.md).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the workflow and the
review policy.

## License

MIT. See [LICENSE](./LICENSE).
