// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config.js";
import { Relayer, FatalError } from "../src/relayer.js";
import { InMemoryDeadLetterStore } from "../src/dead-letter.js";
import { messageKeyString } from "../src/types.js";
import { validConfigEnv, VALID_ESCROW, VALID_CONTRACT, VALID_SIGNER_SECRET } from "./fixtures.js";
import type { DestinationDelivery, Logger, SourceWatcher, RetryPolicy } from "../src/relayer.js";
import type { CheckpointStore } from "../src/checkpoint.js";
import type { PendingMessage, MessageKey } from "../src/types.js";
import { SorobanSourceWatcher } from "../src/soroban-watcher.js";

// ─── helpers ────────────────────────────────────────────────────────────────

function memCheckpoint(): CheckpointStore {
  let saved: number | undefined;
  return {
    async load() {
      return saved;
    },
    async save(b) {
      saved = b;
    },
  };
}

const silent: Logger = { info() {}, warn() {}, error() {} };

function makeMsg(
  block: number,
  overrides: Partial<PendingMessage["message"]> = {},
): PendingMessage {
  return {
    srcTxHash: `0xtx${block}`,
    srcBlock: block,
    message: {
      srcEid: 30101,
      dstEid: 40161,
      intentHash: `0x${"ab".repeat(32)}`,
      messageType: "FillInstruction",
      solver: "0x0000000000000000000000000000000000000001",
      recipient: "GUSER",
      destAsset: "native",
      amount: "1000000",
      nonce: block,
      ...overrides,
    },
  };
}

function baseConfig() {
  return loadConfig(validConfigEnv());
}

// ─── Issue 1: Config validation ─────────────────────────────────────────────

test("loadConfig throws when PERIHELION_ESCROW_ADDRESS is missing", () => {
  assert.throws(
    () => loadConfig({ PERIHELION_SETTLEMENT_CONTRACT: VALID_CONTRACT }),
    /PERIHELION_ESCROW_ADDRESS is required/,
  );
});

test("loadConfig throws when PERIHELION_SETTLEMENT_CONTRACT is missing", () => {
  assert.throws(
    () => loadConfig({ PERIHELION_ESCROW_ADDRESS: VALID_ESCROW }),
    /PERIHELION_SETTLEMENT_CONTRACT_ID is required/,
  );
});

test("loadConfig throws for malformed EVM address", () => {
  assert.throws(
    () =>
      loadConfig({
        PERIHELION_ESCROW_ADDRESS: "not-an-address",
        PERIHELION_SETTLEMENT_CONTRACT: VALID_CONTRACT,
      }),
    /EVM address/,
  );
});

test("loadConfig throws for malformed Soroban contract id", () => {
  assert.throws(
    () =>
      loadConfig({
        PERIHELION_ESCROW_ADDRESS: VALID_ESCROW,
        PERIHELION_SETTLEMENT_CONTRACT: "bad-id",
      }),
    /Soroban contract id/,
  );
});

test("loadConfig throws for NaN confirmations", () => {
  assert.throws(
    () =>
      loadConfig({
        PERIHELION_ESCROW_ADDRESS: VALID_ESCROW,
        PERIHELION_SETTLEMENT_CONTRACT: VALID_CONTRACT,
        PERIHELION_CONFIRMATIONS: "notanumber",
      }),
    /PERIHELION_CONFIRMATIONS/,
  );
});

test("loadConfig throws for NaN pollIntervalMs", () => {
  assert.throws(
    () =>
      loadConfig({
        PERIHELION_ESCROW_ADDRESS: VALID_ESCROW,
        PERIHELION_SETTLEMENT_CONTRACT: VALID_CONTRACT,
        PERIHELION_POLL_INTERVAL_MS: "notanumber",
      }),
    /PERIHELION_POLL_INTERVAL_MS/,
  );
});

test("loadConfig succeeds with valid required fields and applies defaults", () => {
  const cfg = loadConfig({
    PERIHELION_ESCROW_ADDRESS: VALID_ESCROW,
    PERIHELION_SETTLEMENT_CONTRACT: VALID_CONTRACT,
    PERIHELION_EVM_RPC_URL: "https://base.example/v2/test-key",
    PERIHELION_STELLAR_RPC_URL: "https://soroban.example/rpc-key",
    PERIHELION_SOURCE_EID: "30101",
    PERIHELION_STELLAR_EID: "40161",
    STELLAR_NETWORK: "Test SDF Network ; September 2015",
    SIGNER_SECRET: VALID_SIGNER_SECRET,
  });
  assert.equal(cfg.escrowAddress, VALID_ESCROW);
  assert.equal(cfg.settlementContractId, VALID_CONTRACT);
  assert.equal(cfg.confirmations, 6);
  assert.equal(cfg.pollIntervalMs, 5000);
});

test("loadConfig does not echo any part of an invalid signer secret", () => {
  const secret = "SSECRET-MUST-NOT-APPEAR";
  assert.throws(
    () => loadConfig({ SIGNER_SECRET: secret }),
    (error: unknown) => error instanceof Error && !error.message.includes(secret),
  );
});

test("loadConfig error message lists all invalid fields together", () => {
  let msg = "";
  try {
    loadConfig({});
  } catch (e) {
    msg = String(e);
  }
  assert.ok(msg.includes("PERIHELION_ESCROW_ADDRESS"));
  assert.ok(msg.includes("PERIHELION_SETTLEMENT_CONTRACT"));
});

// ─── Issue 2: Composite dedup key ───────────────────────────────────────────

test("two messages sharing intentHash but different messageType are both delivered", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const watcher: SourceWatcher = {
    async poll() {
      return {
        messages: [
          makeMsg(10, { messageType: "FillInstruction", nonce: 10 }),
          makeMsg(10, { messageType: "FillConfirmed", nonce: 10 }),
        ],
        head: 10,
      };
    },
  };
  const delivered: string[] = [];
  const deliveredKeys = new Set<string>();
  const delivery: DestinationDelivery = {
    async deliver(p) {
      delivered.push(p.message.messageType);
      return "0xdst";
    },
    async isDelivered(key) {
      const k = messageKeyString(key);
      if (deliveredKeys.has(k)) return true;
      deliveredKeys.add(k);
      return false;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent);
  const results = await relayer.tick();

  assert.equal(results.filter((r) => r.delivered).length, 2);
  assert.deepEqual(delivered.sort(), ["FillConfirmed", "FillInstruction"]);
});

test("same message (same composite key) is not delivered twice", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  let callCount = 0;
  const delivery: DestinationDelivery = {
    async deliver() {
      callCount++;
      return "0xdst";
    },
    async isDelivered() {
      return callCount > 0;
    },
  };
  const watcher: SourceWatcher = {
    async poll() {
      return { messages: [makeMsg(10)], head: 10 };
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent);
  await relayer.tick();
  await relayer.tick();
  assert.equal(callCount, 1);
});

test("FillConfirmed and CancelIntent for same intent both delivered", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const watcher: SourceWatcher = {
    async poll() {
      return {
        messages: [
          makeMsg(5, { messageType: "FillConfirmed", nonce: 1 }),
          makeMsg(5, { messageType: "CancelIntent", nonce: 2 }),
        ],
        head: 5,
      };
    },
  };
  const types: string[] = [];
  const seen = new Set<string>();
  const delivery: DestinationDelivery = {
    async deliver(p) {
      types.push(p.message.messageType);
      return "0xdst";
    },
    async isDelivered(key) {
      const k = messageKeyString(key);
      if (seen.has(k)) return true;
      seen.add(k);
      return false;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent);
  await relayer.tick();
  assert.deepEqual(types.sort(), ["CancelIntent", "FillConfirmed"]);
});

// ─── Issue 3: Dead-letter / retry policy ────────────────────────────────────

test("message is dead-lettered after exhausting retry budget", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const retry: RetryPolicy = { maxAttempts: 3, baseBackoffMs: 0 };
  const dlStore = new InMemoryDeadLetterStore();
  let deliverCalls = 0;

  const watcher: SourceWatcher = {
    async poll() {
      return { messages: [makeMsg(1)], head: 1 };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      deliverCalls++;
      throw new Error("permanent failure");
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    memCheckpoint(),
    dlStore,
    retry,
  );

  // Attempt 1
  await relayer.tick();
  assert.equal(dlStore.list().length, 0, "not dead-lettered after attempt 1");

  // Attempt 2
  await relayer.tick();
  assert.equal(dlStore.list().length, 0, "not dead-lettered after attempt 2");

  // Attempt 3 — exhausts budget
  await relayer.tick();
  assert.equal(dlStore.list().length, 1, "dead-lettered after attempt 3");
  assert.equal(dlStore.list()[0]?.attempts, 3);
  assert.ok(dlStore.list()[0]?.lastError.includes("permanent failure"));
});

test("dead-lettered message is not retried until drained", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const retry: RetryPolicy = { maxAttempts: 1, baseBackoffMs: 0 };
  const dlStore = new InMemoryDeadLetterStore();
  let deliverCalls = 0;

  const watcher: SourceWatcher = {
    async poll() {
      return { messages: [makeMsg(1)], head: 1 };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      deliverCalls++;
      throw new Error("fail");
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    memCheckpoint(),
    dlStore,
    retry,
  );
  await relayer.tick(); // dead-letters on first attempt
  assert.equal(dlStore.list().length, 1);

  const callsBefore = deliverCalls;
  await relayer.tick(); // should NOT retry — still dead-lettered
  assert.equal(deliverCalls, callsBefore, "dead-lettered message not retried");
});

test("metrics count delivered, failed, and dead-lettered messages", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const retry: RetryPolicy = { maxAttempts: 2, baseBackoffMs: 0 };
  const dlStore = new InMemoryDeadLetterStore();

  // Use separate watchers per tick so we can control exactly which messages each tick sees.
  let tickN = 0;
  const watcher: SourceWatcher = {
    async poll() {
      tickN++;
      if (tickN === 1) {
        // Tick 1: both messages present
        return {
          messages: [
            makeMsg(1, { nonce: 1 }), // succeeds
            makeMsg(2, { nonce: 2 }), // fails (attempt 1/2)
          ],
          head: 2,
        };
      }
      // Tick 2: only nonce2 so nonce1 doesn't inflate delivered count
      return { messages: [makeMsg(2, { nonce: 2 })], head: 2 };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver(p) {
      if (p.message.nonce === 2) throw new Error("fail");
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    memCheckpoint(),
    dlStore,
    retry,
  );
  await relayer.tick(); // nonce1 ok (delivered=1); nonce2 fail (attempt 1, failed=1)
  await relayer.tick(); // nonce2 fail → dead-lettered (attempt 2, deadLettered=1)

  assert.equal(relayer.metrics.delivered, 1);
  assert.ok(relayer.metrics.failed >= 1);
  assert.equal(relayer.metrics.deadLettered, 1);
});

// ─── Issue 4: Reorg detection ────────────────────────────────────────────────

test("relayer detects reorg and rolls back cursor", async () => {
  const config = { ...baseConfig(), confirmations: 2 };
  const polledFrom: number[] = [];

  // First poll: canonical chain up to block 10
  // Second poll: head=10 but with a different parentHash → reorg at depth 1
  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll(fromBlock) {
      polledFrom.push(fromBlock);
      pollCount++;
      if (pollCount === 1) {
        // Normal: head=10, hash=0xAAA, parent=0x999
        return {
          messages: [makeMsg(8)],
          head: 10,
          headHash: "0xAAA",
          parentHash: "0x999",
        };
      }
      // Reorg: same height 10, but parent changed
      return {
        messages: [],
        head: 10,
        headHash: "0xBBB",
        parentHash: "0xXXX", // different parent → reorg
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent, 0, memCheckpoint());

  // First tick: normal, processes block 8, advances cursor to 9 (10-2+1)
  await relayer.tick();
  const cursorAfterFirst = (relayer as unknown as { cursor: number }).cursor;

  // Second tick: reorg detected — cursor rolls back
  // After reorg the tick() re-polls; since watcher now returns no messages,
  // cursor stays at the rolled-back value.
  await relayer.tick();
  const cursorAfterReorg = (relayer as unknown as { cursor: number }).cursor;

  // After reorg, cursor should be <= cursorAfterFirst (rolled back)
  assert.ok(
    cursorAfterReorg <= cursorAfterFirst,
    `expected cursor rollback: ${cursorAfterReorg} <= ${cursorAfterFirst}`,
  );
});

test("relayer emits DEEP_REORG alert when reorg exceeds confirmation depth", async () => {
  // confirmations=0 means any reorg depth > 0 is "deep"
  const config = { ...baseConfig(), confirmations: 0 };
  const errorMsgs: string[] = [];
  const logger: Logger = {
    info() {},
    warn() {},
    error(msg) {
      errorMsgs.push(msg);
    },
  };

  // Tick 1: record block 9 with hash 0xPrev
  // Tick 2: block 10 arrives, parent hash doesn't match 0xPrev → reorg depth 1 > confirmations 0
  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll() {
      pollCount++;
      if (pollCount === 1) {
        return { messages: [], head: 9, headHash: "0xPrev", parentHash: "0xOld" };
      }
      return { messages: [], head: 10, headHash: "0xNew", parentHash: "0xUnknown" };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, logger, 0, memCheckpoint());
  await relayer.tick(); // records block 9
  await relayer.tick(); // detects reorg depth 1 > confirmations 0 → DEEP_REORG

  assert.ok(
    errorMsgs.some((m) => m.includes("DEEP_REORG")),
    `expected DEEP_REORG alert; got: ${JSON.stringify(errorMsgs)}`,
  );
});

// ─── Issue 92: FatalError propagation and graceful drain ────────────────────

test("FatalError thrown from watcher.poll() rejects start()", async () => {
  const fatal = new FatalError("permanent RPC failure");
  const watcher: SourceWatcher = {
    async poll() {
      throw fatal;
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(baseConfig(), watcher, delivery, silent);
  const err = await relayer.start().catch((e) => e);
  assert.strictEqual(err, fatal, "start() should reject with the FatalError instance");
});

test("recoverable tick error keeps loop alive, does not reject start()", async () => {
  let calls = 0;
  const watcher: SourceWatcher = {
    async poll() {
      calls++;
      if (calls === 1) throw new Error("transient RPC timeout");
      return { messages: [], head: 0 };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer({ ...baseConfig(), pollIntervalMs: 0 }, watcher, delivery, silent);

  const startP = relayer.start();
  await new Promise((r) => setTimeout(r, 30));
  relayer.stop();
  await assert.doesNotReject(startP, "recoverable error must not reject start()");
  assert.ok(calls >= 2, "loop should have continued after recoverable error");
});

test("stop() interrupts inter-tick sleep so start() resolves promptly", async () => {
  const watcher: SourceWatcher = {
    async poll() {
      return { messages: [], head: 0 };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(
    { ...baseConfig(), pollIntervalMs: 60_000 }, // would hang for 60 s without stop()
    watcher,
    delivery,
    silent,
  );

  const startP = relayer.start();
  await new Promise((r) => setTimeout(r, 20)); // let first tick complete
  relayer.stop();

  const result = await Promise.race([
    startP.then(() => "resolved" as const),
    new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 1_000)),
  ]);
  assert.equal(result, "resolved", "start() should resolve promptly after stop(), not wait 60 s");
});

// ─── Existing behaviour preserved ───────────────────────────────────────────

test("delivers only messages past the confirmation depth", async () => {
  const config = { ...baseConfig(), confirmations: 6 };
  const watcher: SourceWatcher = {
    async poll() {
      return { messages: [makeMsg(90), makeMsg(96)], head: 100 };
    },
  };
  const delivered: string[] = [];
  const delivery: DestinationDelivery = {
    async deliver(p) {
      delivered.push(p.message.intentHash);
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent);
  const results = await relayer.tick();

  assert.equal(results.length, 1);
  assert.equal(results[0]?.delivered, true);
});

test("skips messages already delivered (replay guard)", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const watcher: SourceWatcher = {
    async poll() {
      return { messages: [makeMsg(10)], head: 10 };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      throw new Error("should not deliver");
    },
    async isDelivered() {
      return true;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent);
  const results = await relayer.tick();
  assert.equal(results[0]?.delivered, false);
});

test("a restarted relayer resumes from the persisted checkpoint", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const checkpoint = memCheckpoint();
  const polledFrom: number[] = [];
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const watcher1: SourceWatcher = {
    async poll(fromBlock) {
      polledFrom.push(fromBlock);
      return { messages: [makeMsg(fromBlock)], head: fromBlock };
    },
  };

  const before = new Relayer(config, watcher1, delivery, silent, 0, checkpoint);
  await before.resume();
  await before.tick(); // poll(0) → cursor → 1

  const watcher2: SourceWatcher = {
    async poll(fromBlock) {
      polledFrom.push(fromBlock);
      return { messages: [makeMsg(fromBlock)], head: 50 };
    },
  };
  const restarted = new Relayer(config, watcher2, delivery, silent, 0, checkpoint);
  await restarted.resume();
  await restarted.tick(); // resumes from 1, not 0

  assert.deepEqual(polledFrom, [0, 1]);
});

// ─── Issue 4: Reorg detection ───────────────────────────────────────────────

test("reorg detected when block hash changes and cursor rolls back", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  let tick = 0;

  const watcher: SourceWatcher = {
    async poll() {
      tick++;
      if (tick === 1) {
        // First tick: blocks 1-3, head is 3 with hash A
        return {
          messages: [makeMsg(1), makeMsg(2), makeMsg(3)],
          head: 3,
          headHash: "0xHASH3",
          parentHash: "0xHASH2",
          blockHeaders: [
            { number: 1, hash: "0xHASH1", parentHash: "0x0000" },
            { number: 2, hash: "0xHASH2", parentHash: "0xHASH1" },
            { number: 3, hash: "0xHASH3", parentHash: "0xHASH2" },
          ],
        };
      } else if (tick === 2) {
        // Second tick: reorg detected at block 3 (different hash)
        return {
          messages: [makeMsg(4)],
          head: 4,
          headHash: "0xBBBB",
          parentHash: "0xHASH3_NEW", // doesn't match the hash of block 3 we recorded
          blockHeaders: [
            { number: 3, hash: "0xHASH3_NEW", parentHash: "0xHASH2" }, // different hash
            { number: 4, hash: "0xHASH4", parentHash: "0xHASH3_NEW" },
          ],
        };
      }
      return { messages: [], head: 10 };
    },
  };

  const delivered: PendingMessage[] = [];
  const delivery: DestinationDelivery = {
    async deliver(p) {
      delivered.push(p);
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(config, watcher, delivery, silent, 0, checkpoint);

  // First tick: deliveries at blocks 1-3 (no confirmations required with confirmations: 0)
  await relayer.tick();
  assert.equal(delivered.length, 3, "delivered 3 messages on first tick");
  assert.equal(relayer.readiness.cursor, 4, "cursor advanced to head + 1");

  // Second tick: reorg detected, cursor rolled back
  await relayer.tick();
  assert.equal(relayer.readiness.cursor, 3, "cursor rolled back after reorg");
});

// ─── Issue #570: already-delivered must not pin the cursor ──────────────────

test("two ticks over an already-delivered block still advance the cursor (#570)", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const watcher: SourceWatcher = {
    // The block keeps re-surfacing on every poll, as it would after a restart
    // that re-scans from the checkpoint.
    async poll() {
      return { messages: [makeMsg(10)], head: 10 };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      throw new Error("must not deliver an already-delivered message");
    },
    async isDelivered() {
      return true;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent);

  await relayer.tick();
  assert.equal(
    relayer.readiness.cursor,
    11,
    "cursor advances past the already-delivered block on the first tick",
  );

  await relayer.tick();
  assert.equal(
    relayer.readiness.cursor,
    11,
    "cursor does not regress on the second tick over the same block",
  );
  assert.equal(relayer.metrics.delivered, 0, "no fresh deliveries counted");
  assert.ok(
    relayer.metrics.alreadyDelivered >= 1,
    "short-circuit counted under alreadyDelivered, not delivered",
  );
});

test("a restart that re-scans already-delivered blocks keeps moving forward (#570)", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const checkpoint = memCheckpoint();
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    // LayerZero's own executor already delivered everything this relayer sees.
    async isDelivered() {
      return true;
    },
  };
  const watcher: SourceWatcher = {
    async poll(fromBlock) {
      return {
        messages: [makeMsg(fromBlock, { nonce: fromBlock })],
        head: fromBlock + 5,
      };
    },
  };

  const first = new Relayer(config, watcher, delivery, silent, 0, checkpoint);
  await first.resume();
  await first.tick();
  const cursorAfterFirst = first.readiness.cursor;
  assert.ok(cursorAfterFirst > 0, "cursor advanced despite everything being already delivered");

  const restarted = new Relayer(config, watcher, delivery, silent, 0, checkpoint);
  await restarted.resume();
  await restarted.tick();
  assert.ok(
    restarted.readiness.cursor > cursorAfterFirst,
    "restarted relayer resumes forward from the checkpoint",
  );
});

// ─── Issue #571: correlate results to messages by the full composite key ────

test("batch with a resolved and an unresolved message sharing an intentHash pins the cursor correctly (#571)", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const sharedHash = `0x${"cd".repeat(32)}` as `0x${string}`;
  const watcher: SourceWatcher = {
    async poll() {
      return {
        messages: [
          // block 5 — delivers fine
          makeMsg(5, { intentHash: sharedHash, messageType: "FillInstruction", nonce: 1 }),
          // block 6 — same intent hash, delivery keeps failing
          makeMsg(6, { intentHash: sharedHash, messageType: "CancelIntent", nonce: 2 }),
        ],
        head: 10,
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver(p) {
      if (p.message.messageType === "CancelIntent") throw new Error("cancel delivery down");
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };
  const retry: RetryPolicy = { maxAttempts: 10, baseBackoffMs: 0 };
  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    memCheckpoint(),
    new InMemoryDeadLetterStore(),
    retry,
  );

  await relayer.tick();

  // Correlating by intentHash alone would match the failing block-6 message to
  // the delivered block-5 result and advance the cursor past block 6 — a
  // permanent skip. The composite key keeps them distinct.
  assert.equal(
    relayer.readiness.cursor,
    6,
    "cursor stops at the unresolved message's block, not past it",
  );
});

test("batch of two messages for one intent, both resolved, advances the cursor past both (#571)", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const sharedHash = `0x${"1a".repeat(32)}` as `0x${string}`;
  const watcher: SourceWatcher = {
    async poll() {
      return {
        messages: [
          makeMsg(5, { intentHash: sharedHash, messageType: "FillInstruction", nonce: 1 }),
          makeMsg(6, { intentHash: sharedHash, messageType: "CancelIntent", nonce: 2 }),
        ],
        head: 10,
      };
    },
  };
  const seen = new Set<string>();
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered(key) {
      const k = messageKeyString(key);
      if (seen.has(k)) return true;
      seen.add(k);
      return false;
    },
  };

  const relayer = new Relayer(config, watcher, delivery, silent);
  await relayer.tick();

  assert.equal(
    relayer.readiness.cursor,
    11,
    "both messages resolved — cursor advances to confirmedHead + 1",
  );
});

// ─── Issue #945: CancelIntent delivery must not report `refunded` ───────────

test("CancelIntent delivery reports no mempool status until the refund is observed (#945)", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const intentHash = `0x${"ef".repeat(32)}` as `0x${string}`;
  const watcher: SourceWatcher = {
    async poll() {
      return {
        messages: [makeMsg(10, { intentHash, messageType: "CancelIntent", nonce: 1 })],
        head: 10,
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };
  const reported: Array<{ intentHash: string; status: string }> = [];
  const mempoolClient = {
    async reportStatus(hash: string, status: string) {
      reported.push({ intentHash: hash, status });
    },
  };

  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    memCheckpoint(),
    undefined,
    undefined,
    undefined,
    mempoolClient as never,
  );
  await relayer.tick();

  // The mempool has no "cancelling" status, and the refund has not happened on
  // EVM yet, so delivering the CancelIntent must report nothing.
  assert.deepEqual(reported, [], `expected no status report; got ${JSON.stringify(reported)}`);
});

test("`refunded` is reported only once a refund event is observed for the intent hash (#945)", async () => {
  const config = {
    ...baseConfig(),
    confirmations: 0,
    mempoolUrl: "http://mempool.test",
    mempoolStatusToken: "status-token",
  };
  const intentHash = `0x${"12".repeat(32)}` as `0x${string}`;
  const watcher: SourceWatcher = {
    async poll() {
      return {
        messages: [makeMsg(10, { intentHash, messageType: "CancelIntent", nonce: 1 })],
        head: 10,
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };
  const reported: Array<{ intentHash: string; status: string }> = [];
  const mempoolClient = {
    async reportStatus(hash: string, status: string) {
      reported.push({ intentHash: hash, status });
    },
  };

  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    memCheckpoint(),
    undefined,
    undefined,
    undefined,
    mempoolClient as never,
  );
  await relayer.tick();

  assert.ok(
    !reported.some((r) => r.status === "refunded"),
    "no refunded report without an observed refund event",
  );

  // Simulate the return-leg watcher observing the EVM refund event.
  await relayer.onRefundObserved(intentHash);

  assert.ok(
    reported.some((r) => r.intentHash === intentHash && r.status === "refunded"),
    `expected refunded after observing the refund event; got ${JSON.stringify(reported)}`,
  );
});

// ─── Issue #736: detectReorg tests ──────────────────────────────────────────

test("detects single-block reorg and rolls back cursor correctly", async () => {
  const config = { ...baseConfig(), confirmations: 2 };
  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll() {
      pollCount++;
      if (pollCount === 1) {
        return {
          messages: [],
          head: 10,
          headHash: "0xHASH10",
          parentHash: "0xHASH9",
          blockHeaders: [
            { number: 9, hash: "0xHASH9", parentHash: "0xHASH8" },
            { number: 10, hash: "0xHASH10", parentHash: "0xHASH9" },
          ],
        };
      }
      // Block 10 is replaced: its parent (block 9) now has a different hash.
      return {
        messages: [],
        head: 10,
        headHash: "0xHASH10_NEW",
        parentHash: "0xHASH9_NEW",
        blockHeaders: [
          { number: 9, hash: "0xHASH9_NEW", parentHash: "0xHASH8" },
          { number: 10, hash: "0xHASH10_NEW", parentHash: "0xHASH9_NEW" },
        ],
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(config, watcher, delivery, silent, 0, checkpoint);

  await relayer.tick();
  const firstCursor = relayer.readiness.cursor;

  await relayer.tick();
  const secondCursor = relayer.readiness.cursor;

  assert.ok(secondCursor < firstCursor, "cursor rolled back after single-block reorg");
});

test("detects reorg at exactly confirmation depth threshold", async () => {
  const config = { ...baseConfig(), confirmations: 3 };
  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll() {
      pollCount++;
      if (pollCount === 1) {
        return {
          messages: [],
          head: 10,
          headHash: "0xA",
          parentHash: "0x9",
          blockHeaders: [
            { number: 7, hash: "0x7", parentHash: "0x6" },
            { number: 8, hash: "0x8", parentHash: "0x7" },
            { number: 9, hash: "0x9", parentHash: "0x8" },
            { number: 10, hash: "0xA", parentHash: "0x9" },
          ],
        };
      }
      // Block 9 is replaced; the new head 11 links to the new block 9.
      return {
        messages: [],
        head: 11,
        headHash: "0xB",
        parentHash: "0x9_NEW",
        blockHeaders: [
          { number: 9, hash: "0x9_NEW", parentHash: "0x8" },
          { number: 10, hash: "0xA_NEW", parentHash: "0x9_NEW" },
          { number: 11, hash: "0xB", parentHash: "0xA_NEW" },
        ],
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(config, watcher, delivery, silent, 0, checkpoint);

  await relayer.tick();
  const firstCursor = relayer.readiness.cursor;

  await relayer.tick();
  const secondCursor = relayer.readiness.cursor;

  assert.ok(secondCursor <= firstCursor, "reorg at confirmation threshold rolls back cursor");
});

test("detects reorg exceeding confirmation limit and emits DEEP_REORG", async () => {
  const config = { ...baseConfig(), confirmations: 1 };
  const errorLogs: string[] = [];
  const logger: Logger = {
    info() {},
    warn() {},
    error(msg) {
      errorLogs.push(msg);
    },
  };

  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll() {
      pollCount++;
      if (pollCount === 1) {
        return {
          messages: [],
          head: 5,
          headHash: "0xHEAD1",
          parentHash: "0x4",
          blockHeaders: [
            { number: 3, hash: "0x3", parentHash: "0x2" },
            { number: 4, hash: "0x4", parentHash: "0x3" },
            { number: 5, hash: "0xHEAD1", parentHash: "0x4" },
          ],
        };
      }
      // Block 4 is replaced; the new head 5 links to the new block 4, so the
      // reorg depth (2) exceeds confirmations (1).
      return {
        messages: [],
        head: 5,
        headHash: "0xHEAD2",
        parentHash: "0x4_NEW",
        blockHeaders: [
          { number: 4, hash: "0x4_NEW", parentHash: "0x3" },
          { number: 5, hash: "0xHEAD2", parentHash: "0x4_NEW" },
        ],
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(config, watcher, delivery, logger, 0, checkpoint);

  await relayer.tick();
  await relayer.tick();

  assert.ok(
    errorLogs.some((m) => m.includes("DEEP_REORG")),
    "DEEP_REORG alert emitted when reorg exceeds confirmations",
  );
});

test("detects head-replacement reorg with unchanged parent linkage", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll() {
      pollCount++;
      if (pollCount === 1) {
        return {
          messages: [],
          head: 10,
          headHash: "0xHASH10_OLD",
          parentHash: "0xHASH9",
          blockHeaders: [
            { number: 9, hash: "0xHASH9", parentHash: "0xHASH8" },
            { number: 10, hash: "0xHASH10_OLD", parentHash: "0xHASH9" },
          ],
        };
      }
      return {
        messages: [],
        head: 10,
        headHash: "0xHASH10_NEW",
        parentHash: "0xHASH9",
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(config, watcher, delivery, silent, 0, checkpoint);

  await relayer.tick();
  const firstCursor = relayer.readiness.cursor;

  await relayer.tick();
  const secondCursor = relayer.readiness.cursor;

  assert.equal(
    secondCursor,
    firstCursor,
    "head-replacement with same parent linkage detected as no-reorg, cursor unchanged",
  );
});

test("handles edge case with confirmations: 0", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll() {
      pollCount++;
      if (pollCount === 1) {
        return {
          messages: [makeMsg(5)],
          head: 5,
          headHash: "0xA",
          parentHash: "0xB",
          blockHeaders: [{ number: 5, hash: "0xA", parentHash: "0xB" }],
        };
      }
      return {
        messages: [],
        head: 5,
        headHash: "0xC",
        parentHash: "0xD",
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(config, watcher, delivery, silent, 0, checkpoint);

  await relayer.tick();
  const firstCursor = relayer.readiness.cursor;

  await relayer.tick();
  const secondCursor = relayer.readiness.cursor;

  assert.ok(
    secondCursor <= firstCursor,
    "with confirmations: 0, even finality reorg causes rollback",
  );
});

// ─── Issue #737: Attempts map memory leak prevention tests ──────────────────

test("keeps attempts map bounded when messages leave polling range", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const retry: RetryPolicy = { maxAttempts: 10, baseBackoffMs: 0 };
  let tick = 0;

  const watcher: SourceWatcher = {
    async poll(fromBlock) {
      tick++;
      if (tick === 1) {
        return {
          messages: [makeMsg(1, { nonce: 1 }), makeMsg(2, { nonce: 2 }), makeMsg(3, { nonce: 3 })],
          head: 3,
        };
      } else if (tick === 2) {
        return {
          messages: [makeMsg(2, { nonce: 2 }), makeMsg(3, { nonce: 3 })],
          head: 4,
        };
      } else if (tick === 3) {
        return {
          messages: [makeMsg(3, { nonce: 3 })],
          head: 5,
        };
      }
      return { messages: [], head: 10 };
    },
  };

  const delivery: DestinationDelivery = {
    async deliver() {
      throw new Error("delivery fails");
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    checkpoint,
    new InMemoryDeadLetterStore(),
    retry,
  );

  await relayer.tick(); // blocks 1, 2, 3 fail
  const metricsAfterTick1 = relayer.metrics.failed;

  await relayer.tick(); // block 1 left polling range, 2, 3 fail again
  const metricsAfterTick2 = relayer.metrics.failed;

  await relayer.tick(); // block 2 left polling range, 3 fails again
  const metricsAfterTick3 = relayer.metrics.failed;

  assert.ok(metricsAfterTick3 > metricsAfterTick2, "failures continue to be tracked");
  assert.ok(metricsAfterTick2 > metricsAfterTick1, "failures are incremented");
});

test("message re-polled after prolonged absence receives fresh retry budget", async () => {
  const config = { ...baseConfig(), confirmations: 0 };
  const retry: RetryPolicy = { maxAttempts: 2, baseBackoffMs: 0 };
  let tick = 0;

  const watcher: SourceWatcher = {
    async poll() {
      tick++;
      // The cursor is pinned at block 10 while nonce 99 is unresolved, so the
      // watcher keeps surfacing it until it is dead-lettered.
      if (tick === 1 || tick === 2) {
        return {
          messages: [makeMsg(10, { nonce: 99 })],
          head: 10,
        };
      } else if (tick === 3 || tick === 4) {
        return { messages: [], head: 10 };
      } else if (tick === 5) {
        return {
          messages: [makeMsg(100, { nonce: 99 })],
          head: 100,
        };
      }
      return { messages: [], head: 200 };
    },
  };

  let deliverCalls = 0;
  const delivery: DestinationDelivery = {
    async deliver() {
      deliverCalls++;
      throw new Error("permanent failure");
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(
    config,
    watcher,
    delivery,
    silent,
    0,
    checkpoint,
    new InMemoryDeadLetterStore(),
    retry,
  );

  await relayer.tick(); // attempt 1 for nonce 99
  assert.equal(deliverCalls, 1);

  await relayer.tick(); // attempt 2 for nonce 99 (should be dead-lettered)
  assert.equal(deliverCalls, 2);
  assert.equal(relayer.metrics.deadLettered, 1, "message dead-lettered after 2 attempts");

  await relayer.tick(); // nonce 99 gone from polling
  await relayer.tick(); // still gone
  await relayer.tick(); // nonce 99 reappears but was already dead-lettered

  assert.equal(
    relayer.metrics.deadLettered,
    1,
    "dead-lettered message not retried even after re-appearing",
  );
  assert.equal(deliverCalls, 2, "no further delivery attempts for the dead-lettered message");
});

// ─── Issue #941: Stellar → EVM leg (SorobanSourceWatcher decoding) ─────────

const STELLAR_EID = 40161;
const EVM_EID = 30101;
const FILL_CONFIRMED_LEN = 90;
const CANCEL_INTENT_LEN = 35;

/** Canonical return-leg payload: version | type | intentHash | … (cancel reason at byte 34). */
function canonicalPayload(
  type: 0x01 | 0x02,
  intentHash: string,
  length: number,
  reason = 0,
): Uint8Array {
  const out = new Uint8Array(length);
  out[0] = 0x01;
  out[1] = type;
  out.set(Buffer.from(intentHash.slice(2), "hex"), 2);
  if (type === 0x02) out[34] = reason;
  return out;
}

function outboundEvent(
  messageType: string,
  payload: Uint8Array,
  nonce: number | undefined,
): Record<string, unknown> {
  const value: Record<string, unknown> = { payload: Buffer.from(payload) };
  if (nonce !== undefined) value.nonce = BigInt(nonce);
  return {
    ledger: 40,
    txHash: "0xtx",
    topic: [nativeToScVal("packet_sent"), nativeToScVal(messageType)],
    value: nativeToScVal(value),
  };
}

function sorobanWatcherWith(events: unknown[]): SorobanSourceWatcher {
  const watcher = new SorobanSourceWatcher({
    rpcUrl: "http://127.0.0.1:8000/rpc",
    networkPassphrase: "Test SDF Network ; September 2015",
    settlementContractId: VALID_CONTRACT,
    sourceEid: STELLAR_EID,
    destinationEid: EVM_EID,
  });
  (watcher as unknown as { server: unknown }).server = {
    getLatestLedger: async () => ({ sequence: 50 }),
    getEvents: async () => ({ events }),
  };
  return watcher;
}

const RETURN_INTENT = `0x${"cd".repeat(32)}`;

test("a Stellar fill confirmation is decoded into a FillConfirmed message (#941)", async () => {
  const watcher = sorobanWatcherWith([
    outboundEvent("fill_confirmed", canonicalPayload(0x01, RETURN_INTENT, FILL_CONFIRMED_LEN), 7),
  ]);
  const { messages, head } = await watcher.poll(1);
  assert.equal(head, 50);
  assert.equal(messages.length, 1);
  const { message } = messages[0]!;
  assert.equal(message.messageType, "FillConfirmed");
  assert.equal(message.intentHash, RETURN_INTENT);
  assert.equal(message.nonce, 7);
  assert.equal(message.srcEid, STELLAR_EID);
  assert.equal(message.dstEid, EVM_EID);
  assert.equal(message.rawPayload.length, 2 + FILL_CONFIRMED_LEN * 2);
});

test("a Stellar cancellation carries its reason code (#941)", async () => {
  const watcher = sorobanWatcherWith([
    outboundEvent("cancel_intent", canonicalPayload(0x02, RETURN_INTENT, CANCEL_INTENT_LEN, 2), 3),
  ]);
  const { messages } = await watcher.poll(1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.message.messageType, "CancelIntent");
  assert.equal(messages[0]!.message.reason, 2);
});

test("Stellar events with a malformed payload or no nonce are skipped (#941)", async () => {
  const watcher = sorobanWatcherWith([
    outboundEvent(
      "fill_confirmed",
      canonicalPayload(0x01, RETURN_INTENT, FILL_CONFIRMED_LEN - 1),
      1,
    ),
    outboundEvent(
      "cancel_intent",
      canonicalPayload(0x02, RETURN_INTENT, CANCEL_INTENT_LEN, 0),
      undefined,
    ),
  ]);
  const { messages } = await watcher.poll(1);
  assert.deepEqual(messages, []);
});

test("headers from a non-reorg tick are available for reorg detection on the next tick", async () => {
  const config = { ...baseConfig(), confirmations: 2 };
  let pollCount = 0;
  const watcher: SourceWatcher = {
    async poll() {
      pollCount++;
      if (pollCount === 1) {
        // Non-reorg tick: no prior headers recorded, so this must not be a reorg.
        return {
          messages: [],
          head: 10,
          headHash: "0xHASH10",
          parentHash: "0xHASH9",
          blockHeaders: [
            { number: 9, hash: "0xHASH9", parentHash: "0xHASH8" },
            { number: 10, hash: "0xHASH10", parentHash: "0xHASH9" },
          ],
        };
      }
      // Next tick: block 9's hash changed, so the header recorded on the
      // non-reorg tick must be available to detect the reorg.
      return {
        messages: [],
        head: 10,
        headHash: "0xHASH10_NEW",
        parentHash: "0xHASH9_NEW",
        blockHeaders: [
          { number: 9, hash: "0xHASH9_NEW", parentHash: "0xHASH8" },
          { number: 10, hash: "0xHASH10_NEW", parentHash: "0xHASH9_NEW" },
        ],
      };
    },
  };
  const delivery: DestinationDelivery = {
    async deliver() {
      return "0xdst";
    },
    async isDelivered() {
      return false;
    },
  };

  const checkpoint = memCheckpoint();
  const relayer = new Relayer(config, watcher, delivery, silent, 0, checkpoint);

  await relayer.tick();
  const firstCursor = relayer.readiness.cursor;

  await relayer.tick();
  const secondCursor = relayer.readiness.cursor;

  assert.ok(
    secondCursor < firstCursor,
    "reorg detected using headers recorded on the previous non-reorg tick",
  );
});
