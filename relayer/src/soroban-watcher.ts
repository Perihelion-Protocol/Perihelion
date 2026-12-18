// SPDX-License-Identifier: MIT
import { Contract, Keypair, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { CANCEL_INTENT_LENGTH, FILL_CONFIRMED_LENGTH } from "@perihelion/sdk";
import type { BridgeMessage, PendingMessage, SourceWatcher } from "./types.js";
import { MessageType } from "./types.js";

/**
 * Configuration for {@link SorobanSourceWatcher}.
 */
export interface SorobanSourceWatcherConfig {
  /** Soroban RPC endpoint (e.g. `http://localhost:8000/soroban/rpc`). */
  rpcUrl: string;
  /** Network passphrase used to build/parse transactions. */
  networkPassphrase: string;
  /** Address of the settlement contract that emits outbound messages. */
  settlementContractId: string;
  /**
   * Address of the mock LayerZero endpoint on development networks. When set,
   * the watcher follows the endpoint's `PacketSent`-style events instead of the
   * settlement contract's own events.
   */
  mockEndpointContractId?: string;
  /** Optional keypair used to sign read-only simulations. */
  sourceKeypair?: Keypair;
  /** Ledger to start scanning from when no checkpoint is provided. */
  startLedger?: number;
  /** Maximum number of ledgers to scan per poll. */
  maxLedgersPerPoll?: number;
  /** LayerZero endpoint id of the Stellar side (message origin). */
  sourceEid: number;
  /** LayerZero endpoint id of the EVM side (message destination). */
  destinationEid: number;
}

/**
 * Shape of a decoded outbound message emitted by the settlement contract (or
 * the mock endpoint standing in for LayerZero).
 */
interface OutboundMessageEvent {
  /** Message type discriminator: `FillConfirmed` or `CancelIntent`. */
  messageType: MessageType;
  /** Intent hash (bytes32, 0x-prefixed) the message refers to. */
  intentHash: `0x${string}`;
  /** Canonical protocol payload bytes carried by the message. */
  payload: Uint8Array;
  /** LayerZero transport nonce carried by the event. */
  nonce: number;
  /** Ledger sequence the event was observed in. */
  ledger: number;
  /** Transaction hash the event was observed in. */
  txHash: string;
}

/**
 * `SourceWatcher` implementation for the Soroban → EVM leg.
 *
 * The settlement contract dispatches `FillConfirmed` (to release the solver's
 * payment) and `CancelIntent` (to refund the user) through its endpoint. On
 * development networks the relayer stands in for LayerZero, so this watcher
 * polls the mock endpoint's events (or, when no endpoint is configured, the
 * settlement contract's own events) and decodes them into {@link PendingMessage}
 * objects that {@link EvmDestinationDelivery} can deliver to the escrow.
 *
 * In production this leg is handled by LayerZero executors and the watcher is
 * not used.
 */
export class SorobanSourceWatcher implements SourceWatcher {
  private readonly config: SorobanSourceWatcherConfig;
  private readonly server: rpc.Server;
  private readonly contractId: string;
  private readonly maxLedgersPerPoll: number;

  constructor(config: SorobanSourceWatcherConfig) {
    this.config = config;
    this.server = new rpc.Server(config.rpcUrl, {
      allowHttp: config.rpcUrl.startsWith("http://"),
    });
    this.contractId = config.mockEndpointContractId ?? config.settlementContractId;
    this.maxLedgersPerPoll = config.maxLedgersPerPoll ?? 100;
  }

  /**
   * Poll the source contract for outbound messages from `fromBlock` (a ledger
   * sequence, inclusive). `head` is the latest ledger, so the relayer's cursor
   * advances past everything scanned.
   */
  async poll(fromBlock: number): Promise<{ messages: PendingMessage[]; head: number }> {
    const latest = await this.server.getLatestLedger();
    const latestLedger = latest.sequence;

    const startLedger = this.resolveStartLedger(fromBlock, latestLedger);
    if (startLedger > latestLedger) {
      return { messages: [], head: latestLedger };
    }

    const endLedger = Math.min(latestLedger, startLedger + this.maxLedgersPerPoll - 1);

    const events = await this.fetchEvents(startLedger, endLedger);
    const messages = events
      .map((event) => this.decodeEvent(event))
      .filter((event): event is OutboundMessageEvent => event !== undefined)
      .map((event) => this.toPendingMessage(event));

    return { messages, head: latestLedger };
  }

  private resolveStartLedger(fromLedger: number | undefined, latestLedger: number): number {
    if (fromLedger !== undefined && fromLedger > 0) {
      return fromLedger;
    }
    if (this.config.startLedger !== undefined) {
      return this.config.startLedger;
    }
    // Default to a small lookback window so a fresh relayer does not have to
    // scan the entire chain history.
    return Math.max(1, latestLedger - this.maxLedgersPerPoll + 1);
  }

  private async fetchEvents(
    startLedger: number,
    endLedger: number,
  ): Promise<rpc.Api.EventResponse[]> {
    const filters: rpc.Api.EventFilter[] = [
      {
        type: "contract",
        contractIds: [this.contractId],
      },
    ];

    // The RPC request has no end-ledger field, so the window is bounded
    // client-side: anything above `endLedger` is dropped here, before the
    // caller advances its cursor.
    const response = await this.server.getEvents({
      startLedger,
      filters,
      limit: 200,
    });

    return (response.events ?? []).filter((event) => event.ledger <= endLedger);
  }

  /**
   * Decode a single contract event into an {@link OutboundMessageEvent}.
   *
   * Supports two layouts:
   *  - The mock endpoint's `PacketSent`-style event, whose topics are
   *    `["packet_sent", messageType]` and whose value is a map carrying the
   *    `payload` bytes and the `nonce`.
   *  - The settlement contract's own event, whose topics are
   *    `[messageType, intentHash]` and whose value carries the payload and nonce.
   *
   * Returns `undefined` for events that do not represent a well-formed outbound
   * message.
   */
  private decodeEvent(event: rpc.Api.EventResponse): OutboundMessageEvent | undefined {
    const topics = (event.topic ?? []).map((topic) => this.safeScValToNative(topic));
    if (topics.length === 0) {
      return undefined;
    }
    const value = this.safeScValToNative(event.value);

    const isMockLayout = topics[0] === "packet_sent" || topics[0] === "PacketSent";
    const typeTopic = isMockLayout ? topics[1] : topics[0];
    const messageType = this.parseMessageType(typeTopic);
    if (messageType === undefined) {
      return undefined;
    }

    const payload = this.extractPayload(value);
    if (payload === undefined) {
      return undefined;
    }
    const decoded = this.parseCanonicalPayload(payload, messageType);
    if (decoded === undefined) {
      return undefined;
    }
    const nonce = this.extractNonce(value);
    if (nonce === undefined) {
      return undefined;
    }

    return {
      messageType,
      intentHash: decoded.intentHash,
      payload,
      nonce,
      ledger: event.ledger,
      txHash: event.txHash,
    };
  }

  private parseMessageType(raw: unknown): MessageType | undefined {
    if (typeof raw !== "string") {
      return undefined;
    }
    const normalized = raw.toLowerCase().replace(/_/g, "");
    if (normalized === "fillconfirmed") return MessageType.FillConfirmed;
    if (normalized === "cancelintent") return MessageType.CancelIntent;
    return undefined;
  }

  /**
   * Check a canonical outbound payload and read its intent hash.
   *
   * Layout: version (1, 0x01) | type (1) | intentHash (32) | …; the cancel
   * reason is the byte at offset 34 of a `CancelIntent` payload. Returns
   * `undefined` when the length or type byte does not match `messageType`.
   */
  private parseCanonicalPayload(
    payload: Uint8Array,
    messageType: MessageType,
  ): { intentHash: `0x${string}`; reason?: number } | undefined {
    const expectedLength =
      messageType === MessageType.CancelIntent ? CANCEL_INTENT_LENGTH : FILL_CONFIRMED_LENGTH;
    const expectedType = messageType === MessageType.CancelIntent ? 0x02 : 0x01;
    if (payload.length !== expectedLength || payload[0] !== 0x01 || payload[1] !== expectedType) {
      return undefined;
    }
    const intentHash = `0x${Buffer.from(payload.subarray(2, 34)).toString("hex")}` as `0x${string}`;
    if (messageType === MessageType.CancelIntent) {
      return { intentHash, reason: payload[34] };
    }
    return { intentHash };
  }

  private extractNonce(value: unknown): number | undefined {
    if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
      const record = value as Record<string, unknown>;
      const raw = record.nonce;
      if (typeof raw === "bigint" || typeof raw === "number") {
        const nonce = Number(raw);
        return Number.isSafeInteger(nonce) && nonce > 0 ? nonce : undefined;
      }
    }
    return undefined;
  }

  /**
   * Extract the raw payload bytes from an event value.
   *
   * The value may be the payload directly (bytes / hex string) or a map
   * containing a `payload` field.
   */
  private extractPayload(value: unknown): Uint8Array | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (value instanceof Uint8Array) {
      return value;
    }
    if (typeof value === "string") {
      return this.hexToBytes(value);
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const nested = record.payload ?? record.data ?? record.message;
      if (nested !== undefined) {
        return this.extractPayload(nested);
      }
    }
    return undefined;
  }

  private hexToBytes(value: string): Uint8Array | undefined {
    const normalized = value.startsWith("0x") ? value.slice(2) : value;
    if (normalized.length === 0 || normalized.length % 2 !== 0) {
      return undefined;
    }
    if (!/^[0-9a-fA-F]+$/.test(normalized)) {
      return undefined;
    }
    return Uint8Array.from(Buffer.from(normalized, "hex"));
  }

  /**
   * Build the relayer message for a decoded outbound event. Return-leg messages
   * are delivered by their canonical payload, so the descriptive fields that only
   * apply to a FillInstruction are left empty.
   */
  private toPendingMessage(event: OutboundMessageEvent): PendingMessage {
    const message: BridgeMessage = {
      srcEid: this.config.sourceEid,
      dstEid: this.config.destinationEid,
      intentHash: event.intentHash,
      messageType: event.messageType,
      solver: "0x",
      recipient: "",
      destAsset: "",
      amount: "0",
      nonce: event.nonce,
      deadline: 0n,
      rawPayload: `0x${Buffer.from(event.payload).toString("hex")}`,
      ...(event.messageType === MessageType.CancelIntent
        ? { reason: this.parseCanonicalPayload(event.payload, event.messageType)?.reason }
        : {}),
    };
    return {
      message,
      srcTxHash: event.txHash,
      srcBlock: event.ledger,
    };
  }

  private safeScValToNative(value: xdr.ScVal | undefined): unknown {
    if (value === undefined) {
      return undefined;
    }
    try {
      return scValToNative(value);
    } catch {
      return undefined;
    }
  }

  /**
   * Build a read-only simulation of a contract call. Exposed for tests and for
   * callers that need to inspect contract state alongside event polling.
   */
  async simulateRead(method: string, args: xdr.ScVal[] = []): Promise<unknown> {
    const source = this.config.sourceKeypair;
    if (source === undefined) {
      throw new Error("SorobanSourceWatcher.simulateRead requires a sourceKeypair");
    }

    const contract = new Contract(this.config.settlementContractId);
    const operation = contract.call(method, ...args);

    const account = await this.server.getAccount(source.publicKey());
    const { TransactionBuilder } = await import("@stellar/stellar-sdk");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    const simulation = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) {
      throw new Error(`simulation failed: ${simulation.error}`);
    }
    const result = simulation.result?.retval;
    return result === undefined ? undefined : scValToNative(result);
  }

  /**
   * Helper to encode a string argument as an `ScVal`, useful for callers that
   * need to build arguments for {@link simulateRead}.
   */
  static stringArg(value: string): xdr.ScVal {
    return nativeToScVal(value, { type: "string" });
  }
}
