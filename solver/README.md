# @perihelion/solver

Reference solver for the Perihelion settlement contract.

It polls the contract's `lock` events, reads each new intent, and calls `fill`
for every intent its policy accepts. Each fill is one transaction that pays the
user's recipient and receives the locked tokens.

Each poll follows the RPC paging cursor until it reaches the end of the range,
so a busy contract doesn't drop events. An intent whose fill fails (for example
because the RPC is unreachable) stays queued and is retried on later polls, up to
five attempts. Other intents keep being processed while one is retried.

## Running

```sh
cp .env.example .env    # fill in the values
npm run start --workspace=solver
```

Required: `PERIHELION_RPC_URL`, `PERIHELION_CONTRACT_ID`, `PERIHELION_SOLVER_SECRET`.

## Policy

`QuotePolicy` decides how much destination token to pay. The default,
`minimumPolicy`, pays the user's minimum. It has no pricing or market data, so
a solver only profits when the tokens it receives are worth more than the amount
it pays out. Supply your own policy to `Solver` to change that.

Progress is saved to `PERIHELION_STATE_FILE` after every poll, so a restart
resumes where it stopped, including the retry queue. Each outcome is logged as
one JSON line on stdout.

## Limitations

- The solver does not check its own token balance before filling. A fill
  without enough balance fails on-ledger and costs the transaction fee.
- The retry queue is only as durable as the state file. If the file is lost,
  intents that were queued but not yet filled are not retried.
- Only one solver should run per state file.

## Tests

```sh
npm test --workspace=solver
```
