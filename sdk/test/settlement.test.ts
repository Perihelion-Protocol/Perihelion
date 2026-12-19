// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Account,
  Keypair,
  Networks,
  StrKey,
  Transaction,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import {
  IntentValidationError,
  PerihelionSettlementClient,
  parseIntent,
  parsePositiveAmount,
  validateLockParams,
  type LockParams,
  type SettlementRpc,
} from "../src/index.js";

const NOW = Math.floor(Date.now() / 1000);
const user = Keypair.random().publicKey();
const recipient = Keypair.random().publicKey();
const solver = Keypair.random().publicKey();
const sourceToken = StrKey.encodeContract(Buffer.alloc(32, 1));
const destToken = StrKey.encodeContract(Buffer.alloc(32, 2));
const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));

function lockParams(overrides: Partial<LockParams> = {}): LockParams {
  return {
    user,
    sourceToken,
    sourceAmount: "100000",
    destToken,
    recipient,
    minDestAmount: "90000",
    deadline: NOW + 3600,
    ...overrides,
  };
}

/** Minimal RPC stub: prepare returns the transaction unchanged, sends succeed. */
function stubServer(): SettlementRpc {
  return {
    getAccount: async (address: string) => new Account(address, "1"),
    prepareTransaction: async (tx: Transaction) => tx,
    simulateTransaction: async () => {
      throw new Error("not used");
    },
    sendTransaction: async () =>
      ({ status: "PENDING", hash: "h" }) as unknown as rpc.Api.SendTransactionResponse,
    getTransaction: async () =>
      ({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
      }) as unknown as rpc.Api.GetTransactionResponse,
  } as unknown as SettlementRpc;
}

function client(server = stubServer()) {
  return new PerihelionSettlementClient({
    server,
    networkPassphrase: Networks.TESTNET,
    contractId,
  });
}

function invokedFunction(tx: Transaction): string {
  const op = tx.operations[0] as { func: xdr.HostFunction };
  return op.func.invokeContract().functionName().toString();
}

test("validateLockParams accepts a well-formed lock", () => {
  assert.doesNotThrow(() => validateLockParams(lockParams(), NOW));
});

test("validateLockParams rejects a non-Stellar user address", () => {
  assert.throws(
    () => validateLockParams(lockParams({ user: "0x" + "a".repeat(40) }), NOW),
    (e: unknown) => e instanceof IntentValidationError && e.field === "user",
  );
});

test("validateLockParams requires token addresses to be contract strkeys", () => {
  assert.throws(
    () => validateLockParams(lockParams({ sourceToken: user }), NOW),
    (e: unknown) => e instanceof IntentValidationError && e.field === "sourceToken",
  );
  assert.throws(
    () => validateLockParams(lockParams({ destToken: user }), NOW),
    (e: unknown) => e instanceof IntentValidationError && e.field === "destToken",
  );
});

test("validateLockParams rejects bad amounts", () => {
  for (const bad of ["0", "-1", "01", "1.5", "", "170141183460469231731687303715884105728"]) {
    assert.throws(() => parsePositiveAmount("sourceAmount", bad), IntentValidationError, bad);
  }
  assert.equal(
    parsePositiveAmount("sourceAmount", "170141183460469231731687303715884105727"),
    (1n << 127n) - 1n,
  );
});

test("validateLockParams enforces the deadline window", () => {
  assert.throws(
    () => validateLockParams(lockParams({ deadline: NOW }), NOW),
    IntentValidationError,
  );
  assert.throws(
    () => validateLockParams(lockParams({ deadline: NOW + 7 * 24 * 3600 + 1 }), NOW),
    IntentValidationError,
  );
  assert.doesNotThrow(() => validateLockParams(lockParams({ deadline: NOW + 7 * 24 * 3600 }), NOW));
});

test("buildLock produces an unsigned lock invocation", async () => {
  const tx = await client().buildLock(lockParams());
  assert.equal(invokedFunction(tx), "lock");
  const args = (tx.operations[0] as { func: xdr.HostFunction }).func.invokeContract().args();
  assert.equal(args.length, 7);
  assert.equal(tx.source, user);
});

test("buildLock rejects invalid params before contacting the RPC", async () => {
  let called = false;
  const server = {
    ...stubServer(),
    getAccount: async () => ((called = true), new Account(user, "1")),
  } as unknown as SettlementRpc;
  await assert.rejects(
    client(server).buildLock(lockParams({ sourceAmount: "0" })),
    IntentValidationError,
  );
  assert.equal(called, false);
});

test("buildFill and buildCancel name the right contract functions", async () => {
  const fill = await client().buildFill(solver, 7n, "95000");
  assert.equal(invokedFunction(fill), "fill");
  assert.equal(fill.source, solver);

  const cancel = await client().buildCancel(user, 7n);
  assert.equal(invokedFunction(cancel), "cancel");
});

test("buildFill rejects a non-positive destAmount", async () => {
  await assert.rejects(client().buildFill(solver, 1n, "0"), IntentValidationError);
});

test("tokenBalance reads the integer returned by the token's balance function", async () => {
  const server = {
    ...stubServer(),
    simulateTransaction: async () => ({
      transactionData: {},
      result: { retval: nativeToScVal(42n, { type: "i128" }) },
    }),
  } as unknown as SettlementRpc;
  assert.equal(await client(server).tokenBalance(sourceToken, user), 42n);
});

test("tokenBalance rejects a non-integer result", async () => {
  const server = {
    ...stubServer(),
    simulateTransaction: async () => ({
      result: { retval: nativeToScVal("x", { type: "string" }) },
    }),
  } as unknown as SettlementRpc;
  await assert.rejects(client(server).tokenBalance(sourceToken, user));
});

test("submit returns the hash once the transaction succeeds", async () => {
  const signed = await client().buildLock(lockParams());
  assert.equal(await client().submit(signed), "h");
});

test("parseIntent decodes an open intent with no solver", () => {
  const intent = parseIntent({
    id: 3n,
    user,
    source_token: sourceToken,
    source_amount: 100000n,
    dest_token: destToken,
    recipient,
    min_dest_amount: 90000n,
    deadline: BigInt(NOW + 3600),
    status: ["Open"],
    solver: undefined,
    dest_amount: 0n,
  });
  assert.equal(intent.id, 3n);
  assert.equal(intent.status, "open");
  assert.equal(intent.solver, undefined);
  assert.equal(intent.sourceAmount, 100000n);
});

test("parseIntent decodes filled and cancelled statuses", () => {
  const base = {
    id: 0,
    user,
    source_token: sourceToken,
    source_amount: 1,
    dest_token: destToken,
    recipient,
    min_dest_amount: 1,
    deadline: NOW,
    solver,
    dest_amount: 2,
  };
  assert.equal(parseIntent({ ...base, status: ["Filled"] }).status, "filled");
  assert.equal(parseIntent({ ...base, status: { tag: "Cancelled" } }).status, "cancelled");
  assert.equal(parseIntent({ ...base, status: ["Filled"] }).solver, solver);
});
