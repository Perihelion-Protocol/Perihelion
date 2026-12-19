// SPDX-License-Identifier: MIT

/** A Stellar account (`G...`) or contract (`C...`) strkey. */
export type StellarAddress = string;

/** Lifecycle of an intent on the settlement contract. */
export type IntentStatus = "open" | "filled" | "cancelled";

/** Parameters for locking funds into a new intent. Amounts are integer strings in token base units. */
export interface LockParams {
  /** Account locking the funds; must authorise the `lock` call. */
  user: StellarAddress;
  /** Token contract (`C...`) the user is spending. Must be on the settlement allowlist. */
  sourceToken: StellarAddress;
  /** Amount of `sourceToken` to lock, > 0. */
  sourceAmount: string;
  /** Token contract (`C...`) the user wants back. Must be on the settlement allowlist. */
  destToken: StellarAddress;
  /** Account that receives `destToken` when the intent is filled. */
  recipient: StellarAddress;
  /** Smallest fill the user accepts, in `destToken` base units, > 0. */
  minDestAmount: string;
  /** Unix time (seconds) after which the intent can no longer be filled. */
  deadline: number;
}

/** An intent as stored on the settlement contract. */
export interface Intent {
  id: bigint;
  user: StellarAddress;
  sourceToken: StellarAddress;
  sourceAmount: bigint;
  destToken: StellarAddress;
  recipient: StellarAddress;
  minDestAmount: bigint;
  deadline: bigint;
  status: IntentStatus;
  solver: StellarAddress | undefined;
  destAmount: bigint;
}

/** Maximum time a lock may stay open, in seconds (7 days). Matches the contract. */
export const MAX_LOCK_DURATION_SECS = 7 * 24 * 60 * 60;
