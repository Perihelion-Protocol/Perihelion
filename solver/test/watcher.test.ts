// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeToScVal, rpc, StrKey } from "@stellar/stellar-sdk";
import { Watcher } from "../src/watcher.js";
import type { FillOutcome, Solver } from "../src/solver.js";

const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));

function lockEvent(id: bigint) {
  return {
    topic: [nativeToScVal("lock", { type: "symbol" }), nativeToScVal(id, { type: "u64" })],
    ledger: 10,
    cursor: `c${id}`,
  };
}

function serverWith(events: ReturnType<typeof lockEvent>[]) {
  return {
    getEvents: async () => ({ events, latestLedger: 20, cursor: "" }),
  } as unknown as Pick<rpc.Server, "getEvents">;
}

/** Solver stub whose tryFill behaviour is chosen per id. */
function solverStub(behaviour: Record<string, "filled" | "throw" | "skipped">) {
  const calls: string[] = [];
  const solver = {
    tryFill: async (id: bigint): Promise<FillOutcome> => {
      calls.push(id.toString());
      const b = behaviour[id.toString()] ?? "filled";
      if (b === "throw") throw new Error(`rpc down for ${id}`);
      if (b === "skipped") return { kind: "skipped", id, reason: "expired" };
      return { kind: "filled", id, hash: "h", destAmount: 1n };
    },
  } as unknown as Solver;
  return { solver, calls };
}

test("a failing fill does not stop the rest of the batch", async () => {
  const { solver } = solverStub({ "1": "throw" });
  const watcher = new Watcher(serverWith([lockEvent(1n), lockEvent(2n)]), contractId, solver, {
    poll: { startLedger: 0 },
    pending: [],
  });
  const outcomes = await watcher.tick();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]!.kind, "filled");
  assert.equal(outcomes[0]!.id, 2n);
  // Intent 1 is still queued for a retry.
  assert.deepEqual(watcher.snapshot().pending, [{ id: "1", attempts: 1 }]);
});

test("a queued intent is retried and dropped after maxAttempts", async () => {
  const { solver } = solverStub({ "1": "throw" });
  const watcher = new Watcher(
    serverWith([lockEvent(1n)]),
    contractId,
    solver,
    { poll: { startLedger: 0 }, pending: [] },
    { maxAttempts: 2 },
  );

  assert.deepEqual(await watcher.tick(), []);
  const second = await watcher.tick();
  assert.equal(second.length, 1);
  assert.deepEqual(second[0], { kind: "failed", id: 1n, error: "rpc down for 1", attempts: 2 });
  assert.deepEqual(watcher.snapshot().pending, []);
});

test("finished intents leave the queue", async () => {
  const { solver } = solverStub({ "1": "skipped" });
  const watcher = new Watcher(serverWith([lockEvent(1n)]), contractId, solver, {
    poll: { startLedger: 0 },
    pending: [],
  });
  const outcomes = await watcher.tick();
  assert.equal(outcomes[0]!.kind, "skipped");
  assert.deepEqual(watcher.snapshot().pending, []);
});

test("saved state restores both the poll position and the retry queue", async () => {
  const { solver, calls } = solverStub({});
  const restored = new Watcher(serverWith([]), contractId, solver, {
    poll: { startLedger: 5, cursor: "c9" },
    pending: [{ id: "7", attempts: 2 }],
  });
  const outcomes = await restored.tick();
  assert.deepEqual(calls, ["7"]);
  assert.equal(outcomes[0]!.kind, "filled");
  assert.deepEqual(restored.snapshot().poll, { startLedger: 5, cursor: "c9" });
});
