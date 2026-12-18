#!/usr/bin/env node
// SPDX-License-Identifier: MIT

/**
 * CLI entry point for the Perihelion LayerZero relayer.
 *
 * Configure via environment variables (see `.env.example`) and run:
 *   perihelion-relayer
 *
 * This module starts the relayer as soon as it is evaluated. Library consumers
 * should import from `index.ts` instead, which has no side effects.
 */

import { inclusionFeePolicyFromEnv } from "@perihelion/sdk";
import { loadConfig } from "./config.js";
import { Relayer } from "./relayer.js";
import { EVMSourceWatcher } from "./evm-watcher.js";
import { SorobanDestinationDelivery } from "./soroban-delivery.js";
import { SorobanSourceWatcher } from "./soroban-watcher.js";
import { EvmDestinationDelivery } from "./evm-delivery.js";
import { FileCheckpointStore } from "./file-checkpoint-store.js";
import { checkpointNonceCounter } from "./checkpoint.js";
import { HybridDeadLetterStore } from "./file-dead-letter-store.js";
import { createLogger } from "@perihelion/node-common";
import { HealthServer } from "./health-server.js";

async function main(): Promise<void> {
  // Structured JSON logger — replaces console for production-grade output.
  const log = createLogger({ component: "relayer" });
  // loadConfig is the single place that enforces the relayer mode and the
  // Pubnet impersonation guard; it throws before anything starts.
  const config = loadConfig(process.env, log);

  if (config.relayerMode === "dev") {
    log.warn(
      "running in development endpoint-impersonation mode: the relayer key " +
        "acts as the trusted endpoint and carries full authority over the " +
        "settlement contract; this is not a production trust model",
    );
  }

  // Log startup configuration (with secret redacted)
  log.info("relayer starting", {
    escrowAddress: config.escrowAddress,
    settlementContractId: config.settlementContractId,
    sourceEid: config.sourceEid,
    stellarEid: config.stellarEid,
    confirmations: config.confirmations,
    pollIntervalMs: config.pollIntervalMs,
    evmRpcOrigin: new URL(config.evmRpcUrl).origin,
    stellarRpcOrigin: new URL(config.stellarRpcUrl).origin,
    stellarNetwork: config.stellarNetwork,
    signerSecretConfigured: !!config.signerSecret,
  });

  // ---------------------------------------------------------------------------
  // EVM -> Stellar leg (Locked -> lz_receive on settlement)
  // ---------------------------------------------------------------------------
  const evmToStellarCheckpoint = new FileCheckpointStore(config.checkpointFile, log);
  const evmWatcher = new EVMSourceWatcher({
    rpcUrl: config.evmRpcUrl,
    escrowAddress: config.escrowAddress,
    sourceEid: config.sourceEid,
    stellarEid: config.stellarEid,
    logger: log,
    // Fallback nonces persist with the checkpoint, so they survive restarts.
    nonceCounter: checkpointNonceCounter(
      evmToStellarCheckpoint,
      config.sourceEid,
      config.stellarEid,
    ),
  });

  const sorobanDelivery = new SorobanDestinationDelivery({
    rpcUrl: config.stellarRpcUrl,
    networkPassphrase: config.stellarNetwork,
    settlementContractId: config.settlementContractId,
    signerSecret: config.signerSecret,
    escrowAddress: config.escrowAddress,
    timeoutSeconds: config.txTimeoutSeconds,
    inclusionFee: inclusionFeePolicyFromEnv(process.env),
    logger: log,
  });

  const evmToStellarDeadLetter = new HybridDeadLetterStore(config.deadLetterFile);
  await evmToStellarDeadLetter.load();

  const evmToStellarRelayer = new Relayer(
    config,
    evmWatcher,
    sorobanDelivery,
    log,
    config.startBlock,
    evmToStellarCheckpoint,
    evmToStellarDeadLetter,
  );

  // ---------------------------------------------------------------------------
  // Stellar -> EVM leg (FillConfirmed / CancelIntent -> escrow, via the endpoint)
  // ---------------------------------------------------------------------------
  let stellarToEvmRelayer: Relayer | undefined;
  let stellarToEvmDeadLetter: HybridDeadLetterStore | undefined;
  if (config.returnLeg) {
    const returnLeg = config.returnLeg;
    const sorobanWatcher = new SorobanSourceWatcher({
      rpcUrl: config.stellarRpcUrl,
      networkPassphrase: config.stellarNetwork,
      settlementContractId: config.settlementContractId,
      sourceEid: config.stellarEid,
      destinationEid: config.sourceEid,
    });

    const evmDelivery = new EvmDestinationDelivery({
      rpcUrl: config.evmRpcUrl,
      privateKey: returnLeg.evmPrivateKey,
      escrowAddress: config.escrowAddress as `0x${string}`,
      mockEndpointAddress: returnLeg.endpointAddress,
      dstEid: config.sourceEid,
      srcEid: config.stellarEid,
      srcSender: returnLeg.srcSender,
    });

    const stellarToEvmCheckpoint = new FileCheckpointStore(config.returnCheckpointFile, log);
    stellarToEvmDeadLetter = new HybridDeadLetterStore(config.returnDeadLetterFile, {
      logger: log,
    });
    await stellarToEvmDeadLetter.load();

    stellarToEvmRelayer = new Relayer(
      config,
      sorobanWatcher,
      evmDelivery,
      log,
      0,
      stellarToEvmCheckpoint,
      stellarToEvmDeadLetter,
    );
  } else {
    log.warn(
      "Stellar -> EVM return leg disabled: set PERIHELION_RELAYER_EVM_PRIVATE_KEY, " +
        "PERIHELION_RELAYER_ENDPOINT_ADDRESS and PERIHELION_RELAYER_SRC_SENDER to enable it",
    );
  }

  // Health / readiness / metrics HTTP server.
  const healthServer = new HealthServer(evmToStellarRelayer, config.healthPort, log, {
    host: config.healthHost,
    metricsToken: config.metricsToken,
    stalenessThresholdMs: config.readinessStaleMs,
    maxLagBlocks: config.maxLagBlocks,
  });
  await healthServer.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down relayer", { signal });
    evmToStellarRelayer.stop();
    stellarToEvmRelayer?.stop();
    await healthServer.stop();
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await Promise.all(
      [evmToStellarRelayer, stellarToEvmRelayer]
        .filter((relayer): relayer is Relayer => relayer !== undefined)
        .map((relayer) => relayer.start()),
    );
  } finally {
    log.info("relayer stopped cleanly");
  }
}

main().catch((err) => {
  const log = createLogger({ component: "relayer" });
  log.error("fatal startup error", { err: String(err) });
  process.exit(1);
});
