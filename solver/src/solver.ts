// SPDX-License-Identifier: MIT

/**
 * The Perihelion solver loop: poll the mempool for pending intents, evaluate
 * each for profitability, and execute fills for the winners.
 */

import {
  PerihelionClient,
  PerihelionPaginationError,
  verifyIntent,
  hashIntent,
  perihelionDomain,
  type IntentRecord,
  type SignedIntent,
  type Hex,
  type MempoolIntentStatus,
} from "@perihelion/sdk";
import type { SolverConfig } from "./config.js";
import { evaluate, type PricingDeps, type NativeCostDeps } from "./quote.js";
import { BackoffState, FatalError, type Logger } from "@perihelion/node-common";

export { FatalError };
export type { Logger };
import type { Metrics, FillFees } from "./metrics.js";
import type { InventoryProvider } from "./inventory.js";
import { InFlightTracker } from "./inventory.js";
import { SeenLRU } from "./seen-lru.js";
import { DefiniteFailureError, LockOwnedByOtherError } from "./executor.js";

/** Pluggable execution backend — abstracts the two settlement legs. */
export interface Executor {
  /**
   * Lock the user's source funds in the EVM escrow against the intent hash and
   * release the destination assets on Stellar once the LayerZero message is
   * confirmed. Returns the Stellar settlement tx hash and optional fee breakdown.
   */
  fill(signed: SignedIntent): Promise<{ settlementTx: string; fees?: FillFees }>;

  /**
   * Optional: report the persisted progress stage for an intent
   * (`"lock"`, `"await_registration"`, `"fill"`, `"done"`). Used for logging
   * and metrics so operators can see where intents stall. Implementations
   * that do not persist stages may omit it.
   */
  stage?(hash: Hex): string | undefined;
}

/** Minimal logger interface so callers can inject structured logging. */

/**
 * Readiness snapshot for the solver health/readiness server.
 */
export interface SolverReadinessState {
  /** True if the last tick completed without throwing. */
  lastTickOk: boolean;
  /** Timestamp (ms since epoch) of the last successful tick, or 0 if none yet. */
  lastTickAt: number;
  /** Number of consecutive tick failures. */
  consecutiveFailures: number;
  /** Current size of the seen-set cache. */
  seenCount: number;
  /** Current size of the retry-state cache. */
  retryStateCount: number;
}

/**
 * Signature-verification seam. Defaults to the SDK's {@link verifyIntent};
 * injectable so tests can drive verification outcomes and count invocations
 * (the ESM namespace itself is frozen and cannot be monkeypatched).
 */
export type IntentVerifier = typeof verifyIntent;

// ---------------------------------------------------------------------------
// LRU cache for signature verification results
// ---------------------------------------------------------------------------

/**
 * Throw inside tick() (or any code it calls) to signal a non-recoverable
 * condition — e.g. a permanently invalid configuration or an irrecoverable
 * RPC failure. start() re-throws FatalError immediately instead of catching
 * and continuing, so the process can exit non-zero and be restarted by its
 * orchestrator.
 */

/**
 * How long a *negative* verification result stays cached. Kept short (relative
 * to the LRU-only lifetime of positive results) because an invalid-signature
 * verdict is a property of the (domain, hash, signature) triple, not of the
 * intent hash alone: the same hash can be resubmitted later with a corrected
 * signature, and that resubmission must be re-verified promptly rather than
 * silently short-circuited by a stale cache entry.
 *
 * Positive results are never expired by TTL — a valid EIP-712 signature over
 * a given domain+hash stays valid forever, so those entries are bounded only
 * by LRU eviction.
 */
const NEGATIVE_VERIFICATION_TTL_MS = 60_000;

/**
 * Builds the {@link VerificationCache} key. Verification outcomes are only
 * meaningful for a specific (domain, intent hash, signature) triple: two
 * submissions that share an intent hash but carry different signatures (e.g.
 * a bad signature followed by a corrected one) must never share a cache
 * entry, and a signature that would be valid under one chain/escrow domain
 * must not be treated as valid under another.
 */
function verificationCacheKey(
  domain: { chainId?: number | bigint; verifyingContract?: string },
  hash: Hex,
  signature: Hex,
): string {
  return `${domain.chainId}:${domain.verifyingContract}:${hash}:${signature}`;
}

/**
 * LRU cache for signature verification results, keyed by
 * {@link verificationCacheKey} (domain + hash + signature). Evicts oldest
 * entries when the cache exceeds its size limit to prevent unbounded memory
 * growth. Negative (invalid) results additionally expire after
 * {@link NEGATIVE_VERIFICATION_TTL_MS} so they cannot suppress
 * reconsideration of a corrected resubmission indefinitely; positive results
 * have no TTL since a valid signature never becomes invalid.
 */
class VerificationCache {
  private readonly cache = new Map<string, { valid: boolean; expiresAt?: number }>();
  private readonly maxSize: number;

  constructor(maxSize = 10_000) {
    this.maxSize = maxSize;
  }

  get(key: string): boolean | undefined {
    const entry = this.cache.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== undefined && Date.now() > entry.expiresAt) {
      // Negative result has gone stale — treat as a miss so it is re-verified.
      this.cache.delete(key);
      return undefined;
    }
    // Move to end (LRU)
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.valid;
  }

  set(key: string, valid: boolean): void {
    // Evict oldest if at capacity (and this is a new key, not a refresh).
    if (!this.cache.has(key) && this.cache.size >= this.maxSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, {
      valid,
      expiresAt: valid ? undefined : Date.now() + NEGATIVE_VERIFICATION_TTL_MS,
    });
  }

  size(): number {
    return this.cache.size;
  }
}

// ---------------------------------------------------------------------------
// Retry state
// ---------------------------------------------------------------------------

const MAX_FILL_RETRIES = 3;

/**
 * Floor for the seen-set TTL. A terminal skip (invalid signature, wrong
 * chain, exhausted retries, ...) must survive long enough to actually
 * suppress reconsideration — an intent's on-chain deadline is frequently
 * already in the past (that's *why* it's terminal), so deriving the TTL
 * from the deadline alone would evict the entry on the very next tick.
 */
const MIN_SEEN_TTL_MS = 10 * 60_000;

/**
 * Convert an intent's Unix-seconds deadline into a Unix-ms TTL for the
 * seen-set, clamped so a past or non-finite deadline still yields a TTL
 * far enough in the future to suppress reconsideration.
 */
function seenTtlMs(deadline: number): number {
  const raw = Number(deadline) * 1_000;
  const floor = Date.now() + MIN_SEEN_TTL_MS;
  return Number.isFinite(raw) ? Math.max(raw, floor) : floor;
}

function retryBackoff(attempt: number): number {
  // Exponential backoff: 1s, 2s, 4s …
  return 1_000 * Math.pow(2, attempt);
}

interface RetryState {
  attempts: number;
  nextRetryAt: number;
}

/**
 * Bounded LRU+TTL cache for per-intent retry state.
 *
 * ## Why this exists
 *
 * The plain `Map<string, RetryState>` it replaces was unbounded: entries were
 * only deleted on a successful fill or after {@link MAX_FILL_RETRIES} retries.
 * An intent that fails a fill and then disappears from the mempool (filled by
 * a competing solver, expired and swept, or mempool restart) left its entry
 * behind permanently — a slow but real leak for a long-running solver competing
 * in a high-volume market.
 *
 * ## Eviction policy
 *
 * 1. **TTL eviction** — entries are stored with the same clamped deadline used
 *    by {@link SeenLRU}.  `evictExpired()` is called every tick alongside
 *    `seen.evictExpired()`.
 * 2. **LRU eviction** — when the cache reaches `maxSize`, the
 *    least-recently-touched entry is evicted.  This bounds worst-case memory
 *    at `maxSize × ~150 bytes` (66-char key + `{ attempts, nextRetryAt, deadlineMs }`).
 *
 * ## Resubmission behaviour
 *
 * If the same hash reappears in the mempool after its retry entry was evicted
 * (TTL or LRU), `get()` returns `undefined` and the intent is treated as fresh
 * — its attempt counter starts at zero.  This is the desired behaviour: the
 * original retry state was for a *stale* mempool appearance and should not
 * penalise the resubmission.
 */
class RetryStateLRU {
  private readonly cache = new Map<
    string,
    { attempts: number; nextRetryAt: number; deadlineMs: number }
  >();
  private readonly maxSize: number;

  constructor(maxSize = 10_000) {
    this.maxSize = maxSize;
  }

  get(hash: string): RetryState | undefined {
    const entry = this.cache.get(hash);
    if (entry === undefined) return undefined;
    if (Date.now() > entry.deadlineMs) {
      this.cache.delete(hash);
      return undefined;
    }
    // Refresh LRU order.
    this.cache.delete(hash);
    this.cache.set(hash, entry);
    return { attempts: entry.attempts, nextRetryAt: entry.nextRetryAt };
  }

  set(hash: string, state: RetryState, deadlineMs: number): void {
    // Re-insertion refreshes LRU order; evict old entry first.
    this.cache.delete(hash);
    if (this.cache.size >= this.maxSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(hash, { ...state, deadlineMs });
  }

  delete(hash: string): void {
    this.cache.delete(hash);
  }

  /**
   * Evict all entries whose clamped deadline has passed.
   * @returns The number of entries evicted.
   */
  evictExpired(): number {
    const now = Date.now();
    let evicted = 0;
    for (const [hash, entry] of this.cache) {
      if (now > entry.deadlineMs) {
        this.cache.delete(hash);
        evicted += 1;
      }
    }
    return evicted;
  }

  size(): number {
    return this.cache.size;
  }
}

// ---------------------------------------------------------------------------
// Solver
// ---------------------------------------------------------------------------

const MAX_UNRECOVERABLE_FAILURES = 3;

function isUnrecoverableError(err: unknown): boolean {
  if (
    err instanceof TypeError ||
    err instanceof RangeError ||
    err instanceof SyntaxError ||
    err instanceof URIError
  ) {
    return true;
  }
  if (
    err instanceof Error &&
    (err.name === "PerihelionValidationError" || err.name === "ValidationError")
  ) {
    return true;
  }
  return false;
}

/**
 * Counting semaphore: at most `limit` tasks run at once; the rest wait in FIFO
 * order. A released slot is handed straight to the next waiter.
 */
class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.available = Math.max(1, limit);
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.available > 0) {
      this.available -= 1;
    } else {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.available += 1;
    }
  }
}

/** Outcome of planning one intent: either finished, or ready to fill. */
type FillPlan =
  | { readonly kind: "done"; readonly mismatch: boolean }
  | {
      readonly kind: "fill";
      readonly record: IntentRecord;
      readonly decision: Awaited<ReturnType<typeof evaluate>>;
      readonly reserved: bigint;
      readonly deadlineMs: number;
      readonly executor: Executor;
    };

export class Solver {
  private readonly client: PerihelionClient;
  private consecutiveUnrecoverableFailures = 0;
  /** Serialises verification, evaluation and inventory reservation across intents. */
  private readonly decisionGate = new Semaphore(1);
  /** Bounds how many fills run at once (`fillConcurrency`). */
  private readonly fillSlots: Semaphore;

  /**
   * `seen` tracks hashes whose outcome is terminal (filled, or exhausted
   * retries).  Bounded by LRU eviction (capacity cap) and TTL eviction
   * (past-deadline entries are removed every tick).
   *
   * An invalid signature is *not* terminal for the hash and does not go into
   * `seen`: the same intent hash can be resubmitted later with a corrected
   * signature, and that resubmission must still be reconsidered. See
   * {@link VerificationCache} for how repeated invalid submissions are still
   * bounded (short TTL on negative results) without blocking a corrected one.
   *
   * ## Memory characteristics
   *
   * A 66-char hex string + metadata ≈ 150 bytes per entry.
   * Default maxSize = 50,000 → ~7.5 MB worst-case.
   *
   * ## Restart behaviour
   *
   * `seen` is in-memory only; it resets on restart.  This is safe because the
   * executor is idempotent — it checks on-chain state before re-submitting.
   * See {@link SeenLRU} for the full restart-safety rationale.
   */
  private readonly seen: SeenLRU;
  private readonly verificationCache: VerificationCache;
  /** Tracks capital committed to fills that are in flight, so a stale on-chain
   * balance read cannot let a second intent over-commit the same inventory. */
  private readonly inFlight = new InFlightTracker();
  /**
   * Per-intent retry bookkeeping, bounded by LRU capacity and TTL eviction.
   *
   * The TTL for each entry is the same clamped deadline used by `seen`:
   * `max(intent.deadline × 1000, now + MIN_SEEN_TTL_MS)`.  This ensures that
   * entries for intents that have expired or vanished from the mempool are
   * pruned within `MIN_SEEN_TTL_MS` at the latest, so the map does not grow
   * without bound for a solver that attempts many fills and loses most of them.
   *
   * Capacity defaults to {@link SolverConfig.retryCacheSize} (10,000).
   */
  private readonly retryState: RetryStateLRU;
  private consecutiveImplausibleTriggers = 0;
  private running = false;
  private readonly backoff: BackoffState;
  /** Resolves an in-progress interruptibleSleep early when stop() is called. */
  private abortSleep: (() => void) | null = null;

  /** Readiness state snapshot for orchestrator checks. */
  readonly readiness: SolverReadinessState = {
    lastTickOk: false,
    lastTickAt: 0,
    consecutiveFailures: 0,
    seenCount: 0,
    retryStateCount: 0,
  };

  constructor(
    private readonly config: SolverConfig,
    private readonly executor: Executor | undefined,
    private readonly log: Logger = console,
    private readonly metrics?: Metrics,
    private readonly inventory?: InventoryProvider,
    private readonly verifier: IntentVerifier = verifyIntent,
    /**
     * Injectable pricing overrides (priceOracle/feeEstimator/decimalsLookup)
     * and per-fill native-cost estimators (sourceNativeCost/destNativeCost),
     * merged with `inventory` when evaluating.
     */
    private readonly pricingDeps?: PricingDeps & NativeCostDeps,
  ) {
    this.client = new PerihelionClient({ mempoolUrl: config.mempoolUrl });
    this.backoff = new BackoffState(config);
    this.seen = new SeenLRU(config.seenCacheSize ?? 50_000);
    this.fillSlots = new Semaphore(config.fillConcurrency ?? 1);
    this.verificationCache = new VerificationCache(config.verificationCacheSize ?? 10_000);
    this.retryState = new RetryStateLRU(config.retryCacheSize ?? 10_000);
  }

  /**
   * Start the poll loop. Resolves when {@link stop} is called (graceful drain).
   * Rejects if a {@link FatalError} propagates out of tick().
   */
  async start(): Promise<void> {
    this.running = true;
    this.log.info("solver started", {
      solver: this.config.solverAddress,
      mempool: this.config.mempoolUrl,
    });
    while (this.running) {
      try {
        await this.tick();
        this.backoff.recordSuccess();
        this.consecutiveUnrecoverableFailures = 0;
      } catch (err) {
        this.readiness.lastTickOk = false;
        this.readiness.consecutiveFailures = this.backoff.consecutiveFailures + 1;
        this.readiness.seenCount = this.seen.size();
        this.readiness.retryStateCount = this.retryState.size();
        if (err instanceof FatalError) {
          this.log.error("fatal error, solver stopping", { err: String(err) });
          throw err;
        }
        if (isUnrecoverableError(err)) {
          this.consecutiveUnrecoverableFailures += 1;
          if (this.consecutiveUnrecoverableFailures >= MAX_UNRECOVERABLE_FAILURES) {
            this.log.error("repeated unrecoverable error in poll loop, escalating to fatal", {
              err: String(err),
              consecutiveUnrecoverableFailures: this.consecutiveUnrecoverableFailures,
            });
            throw new FatalError(`Repeated unrecoverable error in poll loop: ${String(err)}`, err);
          }
        } else {
          this.consecutiveUnrecoverableFailures = 0;
        }
        this.backoff.recordFailure();
        this.log.error("tick failed", {
          err: String(err),
          consecutiveFailures: this.backoff.consecutiveFailures,
        });
      }
      // Only sleep if stop() was not called during the tick.
      if (this.running) {
        await this.interruptibleSleep(this.backoff.nextDelay());
      }
    }
  }

  /**
   * Signal the loop to stop after the current tick completes.
   * Any in-progress inter-tick sleep is interrupted immediately so start()
   * resolves without waiting for the full poll interval.
   */
  stop(): void {
    this.running = false;
    this.abortSleep?.();
    this.abortSleep = null;
  }

  /** One poll-evaluate-fill cycle. Exposed for testing. */
  async tick(): Promise<void> {
    // Proactively evict past-deadline entries to reclaim memory.
    const evicted = this.seen.evictExpired();
    if (evicted > 0) {
      this.log.info("evicted expired seen-set entries", {
        evicted,
        seenSize: this.seen.size(),
      });
    }

    // Evict stale retry-state entries for intents that have vanished from the
    // mempool.  Uses the same clamped-deadline TTL as the seen-set, so entries
    // for long-gone intents are pruned within MIN_SEEN_TTL_MS at the latest.
    const retryEvicted = this.retryState.evictExpired();
    if (retryEvicted > 0) {
      this.log.info("evicted expired retry-state entries", {
        evicted: retryEvicted,
        retryStateSize: this.retryState.size(),
      });
    }

    // Release post-fill holds from the previous tick.  By the time a new tick
    // begins, the inventory provider has had a full polling interval to refresh
    // its cached balance, so the capital that was committed by a successful fill
    // will now be reflected in `availableBalance()`.  Flushing here prevents
    // the held amounts from being double-counted as still-committed during the
    // new round of `evaluate()` calls.
    this.inFlight.flushHeld();

    let pending: IntentRecord[];
    try {
      pending = await this.client.listPending();
    } catch (err) {
      if (!(err instanceof PerihelionPaginationError)) throw err;
      // A backlog deeper than maxPages (or a server repeating cursors) must be
      // visible, but it should not stall the solver: work the part of the
      // order book that was fetched and try again next tick.
      this.log.warn("pending order book truncated; working the partial set", {
        reason: err.reason,
        pages: err.pages,
        records: err.records.length,
      });
      pending = err.records as IntentRecord[];
    }
    const now = Date.now();

    // Count hash-mismatches across this page so we can escalate when every
    // record on the page mismatches — which is a strong signal that the
    // solver's own domain configuration (sourceChainId / escrowAddress) is
    // wrong rather than individual records being malformed.
    let pageMismatches = 0;
    let pageConsidered = 0;

    const eligible: IntentRecord[] = [];
    const queued = new Set<string>();
    for (const record of pending) {
      const { hash } = record;
      if (this.seen.has(hash) || queued.has(hash)) continue;

      const retry = this.retryState.get(hash);
      if (retry && now < retry.nextRetryAt) continue;

      queued.add(hash);
      eligible.push(record);
    }

    // Every eligible intent is considered at once. Verification runs
    // concurrently, planning and inventory reservation are serialised by the
    // decision gate, and fills are bounded by `fillConcurrency`.
    const outcomes = await Promise.allSettled(eligible.map((record) => this.consider(record)));
    const failure = outcomes.find((o): o is PromiseRejectedResult => o.status === "rejected");
    if (failure) throw failure.reason;
    pageConsidered = eligible.length;
    pageMismatches = outcomes.filter((o) => o.status === "fulfilled" && o.value).length;

    // If every non-skipped record on this page produced a hash mismatch, the
    // solver's domain is almost certainly misconfigured. Emit one actionable
    // error per tick (not per record) so operators can diagnose it quickly.
    if (pageConsidered > 0 && pageMismatches === pageConsidered) {
      this.log.error(
        "all records on this page failed hash verification: possible domain misconfiguration",
        {
          sourceChainId: this.config.sourceChainId,
          escrowAddress: this.config.escrowAddress,
          pageMismatches,
        },
      );
    }
  }

  /**
   * Evaluate a single pending record. Returns `true` if the record was
   * rejected due to a hash mismatch (used by `tick()` to detect a full-page
   * mismatch that may indicate a domain misconfiguration), `false` otherwise.
   */
  private async consider(record: IntentRecord): Promise<boolean> {
    const plan = await this.decisionGate.run(() => this.planIntent(record));
    if (plan.kind === "done") return plan.mismatch;
    return this.executeFill(plan);
  }

  private async planIntent(record: IntentRecord): Promise<FillPlan> {
    const { intent, signature, hash } = record;

    // Seen-set TTL, clamped so terminal skips of already-expired intents
    // still stick (see MIN_SEEN_TTL_MS above).
    const deadlineMs = seenTtlMs(intent.deadline);

    // Verify the mempool's hash matches our recomputation.
    const domain = perihelionDomain(this.config.sourceChainId, this.config.escrowAddress);
    const recomputedHash = hashIntent(intent, domain);
    if (recomputedHash.toLowerCase() !== hash.toLowerCase()) {
      this.log.warn("rejecting intent: mempool hash mismatch", {
        hash,
        recomputedHash,
      });
      // Hash mismatch is terminal for this record as published: the hash is a
      // deterministic function of the intent fields and the domain, and neither
      // changes while the record is in the mempool. Retire it to `seen` so
      // subsequent ticks skip the EIP-712 recomputation and suppress the
      // repeated warning.
      this.seen.add(hash, deadlineMs);
      this.retryState.delete(hash);
      this.metrics?.recordSkip("hash mismatch");
      return { kind: "done", mismatch: true };
    }

    // Check cache first to avoid redundant verification. Keyed on domain +
    // hash + signature so a different signature over the same hash (e.g. a
    // corrected resubmission) never reuses another signature's verdict.
    const cacheKey = verificationCacheKey(domain, hash, signature);
    let valid = this.verificationCache.get(cacheKey);
    if (valid === undefined) {
      valid = await this.verifier(intent, signature, domain);
      this.verificationCache.set(cacheKey, valid);
    }
    if (!valid) {
      this.log.warn("rejecting intent with invalid signature", { hash });
      // Not terminal for the hash: only this (domain, hash, signature) triple
      // is invalid. Do not add to `seen` — a resubmission of the same intent
      // hash with a corrected signature must still be reconsidered and
      // fillable. Repeated re-verification of the same bad signature is
      // still bounded by the verification cache's negative-result TTL.
      this.retryState.delete(hash);
      return { kind: "done", mismatch: false };
    }

    const decision = await evaluate(
      intent,
      this.config,
      {
        ...this.pricingDeps,
        availableBalance: this.inventory?.availableBalance.bind(this.inventory),
        nativeBalanceSource: this.inventory?.nativeBalanceSource?.bind(this.inventory),
        nativeBalanceDest: this.inventory?.nativeBalanceDest?.bind(this.inventory),
      },
      this.inFlight,
    );
    if (!decision.fill) {
      if (decision.implausibleProfit) {
        this.consecutiveImplausibleTriggers += 1;
        this.log.error(
          "skipping intent: implausible profit exceeds sanity bound — possible decimals/pricing misconfiguration",
          {
            hash,
            profitBps: decision.profitBps,
            maxPlausibleProfitBps: this.config.maxPlausibleProfitBps ?? 1000,
            consecutiveTriggers: this.consecutiveImplausibleTriggers,
          },
        );
        this.metrics?.recordImplausibleProfitTrigger?.();
        const maxTriggers = this.config.maxImplausibleProfitTriggers ?? 5;
        if (this.consecutiveImplausibleTriggers >= maxTriggers) {
          throw new FatalError(
            `Solver halted: repeated implausible profit triggers (${this.consecutiveImplausibleTriggers}) exceeded limit (${maxTriggers}) — check pricing configuration`,
          );
        }
      } else if (decision.nativeShortfall) {
        // Operator-actionable and affects every intent, not just this one —
        // log at error level so it pages rather than scrolling past as info.
        this.log.error(
          "skipping intent: native balance shortfall — solver cannot fund a fill leg",
          {
            hash,
            reason: decision.reason,
          },
        );
      } else {
        this.log.info("skipping intent", { hash, reason: decision.reason });
      }
      this.metrics?.recordSkip(decision.code ?? decision.reason);
      // Terminal: this intent will never become fillable (wrong chain,
      // expired, unsupported asset, reserved for another solver, ...).
      // Without this, evaluate() re-derives the same terminal verdict
      // every tick, logging and metric-recording it indefinitely.
      if (decision.terminal) {
        this.seen.add(hash, deadlineMs);
        this.retryState.delete(hash);
      }
      return { kind: "done", mismatch: false };
    }

    this.consecutiveImplausibleTriggers = 0;
    // Watch mode has no executor: the decision is logged, never acted on.
    if (this.executor === undefined) {
      this.log.info("watch mode: would fill intent", {
        hash,
        profitBps: decision.profitBps,
      });
      return { kind: "done", mismatch: false };
    }
    // A retry resumes from the executor's persisted per-intent stage: if a
    // previous attempt already locked on the EVM escrow, `fill` skips the lock
    // and proceeds straight to the registration wait / Soroban leg instead of
    // re-submitting `lock` (which would revert with `AlreadyLocked`).
    const retry = this.retryState.get(hash);
    this.log.info("filling intent", {
      hash,
      profitBps: decision.profitBps,
      attempt: (retry?.attempts ?? 0) + 1,
    });
    this.metrics?.recordFillAttempt(intent.destAsset);
    const reserved = BigInt(intent.minDestAmount);
    this.inFlight.reserve(intent.destAsset, reserved);
    return { kind: "fill", record, decision, reserved, deadlineMs, executor: this.executor };
  }

  private async executeFill(plan: Extract<FillPlan, { kind: "fill" }>): Promise<boolean> {
    const { record, decision, reserved, deadlineMs, executor } = plan;
    const { intent, hash } = record;

    let fillSucceeded = false;
    let caughtErr: unknown = undefined;
    try {
      const settlement = await this.fillSlots.run(() => executor.fill(record));
      const { settlementTx } = settlement;
      fillSucceeded = true;
      this.log.info("filled", { hash, settlementTx });
      const profitUnits =
        decision.estimatedProfitSmallestUnits ??
        (BigInt(intent.minDestAmount) * BigInt(Math.round((decision.profitBps ?? 0) * 100))) /
          1_000_000n;
      this.metrics?.recordFillWon(
        intent.destAsset,
        profitUnits,
        decision.estimatedFeeSmallestUnits,
      );
      if (settlement.fees) {
        if (this.metrics?.recordFees) {
          this.metrics.recordFees(settlement.fees);
        } else if (settlement.fees.sourceGasWei) {
          this.metrics?.recordFee(settlement.fees.sourceGasWei);
        }
      }
      // Terminal: filled successfully.
      this.seen.add(hash, deadlineMs);
      this.retryState.delete(hash);
      // Best-effort: report "filled" to the mempool so the record leaves
      // "pending" immediately rather than waiting for deadline eviction.
      // "filled" is deliberately *not* terminal: at this point we have only
      // delivered on Stellar — the source-chain escrow has not released yet,
      // and the LayerZero message may still be in flight, be rejected, or
      // lose the race with cancelExpired. A separate watcher that observes
      // the EVM `Released` event promotes the record to "settled".
      // A failed report must never fail or retry the fill — the on-chain
      // settlement already succeeded.
      await this.reportFilled(hash);
    } catch (err) {
      caughtErr = err;
      if (err instanceof FatalError) throw err;
      if (err instanceof LockOwnedByOtherError) {
        // The escrow already holds a lock for this intent owned by another
        // solver: this solver can never complete the fill, so retire the
        // intent as lost instead of retrying until the budget is exhausted.
        this.log.warn("retiring intent: locked by another solver", {
          hash,
          owner: err.owner,
        });
        this.metrics?.recordFillLost(intent.destAsset, "locked_by_other_solver");
        this.seen.add(hash, deadlineMs);
        this.retryState.delete(hash);
      } else {
        this.log.error("fill failed", { hash, err: String(err) });
        this.metrics?.recordFillLost(intent.destAsset, String(err));
        this.scheduleRetry(hash, deadlineMs);
      }
    } finally {
      if (fillSucceeded) {
        // Successful fill: the capital has left the account on-chain but the
        // inventory provider may not yet reflect the spend (cached balance).
        // Move the reservation to the `held` bucket so it remains committed
        // until the next tick's flushHeld() call, giving the provider a full
        // polling interval to refresh.
        this.inFlight.holdForRefresh(intent.destAsset, reserved);
      } else if (caughtErr instanceof DefiniteFailureError) {
        // Definite failure (on-chain revert / rejection): the transaction
        // never landed so the capital was never spent.  Release the
        // InFlightTracker reservation in the same tick so the next intent can
        // use the same balance immediately, rather than holding it until the
        // next refresh.  The executor is responsible for wrapping definite
        // failures (simulation errors, sendTransaction ERROR, FAILED tx
        // results, pre-broadcast reverts) in DefiniteFailureError; anything
        // else (timeouts, unknown errors) is treated as indefinite below.
        this.inFlight.release(intent.destAsset, reserved);
      } else {
        // Indefinite failure (timeout, network error, etc.): the transaction
        // may still land.  Hold until the next tick for the same reason as a
        // successful fill, to avoid treating in-transit capital as available.
        this.inFlight.holdForRefresh(intent.destAsset, reserved);
      }
    }
    return false;
  }

  /**
   * Best-effort: report `"filled"` to the mempool after a successful fill.
   * Errors are logged and swallowed — a failed status report must never
   * affect the on-chain outcome or retry logic.
   *
   * `"filled"` is an intermediate, non-terminal status: it means the solver
   * has delivered on Stellar but the source-chain escrow has not released
   * yet. Only a component that observes the EVM `Released` event may report
   * `"settled"`, so a user whose release fails is not shown a completed
   * bridge and is not steered away from the refund path.
   *
   * Only called when {@link SolverConfig.mempoolStatusToken} is configured.
   * Without a token the PATCH endpoint requires no auth in local/dev setups,
   * but we skip reporting entirely when the operator has not provided one to
   * avoid noisy 401s in production environments that do require auth.
   */
  private async reportFilled(hash: Hex): Promise<void> {
    const token = this.config.mempoolStatusToken;
    if (!token) return;
    try {
      await this.client.reportStatus(hash, "filled" satisfies MempoolIntentStatus, token);
      this.log.info("reported filled to mempool", { hash });
    } catch (err) {
      this.log.warn("failed to report filled to mempool (non-fatal)", {
        hash,
        err: String(err),
      });
    }
  }

  /**
   * Schedule a retry of a failed fill.
   *
   * The retry does **not** restart at `lock`: the executor persists per-intent
   * progress, so a retry after a successful lock resumes at the registration
   * wait / Soroban leg (see {@link Executor.fill}). This is what makes a
   * partial failure — lock landed, Soroban leg failed — recoverable with
   * exactly one `lock` transaction.
   */
  private scheduleRetry(hash: string, deadlineMs: number): void {
    const state = this.retryState.get(hash) ?? { attempts: 0, nextRetryAt: 0 };
    const attempts = state.attempts + 1;
    if (attempts > MAX_FILL_RETRIES) {
      this.log.warn("max retries exhausted, retiring intent", { hash, attempts });
      this.seen.add(hash, deadlineMs);
      this.retryState.delete(hash);
    } else {
      this.log.info("scheduling fill retry", {
        hash,
        attempts,
        // The executor resumes from its persisted stage; surface it so
        // operators can see where the intent is stalling.
        stage: this.executor?.stage?.(hash as Hex) ?? "unknown",
      });
      this.retryState.set(
        hash,
        { attempts, nextRetryAt: Date.now() + retryBackoff(attempts - 1) },
        deadlineMs,
      );
    }
  }

  private interruptibleSleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.abortSleep = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
