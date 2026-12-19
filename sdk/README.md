# @perihelion/sdk

TypeScript client for the Perihelion settlement contract on Stellar.

It builds, simulates and submits `lock`, `fill` and `cancel` transactions, and
reads intents from the contract. It does not hold keys: builders return
unsigned transactions for the caller to sign.

## Example

```ts
import { Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { PerihelionSettlementClient } from "@perihelion/sdk";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const client = new PerihelionSettlementClient({
  server,
  networkPassphrase: Networks.TESTNET,
  contractId: "C...",
});

const user = Keypair.fromSecret("S...");
const tx = await client.buildLock({
  user: user.publicKey(),
  sourceToken: "C...",       // token contract you spend
  sourceAmount: "1000000",
  destToken: "C...",         // token contract you want back
  recipient: "G...",
  minDestAmount: "990000",
  deadline: Math.floor(Date.now() / 1000) + 600,
});
tx.sign(user);
const hash = await client.submit(tx);

const intent = await client.getIntent(0n);
```

Use `buildFill` and `buildCancel` for the solver and refund paths.

## Validation

Builders check their inputs before contacting the RPC and throw
`IntentValidationError` with the failing field. Addresses must be valid strkeys:
`G...` for accounts, `C...` for tokens. Amounts are positive integers within the
`i128` range. The deadline must be in the future and at most 7 days away.

## Tests

```sh
npm test --workspace=sdk
```
