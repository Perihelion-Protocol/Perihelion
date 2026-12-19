// SPDX-License-Identifier: MIT

import type { Keypair } from "@stellar/stellar-sdk";
import { PerihelionSettlementClient, type Intent } from "@perihelion/sdk";

/**
 * Decides how much destination token to pay for an open intent. Return
 * `undefined` to skip the intent. The default pays the user's stated minimum,
 * which is the cheapest fill the user accepts.
 */
export type QuotePolicy = (intent: Intent) => bigint | undefined;

export const minimumPolicy: QuotePolicy = (intent) => intent.minDestAmount;

export type FillOutcome =
  | { kind: "filled"; id: bigint; hash: string; destAmount: bigint }
  | { kind: "skipped"; id: bigint; reason: string }
  | { kind: "failed"; id: bigint; error: string; attempts: number };

/** Fills open intents on the settlement contract with the solver's key. */
export class Solver {
  constructor(
    private readonly client: PerihelionSettlementClient,
    private readonly signer: Keypair,
    private readonly policy: QuotePolicy = minimumPolicy,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  /** Fetch intent `id` and fill it if it is open, unexpired and the policy agrees. */
  async tryFill(id: bigint): Promise<FillOutcome> {
    const intent = await this.client.getIntent(id);
    if (!intent) return { kind: "skipped", id, reason: "not found" };
    if (intent.status !== "open") return { kind: "skipped", id, reason: `status ${intent.status}` };
    if (BigInt(this.now()) >= intent.deadline) return { kind: "skipped", id, reason: "expired" };

    const destAmount = this.policy(intent);
    if (destAmount === undefined || destAmount <= 0n) {
      return { kind: "skipped", id, reason: "policy declined" };
    }
    if (destAmount < intent.minDestAmount) {
      return { kind: "skipped", id, reason: "quote below user minimum" };
    }

    const balance = await this.client.tokenBalance(intent.destToken, this.signer.publicKey());
    if (balance < destAmount) {
      return {
        kind: "skipped",
        id,
        reason: `insufficient ${intent.destToken} balance (${balance} < ${destAmount})`,
      };
    }

    const tx = await this.client.buildFill(this.signer.publicKey(), id, destAmount.toString());
    tx.sign(this.signer);
    const hash = await this.client.submit(tx);
    return { kind: "filled", id, hash, destAmount };
  }
}
