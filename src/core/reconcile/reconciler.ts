import type { CustodyTransaction, ListTransactionsParams, TransactionsPage } from "../api/types.js";
import { eventKey } from "../events/event-key.js";
import { type LogFields, type LogLevel, type Logger, type MetricName, type Metrics, noopLogger, noopMetrics, safely } from "../obs/hooks.js";
import type { IdempotencyStore } from "../process/idempotency.js";
import type { EventQueue } from "../receive/queue.js";

/** Where the reconciler reads Yellow Card's view from. `YellowCardClient` implements it. */
export interface CustodyTransactionSource {
  listTransactions(params: ListTransactionsParams): Promise<TransactionsPage>;
}

/** Filters passed through to `GET /business/transactions`. */
export type ReconcileFilters = Omit<ListTransactionsParams, "startDate" | "endDate" | "status" | "pageSize" | "cursor">;

export interface ReconcilerOptions {
  readonly transactions: CustodyTransactionSource;
  readonly idempotency: IdempotencyStore;
  readonly queue: EventQueue;
  /** Time between runs. Default 15 minutes; keep it conservative, rate limits are undocumented (R2). */
  readonly intervalMs?: number;
  /**
   * How far back each run scans, sent as `startDate`. Default 3 days. Yellow
   * Card does not document which timestamp `startDate` filters on (likely
   * `createdAt`), so the window must cover your longest outage plus the
   * longest time a transaction takes to reach a terminal status.
   */
  readonly lookbackMs?: number;
  /**
   * Transactions updated more recently than this are left alone, since their
   * webhook may still be in flight. Default 2 minutes. Recovering early is
   * safe (the event key dedupes), but would be miscounted as a gap.
   */
  readonly graceMs?: number;
  readonly filters?: ReconcileFilters;
  /** Page size, 1–100. Default 100. */
  readonly pageSize?: number;
  /** Stop a run after this many pages, as a guard against a runaway cursor. Default 1000. */
  readonly maxPages?: number;
  /** First retry delay after a failed run, doubling up to `intervalMs`. Default 30 s. */
  readonly retryBaseMs?: number;
  /** Called with each recovered event key, e.g. `onEnqueued: () => processor.notify()`. */
  readonly onEnqueued?: (key: string) => void;
  readonly logger?: Logger;
  readonly metrics?: Metrics;
  /** Clock, injectable for tests. */
  readonly now?: () => Date;
}

export interface RecoveredEvent {
  readonly key: string;
  readonly id: string;
  readonly status: string;
  /** Your own reference, for correlating the recovery with your records (D5). */
  readonly sequenceId: string | null;
}

export interface ReconcileResult {
  /** The `startDate` the run scanned from (`YYYY-MM-DD`, UTC). */
  readonly startDate: string;
  readonly pages: number;
  /** Transactions returned by Yellow Card. */
  readonly scanned: number;
  /** Items Yellow Card returned without an id or a known status. */
  readonly skipped: number;
  /** Still `created`/`processing`: a later run picks up their terminal status. */
  readonly nonTerminal: number;
  /** Terminal, but updated within `graceMs`. */
  readonly tooRecent: number;
  /** Terminal and already in the processed ledger: no gap. */
  readonly alreadyProcessed: number;
  /** Terminal and already in the queue (delivered, not yet processed): no gap. */
  readonly alreadyQueued: number;
  /** Gaps found and enqueued for processing. */
  readonly recovered: readonly RecoveredEvent[];
}

const TERMINAL: ReadonlySet<string> = new Set(["complete", "failed"]);

/**
 * The reconciler (FR-6): finds custody events whose webhook never arrived and
 * feeds them through the normal worker path.
 *
 * Each run lists custody transactions updated in the lookback window. For
 * each one in a terminal status (`complete`/`failed`), it checks the
 * processed ledger for the event key `(id, status)` (D6). A missing key is a
 * gap, even if an earlier status of the same transaction was processed. Gaps
 * are enqueued with `source: "reconciler"`, so the worker and its dedupe make
 * recovery exactly-once too. Non-terminal statuses are not recovered; their
 * terminal status will be.
 *
 * Covers custody transactions only: `GET /business/transactions` does not
 * list fiat sends or receives.
 */
export class Reconciler {
  readonly #source: CustodyTransactionSource;
  readonly #idempotency: IdempotencyStore;
  readonly #queue: EventQueue;
  readonly #intervalMs: number;
  readonly #lookbackMs: number;
  readonly #graceMs: number;
  readonly #filters: ReconcileFilters;
  readonly #pageSize: number;
  readonly #maxPages: number;
  readonly #retryBaseMs: number;
  readonly #onEnqueued: ((key: string) => void) | undefined;
  readonly #logger: Logger;
  readonly #metrics: Metrics;
  readonly #now: () => Date;

  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<ReconcileResult> | undefined;
  #failures = 0;

  constructor(options: ReconcilerOptions) {
    this.#source = options.transactions;
    this.#idempotency = options.idempotency;
    this.#queue = options.queue;
    this.#intervalMs = positive(options.intervalMs, 15 * 60_000, "intervalMs");
    this.#lookbackMs = positive(options.lookbackMs, 3 * 24 * 60 * 60_000, "lookbackMs");
    this.#graceMs = nonNegative(options.graceMs, 2 * 60_000, "graceMs");
    this.#filters = options.filters ?? {};
    this.#pageSize = positive(options.pageSize, 100, "pageSize");
    if (this.#pageSize > 100) throw new TypeError("Reconciler: pageSize must be at most 100.");
    this.#maxPages = positive(options.maxPages, 1000, "maxPages");
    this.#retryBaseMs = positive(options.retryBaseMs, 30_000, "retryBaseMs");
    this.#onEnqueued = options.onEnqueued;
    this.#logger = options.logger ?? noopLogger;
    this.#metrics = options.metrics ?? noopMetrics;
    this.#now = options.now ?? (() => new Date());
  }

  /** Runs immediately, then every `intervalMs`. Calling it while running does nothing. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(0);
  }

  /** Stops scheduling and waits for a run in progress to finish. */
  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#inFlight?.catch(() => undefined);
  }

  /**
   * Runs one reconciliation pass. Concurrent calls share the run in progress.
   * Rejects if listing fails; anything enqueued before the failure stays
   * enqueued, and the next run repeats the scan safely.
   */
  runOnce(): Promise<ReconcileResult> {
    if (this.#inFlight) return this.#inFlight;
    const run = this.#run().finally(() => {
      this.#inFlight = undefined;
    });
    this.#inFlight = run;
    return run;
  }

  #schedule(delayMs: number): void {
    this.#timer = setTimeout(() => void this.#tick(), delayMs);
  }

  async #tick(): Promise<void> {
    this.#timer = undefined;
    if (!this.#running) return;
    let delay = this.#intervalMs;
    try {
      await this.runOnce();
      this.#failures = 0;
    } catch {
      this.#failures++;
      delay = Math.min(this.#intervalMs, this.#retryBaseMs * 2 ** (this.#failures - 1));
    }
    // stop() can run while the pass is awaited.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (this.#running) this.#schedule(delay);
  }

  async #run(): Promise<ReconcileResult> {
    const now = this.#now();
    const startDate = new Date(now.getTime() - this.#lookbackMs).toISOString().slice(0, 10);
    const recentCutoff = now.getTime() - this.#graceMs;
    const counts = { pages: 0, scanned: 0, skipped: 0, nonTerminal: 0, tooRecent: 0, alreadyProcessed: 0, alreadyQueued: 0 };
    const recovered: RecoveredEvent[] = [];
    this.#count("reconcile.run");

    try {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (;;) {
        if (counts.pages >= this.#maxPages) {
          this.#log("warn", "Reconciliation stopped at maxPages; widen maxPages or narrow the window.", { pages: counts.pages });
          break;
        }
        const page = await this.#source.listTransactions({
          ...this.#filters,
          startDate,
          pageSize: this.#pageSize,
          ...(cursor ? { cursor } : {}),
        });
        counts.pages++;
        counts.skipped += page.skipped;

        for (const tx of page.transactions) {
          counts.scanned++;
          const outcome = await this.#reconcile(tx, recentCutoff);
          if (outcome === "recovered") recovered.push(recoveredEvent(tx));
          else counts[outcome]++;
        }

        const next = page.pagination.nextCursor;
        if (!next) break;
        if (seenCursors.has(next)) {
          this.#log("warn", "Yellow Card repeated a pagination cursor; ending the run.", { pages: counts.pages });
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }
    } catch (error) {
      this.#count("reconcile.failed");
      this.#log("error", "Reconciliation run failed; will retry.", {
        error: error instanceof Error ? error.name : typeof error,
        pages: counts.pages,
        recovered: recovered.length,
      });
      throw error;
    }

    safely(() => { this.#metrics.increment("reconcile.scanned", counts.scanned); });
    if (recovered.length > 0) safely(() => { this.#metrics.increment("reconcile.gap_recovered", recovered.length); });
    this.#log(recovered.length > 0 ? "warn" : "info", "Reconciliation run complete.", {
      ...counts,
      recovered: recovered.length,
      startDate,
    });
    return { startDate, ...counts, recovered };
  }

  async #reconcile(
    tx: CustodyTransaction,
    recentCutoff: number,
  ): Promise<"recovered" | "nonTerminal" | "tooRecent" | "alreadyProcessed" | "alreadyQueued"> {
    if (!TERMINAL.has(tx.status)) return "nonTerminal";
    const updatedAt = Date.parse(tx.updatedAt);
    if (!Number.isNaN(updatedAt) && updatedAt > recentCutoff) return "tooRecent";

    const key = eventKey(tx.id, tx.status);
    if (await this.#idempotency.has(key)) return "alreadyProcessed";

    const event = `CUSTODY.${tx.status.toUpperCase()}`;
    const { enqueued } = await this.#queue.enqueue({
      key,
      id: tx.id,
      status: tx.status,
      event,
      source: "reconciler",
      payload: { ...tx, event },
      receivedAt: this.#now(),
    });
    if (!enqueued) return "alreadyQueued";

    this.#log("warn", "Recovered a custody event whose webhook never arrived.", { key, id: tx.id, status: tx.status });
    const onEnqueued = this.#onEnqueued;
    if (onEnqueued) safely(() => { onEnqueued(key); });
    return "recovered";
  }

  #count(name: MetricName): void {
    safely(() => { this.#metrics.increment(name); });
  }

  #log(level: LogLevel, message: string, fields?: LogFields): void {
    safely(() => { this.#logger.log(level, message, fields); });
  }
}

function recoveredEvent(tx: CustodyTransaction): RecoveredEvent {
  return { key: eventKey(tx.id, tx.status), id: tx.id, status: tx.status, sequenceId: tx.sequenceId ?? null };
}

function positive(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`Reconciler: ${name} must be a positive number.`);
  return value;
}

function nonNegative(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`Reconciler: ${name} must be zero or more.`);
  return value;
}
