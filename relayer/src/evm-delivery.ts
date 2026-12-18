// SPDX-License-Identifier: MIT
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  type Abi,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  messageKeyString,
  type BridgeMessage,
  type DestinationDelivery,
  type MessageKey,
  type MessageType,
  type PendingMessage,
} from "./types.js";

/**
 * Minimal ABI for the mock LayerZero endpoint used on development networks.
 *
 * The mock endpoint mirrors the subset of the real LayerZero V2 endpoint that
 * the escrow relies on: it records the message payload it was asked to deliver
 * and forwards it to the destination contract's `lzReceive` entrypoint.
 */
const MOCK_ENDPOINT_ABI = [
  {
    type: "function",
    name: "deliver",
    stateMutability: "nonpayable",
    inputs: [
      { name: "dstEid", type: "uint32" },
      { name: "receiver", type: "address" },
      { name: "payload", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "delivered",
    stateMutability: "view",
    inputs: [
      { name: "dstEid", type: "uint32" },
      { name: "receiver", type: "address" },
      { name: "payloadHash", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "event",
    name: "Delivered",
    inputs: [
      { name: "dstEid", type: "uint32", indexed: true },
      { name: "receiver", type: "address", indexed: true },
      { name: "payloadHash", type: "bytes32", indexed: true },
    ],
    anonymous: false,
  },
] as const satisfies Abi;

export interface EvmDestinationDeliveryConfig {
  /** JSON-RPC URL for the EVM network hosting the escrow. */
  rpcUrl: string;
  /** Private key of the relayer account that submits deliveries. */
  privateKey: Hex;
  /** Address of the PerihelionEscrow contract. */
  escrowAddress: Address;
  /**
   * Address of the LayerZero endpoint that delivers messages to the escrow.
   * Required. Deliveries are routed through its `deliver` function. The
   * relayer never calls the escrow's `lzReceive` from its own account, because
   * the escrow only accepts calls from the endpoint.
   */
  mockEndpointAddress: Address;
  /** Destination endpoint id used by the mock endpoint. Defaults to 0. */
  dstEid?: number;
  /** Source LayerZero endpoint id (the Stellar side). Required; must be a uint32 > 0. */
  srcEid: number;
  /** Source OApp sender as bytes32. Required; must be non-zero. */
  srcSender: Hex;
  /** Optional confirmation count for receipts. Defaults to 1. */
  confirmations?: number;
}

const MAX_UINT32 = 0xffff_ffff;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_BYTES32: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Rejects a delivery config that lacks the origin fields or endpoint address.
 * Zero or missing values would make the escrow reject every message
 * (`NotEndpoint` / wrong sender / nonce 0), so they fail at load time instead.
 */
function validateDeliveryConfig(config: EvmDestinationDeliveryConfig): void {
  if (!config.mockEndpointAddress) {
    throw new Error("EvmDestinationDelivery: mockEndpointAddress (LayerZero endpoint) is required");
  }
  if (!Number.isInteger(config.srcEid) || config.srcEid <= 0 || config.srcEid > MAX_UINT32) {
    throw new Error(
      `EvmDestinationDelivery: srcEid must be an integer in 1..${MAX_UINT32}, got: ${String(config.srcEid)}`,
    );
  }
  if (
    !config.srcSender ||
    !BYTES32_RE.test(config.srcSender) ||
    config.srcSender === ZERO_BYTES32
  ) {
    throw new Error(
      `EvmDestinationDelivery: srcSender must be a non-zero 0x-prefixed bytes32, got: ${String(config.srcSender)}`,
    );
  }
}

/**
 * Delivers settlement messages originating on Soroban to the EVM escrow.
 *
 * This is the return leg of the bridge for issue #941: `FillConfirmed`
 * releases the solver's payment and `CancelIntent` refunds the user. On
 * development networks the message is submitted through a mock LayerZero
 * endpoint; in production a LayerZero executor performs the same call.
 */
export class EvmDestinationDelivery implements DestinationDelivery {
  private readonly publicClient: PublicClient;
  private readonly walletClient: WalletClient;
  private readonly account: ReturnType<typeof privateKeyToAccount>;
  private readonly config: EvmDestinationDeliveryConfig;
  private readonly confirmations: number;
  /**
   * Keys of messages this process has delivered. The message key carries no
   * payload, so the endpoint cannot be queried by payload hash here; this set
   * stops in-session retries from re-submitting a delivered message.
   */
  private readonly delivered = new Set<string>();

  constructor(config: EvmDestinationDeliveryConfig) {
    validateDeliveryConfig(config);
    this.config = config;
    this.confirmations = config.confirmations ?? 1;
    this.account = privateKeyToAccount(config.privateKey);

    const transport = http(config.rpcUrl);
    this.publicClient = createPublicClient({ transport });
    this.walletClient = createWalletClient({
      account: this.account,
      transport,
    });
  }

  /** True when this process has already delivered the message. */
  async isDelivered(key: MessageKey): Promise<boolean> {
    return this.delivered.has(messageKeyString(key));
  }

  /** Delivers a single message to the EVM escrow. Returns the transaction hash. */
  async deliver(pending: PendingMessage): Promise<string> {
    const message = pending.message;
    if (!this.isOutboundType(message.messageType)) {
      throw new Error(`EvmDestinationDelivery cannot deliver message type ${message.messageType}`);
    }

    const hash = await this.deliverViaEndpoint(message.rawPayload);
    this.delivered.add(
      messageKeyString({
        srcEid: message.srcEid,
        dstEid: message.dstEid,
        intentHash: message.intentHash,
        messageType: message.messageType,
        nonce: message.nonce,
      }),
    );
    return hash;
  }

  private isOutboundType(type: MessageType): boolean {
    return type === "FillConfirmed" || type === "CancelIntent";
  }

  private async deliverViaEndpoint(payload: Hex): Promise<Hash> {
    const { request } = await this.publicClient.simulateContract({
      account: this.account,
      address: this.config.mockEndpointAddress,
      abi: MOCK_ENDPOINT_ABI,
      functionName: "deliver",
      args: [this.config.dstEid ?? 0, this.config.escrowAddress, payload],
    });

    const hash = await this.walletClient.writeContract(request);
    await this.publicClient.waitForTransactionReceipt({
      hash,
      confirmations: this.confirmations,
    });
    return hash;
  }
}

/**
 * Returns the GUID a delivered message is known by: the message's own GUID when
 * it is a valid non-zero 32-byte value, otherwise {@link messageGuid} over its
 * type and canonical payload.
 */
export function guidForMessage(
  message: Pick<BridgeMessage, "messageType" | "rawPayload" | "guid">,
): Hex {
  if (message.guid && /^0x[0-9a-fA-F]{64}$/.test(message.guid) && !/^0x0{64}$/.test(message.guid)) {
    return message.guid;
  }
  return messageGuid(message.messageType, message.rawPayload);
}

/**
 * Fallback GUID for an outbound message: keccak256 over the message-type byte
 * followed by the body. Including the type keeps FillConfirmed and CancelIntent
 * for the same intent distinct.
 */
export function messageGuid(type: MessageType, body: Hex): Hex {
  const typeByte = outboundTypeCode(type).toString(16).padStart(2, "0");
  return keccak256(`0x${typeByte}${body.slice(2)}` as Hex);
}

function outboundTypeCode(type: MessageType): number {
  switch (type) {
    case "FillConfirmed":
      return 1;
    case "CancelIntent":
      return 2;
    default:
      throw new Error(`Unsupported outbound message type: ${type}`);
  }
}
