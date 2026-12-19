// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Keypair,
  nativeToScVal,
  StrKey,
  Transaction,
  Account,
  TransactionBuilder,
  Networks,
  Operation,
  rpc,
} from "@stellar/stellar-sdk";
import { PerihelionSettlementClient, type Intent } from "@perihelion/sdk";
import { Solver, minimumPolicy } from "../src/solver.js";
import { pollLocks } from "../src/events.js";

const signer = Keypair.random();
const user = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));
const NOW = 1_700_000_000;

function intent(overrides: Partial<Intent> = {}): Intent {
  return {
    id: 1n,
    user,
    sourceToken: StrKey.encodeContract(Buffer.alloc(32, 1)),
    sourceAmount: 100_000n,
    destToken: StrKey.encodeContract(Buffer.alloc(32, 2)),
    recipient,
    minDestAmount: 90_000n,
    deadline: BigInt(NOW + 3600),
    status: "open",
    solver: undefined,
    destAmount: 0n,
    ...overrides,
  };
}

/** Client stub that serves one intent and accepts a fill built by the real builder. */
function stubClient(found: Intent | undefined, submitted: Transaction[] = []) {
  const server = {
    getAccount: async (a: string) => new Account(a, "1"),
    prepareTransaction: async (tx: Transaction) => tx,
    sendTransaction: async (tx: Transaction) => (
      submitted.push(tx),
      { status: "PENDING", hash: "abc" }
    ),
    getTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }),
    simulateTransaction: async () => ({
      result: { retval: nativeToScVal(0, { type: "u32" }) },
    }),
  } as unknown as ConstructorParameters<typeof PerihelionSettlementClient>[0]["server"];
  const client = new PerihelionSettlementClient({
    server,
    networkPassphrase: Networks.TESTNET,
    contractId,
  });
  client.getIntent = async () => found;
  return client;
}

test("fills an open, unexpired intent at the user's minimum", async () => {
  const submitted: Transaction[] = [];
  const solver = new Solver(stubClient(intent(), submitted), signer, minimumPolicy, () => NOW);
  const outcome = await solver.tryFill(1n);
  assert.equal(outcome.kind, "filled");
  assert.equal(submitted.length, 1);
  const fn = (
    submitted[0]!.operations[0] as {
      func: { invokeContract(): { functionName(): { toString(): string } } };
    }
  ).func
    .invokeContract()
    .functionName()
    .toString();
  assert.equal(fn, "fill");
  assert.equal(submitted[0]!.signatures.length, 1);
});

test("skips intents that are missing, filled, or expired", async () => {
  const now = () => NOW;
  assert.deepEqual(
    await new Solver(stubClient(undefined), signer, minimumPolicy, now).tryFill(1n),
    {
      kind: "skipped",
      id: 1n,
      reason: "not found",
    },
  );
  assert.equal(
    (
      await new Solver(
        stubClient(intent({ status: "filled" })),
        signer,
        minimumPolicy,
        now,
      ).tryFill(1n)
    ).kind,
    "skipped",
  );
  const expired = await new Solver(
    stubClient(intent({ deadline: BigInt(NOW) })),
    signer,
    minimumPolicy,
    now,
  ).tryFill(1n);
  assert.deepEqual(expired, { kind: "skipped", id: 1n, reason: "expired" });
});

test("skips when the policy declines or quotes below the user's minimum", async () => {
  const now = () => NOW;
  const declined = await new Solver(stubClient(intent()), signer, () => undefined, now).tryFill(1n);
  assert.equal(declined.kind, "skipped");
  const low = await new Solver(stubClient(intent()), signer, () => 1n, now).tryFill(1n);
  assert.deepEqual(low, { kind: "skipped", id: 1n, reason: "quote below user minimum" });
});

test("pollLocks decodes lock ids and advances past the latest ledger", async () => {
  const topic = (name: string, id?: bigint) => [
    nativeToScVal(name, { type: "symbol" }),
    ...(id === undefined ? [] : [nativeToScVal(id, { type: "u64" })]),
  ];
  const server = {
    getEvents: async () => ({
      latestLedger: 120,
      events: [
        { topic: topic("lock", 4n), ledger: 110 },
        { topic: topic("fill", 4n), ledger: 111 },
        { topic: topic("lock", 5n), ledger: 115 },
      ],
    }),
  } as unknown as Pick<rpc.Server, "getEvents">;
  const page = await pollLocks(server, contractId, 100);
  assert.deepEqual(page.ids, [4n, 5n]);
  assert.equal(page.nextLedger, 121);
});
