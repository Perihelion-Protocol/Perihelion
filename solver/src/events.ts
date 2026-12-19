// SPDX-License-Identifier: MIT

import { nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";

/**
 * Where the next poll resumes. `cursor` is the RPC paging token of the last
 * event already read; when it is set, `startLedger` is ignored. Without a
 * cursor the poll starts at `startLedger`.
 */
export interface PollState {
  startLedger: number;
  cursor?: string;
}

export interface LockPage {
  ids: bigint[];
  state: PollState;
}

/** Read every `lock` event since `state`, following RPC pages until none are left. */
export async function pollLocks(
  server: Pick<rpc.Server, "getEvents">,
  contractId: string,
  state: PollState,
  pageSize = 200,
): Promise<LockPage> {
  const lockTopic = nativeToScVal("lock", { type: "symbol" }).toXDR("base64");
  const ids: bigint[] = [];
  let cursor = state.cursor;
  let latestLedger: number | undefined;

  for (;;) {
    const response = await server.getEvents({
      ...(cursor ? { cursor } : { startLedger: state.startLedger }),
      filters: [{ type: "contract", contractIds: [contractId], topics: [[lockTopic, "*"]] }],
      limit: pageSize,
    });
    latestLedger = response.latestLedger;
    for (const event of response.events) {
      const topics: unknown[] = event.topic.map((t) => scValToNative(t) as unknown);
      if (topics[0] === "lock" && typeof topics[1] === "bigint") ids.push(topics[1]);
    }
    if (response.events.length === 0) break;
    cursor = response.cursor;
    // A short page means the range is exhausted.
    if (response.events.length < pageSize) break;
  }

  // With no pages read, resume after the RPC's latest ledger. Otherwise resume
  // from the last event's cursor, so no event is read twice or skipped.
  const next: PollState = cursor
    ? { startLedger: state.startLedger, cursor }
    : { startLedger: Math.max(state.startLedger, (latestLedger ?? state.startLedger) + 1) };
  return { ids, state: next };
}
