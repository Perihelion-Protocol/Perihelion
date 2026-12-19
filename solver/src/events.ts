// SPDX-License-Identifier: MIT

import { nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";

/** Result of one event poll: the new lock ids and the ledger to resume from. */
export interface LockPage {
  ids: bigint[];
  nextLedger: number;
}

/**
 * Read `lock` events from the settlement contract starting at `startLedger`.
 * Returns the intent ids in ledger order. The caller passes `nextLedger` back in
 * on the next poll so each lock is seen once.
 */
export async function pollLocks(
  server: Pick<rpc.Server, "getEvents">,
  contractId: string,
  startLedger: number,
): Promise<LockPage> {
  const lockTopic = nativeToScVal("lock", { type: "symbol" }).toXDR("base64");
  const response = await server.getEvents({
    startLedger,
    filters: [{ type: "contract", contractIds: [contractId], topics: [[lockTopic, "*"]] }],
    limit: 200,
  });
  const ids: bigint[] = [];
  for (const event of response.events) {
    const topics = event.topic.map((t) => scValToNative(t));
    if (topics[0] === "lock" && typeof topics[1] === "bigint") ids.push(topics[1]);
  }
  // Resume after the latest ledger the RPC has scanned, so no ledger is read twice.
  return { ids, nextLedger: Math.max(startLedger, response.latestLedger + 1) };
}
