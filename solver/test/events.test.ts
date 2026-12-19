// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeToScVal, rpc, StrKey } from "@stellar/stellar-sdk";
import { pollLocks } from "../src/events.js";

const contractId = StrKey.encodeContract(Buffer.alloc(32, 3));

function lockEvent(id: bigint, ledger: number, cursor: string) {
  return {
    topic: [nativeToScVal("lock", { type: "symbol" }), nativeToScVal(id, { type: "u64" })],
    ledger,
    cursor,
  };
}

/** Serves `pages` in order and records every request it receives. */
function pagedServer(
  pages: Array<{ events: ReturnType<typeof lockEvent>[]; latestLedger: number; cursor: string }>,
) {
  const requests: Array<Record<string, unknown>> = [];
  const server = {
    getEvents: async (req: Record<string, unknown>) => {
      requests.push(req);
      const page = pages[requests.length - 1];
      if (!page) throw new Error("no more pages");
      return page;
    },
  } as unknown as Pick<rpc.Server, "getEvents">;
  return { server, requests };
}

test("pollLocks reads lock ids and resumes after the latest ledger when nothing is found", async () => {
  const { server } = pagedServer([{ events: [], latestLedger: 120, cursor: "" }]);
  const page = await pollLocks(server, contractId, { startLedger: 100 });
  assert.deepEqual(page.ids, []);
  assert.deepEqual(page.state, { startLedger: 121 });
});

test("pollLocks follows the cursor across full pages so no event is skipped", async () => {
  const { server, requests } = pagedServer([
    {
      events: [lockEvent(1n, 110, "c1"), lockEvent(2n, 110, "c2")],
      latestLedger: 200,
      cursor: "c2",
    },
    { events: [lockEvent(3n, 150, "c3")], latestLedger: 200, cursor: "c3" },
  ]);
  const page = await pollLocks(server, contractId, { startLedger: 100 }, 2);
  assert.deepEqual(page.ids, [1n, 2n, 3n]);
  assert.equal(requests[0]!.startLedger, 100);
  assert.equal(requests[1]!.cursor, "c2");
  assert.equal(requests[1]!.startLedger, undefined);
  // The last event's cursor is kept so the next poll resumes exactly there.
  assert.deepEqual(page.state, { startLedger: 100, cursor: "c3" });
});

test("pollLocks keeps its saved cursor when a later poll finds nothing new", async () => {
  const { server, requests } = pagedServer([{ events: [], latestLedger: 300, cursor: "" }]);
  const page = await pollLocks(server, contractId, { startLedger: 100, cursor: "c3" });
  assert.deepEqual(page.ids, []);
  assert.equal(requests[0]!.cursor, "c3");
  assert.deepEqual(page.state, { startLedger: 100, cursor: "c3" });
});
