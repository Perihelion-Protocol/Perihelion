// SPDX-License-Identifier: MIT

import {
  Account,
  BASE_FEE,
  Contract,
  nativeToScVal,
  StrKey,
  rpc,
  scValToNative,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { validateLockParams, parsePositiveAmount } from "./validate.js";
import type { Intent, IntentStatus, LockParams, StellarAddress } from "./types.js";

/** The subset of `rpc.Server` the client uses; a real server satisfies it. */
export type SettlementRpc = Pick<
  rpc.Server,
  "getAccount" | "prepareTransaction" | "simulateTransaction" | "sendTransaction" | "getTransaction"
>;

export interface SettlementClientOptions {
  /** Soroban RPC server (or a compatible stub). */
  server: SettlementRpc;
  /** Network passphrase, e.g. `Networks.TESTNET`. */
  networkPassphrase: string;
  /** Deployed settlement contract id (`C...`). */
  contractId: StellarAddress;
  /** Transaction timeout in seconds. Defaults to 300. */
  timeoutSeconds?: number;
}

/** Account used as the source of read-only simulations. It never signs. */
const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

/** Thrown when a submitted transaction fails on the ledger or does not confirm. */
export class SettlementError extends Error {
  constructor(
    message: string,
    readonly hash?: string,
  ) {
    super(message);
    this.name = "SettlementError";
  }
}

/**
 * Builds, simulates and submits calls to the Perihelion settlement contract.
 *
 * Builders return unsigned transactions that already include Soroban resource
 * fees, so the caller signs them with the account that must authorise the call
 * and then passes them to {@link PerihelionSettlementClient.submit}.
 */
export class PerihelionSettlementClient {
  private readonly server: SettlementRpc;
  private readonly passphrase: string;
  private readonly contract: Contract;
  private readonly timeout: number;

  constructor(opts: SettlementClientOptions) {
    this.server = opts.server;
    this.passphrase = opts.networkPassphrase;
    this.contract = new Contract(opts.contractId);
    this.timeout = opts.timeoutSeconds ?? 300;
  }

  /** Build an unsigned `lock` transaction signed for by `params.user`. */
  async buildLock(params: LockParams): Promise<Transaction> {
    validateLockParams(params);
    return this.prepare(
      params.user,
      "lock",
      nativeToScVal(params.user, { type: "address" }),
      nativeToScVal(params.sourceToken, { type: "address" }),
      nativeToScVal(BigInt(params.sourceAmount), { type: "i128" }),
      nativeToScVal(params.destToken, { type: "address" }),
      nativeToScVal(params.recipient, { type: "address" }),
      nativeToScVal(BigInt(params.minDestAmount), { type: "i128" }),
      nativeToScVal(BigInt(params.deadline), { type: "u64" }),
    );
  }

  /** Build an unsigned `fill` transaction for `solver` paying `destAmount` to the recipient. */
  async buildFill(solver: StellarAddress, id: bigint, destAmount: string): Promise<Transaction> {
    parsePositiveAmount("destAmount", destAmount);
    return this.prepare(
      solver,
      "fill",
      nativeToScVal(solver, { type: "address" }),
      nativeToScVal(id, { type: "u64" }),
      nativeToScVal(BigInt(destAmount), { type: "i128" }),
    );
  }

  /**
   * Build an unsigned `cancel` transaction. Before the deadline `caller` must be
   * the intent's user; after it, any account may cancel and the refund still goes to the user.
   */
  async buildCancel(caller: StellarAddress, id: bigint): Promise<Transaction> {
    return this.prepare(caller, "cancel", nativeToScVal(id, { type: "u64" }));
  }

  /** Read an intent. Returns `undefined` if no intent has this id. */
  async getIntent(id: bigint): Promise<Intent | undefined> {
    const tx = this.buildReadOnly("get_intent", nativeToScVal(id, { type: "u64" }));
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      if (sim.error.includes("Error(Contract, #5)")) return undefined; // IntentNotFound
      throw new SettlementError(`get_intent simulation failed: ${sim.error}`);
    }
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
      throw new SettlementError("get_intent returned no result");
    }
    return parseIntent(scValToNative(sim.result.retval));
  }

  /** Read `account`'s balance of token `token` (a token contract). Returns 0n if the account holds none. */
  async tokenBalance(token: StellarAddress, account: StellarAddress): Promise<bigint> {
    const tx = this.txBuilder(new Account(SIMULATION_SOURCE, "0"))
      .addOperation(
        new Contract(token).call("balance", nativeToScVal(account, { type: "address" })),
      )
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new SettlementError(`balance simulation failed: ${sim.error}`);
    }
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
      throw new SettlementError("balance returned no result");
    }
    const value: unknown = scValToNative(sim.result.retval);
    if (typeof value !== "bigint") throw new SettlementError("balance is not an integer");
    return value;
  }

  /** Submit a signed transaction and wait until it is confirmed or fails. */
  async submit(signed: Transaction): Promise<string> {
    const sent = await this.server.sendTransaction(signed);
    if (sent.status === "ERROR") {
      throw new SettlementError(
        `submission rejected: ${JSON.stringify(sent.errorResult ?? sent)}`,
        sent.hash,
      );
    }
    for (;;) {
      const res = await this.server.getTransaction(sent.hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new SettlementError("transaction failed on ledger", sent.hash);
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  private async prepare(
    source: StellarAddress,
    method: string,
    ...args: xdr.ScVal[]
  ): Promise<Transaction> {
    const account = await this.server.getAccount(source);
    const tx = this.txBuilder(account)
      .addOperation(this.contract.call(method, ...args))
      .build();
    return this.server.prepareTransaction(tx);
  }

  private buildReadOnly(method: string, ...args: xdr.ScVal[]): Transaction {
    return this.txBuilder(new Account(SIMULATION_SOURCE, "0"))
      .addOperation(this.contract.call(method, ...args))
      .build();
  }

  private txBuilder(account: Account): TransactionBuilder {
    return new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.passphrase,
    }).setTimeout(this.timeout);
  }
}

const STATUS_NAMES: Record<string, IntentStatus> = {
  Open: "open",
  Filled: "filled",
  Cancelled: "cancelled",
};

/** Convert the contract's `Intent` struct (as returned by `scValToNative`) into an {@link Intent}. */
export function parseIntent(raw: unknown): Intent {
  const r = raw as Record<string, unknown>;
  const status = statusName(r.status);
  if (!status) throw new SettlementError(`unrecognised intent status: ${JSON.stringify(r.status)}`);
  const solver = typeof r.solver === "string" && r.solver.length > 0 ? r.solver : undefined;
  return {
    id: BigInt(r.id as bigint | number | string),
    user: String(r.user),
    sourceToken: String(r.source_token),
    sourceAmount: BigInt(r.source_amount as bigint | number | string),
    destToken: String(r.dest_token),
    recipient: String(r.recipient),
    minDestAmount: BigInt(r.min_dest_amount as bigint | number | string),
    deadline: BigInt(r.deadline as bigint | number | string),
    status,
    solver,
    destAmount: BigInt(r.dest_amount as bigint | number | string),
  };
}

function statusName(raw: unknown): IntentStatus | undefined {
  // Unit enum variants come back as a one-element array, an object with `tag`, or a bare string.
  const name =
    typeof raw === "string"
      ? raw
      : Array.isArray(raw)
        ? String(raw[0])
        : typeof raw === "object" && raw !== null && "tag" in raw
          ? String(raw.tag)
          : undefined;
  return name === undefined ? undefined : STATUS_NAMES[name];
}
