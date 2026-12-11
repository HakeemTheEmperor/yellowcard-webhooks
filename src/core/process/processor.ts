import { type YcWebhookEvent, parseWebhookPayload } from "../events/payloads.js";
import { type LogFields, type LogLevel, type Logger, type MetricName, type Metrics, noopLogger, noopMetrics, safely } from "../obs/hooks.js";
import type { EventQueue, EventSource, Lease } from "../receive/queue.js";
import { type AtomicIdempotencyStore, type IdempotencyStore, type ProcessedRecord, isAtomicIdempotencyStore } from "./idempotency.js";
import { type TransactionsClient, UnsupportedLookupError, type YcTransaction } from "./transactions.js";

export interface HandlerContext<Tx = undefined> {
  /** The event key, `eventKey(id, status)` (D6). */
  readonly key: string;
  readonly source: EventSource;
  readonly receivedAt: Date;
  /** 1 on first delivery, higher on retries. */
  readonly attempt: number;
  /** The authoritative Get Transaction record, when `fetchAuthoritative` is on (FR-5, D4). */
  readonly record?: YcTransaction;
  /**
   * In atomic mode, the open transaction the event key is recorded in. Write
   * your effect through it so the effect and the key commit together (D1).
   */
  readonly tx?: Tx;
}

/**
 * Your business logic. Invoked at least once per event key and must be
 * idempotent (D1): a crash after the handler's effect but before the key is
 * recorded causes one more invocation.
 *
 * Events for the same transaction can arrive in any order. Treat status as
 * monotonic and ignore a non-terminal status once a terminal one
 * (`complete`/`failed`) has been applied.
 *
 * In atomic mode the handler runs inside a transaction with the key insert;
 * an effect written through `context.tx` is applied exactly once.
 *
 * Throw to retry the event later.
 */
export type EventHandler<Tx = undefined> = (event: YcWebhookEvent, context: HandlerContext<Tx>) => Promise<void> | void;

export interface ProcessorOptions<Tx = undefined> {
  readonly queue: EventQueue;
  readonly idempotency: IdempotencyStore | AtomicIdempotencyStore<Tx>;
  readonly handler: EventHandler<Tx>;
  /**
   * Opt-in atomic mode (D1): record the event key in the same transaction as
   * the handler's effect. Requires an `AtomicIdempotencyStore`, such as the
   * Postgres store, and a handler that writes its effect through `context.tx`.
   */
  readonly atomic?: boolean;
  /** Fetch the authoritative record before calling the handler (FR-5). Requires `transactions`. */
  readonly fetchAuthoritative?: boolean;
  readonly transactions?: TransactionsClient;
  /** Events processed in parallel per batch. Default 10. */
  readonly concurrency?: number;
  /** Wait between polls when the queue is empty. Default 1000 ms. */
  readonly pollIntervalMs?: number;
  /**
   * How long a leased event stays claimed. Must exceed your handler's
   * worst-case duration, or the event can be handed to a second worker while
   * the first is still running it. Default 60 000 ms.
   */
  readonly visibilityTimeoutMs?: number;
  /** Attempts before an event is dead-lettered. Default 10. */
  readonly maxAttempts?: number;
  /** Exponential retry backoff with jitter. Defaults: 1 s base, 5 min cap. */
  readonly retry?: { readonly baseDelayMs?: number; readonly maxDelayMs?: number };
  readonly logger?: Logger;
  readonly metrics?: Metrics;
  /** Randomness for backoff jitter, injectable for tests. */
  readonly random?: () => number;
}

export interface BatchResult {
  readonly leased: number;
  readonly processed: number;
  readonly deduped: number;
  readonly retried: number;
  readonly deadLettered: number;
}

type Outcome = "processed" | "deduped" | "retried" | "deadLettered" | "none";

const EMPTY_BATCH: BatchResult = { leased: 0, processed: 0, deduped: 0, retried: 0, deadLettered: 0 };

/**
 * The worker (FR-4): drains the queue and invokes the handler at least once
 * per event key, skipping keys the idempotency store has already recorded.
 *
 * Per event: parse → skip if already processed → optionally fetch the
 * authoritative record → handler → record the key → ack. A handler failure is
 * retried with backoff; after `maxAttempts`, or for a payload that does not
 * parse, the event is dead-lettered (kept, never dropped).
 *
 * Run it as a loop with `start()`/`stop()`, or drive it yourself with
 * `processBatch()`/`drain()` (e.g. from a cron job or a test).
 */
export class Processor<Tx = undefined> {
  readonly #queue: EventQueue;
  readonly #idempotency: IdempotencyStore;
  readonly #atomic: AtomicIdempotencyStore<Tx> | undefined;
  readonly #handler: EventHandler<Tx>;
  readonly #transactions: TransactionsClient | undefined;
  readonly #concurrency: number;
  readonly #pollIntervalMs: number;
  readonly #visibilityTimeoutMs: number;
  readonly #maxAttempts: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #logger: Logger;
  readonly #metrics: Metrics;
  readonly #random: () => number;

  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #current: Promise<unknown> | undefined;
  #wakeRequested = false;

  constructor(options: ProcessorOptions<Tx>) {
    if (options.fetchAuthoritative && !options.transactions) {
      throw new TypeError("Processor: fetchAuthoritative requires a transactions client.");
    }
    if (options.atomic && !isAtomicIdempotencyStore<Tx>(options.idempotency)) {
      throw new TypeError("Processor: atomic mode requires an idempotency store with runExactlyOnce (e.g. the Postgres store).");
    }
    this.#queue = options.queue;
    this.#idempotency = options.idempotency;
    this.#atomic = options.atomic ? (options.idempotency as AtomicIdempotencyStore<Tx>) : undefined;
    this.#handler = options.handler;
    this.#transactions = options.fetchAuthoritative ? options.transactions : undefined;
    this.#concurrency = positive(options.concurrency, 10, "concurrency");
    this.#pollIntervalMs = positive(options.pollIntervalMs, 1000, "pollIntervalMs");
    this.#visibilityTimeoutMs = positive(options.visibilityTimeoutMs, 60_000, "visibilityTimeoutMs");
    this.#maxAttempts = positive(options.maxAttempts, 10, "maxAttempts");
    this.#baseDelayMs = positive(options.retry?.baseDelayMs, 1000, "retry.baseDelayMs");
    this.#maxDelayMs = positive(options.retry?.maxDelayMs, 300_000, "retry.maxDelayMs");
    this.#logger = options.logger ?? noopLogger;
    this.#metrics = options.metrics ?? noopMetrics;
    this.#random = options.random ?? Math.random;
  }

  /** Starts the polling loop. Calling it while running does nothing. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(0);
  }

  /** Stops polling and waits for the batch in progress to finish. */
  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#current;
  }

  /** Polls now instead of waiting for the next interval. Wire it to the receiver's `onEnqueued`. */
  notify(): void {
    if (!this.#running) return;
    if (this.#current) {
      this.#wakeRequested = true;
      return;
    }
    clearTimeout(this.#timer);
    this.#schedule(0);
  }

  /** Leases one batch and processes it. Never rejects because of a handler; rejects only if leasing fails. */
  async processBatch(): Promise<BatchResult> {
    const leases = await this.#queue.lease({ max: this.#concurrency, visibilityTimeoutMs: this.#visibilityTimeoutMs });
    if (leases.length === 0) return EMPTY_BATCH;
    const outcomes = await Promise.all(leases.map((lease) => this.#processOne(lease)));
    const count = (o: Outcome) => outcomes.filter((x) => x === o).length;
    return {
      leased: leases.length,
      processed: count("processed"),
      deduped: count("deduped"),
      retried: count("retried"),
      deadLettered: count("deadLettered"),
    };
  }

  /** Processes batches until a lease comes back empty. Events waiting out a retry delay are left for later. */
  async drain(): Promise<BatchResult> {
    let total = EMPTY_BATCH;
    for (;;) {
      const batch = await this.processBatch();
      if (batch.leased === 0) return total;
      total = {
        leased: total.leased + batch.leased,
        processed: total.processed + batch.processed,
        deduped: total.deduped + batch.deduped,
        retried: total.retried + batch.retried,
        deadLettered: total.deadLettered + batch.deadLettered,
      };
    }
  }

  #schedule(delayMs: number): void {
    this.#timer = setTimeout(() => void this.#tick(), delayMs);
  }

  async #tick(): Promise<void> {
    this.#timer = undefined;
    if (!this.#running) return;
    this.#wakeRequested = false;
    let delay = this.#pollIntervalMs;
    const batch = this.processBatch();
    this.#current = batch;
    try {
      if ((await batch).leased > 0) delay = 0;
    } catch (error) {
      this.#log("error", "Leasing from the queue failed; will retry.", { error: errorName(error) });
    } finally {
      this.#current = undefined;
    }
    // notify() and stop() can change these while the batch is awaited.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (this.#wakeRequested) delay = 0;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (this.#running) this.#schedule(delay);
  }

  async #processOne(lease: Lease): Promise<Outcome> {
    const { event: queued } = lease;
    const fields = { key: queued.key, id: queued.id, attempt: queued.attempts, source: queued.source };

    const parsed = parseWebhookPayload(queued.payload);
    if (!parsed.ok) {
      const field = parsed.error.field ?? "payload";
      return this.#deadLetter(lease, `invalid_payload: ${parsed.error.message}`, { ...fields, field });
    }

    try {
      if (await this.#idempotency.has(queued.key)) {
        await this.#queue.ack(lease);
        this.#count("event.deduped");
        this.#log("debug", "Event already processed; skipped.", fields);
        return "deduped";
      }

      let record: YcTransaction | undefined;
      if (this.#transactions) {
        record = await this.#fetchRecord(this.#transactions, queued.id, queued.payload.sequenceId, parsed.value, fields);
      }

      const context: HandlerContext<Tx> = {
        key: queued.key,
        source: queued.source,
        receivedAt: queued.receivedAt,
        attempt: queued.attempts,
        ...(record ? { record } : {}),
      };
      const processed: ProcessedRecord = {
        key: queued.key,
        id: queued.id,
        status: queued.status,
        sequenceId: stringOrNull(queued.payload.sequenceId),
        source: queued.source,
        processedAt: new Date(),
      };

      const started = Date.now();
      let duplicate = false;
      if (this.#atomic) {
        const outcome = await this.#atomic.runExactlyOnce(processed, async (tx) => {
          await this.#handler(parsed.value, { ...context, tx });
        });
        duplicate = outcome === "duplicate";
      } else {
        await this.#handler(parsed.value, context);
        await this.#idempotency.markProcessed(processed);
      }
      safely(() => { this.#metrics.timing("event.handler_ms", Date.now() - started); });

      // If this ack is lost, the lease expires and the next attempt is deduplicated.
      await this.#queue.ack(lease);
      if (duplicate) {
        // Another worker recorded the key between our check and our transaction.
        this.#count("event.deduped");
        return "deduped";
      }
      this.#count("event.processed");
      return "processed";
    } catch (error) {
      return this.#retryOrDeadLetter(lease, error, fields);
    }
  }

  async #fetchRecord(
    client: TransactionsClient,
    id: string,
    sequenceId: unknown,
    event: YcWebhookEvent,
    fields: LogFields,
  ): Promise<YcTransaction | undefined> {
    const family = event.name.kind === "known" ? event.name.family : null;
    try {
      const found = await client.getTransaction({ id, sequenceId: stringOrNull(sequenceId), kind: event.kind, family });
      if (!found) throw new TransactionNotFoundError(id);
      return found;
    } catch (error) {
      if (!(error instanceof UnsupportedLookupError)) throw error;
      this.#log("warn", "No endpoint serves this event's record; handling it without one.", fields);
      return undefined;
    }
  }

  async #retryOrDeadLetter(lease: Lease, error: unknown, fields: LogFields): Promise<Outcome> {
    const attempt = lease.event.attempts;
    if (attempt >= this.#maxAttempts) {
      return this.#deadLetter(lease, `max_attempts: ${errorName(error)}: ${errorMessage(error)}`, { ...fields, error: errorName(error) });
    }
    const delayMs = this.#backoff(attempt);
    try {
      await this.#queue.release(lease, { delayMs });
    } catch {
      // The lease will expire and the event becomes visible again anyway.
    }
    this.#count("event.retried");
    this.#log("warn", "Event processing failed; will retry.", { ...fields, error: errorName(error), delayMs });
    return "retried";
  }

  async #deadLetter(lease: Lease, reason: string, fields: LogFields): Promise<Outcome> {
    try {
      await this.#queue.deadLetter(lease, reason);
    } catch {
      // Not lost: the lease expires and the event is retried.
      return "none";
    }
    this.#count("event.dead_lettered");
    this.#log("error", "Event dead-lettered.", fields);
    return "deadLettered";
  }

  #backoff(attempt: number): number {
    const exponential = Math.min(this.#maxDelayMs, this.#baseDelayMs * 2 ** (attempt - 1));
    return Math.round(exponential * (0.5 + this.#random() * 0.5));
  }

  #count(name: MetricName): void {
    safely(() => { this.#metrics.increment(name); });
  }

  #log(level: LogLevel, message: string, fields?: LogFields): void {
    safely(() => { this.#logger.log(level, message, fields); });
  }
}

/** Thrown internally when `fetchAuthoritative` finds no upstream record; the event is retried. */
export class TransactionNotFoundError extends Error {
  override readonly name = "TransactionNotFoundError";
  constructor(id: string) {
    super(`Yellow Card has no transaction with id ${id}.`);
  }
}

function positive(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`Processor: ${name} must be a positive number.`);
  return value;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
