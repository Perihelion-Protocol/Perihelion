# @perihelion/solver

Reference solver for the Perihelion settlement contract.

It polls the contract's `lock` events, reads each new intent, and calls `fill`
for every intent its policy accepts. Each fill is one transaction that pays the
user's recipient and receives the locked tokens.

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

## Limitations

- The solver does not check its own token balance before filling.
- It does not retry failed fills or track them across restarts. Each fill
  attempt is logged as JSON on stdout.

## Tests

```sh
npm test --workspace=solver
```
