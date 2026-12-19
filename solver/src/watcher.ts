// SPDX-License-Identifier: MIT

import type { rpc } from "@stellar/stellar-sdk";
import { pollLocks, type PollState } from "./events.js";
import type { FillOutcome, Solver } from "./solver.js";

/** Serialisable watcher state: the poll position and intents still to fill. */
export interface WatcherState {
  poll: PollState;
  pending: Array<{ id: string; attempts: number }>;
}

export interface WatcherOptions {
  /** Fill attempts that may fail before an intent is dropped. Defaults to 5. */
  maxAttempts?: number;
}

/**
 * Finds new `lock` events and fills them. An intent whose fill throws stays
 * queued and is retried on later ticks, up to `maxAttempts`. Intents that are
 * filled, expired, cancelled or declined by the policy are finished. Failures
 * never stop the watcher, and no intent is lost when a later one fails.
 */
export class Watcher {
  private readonly pending = new Map<bigint, number>();
  private poll: PollState;
  private readonly maxAttempts: number;

  constructor(
    private readonly server: Pick<rpc.Server, "getEvents">,
    private readonly contractId: string,
    private readonly solver: Solver,
    state: WatcherState,
    options: WatcherOptions = {},
  ) {
    this.poll = state.poll;
    this.maxAttempts = options.maxAttempts ?? 5;
    for (const p of state.pending) this.pending.set(BigInt(p.id), p.attempts);
  }

  /** Poll for new locks, then try every queued intent once. */
  async tick(): Promise<FillOutcome[]> {
    const page = await pollLocks(this.server, this.contractId, this.poll);
    this.poll = page.state;
    for (const id of page.ids) {
      if (!this.pending.has(id)) this.pending.set(id, 0);
    }

    const outcomes: FillOutcome[] = [];
    for (const [id, attempts] of [...this.pending]) {
      try {
        const outcome = await this.solver.tryFill(id);
        this.pending.delete(id);
        outcomes.push(outcome);
      } catch (err) {
        const next = attempts + 1;
        const error = err instanceof Error ? err.message : String(err);
        if (next >= this.maxAttempts) {
          this.pending.delete(id);
          outcomes.push({ kind: "failed", id, error, attempts: next });
        } else {
          this.pending.set(id, next);
        }
      }
    }
    return outcomes;
  }

  snapshot(): WatcherState {
    return {
      poll: this.poll,
      pending: [...this.pending].map(([id, attempts]) => ({ id: id.toString(), attempts })),
    };
  }
}
