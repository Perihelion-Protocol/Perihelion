// SPDX-License-Identifier: MIT

import { StrKey } from "@stellar/stellar-sdk";
import { MAX_LOCK_DURATION_SECS, type LockParams } from "./types.js";

/** Largest amount the contract accepts: i128::MAX. */
export const I128_MAX = (1n << 127n) - 1n;

/** Thrown when caller-supplied intent parameters are malformed. */
export class IntentValidationError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`${field} ${message}`);
    this.name = "IntentValidationError";
  }
}

/** True for a `G...` account strkey with a valid checksum. */
export function isAccountAddress(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value);
}

/** True for a `C...` contract strkey with a valid checksum. */
export function isContractAddress(value: string): boolean {
  return StrKey.isValidContract(value);
}

/** Parse a positive integer string (no sign, no leading zeros) within i128 range. */
export function parsePositiveAmount(field: string, value: string): bigint {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new IntentValidationError(
      field,
      `must be a positive integer string without leading zeros (got '${value}')`,
    );
  }
  const n = BigInt(value);
  if (n > I128_MAX) {
    throw new IntentValidationError(field, `exceeds i128 maximum (${I128_MAX})`);
  }
  return n;
}

/**
 * Validate lock parameters. Throws {@link IntentValidationError} on the first
 * failure. `now` is the current Unix time in seconds.
 */
export function validateLockParams(params: LockParams, now = Math.floor(Date.now() / 1000)): void {
  if (!isAccountAddress(params.user)) {
    throw new IntentValidationError(
      "user",
      `must be a Stellar account strkey (G...) (got '${params.user}')`,
    );
  }
  if (!isContractAddress(params.sourceToken)) {
    throw new IntentValidationError(
      "sourceToken",
      `must be a token contract strkey (C...) (got '${params.sourceToken}')`,
    );
  }
  if (!isContractAddress(params.destToken)) {
    throw new IntentValidationError(
      "destToken",
      `must be a token contract strkey (C...) (got '${params.destToken}')`,
    );
  }
  if (!isAccountAddress(params.recipient) && !isContractAddress(params.recipient)) {
    throw new IntentValidationError(
      "recipient",
      `must be a Stellar account (G...) or contract (C...) strkey (got '${params.recipient}')`,
    );
  }
  parsePositiveAmount("sourceAmount", params.sourceAmount);
  parsePositiveAmount("minDestAmount", params.minDestAmount);
  if (!Number.isSafeInteger(params.deadline) || params.deadline <= now) {
    throw new IntentValidationError(
      "deadline",
      `must be a Unix time strictly after now (${now}) (got ${params.deadline})`,
    );
  }
  if (params.deadline > now + MAX_LOCK_DURATION_SECS) {
    throw new IntentValidationError(
      "deadline",
      `must be at most ${MAX_LOCK_DURATION_SECS}s after now`,
    );
  }
}
