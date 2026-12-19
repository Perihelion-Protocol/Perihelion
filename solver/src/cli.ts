#!/usr/bin/env node
// SPDX-License-Identifier: MIT

import { Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { PerihelionSettlementClient } from "@perihelion/sdk";
import { pollLocks } from "./events.js";
import { Solver } from "./solver.js";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
};

async function main(): Promise<void> {
  const rpcUrl = required("PERIHELION_RPC_URL");
  const contractId = required("PERIHELION_CONTRACT_ID");
  const signer = Keypair.fromSecret(required("PERIHELION_SOLVER_SECRET"));
  const passphrase = process.env.PERIHELION_NETWORK_PASSPHRASE ?? Networks.TESTNET;
  const pollMs = Number(process.env.PERIHELION_POLL_INTERVAL_MS ?? 5_000);

  const server = new rpc.Server(rpcUrl);
  const client = new PerihelionSettlementClient({
    server,
    networkPassphrase: passphrase,
    contractId,
  });
  const solver = new Solver(client, signer);

  let cursor = Number(
    process.env.PERIHELION_START_LEDGER ?? (await server.getLatestLedger()).sequence,
  );
  console.log(`solver ${signer.publicKey()} watching ${contractId} from ledger ${cursor}`);

  for (;;) {
    try {
      const page = await pollLocks(server, contractId, cursor);
      cursor = page.nextLedger;
      for (const id of page.ids) {
        const outcome = await solver.tryFill(id);
        console.log(JSON.stringify(outcome, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      }
    } catch (err) {
      console.error(`poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
