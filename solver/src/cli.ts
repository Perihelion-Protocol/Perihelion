#!/usr/bin/env node
// SPDX-License-Identifier: MIT

import { readFile, rename, writeFile } from "node:fs/promises";
import { Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { PerihelionSettlementClient } from "@perihelion/sdk";
import { Solver } from "./solver.js";
import { Watcher, type WatcherState } from "./watcher.js";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
};

const log = (event: Record<string, unknown>): void => {
  const line = JSON.stringify(event, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  process.stdout.write(`${line}\n`);
};

/** Load saved state, or `undefined` if there is none yet. */
async function loadState(path: string): Promise<WatcherState | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as WatcherState;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Write state atomically, so a crash mid-write cannot corrupt it. */
async function saveState(path: string, state: WatcherState): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state));
  await rename(tmp, path);
}

async function main(): Promise<void> {
  const rpcUrl = required("PERIHELION_RPC_URL");
  const contractId = required("PERIHELION_CONTRACT_ID");
  const signer = Keypair.fromSecret(required("PERIHELION_SOLVER_SECRET"));
  const passphrase = process.env.PERIHELION_NETWORK_PASSPHRASE ?? Networks.TESTNET;
  const pollMs = Number(process.env.PERIHELION_POLL_INTERVAL_MS ?? 5_000);
  const statePath = process.env.PERIHELION_STATE_FILE ?? ".perihelion-solver-state.json";

  const server = new rpc.Server(rpcUrl);
  const client = new PerihelionSettlementClient({
    server,
    networkPassphrase: passphrase,
    contractId,
  });
  const solver = new Solver(client, signer);

  let state = await loadState(statePath);
  if (!state) {
    const startLedger = process.env.PERIHELION_START_LEDGER
      ? Number(process.env.PERIHELION_START_LEDGER)
      : (await server.getLatestLedger()).sequence;
    state = { poll: { startLedger }, pending: [] };
  }
  const watcher = new Watcher(server, contractId, solver, state);
  log({ event: "started", solver: signer.publicKey(), contractId, state: statePath });

  for (;;) {
    try {
      for (const outcome of await watcher.tick()) log({ event: "intent", ...outcome });
      await saveState(statePath, watcher.snapshot());
    } catch (err) {
      // Polling failed (RPC unreachable, for example). Keep going and retry next tick.
      log({ event: "poll_error", error: err instanceof Error ? err.message : String(err) });
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
