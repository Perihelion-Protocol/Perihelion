// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { hasExecutorConfig, loadExecutorConfig } from "../src/executor-config.js";

const VALID_SOLVER = "0x1111111111111111111111111111111111111111";
const VALID_ESCROW = "0x2222222222222222222222222222222222222222";

function baseSolverEnv() {
  return {
    PERIHELION_SOLVER_ADDRESS: VALID_SOLVER,
    PERIHELION_ESCROW_ADDRESS: VALID_ESCROW,
    PERIHELION_SOURCE_CHAIN_ID: "8453",
  };
}

test("loadConfig throws a single consolidated error when required vars are missing", () => {
  assert.throws(
    () => loadConfig({}),
    /PERIHELION_SOLVER_ADDRESS is required[\s\S]*PERIHELION_ESCROW_ADDRESS is required/,
  );
});

test("loadConfig rejects an empty-string address instead of defaulting to the zero address", () => {
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_SOLVER_ADDRESS: "" }),
    /PERIHELION_SOLVER_ADDRESS is required/,
  );
});

test("loadConfig rejects a malformed address", () => {
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_ESCROW_ADDRESS: "not-an-address" }),
    /PERIHELION_ESCROW_ADDRESS must be a 0x-prefixed 20-byte EVM address/,
  );
});

test("loadConfig rejects a non-numeric PERIHELION_MIN_MARGIN_BPS", () => {
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_MIN_MARGIN_BPS: "abc" }),
    /PERIHELION_MIN_MARGIN_BPS must be an integer between 0 and 10000/,
  );
});

test("loadConfig rejects a zero PERIHELION_POLL_INTERVAL_MS", () => {
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_POLL_INTERVAL_MS: "0" }),
    /PERIHELION_POLL_INTERVAL_MS must be a positive integer/,
  );
});

test("loadConfig defaults mempoolUrl to the mempool's own default port", () => {
  const config = loadConfig(baseSolverEnv());
  assert.equal(config.mempoolUrl, "http://localhost:3000");
});

test("loadConfig accepts a valid https:// mempoolUrl", () => {
  const config = loadConfig({
    ...baseSolverEnv(),
    PERIHELION_MEMPOOL_URL: "https://mempool.perihelion.xyz",
  });
  assert.equal(config.mempoolUrl, "https://mempool.perihelion.xyz");
});

test("loadConfig accepts a valid http://localhost mempoolUrl", () => {
  const config = loadConfig({
    ...baseSolverEnv(),
    PERIHELION_MEMPOOL_URL: "http://localhost:3000",
  });
  assert.equal(config.mempoolUrl, "http://localhost:3000");
});

test("loadConfig rejects a bare hostname (no scheme) as PERIHELION_MEMPOOL_URL", () => {
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_MEMPOOL_URL: "mempool.example.com" }),
    /PERIHELION_MEMPOOL_URL must be a valid URL/,
  );
});

test("loadConfig rejects a completely invalid PERIHELION_MEMPOOL_URL", () => {
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_MEMPOOL_URL: "not a url" }),
    /PERIHELION_MEMPOOL_URL must be a valid URL/,
  );
});

test("loadConfig includes PERIHELION_MEMPOOL_URL error in the consolidated startup message", () => {
  // A missing required var + an invalid mempoolUrl must both appear in one throw.
  assert.throws(
    () => loadConfig({ PERIHELION_MEMPOOL_URL: "not-a-url" }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return (
        msg.includes("PERIHELION_SOLVER_ADDRESS is required") &&
        msg.includes("PERIHELION_MEMPOOL_URL must be a valid URL")
      );
    },
  );
});

test("loadConfig returns a valid config when all required vars are present", () => {
  const config = loadConfig(baseSolverEnv());
  assert.equal(config.solverAddress, VALID_SOLVER);
  assert.equal(config.escrowAddress, VALID_ESCROW);
});

test("loadConfig defaults the native fee floors to 0n", () => {
  const config = loadConfig(baseSolverEnv());
  assert.equal(config.sourceNativeFeeFloor, 0n);
  assert.equal(config.stellarNativeFeeFloor, 0n);
});

test("loadConfig parses the native fee floors as bigints in smallest units", () => {
  const config = loadConfig({
    ...baseSolverEnv(),
    PERIHELION_SOURCE_NATIVE_FEE_FLOOR: "5000000000000000",
    PERIHELION_STELLAR_NATIVE_FEE_FLOOR: "20000000",
  });
  assert.equal(config.sourceNativeFeeFloor, 5_000_000_000_000_000n);
  assert.equal(config.stellarNativeFeeFloor, 20_000_000n);
});

test("loadConfig rejects a negative or non-integer native fee floor", () => {
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_STELLAR_NATIVE_FEE_FLOOR: "-1" }),
    /PERIHELION_STELLAR_NATIVE_FEE_FLOOR must be a non-negative integer/,
  );
  assert.throws(
    () => loadConfig({ ...baseSolverEnv(), PERIHELION_SOURCE_NATIVE_FEE_FLOOR: "1.5" }),
    /PERIHELION_SOURCE_NATIVE_FEE_FLOOR must be a non-negative integer/,
  );
});

function baseExecutorEnv() {
  return {
    PERIHELION_EVM_RPC_URL: "http://localhost:8545",
    PERIHELION_SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
    PERIHELION_EVM_PRIVATE_KEY: `0x${"1".repeat(64)}`,
    PERIHELION_SOROBAN_SECRET_KEY: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
    PERIHELION_ESCROW_ADDRESS: VALID_ESCROW,
    PERIHELION_SETTLEMENT_CONTRACT_ID: "0".repeat(64),
    PERIHELION_SOURCE_CHAIN_ID: "8453",
    STELLAR_NETWORK: "testnet",
  };
}

test("hasExecutorConfig returns false when no executor secrets or endpoints are configured", () => {
  assert.equal(hasExecutorConfig({}), false);
  assert.equal(hasExecutorConfig({ PERIHELION_SOLVER_ADDRESS: VALID_SOLVER }), false);
});

test("hasExecutorConfig returns true when executor settings are present", () => {
  assert.equal(hasExecutorConfig({ PERIHELION_EVM_PRIVATE_KEY: `0x${"1".repeat(64)}` }), true);
  assert.equal(hasExecutorConfig(baseExecutorEnv()), true);
});

test("loadExecutorConfig throws a single consolidated error when required vars are missing", () => {
  assert.throws(
    () => loadExecutorConfig({}),
    /PERIHELION_EVM_RPC_URL is required[\s\S]*PERIHELION_SOROBAN_RPC_URL is required/,
  );
});

test("loadExecutorConfig rejects a malformed escrow address", () => {
  assert.throws(
    () => loadExecutorConfig({ ...baseExecutorEnv(), PERIHELION_ESCROW_ADDRESS: "not-an-address" }),
    /PERIHELION_ESCROW_ADDRESS must be a 0x-prefixed 20-byte EVM address/,
  );
});

test("loadExecutorConfig rejects a non-positive source chain id", () => {
  assert.throws(
    () => loadExecutorConfig({ ...baseExecutorEnv(), PERIHELION_SOURCE_CHAIN_ID: "-1" }),
    /PERIHELION_SOURCE_CHAIN_ID must be a positive integer/,
  );
});

test("loadExecutorConfig requires PERIHELION_SOURCE_CHAIN_ID instead of defaulting", () => {
  const { PERIHELION_SOURCE_CHAIN_ID: _omitted, ...env } = baseExecutorEnv();
  assert.throws(() => loadExecutorConfig(env), /PERIHELION_SOURCE_CHAIN_ID is required/);
});

test("loadExecutorConfig accepts legacy variable names with a deprecation warning", () => {
  const {
    PERIHELION_SOROBAN_RPC_URL: _rpc,
    PERIHELION_SETTLEMENT_CONTRACT_ID: _contract,
    ...env
  } = baseExecutorEnv();
  const warnings: string[] = [];
  const config = loadExecutorConfig(
    {
      ...env,
      PERIHELION_STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
      PERIHELION_SETTLEMENT_CONTRACT: "0".repeat(64),
    },
    { warn: (message: string) => warnings.push(message) },
  );
  assert.equal(config.sorobanRpcUrl, "https://soroban-testnet.stellar.org");
  assert.equal(config.settlementContractId, "0".repeat(64));
  assert.ok(warnings.some((w) => w.includes("PERIHELION_STELLAR_RPC_URL")));
  assert.ok(warnings.some((w) => w.includes("PERIHELION_SETTLEMENT_CONTRACT")));
});

test("loadExecutorConfig rejects a PERIHELION_SOLVER_ADDRESS that differs from the key-derived address", () => {
  assert.throws(
    () => loadExecutorConfig({ ...baseExecutorEnv(), PERIHELION_SOLVER_ADDRESS: VALID_SOLVER }),
    /PERIHELION_SOLVER_ADDRESS \(0x[0-9a-fA-F]{40}\) does not match the address derived from PERIHELION_EVM_PRIVATE_KEY/,
  );
});

test("loadExecutorConfig accepts a PERIHELION_SOLVER_ADDRESS that matches the key-derived address", () => {
  const derived = privateKeyToAccount(`0x${"1".repeat(64)}`).address;
  const config = loadExecutorConfig({ ...baseExecutorEnv(), PERIHELION_SOLVER_ADDRESS: derived });
  assert.equal(config.solverAddress.toLowerCase(), derived.toLowerCase());
});

test("loadExecutorConfig rejects a missing STELLAR_NETWORK", () => {
  const { STELLAR_NETWORK: _omitted, ...env } = baseExecutorEnv();
  assert.throws(() => loadExecutorConfig(env), /STELLAR_NETWORK is required/);
});

test("loadExecutorConfig returns a valid config when all required vars are present", () => {
  const config = loadExecutorConfig(baseExecutorEnv());
  assert.equal(config.escrowAddress.toLowerCase(), VALID_ESCROW);
  assert.equal(config.sourceChainId, 8453);
});
